import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import Booking from '../../../models/Booking.js';
import BookingPaymentRecord from '../../../models/BookingPaymentRecord.js';
import CouponReservation from '../../../models/CouponReservation.js';
import ProviderPaymentEvent from '../../../models/ProviderPaymentEvent.js';
import RefundPolicy from '../../../models/RefundPolicy.js';
import Vehicle from '../../../models/Vehicle.js';
import { processVnpayCallback, registerVnpayOrder } from '../../vnpayCallbackService.js';
import { getBookingFinancialSummary } from '../bookingLedger.js';
import { buildMockCallback } from '../../mockPayment.js';

process.env.JWT_SECRET ||= 'test-jwt-secret';
process.env.VNP_TMN_CODE ||= 'TESTCODE';
process.env.VNP_HASH_SECRET ||= 'test-secret';
const { default: bookingRoutes } = await import('../../../routes/bookingRoutes.js');

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const HOUR = 60 * 60 * 1000;

test('unapplied payments never reduce what is still owed (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const url = new URL(uri);
  if (!/test/i.test(url.pathname)) throw new Error('Replica Set test URI must target a dedicated test database.');
  url.pathname = `${url.pathname}_ledger_unapplied`;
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
    await User.collection.insertOne({ _id, name: 'Ledger Test', email: `${_id}@ledger.test`, phone: '0900000000', password: 'hashed-secret', role });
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
  const nextKey = () => `ledger-key-${++keys}`;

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
  // mock=false: giao dịch VNPay thật, lệnh hoàn ở trạng thái pending cho tới khi Admin xác nhận.
  const settle = (event, { mock = true } = {}) => {
    const callback = buildMockCallback({ event, result: 'success' });
    return processVnpayCallback(mock ? callback : { ...callback, transactionNo: `9${event.orderId}`, bankCode: 'NCB' });
  };
  const pay = async (b, rental, options) => settle(await register(b, rental, options), options);
  const reload = (b) => Booking.findById(b._id).lean();
  const summaryOf = async (b) => getBookingFinancialSummary(await reload(b));
  const listed = async (b) => (await request('GET', `/admin/all?search=${b._id}`)).body.bookings[0];
  const refundUnapplied = (b, amount) => request('POST', `/${b._id}/unapplied-refund`,
    { reason: 'hoàn khoản trả thừa', expectedRefundAmount: amount, idempotencyKey: nextKey() });
  const resolve = (b, row, status) => request('PATCH', `/${b._id}/refunds/${row._id}`, {
    status, ...(status === 'completed' ? { note: 'Đã chuyển khoản REF-TEST' } : {})
  });
  // Giả lập thao tác đóng đối soát của D3 (chưa có): chỉ để kiểm tra các số liệu phía sau cờ needsReview.
  const clearFlag = (b) => Booking.updateOne({ _id: b._id }, { $set: { needsReview: false } });

  // Đơn thuê 2.000.000đ, đã trả giữ chỗ 500.000đ, rồi một lệnh thứ hai 500.000đ cũng được trả.
  const withDuplicate = async (options) => {
    const b = await makeBooking();
    const first = await register(b, 500000, options);
    const second = await register(b, 500000, options);
    await settle(first, options);
    assert.equal((await settle(second, options)).outcome, 'reconciliation_required');
    return b;
  };

  // Mọi nơi dùng "còn thiếu" phải cho cùng một con số.
  const assertOwed = async (b, rental, deposit) => {
    const summary = (await request('GET', `/${b._id}/payment-summary`)).body;
    assert.equal(summary.rental.outstanding, rental, 'payment summary: rental');
    assert.equal(summary.deposit.outstanding, deposit, 'payment summary: deposit');
    assert.deepEqual((await listed(b)).collectionDue, { rental, deposit }, 'booking list');
  };

  await t.test('duplicate payment, before any refund', async () => {
    const b = await withDuplicate();
    await assertOwed(b, 1500000, 3000000);
    // Tiền thực nhận vẫn hiện đủ trong sổ.
    assert.equal((await summaryOf(b)).rental.collected, 1000000);
  });

  await t.test('duplicate payment, after refund: gate, balance due and collection use the full amount', async () => {
    const b = await withDuplicate();
    assert.equal((await refundUnapplied(b, 500000)).status, 201);
    await clearFlag(b);
    await assertOwed(b, 1500000, 3000000);

    const gate = await request('PATCH', `/${b._id}/status`, { status: 'ongoing', confirmHandover: true });
    assert.equal(gate.body.code, 'payment_outstanding');
    assert.deepEqual(gate.body.outstanding, { rental: 1500000, deposit: 3000000 });
    const due = await request('GET', `/${b._id}/balance-due`, undefined, owner.auth);
    assert.equal(due.body.amount, 4500000);

    const stale = await request('POST', `/${b._id}/collect-payment`,
      { method: 'cash', expectedAmount: 4000000, idempotencyKey: nextKey() });
    assert.equal(stale.body.code, 'amount_changed');
    const collected = await request('POST', `/${b._id}/collect-payment`,
      { method: 'cash', expectedAmount: 4500000, idempotencyKey: nextKey() });
    assert.equal(collected.status, 201);
    assert.equal(collected.body.summary.rental.outstanding, 0);
    assert.equal(collected.body.summary.deposit.outstanding, 0);
  });

  await t.test('pending unapplied refund, then failed, then refunded again', async () => {
    const b = await withDuplicate({ mock: false });
    const first = await refundUnapplied(b, 500000);
    assert.equal(first.body.refunds[0].status, 'pending');
    await assertOwed(b, 1500000, 3000000);
    assert.equal((await resolve(b, first.body.refunds[0], 'failed')).status, 200);
    await assertOwed(b, 1500000, 3000000);
    const retry = await refundUnapplied(b, 500000);
    assert.equal((await resolve(b, retry.body.refunds[0], 'completed')).status, 200);
    await assertOwed(b, 1500000, 3000000);
    assert.equal((await reload(b)).paymentStatus, 'paid');
  });

  await t.test('two extra payments with only one refunded (partial refund)', async () => {
    const b = await makeBooking();
    const events = [await register(b, 500000), await register(b, 500000, { mock: false }), await register(b, 500000, { mock: false })];
    await settle(events[0]);
    await settle(events[1], { mock: false });
    await settle(events[2], { mock: false });
    const refunds = (await refundUnapplied(b, 1000000)).body.refunds;
    await resolve(b, refunds[0], 'completed');
    await assertOwed(b, 1500000, 3000000);
  });

  await t.test('an unapplied deposit does not count as the deposit of the booking', async () => {
    const b = await makeBooking();
    const first = await register(b, 500000);
    const second = await register(b, 500000, { deposit: 3000000 });
    await settle(first);
    await settle(second);
    await assertOwed(b, 1500000, 3000000);
  });

  await t.test('a later balance payment is judged against applied money only', async () => {
    const b = await withDuplicate();
    await clearFlag(b);
    const result = await pay(b, 1500000, { deposit: 3000000, purpose: 'balance' });
    assert.equal(result.outcome, 'settled');
    const booking = await reload(b);
    assert.equal(booking.remainingAmount, 0);
    assert.equal(booking.paymentType, 'full');
  });

  await t.test('policy refund with a fee does not turn a cancelled booking into new debt', async () => {
    // Nhận xe sau 12 giờ và đã trả tiền từ 3 ngày trước: khách hủy lúc này bị trừ phí, chỉ được hoàn một phần.
    const pickup = Date.now() + 12 * HOUR;
    const b = await makeBooking({ pickupDate: new Date(pickup), returnDate: new Date(pickup + 24 * HOUR) });
    await pay(b, 2000000);
    await Booking.updateOne({ _id: b._id }, { $set: { paidAt: new Date(Date.now() - 72 * HOUR) } });
    const { preview } = (await request('GET', `/${b._id}/refund-preview?cause=customer`)).body;
    assert.equal(preview.refundAmount, 1600000);
    const cancel = await request('POST', `/${b._id}/refund`, {
      cause: 'customer', reason: 'khách xin hủy chuyến', expectedRefundAmount: 1600000, idempotencyKey: nextKey()
    });
    assert.equal(cancel.status, 201);
    const summary = await summaryOf(b);
    assert.equal(summary.rental.refunded, 1600000);
    assert.equal(summary.rental.outstanding, 0);
  });

  // Đơn thanh toán trước khi có sổ: khoản gốc không có dòng thu nào trong sổ.
  const legacyPaid = async (options) => {
    const b = await makeBooking({
      status: 'confirmed', paymentStatus: 'paid', paidAt: new Date(), paidAmount: 500000, vnpayTransactionNo: 'OLD-1'
    });
    assert.equal((await pay(b, 500000, options)).outcome, 'reconciliation_required');
    return b;
  };

  await t.test('legacy paid booking stays paid after its extra payment is refunded', async () => {
    const b = await legacyPaid();
    const res = await refundUnapplied(b, 500000);
    assert.equal(res.body.booking.paymentStatus, 'paid');
    assert.equal((await reload(b)).paymentStatus, 'paid');
    const view = (await request('GET', `/${b._id}`, undefined, owner.auth)).body.booking;
    assert.equal(view.paymentStatus, 'paid');
    assert.equal(view.refundSummary.status, 'partial');
  });

  await t.test('legacy paid booking stays paid when a pending refund is confirmed', async () => {
    const b = await legacyPaid({ mock: false });
    const res = await refundUnapplied(b, 500000);
    await resolve(b, res.body.refunds[0], 'completed');
    assert.equal((await reload(b)).paymentStatus, 'paid');
  });

  await t.test('a booking whose only payment was never applied is still marked refunded', async () => {
    const b = await makeBooking({ status: 'cancelled' });
    await pay(b, 500000);
    await refundUnapplied(b, 500000);
    assert.equal((await reload(b)).paymentStatus, 'refunded');
    const view = (await request('GET', `/${b._id}`, undefined, owner.auth)).body.booking;
    assert.equal(view.refundSummary.status, 'full');
  });
});
