import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import Booking from '../../models/Booking.js';
import BookingPaymentRecord from '../../models/BookingPaymentRecord.js';
import CouponReservation from '../../models/CouponReservation.js';
import ProviderPaymentEvent from '../../models/ProviderPaymentEvent.js';
import RefundPolicy from '../../models/RefundPolicy.js';
import Vehicle from '../../models/Vehicle.js';
import { processVnpayCallback, registerVnpayOrder } from '../../services/vnpayCallbackService.js';
import { buildMockCallback } from '../../services/mockPayment.js';

process.env.JWT_SECRET ||= 'test-jwt-secret';
process.env.VNP_TMN_CODE ||= 'TESTCODE';
process.env.VNP_HASH_SECRET ||= 'test-secret';
const { default: bookingRoutes } = await import('../../routes/bookingRoutes.js');

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const DAY = 24 * 60 * 60 * 1000;

test('admin reconciliation assessment is read-only (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const url = new URL(uri);
  if (!/test/i.test(url.pathname)) throw new Error('Replica Set test URI must target a dedicated test database.');
  url.pathname = `${url.pathname}_reconciliation`;
  await mongoose.connect(url.toString());
  await mongoose.connection.dropDatabase();
  const models = [Booking, BookingPaymentRecord, CouponReservation, ProviderPaymentEvent, RefundPolicy, Vehicle];
  await Promise.all(models.map((model) => model.init()));
  const app = express();
  app.use(express.json());
  app.use('/api/bookings', bookingRoutes);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(async () => {
    try {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await mongoose.connection.dropDatabase();
    } finally {
      await mongoose.disconnect();
    }
  });

  const User = mongoose.model('User');
  const makeUser = async (role) => {
    const _id = new mongoose.Types.ObjectId();
    await User.collection.insertOne({ _id, name: `Name ${role}`, email: `${_id}@rec.test`, phone: '0900000000', password: 'hashed-secret', role });
    return { _id, auth: { Authorization: `Bearer ${jwt.sign({ id: String(_id) }, process.env.JWT_SECRET)}` } };
  };
  const owner = await makeUser('user');
  const admin = await makeUser('admin');
  const get = async (path, headers = admin.auth) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/bookings${path}`, { headers });
    return { status: res.status, body: await res.json() };
  };

  const start = Date.now() + 100 * DAY;
  let orders = 0;
  const makeBooking = (vehicle = new mongoose.Types.ObjectId()) => Booking.create({
    vehicle, user: owner._id, pickupDate: new Date(start), returnDate: new Date(start + DAY),
    originalAmount: 2000000, finalAmount: 2000000, depositAmount: 3000000
  });
  const register = async (b, rental) => registerVnpayOrder({
    booking: await Booking.findById(b._id), orderId: `${b._id}_${++orders}`, amount: rental, allocation: { rental, deposit: 0 }
  });
  const settle = (event) => processVnpayCallback(buildMockCallback({ event, result: 'success' }));

  // Đơn trả trùng.
  const duplicate = await makeBooking();
  const first = await register(duplicate, 500000);
  const second = await register(duplicate, 500000);
  await settle(first);
  await settle(second);
  // Hai đơn cùng xe cùng giờ: đơn sau bị trùng lịch; còn một lệnh chưa trả.
  const vehicle = new mongoose.Types.ObjectId();
  const winner = await makeBooking(vehicle);
  const loser = await makeBooking(vehicle);
  await register(loser, 500000);
  await settle(await register(winner, 500000));
  await settle(await register(loser, 500000));

  const dump = async () => JSON.stringify(await Promise.all(
    models.map((model) => model.collection.find().sort({ _id: 1 }).toArray())
  ));

  await t.test('only an admin can read', async () => {
    for (const path of ['/admin/reconciliation', `/${duplicate._id}/reconciliation`]) {
      assert.equal((await get(path, {})).status, 401);
      assert.equal((await get(path, owner.auth)).status, 403);
    }
  });

  await t.test('list is paginated, identifies each case and changes nothing', async () => {
    const before = await dump();
    const all = (await get('/admin/reconciliation')).body;
    assert.equal(all.total, 2);
    const pageTwo = (await get('/admin/reconciliation?page=2&limit=1')).body;
    assert.deepEqual([pageTwo.total, pageTwo.totalPages, pageTwo.items.length], [2, 2, 1]);
    const byId = new Map(all.items.map((item) => [item.booking._id, item]));
    const dup = byId.get(String(duplicate._id));
    assert.equal(dup.booking.reviewReason, 'booking_paid_by_another_transaction');
    assert.equal(dup.booking.customer.name, 'Name user');
    assert.deepEqual(dup.conditionCodes, ['unapplied_rental_unrefunded']);
    assert.deepEqual(dup.unapplied, { rental: 500000, deposit: 0 });
    assert.deepEqual(byId.get(String(loser._id)).conditionCodes,
      ['payment_unverified', 'unapplied_rental_unrefunded', 'booking_still_pending']);
    assert.equal(await dump(), before);
  });

  await t.test('detail returns events, ledger and money without changing data', async () => {
    const before = await dump();
    const { status, body } = await get(`/${duplicate._id}/reconciliation`);
    assert.equal(status, 200);
    assert.equal(body.events.length, 2);
    assert.deepEqual(body.events.map((e) => e.reconciliationReason).filter(Boolean), ['booking_paid_by_another_transaction']);
    assert.equal(body.records.length, 2);
    assert.equal(body.records.some((record) => 'idempotencyKey' in record), false);
    assert.equal(body.assessment.money.rental.total.collected, 1000000);
    assert.equal(body.assessment.money.rental.unapplied.remaining, 500000);
    assert.equal(body.assessment.eligibleToClose, false);
    assert.equal(await dump(), before);
  });

  await t.test('a schedule conflict is detected without taking the vehicle lock', async () => {
    await Vehicle.collection.insertOne({ _id: vehicle, name: 'Probe car', settlementLockVersion: 7 });
    await Booking.updateOne({ _id: loser._id }, { $set: { status: 'confirmed', paymentStatus: 'paid' } });
    const before = await dump();
    const { body } = await get(`/${loser._id}/reconciliation`);
    const conflict = body.assessment.conditions.find((condition) => condition.code === 'vehicle_conflict');
    assert.deepEqual(conflict.details.bookingIds, [String(winner._id)]);
    assert.equal(body.booking.vehicle.name, 'Probe car');
    assert.equal(await dump(), before);
  });

  // Ghi lại contract callback mà D3b.3 phải dựa vào. Không phải hành vi mới của D3b.2.
  const callback = (event, result) => processVnpayCallback(buildMockCallback({ event, result }));
  const codesOf = async (b) => (await get(`/${b._id}/reconciliation`)).body.assessment.conditions.map((c) => c.code);
  // Giả lập thao tác đóng đối soát của D3b.3 (chưa có).
  const clearFlag = (b) => Booking.updateOne({ _id: b._id }, { $set: { needsReview: false } });
  const flagged = async (b) => (await Booking.findById(b._id).lean()).needsReview;

  await t.test('a failed order can still succeed late and reopens the review', async () => {
    const b = await makeBooking();
    const paid = await register(b, 500000);
    const late = await register(b, 500000);
    await settle(paid);
    await callback(late, 'cancel');
    assert.ok((await codesOf(b)).includes('payment_failed_unverified'));

    assert.equal((await settle(late)).outcome, 'reconciliation_required');
    assert.equal(await flagged(b), true);
    assert.equal(await BookingPaymentRecord.countDocuments({ providerEvent: late._id }), 1);
    assert.deepEqual(await codesOf(b), ['unapplied_rental_unrefunded']);
  });

  await t.test('a late success on a cancelled booking is recorded and flagged again', async () => {
    const b = await makeBooking();
    const late = await register(b, 500000);
    await Booking.updateOne({ _id: b._id }, { $set: { status: 'cancelled' } });
    await clearFlag(b);
    assert.equal((await settle(late)).outcome, 'reconciliation_required');
    assert.equal(await flagged(b), true);
    assert.equal(await BookingPaymentRecord.countDocuments({ providerEvent: late._id }), 1);
    assert.equal((await Booking.findById(b._id).lean()).status, 'cancelled');
  });

  await t.test('a late success on a still payable booking is applied, not sent to reconciliation', async () => {
    const b = await makeBooking();
    const order = await register(b, 500000);
    await callback(order, 'cancel');
    assert.equal((await settle(order)).outcome, 'settled');
    assert.equal(await flagged(b), false);
    assert.equal((await Booking.findById(b._id).lean()).status, 'confirmed');
  });

  await t.test('invalid and unknown ids', async () => {
    assert.equal((await get('/abc/reconciliation')).status, 400);
    assert.equal((await get(`/${new mongoose.Types.ObjectId()}/reconciliation`)).status, 404);
  });
});
