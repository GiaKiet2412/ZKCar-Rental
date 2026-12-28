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
import { collectBalanceAtPickup } from '../../services/payment/pickupCollection.js';
import { buildMockCallback } from '../../services/mockPayment.js';

process.env.JWT_SECRET ||= 'test-jwt-secret';
process.env.VNP_TMN_CODE ||= 'TESTCODE';
process.env.VNP_HASH_SECRET ||= 'test-secret';
const { default: bookingRoutes } = await import('../../routes/bookingRoutes.js');

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const HOUR = 60 * 60 * 1000;

test('refund execution (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const url = new URL(uri);
  if (!/test/i.test(url.pathname)) throw new Error('Replica Set test URI must target a dedicated test database.');
  url.pathname = `${url.pathname}_refund_execution`;
  await mongoose.connect(url.toString());
  await mongoose.connection.dropDatabase();
  await Promise.all([
    Booking.init(), BookingPaymentRecord.init(), CouponReservation.init(), ProviderPaymentEvent.init(), Vehicle.init(), RefundPolicy.init()
  ]);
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
  const makeUser = async (role = 'user') => {
    const _id = new mongoose.Types.ObjectId();
    await User.collection.insertOne({ _id, name: 'Refund Test', email: `${_id}@refund.test`, role });
    return { _id, auth: { Authorization: `Bearer ${jwt.sign({ id: String(_id) }, process.env.JWT_SECRET)}` } };
  };
  const owner = await makeUser();
  const admin = await makeUser('admin');

  const request = async (method, path, body, headers = admin.auth) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/bookings${path}`, {
      method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
  };
  let keys = 0;
  const nextKey = () => `refund-key-${++keys}`;
  const preview = async (b, cause = 'customer') => (await request('GET', `/${b._id}/refund-preview?cause=${cause}`)).body.preview;
  const body = (expectedRefundAmount, extra = {}) => ({
    cause: 'customer', reason: 'khách yêu cầu hủy', expectedRefundAmount, idempotencyKey: nextKey(), ...extra
  });
  const refund = (b, payload, headers) => request('POST', `/${b._id}/refund`, payload, headers);
  const resolve = (b, row, status, headers) => request('PATCH', `/${b._id}/refunds/${row._id}`, {
    status, ...(status === 'completed' ? { note: 'Đã chuyển khoản REF-TEST' } : {})
  }, headers);
  const reload = (b) => Booking.findById(b._id).lean();
  const refundRows = (b) => BookingPaymentRecord.find({ booking: b._id, type: 'refund' }).sort({ createdAt: 1, amount: -1 }).lean();
  const money = (rows) => rows.map((row) => [row.amount, row.method, row.status]);

  const start = Date.now() + 100 * 24 * HOUR;
  const makeBooking = (extra = {}) => Booking.create({
    vehicle: new mongoose.Types.ObjectId(), user: owner._id,
    pickupDate: new Date(start), returnDate: new Date(start + 24 * HOUR),
    originalAmount: 2000000, finalAmount: 2000000, depositAmount: 3000000, ...extra
  });
  // Thanh toán qua luồng callback thật; mock=false mô phỏng giao dịch VNPay thật.
  const payOnline = async (b, rental, { mock = true, deposit = 0, purpose } = {}) => {
    const amount = rental + deposit;
    const orderId = `${b._id}_${nextKey()}`;
    const event = await registerVnpayOrder({
      booking: await Booking.findById(b._id), orderId, amount, allocation: { rental, deposit }, purpose
    });
    const callback = buildMockCallback({ event, result: 'success' });
    await processVnpayCallback(mock ? callback : { ...callback, transactionNo: `1${keys}`, bankCode: 'NCB' });
  };
  // 20% phí: pickup trong 24h và đã quá giờ miễn phí.
  const late = (b) => Booking.updateOne({ _id: b._id }, { $set: {
    pickupDate: new Date(Date.now() + 2 * HOUR), returnDate: new Date(Date.now() + 26 * HOUR), paidAt: new Date(Date.now() - 2 * HOUR)
  } });
  const paidBooking = async (rental = 2000000, options, extra) => {
    const b = await makeBooking(extra);
    await payOnline(b, rental, options);
    return b;
  };

  await t.test('mock payment: full refund completes at once, preview and execution agree', async () => {
    const b = await paidBooking();
    const expected = await preview(b);
    assert.equal(expected.refundAmount, 2000000);
    const res = await refund(b, body(expected.refundAmount));
    assert.equal(res.status, 201);
    const rows = await refundRows(b);
    assert.deepEqual(money(rows), [[2000000, 'vnpay', 'completed']]);
    const source = await BookingPaymentRecord.findOne({ booking: b._id, type: 'payment' }).lean();
    assert.equal(String(rows[0].parentRecord), String(source._id));
    const after = await reload(b);
    assert.deepEqual([after.status, after.paymentStatus, after.cancellation.cause], ['cancelled', 'refunded', 'customer']);
  });

  await t.test('hold + cash balance: newest first, partial refund, deposit untouched, pending until confirmed', async () => {
    const b = await paidBooking(500000, { mock: false });
    await collectBalanceAtPickup({
      bookingId: String(b._id), actorId: admin._id, method: 'cash', idempotencyKey: `collect-${b._id}`, expectedAmount: 4500000
    });
    await late(b);
    const expected = await preview(b);
    assert.deepEqual([expected.refundAmount, expected.cancellationFee, expected.depositHeld], [1600000, 400000, 3000000]);
    assert.equal((await refund(b, body(1600000))).status, 201);
    const rows = await refundRows(b);
    assert.deepEqual(money(rows), [[1500000, 'cash', 'pending'], [100000, 'vnpay', 'pending']]);
    assert.equal((await reload(b)).paymentStatus, 'paid');
    assert.equal(await BookingPaymentRecord.countDocuments({ booking: b._id, component: 'deposit', type: { $ne: 'payment' } }), 0);

    // Đang chờ: số tiền được giữ chỗ.
    assert.equal((await refund(b, body(1600000))).body.code, 'nothing_to_refund');
    assert.equal((await resolve(b, rows[0], 'completed')).status, 200);
    assert.equal((await reload(b)).paymentStatus, 'paid');
    assert.equal((await resolve(b, rows[0], 'completed')).body.alreadyResolved, true);
    assert.equal((await resolve(b, rows[0], 'failed')).body.code, 'refund_already_resolved');
    assert.equal((await resolve(b, rows[1], 'completed')).status, 200);
    // Hoàn một phần (còn phí và thế chấp) không được ghi là đã hoàn tiền.
    assert.equal((await reload(b)).paymentStatus, 'paid');
  });

  await t.test('hold only: the fee is on the contract amount, capped at what was collected', async () => {
    const b = await paidBooking(500000);
    await late(b);
    const expected = await preview(b);
    assert.deepEqual(
      [expected.rentalContractAmount, expected.policyFee, expected.cancellationFee, expected.refundAmount],
      [2000000, 400000, 400000, 100000]
    );
    assert.equal((await refund(b, body(100000))).status, 201);
    const after = await reload(b);
    assert.deepEqual([after.cancellation.rentalContractAmount, after.cancellation.policyFee], [2000000, 400000]);
    assert.deepEqual(money(await refundRows(b)), [[100000, 'vnpay', 'completed']]);
  });

  await t.test('no-show waits one hour after pickup; customers keep only their D2-0 cancel right', async () => {
    const waiting = await paidBooking();
    await Booking.updateOne({ _id: waiting._id }, { $set: { pickupDate: new Date(Date.now() - HOUR + 60000) } });
    assert.equal((await refund(waiting, body(0, { cause: 'no_show' }))).body.code, 'no_show_too_early');

    const unpaid = await makeBooking();
    assert.equal((await request('PATCH', `/${unpaid._id}/cancel`, {}, owner.auth)).status, 200);
    const paid = await paidBooking();
    assert.equal((await request('PATCH', `/${paid._id}/cancel`, {}, owner.auth)).body.code, 'paid_booking');
    assert.equal((await reload(paid)).status, 'confirmed');
  });

  await t.test('failed or cancelled refunds release the money and are retried on the agreed terms', async () => {
    for (const outcome of ['failed', 'cancelled']) {
      const b = await paidBooking(2000000, { mock: false });
      await late(b);
      assert.equal((await refund(b, body(1600000))).status, 201);
      assert.equal((await resolve(b, (await refundRows(b))[0], outcome)).status, 200);
      // Đổi chính sách và thời gian không đổi số tiền đã chốt.
      await Booking.updateOne({ _id: b._id }, { $set: { pickupDate: new Date(Date.now() - HOUR) } });
      assert.equal((await preview(b)).refundAmount, 1600000);
      assert.equal((await refund(b, body(1600000, { cause: 'system' }))).body.code, 'cause_mismatch');
      assert.equal((await refund(b, body(1600000))).status, 201);
      assert.deepEqual((await refundRows(b)).map((row) => row.status).sort(), [outcome, 'pending'].sort());
    }
  });

  await t.test('a repeated request refunds once; the same key with other values is refused', async () => {
    const b = await paidBooking();
    const payload = body(2000000);
    assert.equal((await refund(b, payload)).status, 201);
    const again = await refund(b, payload);
    assert.deepEqual([again.status, again.body.alreadyExecuted, again.body.refunds.length], [200, true, 1]);
    assert.equal((await refund(b, { ...payload, expectedRefundAmount: 1 })).body.code, 'idempotency_conflict');
    assert.equal((await refundRows(b)).length, 1);
  });

  await t.test('concurrent refunds, with the same or different keys, create one refund', async () => {
    for (let i = 0; i < 5; i += 1) {
      const b = await paidBooking(2000000, { mock: false });
      const same = body(2000000);
      const results = await Promise.all([refund(b, same), refund(b, same), refund(b, body(2000000)), refund(b, body(2000000))]);
      assert.equal(results.filter((res) => res.status === 201).length, 1);
      assert.ok(results.every((res) => [200, 201, 409].includes(res.status)), JSON.stringify(results.map((r) => r.body.code)));
      assert.deepEqual(money(await refundRows(b)), [[2000000, 'vnpay', 'pending']]);
    }
  });

  await t.test('racing a handover ends in exactly one of the two', async () => {
    for (let i = 0; i < 5; i += 1) {
      const b = await paidBooking(2000000, undefined, { depositAmount: 0 });
      const [handed, refunded] = await Promise.all([
        request('PATCH', `/${b._id}/status`, { status: 'ongoing', confirmHandover: true }),
        refund(b, body(2000000))
      ]);
      const after = await reload(b);
      assert.equal([handed.status === 200, refunded.status === 201].filter(Boolean).length, 1);
      assert.equal(after.status, handed.status === 200 ? 'ongoing' : 'cancelled');
      assert.equal((await refundRows(b)).length, handed.status === 200 ? 0 : 1);
    }
  });

  await t.test('no-show keeps the whole rental; lessor fault after pickup returns it', async () => {
    const past = { pickupDate: new Date(Date.now() - HOUR), returnDate: new Date(Date.now() + 23 * HOUR) };
    const noShow = await paidBooking();
    await Booking.updateOne({ _id: noShow._id }, { $set: past });
    assert.equal((await refund(noShow, body(2000000))).body.code, 'pickup_time_passed');
    const payload = body(0, { cause: 'no_show', reason: 'khách không đến' });
    assert.equal((await refund(noShow, payload)).status, 201);
    assert.equal((await refund(noShow, payload)).body.alreadyExecuted, true);
    const kept = await reload(noShow);
    assert.deepEqual([kept.status, kept.paymentStatus, kept.cancellation.cancellationFee], ['cancelled', 'paid', 2000000]);
    assert.equal((await refundRows(noShow)).length, 0);

    const fault = await paidBooking();
    await Booking.updateOne({ _id: fault._id }, { $set: past });
    assert.equal((await refund(fault, body(2000000, { cause: 'owner', reason: 'chủ xe không giao xe' }))).status, 201);
  });

  await t.test('the policy in force at payment keeps applying after the Admin changes it', async () => {
    const old = await paidBooking();
    await late(old);
    const change = { tiers: [{ minHoursBefore: 0, feePercent: 50 }] };
    assert.equal((await request('PUT', '/admin/refund-policy', change)).status, 200);
    const fresh = await paidBooking();
    await late(fresh);
    assert.equal((await preview(old)).refundAmount, 1600000);
    assert.equal((await preview(fresh)).refundAmount, 1000000);
    await RefundPolicy.deleteMany({});
  });

  await t.test('only an admin executes or confirms; bad or stale requests write nothing', async () => {
    const b = await paidBooking();
    for (const headers of [{}, owner.auth]) {
      const expected = headers.Authorization ? 403 : 401;
      assert.equal((await refund(b, body(2000000), headers)).status, expected);
      assert.equal((await resolve(b, { _id: b._id }, 'completed', headers)).status, expected);
    }
    for (const [extra, code] of [
      [{ expectedRefundAmount: 1600000 }, 'amount_changed'], [{ reason: ' ' }, 'reason_required'],
      [{ idempotencyKey: 'x' }, 'invalid_idempotency_key'], [{ expectedRefundAmount: -1 }, 'invalid_expected_amount'],
      [{ cause: 'other' }, 'invalid_cause']
    ]) {
      assert.equal((await refund(b, body(2000000, extra))).body.code, code);
    }
    await Booking.updateOne({ _id: b._id }, { $set: { needsReview: true } });
    assert.equal((await refund(b, body(2000000))).body.code, 'needs_review');
    assert.equal((await reload(b)).status, 'confirmed');
    assert.equal((await refundRows(b)).length, 0);
    assert.equal((await resolve(b, { _id: b._id }, 'completed')).body.code, 'refund_not_found');
    assert.equal((await resolve(b, { _id: b._id }, 'pending')).body.code, 'invalid_refund_status');
  });
});
