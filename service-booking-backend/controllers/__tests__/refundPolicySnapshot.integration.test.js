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

process.env.JWT_SECRET ||= 'test-jwt-secret';
const { default: bookingRoutes } = await import('../../routes/bookingRoutes.js');

// D3b.7. Quy tắc hiện hành: chính sách được chốt vào đơn khi khoản thanh toán đầu tiên được CHỐT (settlement),
// không phải lúc tạo lệnh hay lúc khách trả tiền. Đổi quy tắc này cần chủ dự án duyệt.
// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const DAY = 24 * 60 * 60 * 1000;

test('refund policy snapshot across late callbacks, recovery and policy updates (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const url = new URL(uri);
  if (!/test/i.test(url.pathname)) throw new Error('Replica Set test URI must target a dedicated test database.');
  url.pathname = `${url.pathname}_policy_snapshot`;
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

  const adminId = new mongoose.Types.ObjectId();
  await mongoose.model('User').collection.insertOne({
    _id: adminId, name: 'admin', email: 'admin@snapshot.test', phone: '0900000000', password: 'x', role: 'admin'
  });
  const auth = { Authorization: `Bearer ${jwt.sign({ id: String(adminId) }, process.env.JWT_SECRET)}` };
  const call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/bookings${path}`, {
      method, headers: { 'Content-Type': 'application/json', ...auth }, body: body && JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
  };

  // Ba chính sách phân biệt được bằng mọi trường.
  const policy = (fee) => ({
    graceHours: 0, tiers: [{ minHoursBefore: 0, feePercent: fee }],
    noShowAfterHours: 1, noShowFeePercent: 100, faultFeePercent: fee
  });
  const A = policy(10);
  const B = policy(40);
  const C = policy(70);
  // Admin đổi chính sách qua đúng API thật.
  const setPolicy = async (value) => assert.equal((await call('PUT', '/admin/refund-policy', value)).status, 200);

  let n = 0;
  const PAID_AT = new Date('2026-12-01T00:00:00Z');
  const makeBooking = () => Booking.create({
    vehicle: new mongoose.Types.ObjectId(),
    pickupDate: new Date(Date.now() + 100 * DAY), returnDate: new Date(Date.now() + 101 * DAY),
    originalAmount: 2000000, finalAmount: 2000000, depositAmount: 3000000
  });
  const register = async (b, { rental = 500000, deposit = 0, purpose } = {}) => registerVnpayOrder({
    booking: await Booking.findById(b._id), orderId: `${b._id}_${++n}`, amount: rental + deposit,
    allocation: { rental, deposit }, purpose
  });
  const BALANCE = { rental: 1500000, deposit: 3000000, purpose: 'balance' };
  const callbackOf = (event) => ({
    bookingId: String(event.booking), orderId: event.orderId, amount: event.amount, responseCode: '00',
    transactionNo: `TX-${event.orderId}`, bankCode: 'NCB', payDate: '20261201070000'
  });
  // Callback đã được lưu nhưng tiến trình dừng trước transaction chốt tiền.
  const strand = (event) => ProviderPaymentEvent.updateOne({ _id: event._id }, { $set: {
    status: 'received', responseCode: '00', transactionNo: `TX-${event.orderId}`, bankCode: 'NCB', providerPaidAt: PAID_AT
  } });
  const recover = (event) => call('POST', `/${event.booking}/payment-events/${event._id}/recover`,
    { reason: 'đã đối chiếu trên cổng' });
  const reload = (b) => Booking.findById(b._id).lean();
  const snapshotOf = async (b) => (await reload(b)).refundPolicySnapshot;
  const previewOf = async (b) => (await call('GET', `/${b._id}/refund-preview`)).body.preview;

  await t.test('a late first callback takes the policy in force at settlement, not at order creation', async () => {
    await setPolicy(A);
    const b = await makeBooking();
    const event = await register(b);
    assert.equal(await snapshotOf(b), undefined);
    await setPolicy(B);
    assert.equal((await processVnpayCallback(callbackOf(event))).outcome, 'settled');
    assert.deepEqual(await snapshotOf(b), B);
  });

  await t.test('recovery takes the policy in force at recovery, while paidAt stays the provider time', async () => {
    await setPolicy(A);
    const b = await makeBooking();
    const event = await register(b);
    await strand(event);
    await setPolicy(B);
    assert.equal((await recover(event)).body.outcome, 'settled');
    assert.deepEqual(await snapshotOf(b), B);
    assert.equal((await reload(b)).paidAt.toISOString(), PAID_AT.toISOString());
  });

  await t.test('a failed settlement stores no policy; the resent callback takes the policy in force then', async () => {
    await setPolicy(A);
    const b = await makeBooking();
    const event = await register(b);
    await Booking.collection.updateOne({ _id: b._id }, { $unset: { originalAmount: 1 } });
    await assert.rejects(processVnpayCallback(callbackOf(event)), /originalAmount/);
    assert.equal(await snapshotOf(b), undefined);
    await setPolicy(B);
    await Booking.collection.updateOne({ _id: b._id }, { $set: { originalAmount: 2000000 } });
    assert.equal((await processVnpayCallback(callbackOf(event))).outcome, 'settled');
    assert.deepEqual(await snapshotOf(b), B);
  });

  for (const path of ['callback', 'recovery']) {
    await t.test(`after settlement by ${path}, policy updates, redelivery and recovery change nothing`, async () => {
      await setPolicy(A);
      const b = await makeBooking();
      const event = await register(b);
      if (path === 'callback') await processVnpayCallback(callbackOf(event));
      else {
        await strand(event);
        await recover(event);
      }
      for (const next of [B, C]) {
        await setPolicy(next);
        assert.equal((await processVnpayCallback(callbackOf(event))).outcome, 'already_settled');
        assert.equal((await recover(event)).body.alreadyProcessed, true);
        assert.deepEqual(await snapshotOf(b), A);
      }
      const preview = await previewOf(b);
      assert.deepEqual([preview.policySource, preview.feePercent], ['booking', 10]);
    });

    await t.test(`a balance payment settled by ${path} keeps the first snapshot`, async () => {
      await setPolicy(A);
      const b = await makeBooking();
      await processVnpayCallback(callbackOf(await register(b)));
      const event = await register(b, BALANCE);
      await setPolicy(B);
      if (path === 'callback') await processVnpayCallback(callbackOf(event));
      else {
        await strand(event);
        await recover(event);
      }
      assert.equal((await reload(b)).paidAmount, 5000000);
      assert.deepEqual(await snapshotOf(b), A);
    });
  }

  await t.test('a second payment for an already paid booking does not replace the snapshot', async () => {
    await setPolicy(A);
    const b = await makeBooking();
    const first = await register(b);
    const second = await register(b);
    await processVnpayCallback(callbackOf(first));
    await setPolicy(B);
    assert.equal((await processVnpayCallback(callbackOf(second))).outcome, 'reconciliation_required');
    assert.deepEqual(await snapshotOf(b), A);
  });

  await t.test('a paid legacy booking without a snapshot does not gain one from a balance payment', async () => {
    await setPolicy(A);
    const b = await makeBooking();
    await processVnpayCallback(callbackOf(await register(b)));
    await Booking.updateOne({ _id: b._id }, { $unset: { refundPolicySnapshot: 1 } });
    await setPolicy(B);
    await processVnpayCallback(callbackOf(await register(b, BALANCE)));
    assert.equal(await snapshotOf(b), undefined);
    assert.equal((await previewOf(b)).policySource, 'legacy_default');
  });

  await t.test('a snapshot already stored on the booking is never overwritten by settlement', async () => {
    await setPolicy(B);
    for (const settle of [
      (event) => processVnpayCallback(callbackOf(event)),
      async (event) => { await strand(event); await recover(event); }
    ]) {
      const b = await makeBooking();
      await Booking.updateOne({ _id: b._id }, { $set: { refundPolicySnapshot: A } });
      await settle(await register(b));
      assert.equal((await reload(b)).paymentStatus, 'paid');
      assert.deepEqual(await snapshotOf(b), A);
    }
  });

  await t.test('money held for reconciliation stores no policy', async () => {
    await setPolicy(A);
    const b = await makeBooking();
    const event = await register(b);
    await strand(event);
    await Booking.updateOne({ _id: b._id }, { $set: { status: 'cancelled' } });
    assert.equal((await recover(event)).body.outcome, 'reconciliation_required');
    assert.equal(await snapshotOf(b), undefined);
  });

  await t.test('callback and recovery racing a policy update leave one snapshot that never changes again', async () => {
    for (let round = 0; round < 5; round += 1) {
      await setPolicy(A);
      const b = await makeBooking();
      const event = await register(b);
      await strand(event);
      await Promise.all([setPolicy(B), recover(event), processVnpayCallback(callbackOf(event))]);
      const settled = await snapshotOf(b);
      assert.ok([A, B].some((value) => JSON.stringify(value) === JSON.stringify(settled)), JSON.stringify(settled));
      await setPolicy(C);
      await processVnpayCallback(callbackOf(event));
      await recover(event);
      assert.deepEqual(await snapshotOf(b), settled);
    }
  });
});
