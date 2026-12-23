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
import { computePaymentAllocation, getBookingFinancialSummary } from '../bookingLedger.js';

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const HOUR = 60 * 60 * 1000;

test('payment ledger records online payments per component (MongoDB Replica Set)', { skip: !uri }, async (t) => {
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

  // Mỗi test dùng một xe riêng và mốc thời gian cố định trong tương lai: không ảnh hưởng nhau hay dữ liệu khác.
  const base = Date.now() + 60 * 24 * HOUR;
  const makeBooking = async ({ vehicle = new mongoose.Types.ObjectId(), startHours = 0, endHours = 24, paid = false, extra = {} } = {}) => {
    const booking = await Booking.create({
      vehicle, pickupDate: new Date(base + startHours * HOUR), returnDate: new Date(base + endHours * HOUR),
      originalAmount: 2000000, finalAmount: 2000000, depositAmount: 3000000, holdFee: 500000,
      status: paid ? 'confirmed' : 'pending', paymentStatus: paid ? 'paid' : 'pending', ...extra
    });
    ids.bookings.push(booking._id);
    return booking;
  };
  const pay = async (booking, paymentType, { orderId = `${booking._id}_${paymentType.toUpperCase()}`, callbacks = 1 } = {}) => {
    const allocation = computePaymentAllocation(booking, paymentType);
    const amount = allocation.rental + allocation.deposit;
    const event = await registerVnpayOrder({ booking, orderId, amount, allocation });
    ids.events.push(event._id);
    let result;
    for (let i = 0; i < callbacks; i += 1) {
      result = await processVnpayCallback({
        bookingId: booking._id.toString(), orderId, amount, responseCode: '00',
        transactionNo: `TX-${orderId}`, bankCode: 'TEST', payDate: '20261201070000'
      });
    }
    return { event, result, amount };
  };
  const recordsOf = (booking) => BookingPaymentRecord.find({ booking: booking._id }).sort({ component: 1 }).lean();

  await t.test('full payment records the rental only and leaves the deposit outstanding', async () => {
    const booking = await makeBooking();
    const { event, result } = await pay(booking, 'full');
    const after = await Booking.findById(booking._id);
    const records = await recordsOf(booking);

    assert.equal(result.outcome, 'settled');
    assert.deepEqual(records.map((r) => [r.component, r.type, r.amount, r.method, r.status]), [
      ['rental', 'payment', 2000000, 'vnpay', 'completed']
    ]);
    assert.ok(records.every((r) => r.providerEvent.toString() === event._id.toString()));
    // paymentType chỉ phản ánh tiền thuê; thế chấp còn phải thu khi nhận xe nên vẫn nằm trong remainingAmount.
    assert.equal(after.paidAmount, 2000000);
    assert.equal(after.remainingAmount, 3000000);
    assert.equal(after.paymentType, 'full');
    assert.equal(after.ledgerVersion, 1);

    const summary = await getBookingFinancialSummary(after);
    assert.equal(summary.ledgerComplete, true);
    assert.equal(summary.rental.outstanding, 0);
    assert.equal(summary.deposit.outstanding, 3000000);
    assert.equal(summary.deposit.held, 0);
  });

  await t.test('a full order created before this change (rental + deposit) still settles both lines', async () => {
    const booking = await makeBooking();
    const orderId = `${booking._id}_OLDFULL`;
    const allocation = { rental: 2000000, deposit: 3000000 };
    const event = await registerVnpayOrder({ booking, orderId, amount: 5000000, allocation });
    ids.events.push(event._id);
    const result = await processVnpayCallback({
      bookingId: booking._id.toString(), orderId, amount: 5000000, responseCode: '00',
      transactionNo: `TX-${orderId}`, bankCode: 'TEST', payDate: '20261201070000'
    });
    const after = await Booking.findById(booking._id);
    const records = await recordsOf(booking);

    assert.equal(result.outcome, 'settled');
    assert.deepEqual(records.map((r) => [r.component, r.amount]), [['deposit', 3000000], ['rental', 2000000]]);
    assert.equal(after.paidAmount, 5000000);
    assert.equal(after.remainingAmount, 0);
    assert.equal(after.paymentType, 'full');
    const summary = await getBookingFinancialSummary(after);
    assert.equal(summary.rental.outstanding, 0);
    assert.equal(summary.deposit.held, 3000000);
  });

  await t.test('hold payment records rental only and leaves the rest outstanding', async () => {
    const booking = await makeBooking();
    await pay(booking, 'hold');
    const after = await Booking.findById(booking._id);
    const records = await recordsOf(booking);

    assert.equal(records.length, 1);
    assert.deepEqual([records[0].component, records[0].amount], ['rental', 500000]);
    assert.equal(after.paidAmount, 500000);
    assert.equal(after.remainingAmount, 4500000);
    assert.equal(after.paymentType, 'hold');

    const summary = await getBookingFinancialSummary(after);
    assert.equal(summary.rental.outstanding, 1500000);
    assert.equal(summary.deposit.outstanding, 3000000);
    assert.equal(summary.deposit.held, 0);
  });

  await t.test('the same successful callback reported repeatedly is recorded once', async () => {
    const booking = await makeBooking();
    await pay(booking, 'full', { callbacks: 3 });
    assert.equal((await recordsOf(booking)).length, 1);
  });

  await t.test('a payment that cannot confirm the booking is still recorded for later refund', async () => {
    const vehicle = new mongoose.Types.ObjectId();
    await makeBooking({ vehicle, startHours: 0, endHours: 24, paid: true });
    const second = await makeBooking({ vehicle, startHours: 10, endHours: 34 });

    const { result } = await pay(second, 'hold');
    const after = await Booking.findById(second._id);
    const records = await recordsOf(second);

    assert.equal(result.outcome, 'reconciliation_required');
    assert.equal(after.paymentStatus, 'pending');
    assert.equal(after.needsReview, true);
    assert.equal(after.ledgerVersion, undefined);
    assert.equal(records.length, 1);
    assert.deepEqual([records[0].component, records[0].amount, records[0].reason], ['rental', 500000, 'vehicle_not_available']);
  });

  await t.test('a payment order created before the ledger existed is split by the old payment rules', async () => {
    const booking = await makeBooking();
    const orderId = `${booking._id}_LEGACY`;
    booking.vnpayOrderId = orderId;
    booking.paidAmount = 5000000;
    await booking.save();
    // Lệnh cũ: được tạo trực tiếp, không có allocation.
    const event = await ProviderPaymentEvent.create({
      provider: 'vnpay', booking: booking._id, orderId, amount: 5000000, status: 'initiated'
    });
    ids.events.push(event._id);

    const result = await processVnpayCallback({
      bookingId: booking._id.toString(), orderId, amount: 5000000, responseCode: '00',
      transactionNo: `TX-${orderId}`, bankCode: 'TEST', payDate: '20261201070000'
    });
    const records = await recordsOf(booking);

    assert.equal(result.outcome, 'settled');
    assert.deepEqual(records.map((r) => [r.component, r.amount]), [['deposit', 3000000], ['rental', 2000000]]);
  });

  await t.test('a booking that was already paid before the ledger is left untouched', async () => {
    const booking = await makeBooking({ paid: true });
    const summary = await getBookingFinancialSummary(booking);
    const after = await Booking.findById(booking._id);

    assert.equal(await BookingPaymentRecord.countDocuments({ booking: booking._id }), 0);
    assert.equal(summary.ledgerComplete, false);
    assert.equal(after.ledgerVersion, undefined);
  });

  await t.test('an invalid split is rejected when the payment order is created', async () => {
    const booking = await makeBooking();
    await assert.rejects(
      registerVnpayOrder({ booking, orderId: `${booking._id}_PARTIAL`, amount: 5000000, allocation: { rental: 2500000, deposit: 2500000 } }),
      /Deposit must be paid in full/
    );
    assert.equal(await ProviderPaymentEvent.countDocuments({ booking: booking._id }), 0);
  });
});
