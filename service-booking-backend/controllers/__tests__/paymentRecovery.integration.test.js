import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import Booking from '../../models/Booking.js';
import BookingPaymentRecord from '../../models/BookingPaymentRecord.js';
import CouponReservation from '../../models/CouponReservation.js';
import Discount from '../../models/Discount.js';
import ProviderPaymentEvent from '../../models/ProviderPaymentEvent.js';
import RefundPolicy from '../../models/RefundPolicy.js';
import Vehicle from '../../models/Vehicle.js';
import { processVnpayCallback, registerVnpayOrder } from '../../services/vnpayCallbackService.js';

process.env.JWT_SECRET ||= 'test-jwt-secret';
const { default: bookingRoutes } = await import('../../routes/bookingRoutes.js');

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const DAY = 24 * 60 * 60 * 1000;

test('recovering a confirmed VNPay callback that never settled (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const url = new URL(uri);
  if (!/test/i.test(url.pathname)) throw new Error('Replica Set test URI must target a dedicated test database.');
  url.pathname = `${url.pathname}_recovery`;
  await mongoose.connect(url.toString());
  await mongoose.connection.dropDatabase();
  const models = [Booking, BookingPaymentRecord, CouponReservation, Discount, ProviderPaymentEvent, RefundPolicy, Vehicle];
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
    await User.collection.insertOne({ _id, name: role, email: `${_id}@recover.test`, phone: '0900000000', password: 'x', role });
    return { _id, auth: { Authorization: `Bearer ${jwt.sign({ id: String(_id) }, process.env.JWT_SECRET)}` } };
  };
  const owner = await makeUser('user');
  const admin = await makeUser('admin');

  const call = async (method, path, body, headers = admin.auth) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/bookings${path}`, {
      method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
  };
  const recover = (event, extra = {}, headers) => call(
    'POST', `/${extra.bookingId || event.booking}/payment-events/${event._id}/recover`,
    { reason: extra.reason ?? 'đã đối chiếu trên cổng' }, headers
  );

  let n = 0;
  const PAID_AT = new Date('2026-12-01T00:00:00Z');
  const makeBooking = (extra = {}) => Booking.create({
    vehicle: new mongoose.Types.ObjectId(), user: owner._id,
    pickupDate: new Date(Date.now() + 100 * DAY), returnDate: new Date(Date.now() + 101 * DAY),
    originalAmount: 2000000, finalAmount: 2000000, depositAmount: 3000000, ...extra
  });
  const register = async (b, { rental = 500000, deposit = 0, purpose } = {}) => registerVnpayOrder({
    booking: await Booking.findById(b._id), orderId: `${b._id}_${++n}`, amount: rental + deposit,
    allocation: { rental, deposit }, purpose
  });
  const callbackOf = (event) => ({
    bookingId: String(event.booking), orderId: event.orderId, amount: event.amount, responseCode: '00',
    transactionNo: `TX-${event.orderId}`, bankCode: 'NCB', payDate: '20261201070000'
  });
  // Đúng dữ liệu callback ghi trước transaction, rồi tiến trình dừng.
  const strand = async (event) => {
    await ProviderPaymentEvent.updateOne({ _id: event._id }, { $set: {
      status: 'received', responseCode: '00', transactionNo: `TX-${event.orderId}`, bankCode: 'NCB', providerPaidAt: PAID_AT
    } });
    return ProviderPaymentEvent.findById(event._id).lean();
  };
  const stuck = async (extra, order) => {
    const b = await makeBooking(extra);
    return { b, event: await strand(await register(b, order)) };
  };
  const reload = (b) => Booking.findById(b._id).lean();
  const eventOf = (event) => ProviderPaymentEvent.findById(event._id).lean();
  const rows = (b) => BookingPaymentRecord.find({ booking: b._id }).lean();
  const evidence = (e) => [e.responseCode, e.transactionNo, e.bankCode, e.providerPaidAt?.toISOString(), e.amount, e.allocation];
  const couponFor = () => Discount.create({
    code: `REC${++n}`, discountType: 'percent', discountValue: 10, quantity: 4,
    validFrom: new Date(Date.now() - DAY), validTo: new Date(Date.now() + 10 * DAY)
  });

  await t.test('a settlement that failed is kept as evidence and recovered once, without paying again', async () => {
    const discount = await couponFor();
    const b = await makeBooking({ discountCode: discount.code });
    await CouponReservation.create({ booking: b._id, discount: discount._id, status: 'reserved' });
    const event = await register(b);
    // Dữ liệu đơn hỏng làm transaction chốt tiền thất bại.
    await Booking.collection.updateOne({ _id: b._id }, { $unset: { originalAmount: 1 } });
    await assert.rejects(processVnpayCallback(callbackOf(event)), /originalAmount/);

    const failed = await eventOf(event);
    assert.equal(failed.status, 'received');
    assert.deepEqual(failed.recoveryAttempts.map((a) => [a.source, a.outcome]), [['callback', 'failed']]);
    assert.match(failed.recoveryAttempts[0].detail, /originalAmount/);
    assert.equal((await reload(b)).status, 'pending');
    assert.equal((await rows(b)).length, 0);

    const again = await recover(event);
    assert.deepEqual([again.status, again.body.code], [500, 'settlement_failed']);
    assert.equal((await eventOf(event)).status, 'received');
    assert.equal((await rows(b)).length, 0);
    assert.equal((await CouponReservation.findOne({ booking: b._id }).lean()).status, 'reserved');

    await Booking.collection.updateOne({ _id: b._id }, { $set: { originalAmount: 2000000 } });
    const res = await recover(event);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual([res.body.outcome, res.body.alreadyProcessed], ['settled', false]);

    const booking = await reload(b);
    assert.deepEqual([booking.status, booking.paymentStatus, booking.paidAmount], ['confirmed', 'paid', 500000]);
    assert.equal(booking.vnpayTransactionNo, failed.transactionNo);
    assert.equal(booking.paidAt.toISOString(), failed.providerPaidAt.toISOString());
    assert.equal((await rows(b)).length, 1);
    assert.equal((await CouponReservation.findOne({ booking: b._id }).lean()).status, 'redeemed');
    assert.equal((await Discount.findById(discount._id).lean()).quantity, 4);
    const settled = await eventOf(event);
    assert.deepEqual(evidence(settled), evidence(failed));
    assert.deepEqual(settled.recoveryAttempts.map((a) => [a.source, a.outcome]), [['callback', 'failed'], ['admin', 'failed'], ['admin', 'settled']]);
    assert.equal(String(settled.recoveryAttempts[2].by), String(admin._id));
    assert.equal(settled.recoveryAttempts[2].reason, 'đã đối chiếu trên cổng');

    const repeat = await recover(event);
    assert.deepEqual([repeat.body.outcome, repeat.body.alreadyProcessed], ['settled', true]);
    assert.equal((await processVnpayCallback(callbackOf(event))).outcome, 'already_settled');
    assert.equal((await rows(b)).length, 1);
    assert.equal((await eventOf(event)).recoveryAttempts.length, 3);
  });

  await t.test('concurrent recoveries settle once', async () => {
    for (let round = 0; round < 5; round += 1) {
      const { b, event } = await stuck();
      const results = await Promise.all([recover(event), recover(event), recover(event)]);
      assert.deepEqual(results.map((r) => r.status), [200, 200, 200], JSON.stringify(results.map((r) => r.body)));
      assert.equal(results.filter((r) => !r.body.alreadyProcessed).length, 1);
      assert.equal((await rows(b)).length, 1);
      assert.equal((await eventOf(event)).recoveryAttempts.filter((a) => a.outcome === 'settled').length, 1);
    }
  });

  await t.test('recovery racing a redelivered callback settles once', async () => {
    for (let round = 0; round < 5; round += 1) {
      const { b, event } = await stuck();
      const [res, delivered] = await Promise.all([recover(event), processVnpayCallback(callbackOf(event))]);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(Number(!res.body.alreadyProcessed) + Number(delivered.settled), 1);
      assert.equal((await rows(b)).length, 1);
      assert.equal((await reload(b)).status, 'confirmed');
    }
  });

  const INELIGIBLE = {
    'a cancelled booking': ['booking_not_payable', ({ b }) => Booking.updateOne({ _id: b._id }, { $set: { status: 'cancelled' } })],
    'a booking paid by another transaction': ['booking_paid_by_another_transaction', async ({ b }) => processVnpayCallback(callbackOf(await register(b)))],
    'a vehicle taken by another booking': ['vehicle_not_available', ({ b }) => makeBooking({ vehicle: b.vehicle, status: 'confirmed', paymentStatus: 'paid' })],
    'a released coupon': ['coupon_reservation_released', async ({ b }) => CouponReservation.create({ booking: b._id, discount: (await couponFor())._id, status: 'released' })],
    'a rental period that has ended': ['booking_not_payable', ({ b }) => Booking.updateOne({ _id: b._id }, { $set: { pickupDate: new Date(Date.now() - 2 * DAY), returnDate: new Date(Date.now() - DAY) } })]
  };
  for (const [name, [reason, arrange]] of Object.entries(INELIGIBLE)) {
    await t.test(`keeps the money for reconciliation: ${name}`, async () => {
      const data = await stuck();
      await arrange(data);
      const before = await reload(data.b);
      const res = await recover(data.event);
      assert.deepEqual([res.body.outcome, res.body.reconciliationReason], ['reconciliation_required', reason], JSON.stringify(res.body));
      const after = await reload(data.b);
      assert.deepEqual(
        [after.status, after.paymentStatus, after.paidAmount, after.needsReview],
        [before.status, before.paymentStatus, before.paidAmount, true]
      );
      const own = (await rows(data.b)).filter((row) => String(row.providerEvent) === String(data.event._id));
      assert.deepEqual(own.map((row) => row.amount), [500000]);
      assert.deepEqual(evidence(await eventOf(data.event)), evidence(data.event));
    });
  }

  const ENDED = () => ({ pickupDate: new Date(Date.now() - 2 * DAY), returnDate: new Date(Date.now() - DAY) });
  // Đơn đã trả giữ chỗ, có lệnh trả phần còn lại chưa chốt, rồi mới qua ngày trả xe.
  const endedOrder = async (purpose) => {
    const b = await makeBooking();
    if (purpose === 'balance') await processVnpayCallback(callbackOf(await register(b)));
    const event = await register(b, purpose === 'balance' ? { rental: 1500000, deposit: 3000000, purpose } : {});
    await Booking.updateOne({ _id: b._id }, { $set: ENDED() });
    return { b, event };
  };
  const assertHeldOnce = async (b, event, before) => {
    const after = await reload(b);
    assert.deepEqual(
      [after.status, after.paymentStatus, after.paidAmount, after.remainingAmount, after.vnpayTransactionNo],
      [before.status, before.paymentStatus, before.paidAmount, before.remainingAmount, before.vnpayTransactionNo]
    );
    assert.deepEqual([after.needsReview, after.reviewReason], [true, 'booking_not_payable']);
    const stored = await eventOf(event);
    assert.deepEqual([stored.status, stored.reconciliationReason], ['reconciliation_required', 'booking_not_payable']);
    assert.equal(stored.transactionNo, `TX-${event.orderId}`);
    const own = (await rows(b)).filter((row) => String(row.providerEvent) === String(event._id));
    assert.deepEqual(
      own.map((row) => `${row.type}:${row.component}:${row.amount}`).sort(),
      ['rental', 'deposit'].filter((component) => event.allocation[component] > 0)
        .map((component) => `payment:${component}:${event.allocation[component]}`).sort()
    );
    const { assessment } = (await call('GET', `/${b._id}/reconciliation`)).body;
    assert.equal(assessment.money.rental.unapplied.remaining, event.allocation.rental);
    assert.equal(assessment.money.deposit.unapplied.remaining, event.allocation.deposit);
  };

  for (const purpose of ['checkout', 'balance']) {
    await t.test(`${purpose} callback arriving after the return date is held, once`, async () => {
      const { b, event } = await endedOrder(purpose);
      const before = await reload(b);
      assert.equal((await processVnpayCallback(callbackOf(event))).outcome, 'reconciliation_required');
      assert.equal((await processVnpayCallback(callbackOf(event))).outcome, 'reconciliation_required');
      await assertHeldOnce(b, event, before);
    });

    await t.test(`${purpose} recovery after the return date is held, once`, async () => {
      const { b, event } = await endedOrder(purpose);
      const stranded = await strand(event);
      const before = await reload(b);
      const res = await recover(stranded);
      assert.deepEqual([res.body.outcome, res.body.reconciliationReason], ['reconciliation_required', 'booking_not_payable'], JSON.stringify(res.body));
      assert.equal((await recover(stranded)).body.alreadyProcessed, true);
      await assertHeldOnce(b, stranded, before);
      assert.deepEqual(evidence(await eventOf(event)), evidence(stranded));
    });

    await t.test(`${purpose}: concurrent callback and recovery after the return date record the money once`, async () => {
      for (let round = 0; round < 5; round += 1) {
        const { b, event } = await endedOrder(purpose);
        const stranded = await strand(event);
        const before = await reload(b);
        const [res, delivered] = await Promise.all([recover(stranded), processVnpayCallback(callbackOf(event))]);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(delivered.outcome, 'reconciliation_required');
        await assertHeldOnce(b, stranded, before);
        assert.deepEqual(evidence(await eventOf(event)), evidence(stranded));
      }
    });
  }

  await t.test('a redelivered callback does not rewrite the stored evidence', async () => {
    const { event } = await stuck();
    await processVnpayCallback({ ...callbackOf(event), bankCode: 'OTHER', payDate: undefined });
    assert.equal((await eventOf(event)).status, 'settled');
    assert.deepEqual(evidence(await eventOf(event)), evidence(event));
  });

  await t.test('a payment applied before the return date stays applied when redelivered later', async () => {
    const b = await makeBooking();
    const event = await register(b);
    await processVnpayCallback(callbackOf(event));
    await Booking.updateOne({ _id: b._id }, { $set: ENDED() });
    assert.equal((await processVnpayCallback(callbackOf(event))).outcome, 'already_settled');
    assert.deepEqual([(await reload(b)).status, (await reload(b)).needsReview, (await rows(b)).length], ['confirmed', false, 1]);
  });

  await t.test('after recovery into reconciliation the existing refund and closure flow still works', async () => {
    const { b, event } = await stuck({ pickupDate: new Date(Date.now() - 2 * DAY), returnDate: new Date(Date.now() - DAY) });
    await recover(event);
    const { preview } = (await call('GET', `/${b._id}/unapplied-refund`)).body;
    const refund = await call('POST', `/${b._id}/unapplied-refund`,
      { reason: 'hoàn tiền', expectedRefundAmount: preview.refundAmount, idempotencyKey: 'recovery-refund-1' });
    assert.equal(refund.status, 201);
    // Hoàn VNPay thật ở trạng thái chờ cho tới khi Admin xác nhận.
    const waiting = await BookingPaymentRecord.findOne({ booking: b._id, type: 'refund', status: 'pending' }).lean();
    const resolved = await call('PATCH', `/${b._id}/refunds/${waiting._id}`, { status: 'completed', note: 'đã chuyển lại' });
    assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
    const { snapshot } = (await call('GET', `/${b._id}/reconciliation`)).body;
    const closed = await call('POST', `/${b._id}/reconciliation/close`,
      { reason: 'đã hoàn đủ', snapshot, idempotencyKey: 'recovery-close-1', cancelPendingBooking: true });
    assert.equal(closed.status, 200, JSON.stringify(closed.body));
    assert.equal((await reload(b)).status, 'cancelled');
    assert.equal((await eventOf(event)).recoveryAttempts.length, 1);
  });

  await t.test('a stranded balance payment is added to the confirmed booking', async () => {
    const b = await makeBooking();
    await processVnpayCallback(callbackOf(await register(b)));
    const event = await strand(await register(b, { rental: 1500000, deposit: 3000000, purpose: 'balance' }));
    const res = await recover(event);
    assert.equal(res.body.outcome, 'settled', JSON.stringify(res.body));
    const after = await reload(b);
    assert.deepEqual([after.status, after.paidAmount, after.remainingAmount, after.paymentType], ['confirmed', 5000000, 0, 'full']);
    assert.equal((await rows(b)).length, 3);
  });

  await t.test('only confirmed, unsettled events can be recovered, by admins, with a reason', async () => {
    const b = await makeBooking();
    const initiated = await register(b);
    const failed = await register(b);
    await processVnpayCallback({ ...callbackOf(failed), responseCode: '24' });
    for (const event of [initiated, failed]) {
      assert.equal((await recover(event)).body.code, 'not_recoverable');
    }
    const { event } = await stuck();
    assert.equal((await recover(event, { bookingId: b._id })).status, 404);
    assert.equal((await recover(event, { reason: ' x ' })).body.code, 'reason_required');
    assert.equal((await recover(event, {}, {})).status, 401);
    assert.equal((await recover(event, {}, owner.auth)).status, 403);
    assert.equal((await recover({ _id: 'abc', booking: b._id })).body.code, 'invalid_id');
    await ProviderPaymentEvent.updateOne({ _id: event._id }, { $unset: { responseCode: 1 } });
    assert.equal((await recover(event)).body.code, 'missing_success_evidence');
    assert.equal((await eventOf(event)).status, 'received');
    assert.equal((await rows({ _id: event.booking })).length, 0);
    assert.equal((await eventOf(initiated)).recoveryAttempts, undefined);
  });

  await t.test('admins can find stranded payments', async () => {
    await ProviderPaymentEvent.deleteMany({ status: 'received' });
    const { b, event } = await stuck();
    assert.equal((await call('GET', '/admin/payment-recovery', undefined, owner.auth)).status, 403);
    const { body } = await call('GET', '/admin/payment-recovery');
    assert.equal(body.total, 1);
    const [item] = body.items;
    assert.deepEqual(
      [item.eventId, item.booking._id, item.booking.status, item.recoverable],
      [String(event._id), String(b._id), 'pending', true]
    );
    await recover(event);
    assert.equal((await call('GET', '/admin/payment-recovery')).body.total, 0);
  });
});
