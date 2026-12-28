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
import { formatVnpayDate } from '../../services/payment/vnpayTime.js';

process.env.JWT_SECRET ||= 'test-jwt-secret';
process.env.VNP_TMN_CODE ||= 'TESTCODE';
process.env.VNP_HASH_SECRET ||= 'test-secret';
const { default: bookingRoutes } = await import('../../routes/bookingRoutes.js');
// Router khách vãng lai kéo theo timer dọn mã tra cứu; unref để tiến trình test kết thúc được.
const realSetInterval = global.setInterval;
global.setInterval = (...args) => realSetInterval(...args).unref();
const { default: guestRoutes } = await import('../../routes/guestBookingRoutes.js');
global.setInterval = realSetInterval;

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const HOUR = 60 * 60 * 1000;

test('refund data and safety fixes (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const url = new URL(uri);
  if (!/test/i.test(url.pathname)) throw new Error('Replica Set test URI must target a dedicated test database.');
  url.pathname = `${url.pathname}_refund_safety`;
  await mongoose.connect(url.toString());
  await mongoose.connection.dropDatabase();
  await Promise.all([
    Booking.init(), BookingPaymentRecord.init(), CouponReservation.init(), ProviderPaymentEvent.init(), Vehicle.init(), RefundPolicy.init()
  ]);
  const app = express();
  app.use(express.json());
  app.use('/api/bookings', bookingRoutes);
  app.use('/api/guest', guestRoutes);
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
    await User.collection.insertOne({ _id, name: 'Safety Test', email: `${_id}@safety.test`, phone: '0900000000', password: 'hashed-secret', role });
    return { _id, auth: { Authorization: `Bearer ${jwt.sign({ id: String(_id) }, process.env.JWT_SECRET)}` } };
  };
  const owner = await makeUser();
  const admin = await makeUser('admin');

  const call = async (method, path, body, headers = admin.auth) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
  };
  const request = (method, path, body, headers) => call(method, `/bookings${path}`, body, headers);
  let keys = 0;
  const nextKey = () => `safety-key-${++keys}`;
  const listRefunds = (status = 'all', headers = admin.auth) => request('GET', `/admin/refunds?status=${status}`, undefined, headers);
  const refundBody = (expectedRefundAmount, extra = {}) => ({
    cause: 'customer', reason: 'ghi chú nội bộ của admin', expectedRefundAmount, idempotencyKey: nextKey(), ...extra
  });
  const unapplied = (b, amount, key = nextKey(), headers) => request('POST', `/${b._id}/unapplied-refund`,
    { reason: 'tiền đến muộn', expectedRefundAmount: amount, idempotencyKey: key }, headers);
  const resolve = (b, row, status) => request('PATCH', `/${b._id}/refunds/${row._id}`, {
    status, ...(status === 'completed' ? { note: 'Đã chuyển khoản REF-TEST' } : {})
  });
  const reload = (b) => Booking.findById(b._id).lean();
  const rows = (b, type = 'refund') => BookingPaymentRecord.find({ booking: b._id, type }).sort({ createdAt: 1 }).lean();

  const start = Date.now() + 300 * 24 * HOUR;
  const makeBooking = (extra = {}) => Booking.create({
    vehicle: new mongoose.Types.ObjectId(), user: owner._id,
    pickupDate: new Date(start), returnDate: new Date(start + 24 * HOUR),
    originalAmount: 2000000, finalAmount: 2000000, depositAmount: 3000000, ...extra
  });
  const register = async (b, rental, { deposit = 0, purpose } = {}) => registerVnpayOrder({
    booking: await Booking.findById(b._id), orderId: `${b._id}_${nextKey()}`, amount: rental + deposit,
    allocation: { rental, deposit }, purpose
  });
  // mock=false: giao dịch VNPay thật (chờ Admin xác nhận khi hoàn).
  const settle = (event, { mock = false, result = 'success', now = new Date() } = {}) => {
    const callback = buildMockCallback({ event, result, now });
    return processVnpayCallback(mock || result !== 'success'
      ? callback : { ...callback, transactionNo: `9${event.orderId}`, bankCode: 'NCB' });
  };
  const pay = async (b, rental, options) => settle(await register(b, rental, options), options);

  await t.test('admin refund queue is role-protected, filterable and paginated', async () => {
    const b = await makeBooking();
    await pay(b, 2000000, { mock: true });
    await request('POST', `/${b._id}/refund`, refundBody(2000000));
    const all = await listRefunds();
    assert.equal(all.status, 200);
    assert.ok(all.body.refunds.some((row) => String(row.booking?._id) === String(b._id)));
    assert.equal((await listRefunds('pending')).body.total, 0);
    assert.equal((await request('GET', '/admin/refunds?status=unknown')).status, 400);
    assert.equal((await listRefunds('all', owner.auth)).status, 403);
  });

  await t.test('VNPay payDate is read as GMT+7 and refunds go newest first', async () => {
    const b = await makeBooking();
    const event = await register(b, 500000);
    await processVnpayCallback({ ...buildMockCallback({ event, result: 'success' }), bankCode: 'NCB', payDate: '20261201070000' });
    const stored = await ProviderPaymentEvent.findById(event._id).lean();
    assert.equal(stored.providerPaidAt.toISOString(), '2026-12-01T00:00:00.000Z');
    assert.equal((await rows(b, 'payment'))[0].occurredAt.toISOString(), '2026-12-01T00:00:00.000Z');

    const c = await makeBooking();
    await pay(c, 500000);
    await collectBalanceAtPickup({
      bookingId: String(c._id), actorId: admin._id, method: 'cash', idempotencyKey: `collect-${c._id}`, expectedAmount: 4500000
    });
    // Dữ liệu lưu trước khi sửa: giờ VNPay lệch +7 nhưng vẫn phải đứng sau khoản tiền mặt thu sau đó.
    await BookingPaymentRecord.updateOne({ booking: c._id, method: 'vnpay' }, { $set: { occurredAt: new Date(Date.now() + 7 * HOUR) } });
    const { body } = await request('GET', `/${c._id}/refund-preview`);
    assert.deepEqual(body.preview.allocations.map((item) => item.method), ['cash', 'vnpay']);
    const now = new Date();
    assert.ok(Math.abs((await ProviderPaymentEvent.findOne({ booking: c._id }).lean()).providerPaidAt - now) < HOUR);
    assert.equal(formatVnpayDate(new Date('2026-12-01T00:00:00Z')), '20261201070000');
  });

  await t.test('the policy is saved by the first settled payment only', async () => {
    const b = await makeBooking();
    await pay(b, 500000, { result: 'failed' });
    assert.equal((await reload(b)).refundPolicySnapshot, undefined);
    await pay(b, 500000);
    const first = (await reload(b)).refundPolicySnapshot;
    assert.equal(first.noShowAfterHours, 1);
    await request('PUT', '/admin/refund-policy', { tiers: [{ minHoursBefore: 0, feePercent: 50 }] });
    await pay(b, 1500000, { deposit: 3000000, purpose: 'balance' });
    assert.deepEqual((await reload(b)).refundPolicySnapshot, first);

    const cash = await makeBooking();
    await pay(cash, 500000);
    const before = (await reload(cash)).refundPolicySnapshot;
    await request('PUT', '/admin/refund-policy', { tiers: [{ minHoursBefore: 0, feePercent: 70 }] });
    await collectBalanceAtPickup({
      bookingId: String(cash._id), actorId: admin._id, method: 'transfer', idempotencyKey: `collect-${cash._id}`, expectedAmount: 4500000
    });
    assert.deepEqual((await reload(cash)).refundPolicySnapshot, before);
    await RefundPolicy.deleteMany({});
  });

  // Đơn hủy và hoàn chờ xử lý, rồi khách mới trả xong lệnh "phần còn lại" đã tạo từ trước.
  const lateAfterCancel = async (lateOptions) => {
    const b = await makeBooking();
    await pay(b, 500000);
    const late = await register(b, 1500000, { deposit: 3000000, purpose: 'balance' });
    assert.equal((await request('POST', `/${b._id}/refund`, refundBody(500000))).status, 201);
    assert.equal((await settle(late, lateOptions)).outcome, 'reconciliation_required');
    return b;
  };

  await t.test('late money after cancellation is refunded apart from the agreed refund', async () => {
    const b = await lateAfterCancel();
    assert.equal((await reload(b)).needsReview, true);
    const { body } = await request('GET', `/${b._id}/unapplied-refund`);
    assert.deepEqual([body.preview.refundAmount, body.preview.depositUnapplied], [1500000, 3000000]);

    assert.equal((await unapplied(b, 500000)).body.code, 'amount_changed');
    assert.equal((await unapplied(b, 1500000, nextKey(), owner.auth)).status, 403);
    const key = nextKey();
    assert.equal((await unapplied(b, 1500000, key)).status, 201);
    const again = await unapplied(b, 1500000, key);
    assert.deepEqual([again.status, again.body.alreadyExecuted], [200, true]);
    assert.equal((await unapplied(b, 100, key)).body.code, 'idempotency_conflict');
    assert.equal((await unapplied(b, 1500000)).body.code, 'nothing_to_refund');

    const [agreed, late] = await rows(b);
    assert.deepEqual([agreed.amount, late.amount, late.status], [500000, 1500000, 'pending']);
    assert.notEqual(String(agreed.parentRecord), String(late.parentRecord));
    assert.equal((await request('PATCH', `/${b._id}/refunds/${late._id}`, { status: 'completed' })).body.code, 'resolution_note_required');
    assert.equal(await BookingPaymentRecord.countDocuments({ booking: b._id, component: 'deposit', type: { $ne: 'payment' } }), 0);

    // Lệnh hoàn theo chính sách bị lỗi vẫn tạo lại được, đúng số đã chốt, dù đơn đang needsReview.
    assert.equal((await resolve(b, agreed, 'failed')).status, 200);
    assert.equal((await request('POST', `/${b._id}/refund`, refundBody(500000))).status, 201);
    for (const row of (await rows(b)).filter((item) => item.status === 'pending')) {
      assert.equal((await resolve(b, row, 'completed')).status, 200);
    }
    const after = await reload(b);
    // Thế chấp đến muộn còn giữ nên đơn chưa được coi là đã hoàn hết.
    assert.deepEqual([after.status, after.paymentStatus, after.needsReview], ['cancelled', 'paid', true]);
  });

  await t.test('a duplicate payment on a live booking is refunded; the booking stays under review', async () => {
    const b = await makeBooking({ depositAmount: 0 });
    const [first, second] = [await register(b, 500000), await register(b, 500000)];
    await settle(first, { mock: true });
    await settle(second, { mock: true });
    assert.equal((await unapplied(b, 500000)).status, 201);
    assert.equal((await rows(b))[0].status, 'completed');
    const after = await reload(b);
    assert.deepEqual([after.status, after.paymentStatus, after.needsReview], ['confirmed', 'paid', true]);
    assert.equal((await request('POST', `/${b._id}/refund`, refundBody(500000))).body.code, 'needs_review');
  });

  await t.test('a double booking is refunded in full; unflagged and in-flight bookings are refused', async () => {
    const slot = { vehicle: new mongoose.Types.ObjectId() };
    const [winner, loser] = [await makeBooking(slot), await makeBooking(slot)];
    await pay(winner, 2000000, { mock: true });
    await pay(loser, 2000000, { mock: true });
    assert.equal((await reload(loser)).reviewReason, 'vehicle_not_available');
    assert.equal((await unapplied(winner, 2000000)).body.code, 'no_unapplied_payment');

    const inFlight = await register(loser, 500000);
    await ProviderPaymentEvent.updateOne({ _id: inFlight._id }, { $set: { status: 'received' } });
    assert.equal((await unapplied(loser, 2000000)).body.code, 'payment_processing');
    await ProviderPaymentEvent.deleteOne({ _id: inFlight._id });
    assert.equal((await unapplied(loser, 2000000)).status, 201);
    assert.equal((await reload(loser)).paymentStatus, 'refunded');
  });

  await t.test('concurrent late-money refunds create one refund', async () => {
    for (let i = 0; i < 5; i += 1) {
      const b = await lateAfterCancel();
      const key = nextKey();
      const results = await Promise.all([
        unapplied(b, 1500000, key), unapplied(b, 1500000, key), unapplied(b, 1500000), unapplied(b, 1500000)
      ]);
      assert.equal(results.filter((res) => res.status === 201).length, 1);
      assert.ok(results.every((res) => [200, 201, 409].includes(res.status)), JSON.stringify(results.map((r) => r.body)));
      assert.equal((await rows(b)).filter((row) => row.amount === 1500000).length, 1);
    }
  });

  await t.test('customers see "refunded" only when everything collected came back', async () => {
    const b = await makeBooking({ paidAt: undefined });
    await pay(b, 2000000, { mock: true });
    await Booking.updateOne({ _id: b._id }, { $set: {
      pickupDate: new Date(Date.now() + 2 * HOUR), paidAt: new Date(Date.now() - 2 * HOUR)
    } });
    assert.equal((await request('POST', `/${b._id}/refund`, refundBody(1600000))).status, 201);
    assert.equal((await reload(b)).paymentStatus, 'paid');
    const seen = (await request('GET', `/${b._id}`, undefined, owner.auth)).body.booking;
    assert.equal(seen.paymentStatus, 'paid');
    assert.deepEqual(seen.refundSummary, { status: 'partial', refundedAmount: 1600000, pendingAmount: 0 });

    // Đơn hoàn một phần đã bị đánh dấu "refunded" trước bản sửa: khách vẫn không thấy, Admin thấy dữ liệu gốc.
    await Booking.updateOne({ _id: b._id }, { $set: { paymentStatus: 'refunded' } });
    assert.equal((await request('GET', `/${b._id}`, undefined, owner.auth)).body.booking.paymentStatus, 'paid');
    assert.equal((await request('GET', `/${b._id}`)).body.booking.paymentStatus, 'refunded');

    const full = await makeBooking();
    await pay(full, 2000000, { mock: true });
    await request('POST', `/${full._id}/refund`, refundBody(2000000));
    const done = (await request('GET', `/${full._id}`, undefined, owner.auth)).body.booking;
    assert.deepEqual([done.paymentStatus, done.refundSummary.status], ['refunded', 'full']);
  });

  await t.test('no customer response carries admin notes or account secrets; admin responses are unchanged', async () => {
    const email = 'guest-safety@safety.test';
    const internal = {
      needsReview: false, reviewReason: 'booking_not_payable',
      statusCorrections: [{ from: 'ongoing', to: 'confirmed', reason: 'ghi chú nội bộ của admin', by: admin._id, at: new Date() }],
      handedOverBy: admin._id, returnedBy: admin._id
    };
    const b = await makeBooking({ ...internal, customerInfo: { name: 'K', email, phone: '0900000000' } });
    await pay(b, 2000000, { mock: true });
    await request('POST', `/${b._id}/refund`, refundBody(2000000));
    const unpaid = await makeBooking({ ...internal });

    const responses = [
      (await request('GET', `/${b._id}`, undefined, owner.auth)).body.booking,
      (await request('GET', '/my-bookings', undefined, owner.auth)).body.find((item) => item._id === String(b._id)),
      (await call('GET', `/guest/${b._id}?email=${encodeURIComponent(email)}`, undefined, {})).body.booking,
      (await request('PATCH', `/${unpaid._id}/cancel`, {}, owner.auth)).body.booking
    ];
    for (const view of responses) {
      const text = JSON.stringify(view);
      for (const secret of ['ghi chú nội bộ', 'hashed-secret', 'statusCorrections', 'handedOverBy', 'returnedBy', 'reviewReason', 'requests', String(admin._id)]) {
        assert.equal(text.includes(secret), false, secret);
      }
      assert.ok(view._id && view.status);
    }
    assert.equal(responses[0].cancellation.cause, 'customer');
    assert.equal(responses[0].user.email.endsWith('@safety.test'), true);

    const seenByAdmin = (await request('GET', `/${b._id}`)).body.booking;
    assert.equal(seenByAdmin.cancellation.reason, 'ghi chú nội bộ của admin');
    assert.equal(seenByAdmin.statusCorrections.length, 1);
    assert.ok((await request('GET', '/admin/all?limit=1000')).body.bookings.some((item) => item.cancellation?.requests?.length));
  });
});
