import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Booking from '../../../models/Booking.js';
import BookingPaymentRecord from '../../../models/BookingPaymentRecord.js';
import CouponReservation from '../../../models/CouponReservation.js';
import Discount from '../../../models/Discount.js';
import ProviderPaymentEvent from '../../../models/ProviderPaymentEvent.js';
import { processVnpayCallback, recoverReceivedPayment, registerVnpayOrder } from '../../vnpayCallbackService.js';
import { persistBookingWithCoupon } from '../../couponReservationService.js';
import { assessReconciliation } from '../../booking/reconciliationAssessment.js';
import { getBookingFinancialSummary } from '../bookingLedger.js';

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const HOUR = 60 * 60 * 1000;
const OLD_HOLD = 500000;

test('an order paying more than the rental is recorded for reconciliation (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const databaseName = new URL(uri).pathname.replace(/^\/+/, '');
  if (!/test/i.test(databaseName)) throw new Error('Replica Set test URI must target a dedicated test database.');
  await mongoose.connect(uri);
  await Promise.all([Booking, BookingPaymentRecord, CouponReservation, Discount, ProviderPaymentEvent].map((m) => m.init()));

  const bookingIds = [];
  const discountIds = [];
  t.after(async () => {
    try {
      await ProviderPaymentEvent.deleteMany({ booking: { $in: bookingIds } });
      await BookingPaymentRecord.collection.deleteMany({ booking: { $in: bookingIds } });
      await CouponReservation.deleteMany({ booking: { $in: bookingIds } });
      await Booking.deleteMany({ _id: { $in: bookingIds } });
      await Discount.deleteMany({ _id: { $in: discountIds } });
    } finally {
      await mongoose.disconnect();
    }
  });

  // Đơn có mã giảm giá đang được giữ chỗ, kèm một lệnh 500.000đ kiểu cũ.
  const setup = async (finalAmount = 91200) => {
    const discount = await Discount.create({
      code: `OVER-${new mongoose.Types.ObjectId()}`, discountType: 'percent', discountValue: 100, quantity: 5,
      validFrom: new Date(Date.now() - HOUR), validTo: new Date(Date.now() + HOUR)
    });
    discountIds.push(discount._id);
    const booking = new Booking({
      vehicle: new mongoose.Types.ObjectId(), discountCode: discount.code,
      pickupDate: new Date(Date.now() + 48 * HOUR), returnDate: new Date(Date.now() + 72 * HOUR),
      originalAmount: 800000, finalAmount
    });
    bookingIds.push(booking._id);
    await persistBookingWithCoupon({ booking, discountId: discount._id });
    const orderId = `${booking._id}_OLD`;
    const event = await registerVnpayOrder({ booking, orderId, amount: OLD_HOLD, allocation: { rental: OLD_HOLD, deposit: 0 } });
    return { booking, discount, orderId, event };
  };

  const callback = ({ booking, orderId }) => processVnpayCallback({
    bookingId: booking.id, orderId, amount: OLD_HOLD, responseCode: '00', transactionNo: `T${orderId}`, bankCode: 'NCB'
  });

  const assertHeldForReview = async ({ booking, discount, event }) => {
    const stored = await Booking.findById(booking.id);
    assert.deepEqual(
      [stored.status, stored.paymentStatus, stored.paidAmount, stored.paidAt, stored.ledgerVersion],
      ['pending', 'pending', 0, undefined, undefined]
    );
    assert.equal(stored.needsReview, true);
    assert.equal(stored.reviewReason, 'payment_exceeds_rental');
    const rows = await BookingPaymentRecord.find({ booking: booking._id }).lean();
    assert.deepEqual(rows.map((row) => [row.component, row.type, row.amount]), [['rental', 'payment', OLD_HOLD]]);
    // Tiền được ghi đủ nhưng không được tính vào tiền thuê của đơn.
    const { rental } = await getBookingFinancialSummary(stored);
    assert.equal(rental.outstanding, stored.finalAmount);
    assert.equal((await ProviderPaymentEvent.findById(event._id)).status, 'reconciliation_required');
    assert.equal((await CouponReservation.findOne({ booking: booking._id })).status, 'reserved');
    assert.equal((await Discount.findById(discount._id)).quantity, 4);
    const events = await ProviderPaymentEvent.find({ booking: booking._id }).lean();
    const codes = assessReconciliation({ booking: stored.toObject(), events, records: rows }).conditions.map((c) => c.code);
    assert.ok(codes.includes('unapplied_rental_unrefunded'), codes.join());
  };

  await t.test('old 500.000đ order on a 91.200đ booking, including a repeated callback', async () => {
    const data = await setup();
    assert.equal((await callback(data)).outcome, 'reconciliation_required');
    await assertHeldForReview(data);
    assert.equal((await callback(data)).outcome, 'reconciliation_required');
    await assertHeldForReview(data);
  });

  await t.test('a received but unsettled event is recovered into reconciliation', async () => {
    const data = await setup();
    await ProviderPaymentEvent.updateOne({ _id: data.event._id },
      { $set: { status: 'received', responseCode: '00', transactionNo: `T${data.orderId}` } });
    const result = await recoverReceivedPayment({
      bookingId: data.booking.id, eventId: data.event.id, actorId: new mongoose.Types.ObjectId(), reason: 'test recovery'
    });
    assert.equal(result.outcome, 'reconciliation_required');
    assert.equal(result.reconciliationReason, 'payment_exceeds_rental');
    await assertHeldForReview(data);
  });

  await t.test('an old order without a stored allocation is handled the same way', async () => {
    const data = await setup();
    await ProviderPaymentEvent.collection.updateOne({ _id: data.event._id }, { $unset: { allocation: 1 } });
    assert.equal((await callback(data)).outcome, 'reconciliation_required');
    await assertHeldForReview(data);
  });

  await t.test('old order on a 0đ booking', async () => {
    const data = await setup(0);
    assert.equal((await callback(data)).outcome, 'reconciliation_required');
    await assertHeldForReview(data);
  });

  await t.test('an order equal to the rental still settles and redeems the coupon', async () => {
    const data = await setup(OLD_HOLD);
    assert.equal((await callback(data)).outcome, 'settled');
    const stored = await Booking.findById(data.booking.id);
    assert.deepEqual([stored.status, stored.paymentStatus, stored.needsReview], ['confirmed', 'paid', false]);
    assert.equal((await CouponReservation.findOne({ booking: stored._id })).status, 'redeemed');
  });
});
