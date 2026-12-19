import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Booking from '../../../models/Booking.js';
import Discount from '../../../models/Discount.js';
import CouponReservation from '../../../models/CouponReservation.js';
import ProviderPaymentEvent from '../../../models/ProviderPaymentEvent.js';
import BookingPaymentRecord from '../../../models/BookingPaymentRecord.js';
import Vehicle from '../../../models/Vehicle.js';
import { processVnpayCallback, registerVnpayOrder } from '../../vnpayCallbackService.js';
import { computePaymentAllocation } from '../bookingLedger.js';
import { collectBalanceAtPickup, CollectionError } from '../pickupCollection.js';

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const HOUR = 60 * 60 * 1000;

test('admin records the balance collected at pickup (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const databaseName = new URL(uri).pathname.replace(/^\/+/, '');
  if (!/test/i.test(databaseName)) throw new Error('Replica Set test URI must target a dedicated test database.');
  await mongoose.connect(uri);
  await Promise.all([
    Booking.init(), Discount.init(), CouponReservation.init(), ProviderPaymentEvent.init(),
    BookingPaymentRecord.init(), Vehicle.init()
  ]);
  const ids = { bookings: [], events: [] };
  t.after(async () => {
    try {
      if (ids.bookings.length) await BookingPaymentRecord.deleteMany({ booking: { $in: ids.bookings } });
      if (ids.events.length) await ProviderPaymentEvent.deleteMany({ _id: { $in: ids.events } });
      if (ids.bookings.length) await Booking.deleteMany({ _id: { $in: ids.bookings } });
    } finally {
      await mongoose.disconnect();
    }
  });

  const actorId = new mongoose.Types.ObjectId();
  const base = Date.now() + 120 * 24 * HOUR;
  const newBooking = async (extra = {}) => {
    const booking = await Booking.create({
      vehicle: new mongoose.Types.ObjectId(),
      pickupDate: new Date(base), returnDate: new Date(base + 24 * HOUR),
      originalAmount: 2000000, finalAmount: 2000000, depositAmount: 3000000, holdFee: 500000, ...extra
    });
    ids.bookings.push(booking._id);
    return booking;
  };
  // Đơn đặt giữ chỗ 500.000đ qua cổng, đã được xác nhận: còn thiếu 1.500.000đ tiền thuê + 3.000.000đ thế chấp.
  const confirmedHoldBooking = async () => {
    const booking = await newBooking();
    const orderId = `${booking._id}_HOLD`;
    const event = await registerVnpayOrder({
      booking, orderId, amount: 500000, allocation: computePaymentAllocation(booking, 'hold')
    });
    ids.events.push(event._id);
    await processVnpayCallback({
      bookingId: booking._id.toString(), orderId, amount: 500000, responseCode: '00',
      transactionNo: `TX-${orderId}`, bankCode: 'TEST', payDate: '20261201070000'
    });
    return Booking.findById(booking._id);
  };
  const collect = (booking, overrides = {}) => collectBalanceAtPickup({
    bookingId: booking._id.toString(), actorId, method: 'cash',
    idempotencyKey: `key-${new mongoose.Types.ObjectId()}`, expectedAmount: 4500000, ...overrides
  });
  const recordsOf = (booking) => BookingPaymentRecord.find({ booking: booking._id }).sort({ createdAt: 1, component: 1 }).lean();
  const rejectsWith = (promise, status, code) => assert.rejects(promise, (error) => (
    error instanceof CollectionError && error.status === status && error.code === code
  ));

  await t.test('collects exactly what is missing for rental and deposit as separate ledger lines', async () => {
    const booking = await confirmedHoldBooking();
    const result = await collect(booking, { method: 'transfer', note: 'Chuyển khoản tại quầy' });
    const after = await Booking.findById(booking._id);
    const lines = (await recordsOf(booking)).filter((r) => r.method === 'transfer');

    assert.equal(result.alreadyRecorded, false);
    assert.deepEqual(lines.map((r) => [r.component, r.type, r.amount, r.status]).sort(), [
      ['deposit', 'payment', 3000000, 'completed'],
      ['rental', 'payment', 1500000, 'completed']
    ]);
    assert.ok(lines.every((r) => r.recordedBy.toString() === actorId.toString() && r.reason === 'Chuyển khoản tại quầy'));
    // Chưa đổi trạng thái đơn: việc bắt đầu chuyến là bước riêng.
    assert.equal(after.status, 'confirmed');
    assert.equal(after.paidAmount, 5000000);
    assert.equal(after.remainingAmount, 0);
    assert.equal(after.paymentType, 'full');
    assert.equal(result.summary.rental.outstanding, 0);
    assert.equal(result.summary.deposit.outstanding, 0);
    assert.equal(result.summary.deposit.held, 3000000);
  });

  await t.test('sending the same request again does not collect twice', async () => {
    const booking = await confirmedHoldBooking();
    const idempotencyKey = `retry-${new mongoose.Types.ObjectId()}`;
    const first = await collect(booking, { idempotencyKey });
    const second = await collect(booking, { idempotencyKey });

    assert.equal(first.alreadyRecorded, false);
    assert.equal(second.alreadyRecorded, true);
    assert.equal((await recordsOf(booking)).length, 3);
    assert.equal((await Booking.findById(booking._id)).paidAmount, 5000000);
  });

  await t.test('two different submissions at the same moment collect only once', async () => {
    const booking = await confirmedHoldBooking();
    const outcomes = await Promise.allSettled([collect(booking), collect(booking)]);

    assert.equal(outcomes.filter((o) => o.status === 'fulfilled').length, 1);
    const rejected = outcomes.find((o) => o.status === 'rejected');
    assert.ok(rejected.reason instanceof CollectionError);
    assert.equal(rejected.reason.code, 'nothing_due');
    assert.equal((await recordsOf(booking)).length, 3);
    assert.equal((await Booking.findById(booking._id)).paidAmount, 5000000);
  });

  await t.test('refuses when the amount the admin saw no longer matches what is owed', async () => {
    const booking = await confirmedHoldBooking();
    await rejectsWith(collect(booking, { expectedAmount: 1500000 }), 409, 'amount_changed');
    assert.equal((await recordsOf(booking)).length, 1);
  });

  await t.test('refuses bookings that cannot receive a collection', async () => {
    const pending = await newBooking();
    await rejectsWith(collect(pending), 400, 'not_payable');

    const paidBeforeLedger = await newBooking({ status: 'confirmed', paymentStatus: 'paid', paidAmount: 500000, remainingAmount: 4500000 });
    await rejectsWith(collect(paidBeforeLedger), 409, 'legacy_booking');
    assert.equal(await BookingPaymentRecord.countDocuments({ booking: paidBeforeLedger._id }), 0);

    const flagged = await confirmedHoldBooking();
    await Booking.updateOne({ _id: flagged._id }, { $set: { needsReview: true, reviewReason: 'vehicle_not_available' } });
    await rejectsWith(collect(flagged), 409, 'needs_review');

    const ongoing = await confirmedHoldBooking();
    await Booking.updateOne({ _id: ongoing._id }, { $set: { status: 'ongoing' } });
    await rejectsWith(collect(ongoing), 400, 'not_payable');

    await rejectsWith(collect({ _id: new mongoose.Types.ObjectId() }), 404, 'not_found');
  });

  await t.test('a booking that is already fully collected has nothing left to collect', async () => {
    const booking = await confirmedHoldBooking();
    await collect(booking);
    await rejectsWith(collect(booking), 400, 'nothing_due');
  });

  await t.test('a request key cannot be reused for another booking', async () => {
    const first = await confirmedHoldBooking();
    const second = await confirmedHoldBooking();
    const idempotencyKey = `shared-${new mongoose.Types.ObjectId()}`;
    await collect(first, { idempotencyKey });
    await rejectsWith(collect(second, { idempotencyKey }), 409, 'idempotency_conflict');
    assert.equal((await recordsOf(second)).length, 1);
  });
});
