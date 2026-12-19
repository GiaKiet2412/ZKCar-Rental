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
import { computePaymentAllocation, planBalancePayment, getBookingFinancialSummary } from '../bookingLedger.js';

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const HOUR = 60 * 60 * 1000;

test('customer pays the remaining balance of a confirmed booking (MongoDB Replica Set)', { skip: !uri }, async (t) => {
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

  // Mỗi test có xe riêng và mốc thời gian cố định trong tương lai nên không ảnh hưởng nhau.
  const base = Date.now() + 90 * 24 * HOUR;
  const callback = (booking, orderId, amount, responseCode = '00') => processVnpayCallback({
    bookingId: booking._id.toString(), orderId, amount, responseCode,
    ...(responseCode === '00' ? { transactionNo: `TX-${orderId}`, bankCode: 'TEST', payDate: '20261201070000' } : {})
  });
  const makeConfirmedHoldBooking = async () => {
    const booking = await Booking.create({
      vehicle: new mongoose.Types.ObjectId(),
      pickupDate: new Date(base), returnDate: new Date(base + 24 * HOUR),
      originalAmount: 2000000, finalAmount: 2000000, depositAmount: 3000000, holdFee: 500000
    });
    ids.bookings.push(booking._id);
    const allocation = computePaymentAllocation(booking, 'hold');
    const orderId = `${booking._id}_HOLD`;
    ids.events.push((await registerVnpayOrder({ booking, orderId, amount: 500000, allocation }))._id);
    await callback(booking, orderId, 500000);
    return Booking.findById(booking._id);
  };
  const startBalanceOrder = async (booking, suffix) => {
    const records = await BookingPaymentRecord.find({ booking: booking._id }).lean();
    const plan = planBalancePayment(booking, records);
    assert.equal(plan.ok, true);
    const orderId = `${booking._id}_${suffix}`;
    const event = await registerVnpayOrder({
      booking, orderId, amount: plan.amount, allocation: plan.allocation, purpose: 'balance'
    });
    ids.events.push(event._id);
    return { orderId, plan, event };
  };
  const recordsOf = (booking) => BookingPaymentRecord.find({ booking: booking._id }).sort({ createdAt: 1, component: 1 }).lean();

  await t.test('paying the balance records rental and deposit lines and clears what is owed', async () => {
    const booking = await makeConfirmedHoldBooking();
    const { orderId, plan } = await startBalanceOrder(booking, 'BAL1');
    assert.deepEqual(plan.allocation, { rental: 1500000, deposit: 3000000 });

    const result = await callback(booking, orderId, plan.amount);
    const after = await Booking.findById(booking._id);
    const records = await recordsOf(after);

    assert.equal(result.outcome, 'settled');
    assert.equal(records.length, 3);
    assert.deepEqual(
      records.filter((r) => r.providerEvent.toString() !== records[0].providerEvent.toString()).map((r) => [r.component, r.amount]).sort(),
      [['deposit', 3000000], ['rental', 1500000]]
    );
    // Đơn vẫn đã xác nhận, số liệu hiển thị phản ánh đã thu đủ, giao dịch đầu tiên không bị ghi đè.
    assert.equal(after.status, 'confirmed');
    assert.equal(after.paymentStatus, 'paid');
    assert.equal(after.paidAmount, 5000000);
    assert.equal(after.remainingAmount, 0);
    assert.equal(after.paymentType, 'full');
    assert.equal(after.needsReview, false);
    assert.equal(after.vnpayTransactionNo, booking.vnpayTransactionNo);

    const summary = await getBookingFinancialSummary(after);
    assert.equal(summary.rental.outstanding, 0);
    assert.equal(summary.deposit.outstanding, 0);
    assert.equal(summary.deposit.held, 3000000);
  });

  await t.test('the same successful balance callback reported repeatedly is recorded once', async () => {
    const booking = await makeConfirmedHoldBooking();
    const { orderId, plan } = await startBalanceOrder(booking, 'BAL2');
    await callback(booking, orderId, plan.amount);
    await callback(booking, orderId, plan.amount);
    await callback(booking, orderId, plan.amount);
    assert.equal((await recordsOf(booking)).length, 3);
    assert.equal((await Booking.findById(booking._id)).paidAmount, 5000000);
  });

  await t.test('a second balance payment after the first is recorded for refund and flags the booking', async () => {
    const booking = await makeConfirmedHoldBooking();
    const first = await startBalanceOrder(booking, 'BAL3A');
    // Lệnh thứ hai được tạo khi phần còn lại vẫn chưa được trả.
    const second = await startBalanceOrder(booking, 'BAL3B');
    await callback(booking, first.orderId, first.plan.amount);
    const result = await callback(booking, second.orderId, second.plan.amount);
    const after = await Booking.findById(booking._id);

    assert.equal(result.outcome, 'reconciliation_required');
    assert.equal(after.needsReview, true);
    assert.equal(after.reviewReason, 'booking_paid_by_another_transaction');
    assert.equal(after.paidAmount, 5000000);
    assert.equal((await recordsOf(after)).length, 5);
  });

  await t.test('a balance payment arriving after the booking was cancelled is recorded and flagged', async () => {
    const booking = await makeConfirmedHoldBooking();
    const { orderId, plan } = await startBalanceOrder(booking, 'BAL4');
    await Booking.updateOne({ _id: booking._id }, { $set: { status: 'cancelled' } });

    const result = await callback(booking, orderId, plan.amount);
    const after = await Booking.findById(booking._id);

    assert.equal(result.outcome, 'reconciliation_required');
    assert.equal(after.needsReview, true);
    assert.equal(after.reviewReason, 'booking_not_payable');
    assert.equal(after.paidAmount, 500000);
    assert.equal((await recordsOf(after)).length, 3);
  });

  await t.test('a failed or cancelled balance payment leaves the booking and the ledger untouched', async () => {
    const booking = await makeConfirmedHoldBooking();
    const { orderId, plan } = await startBalanceOrder(booking, 'BAL5');

    const result = await callback(booking, orderId, plan.amount, '24');
    const after = await Booking.findById(booking._id);

    assert.equal(result.outcome, 'failed');
    assert.equal(after.status, 'confirmed');
    assert.equal(after.paymentStatus, 'paid');
    assert.equal(after.paidAmount, 500000);
    assert.equal(after.remainingAmount, 4500000);
    assert.equal((await recordsOf(after)).length, 1);
  });
});
