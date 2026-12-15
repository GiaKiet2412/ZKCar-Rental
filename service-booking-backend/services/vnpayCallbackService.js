import Booking from '../models/Booking.js';
import CouponReservation from '../models/CouponReservation.js';
import ProviderPaymentEvent from '../models/ProviderPaymentEvent.js';
import User from '../models/User.js';
import emailService from './emailService.js';
import { runCouponTransaction, redeemCouponForBooking } from './couponReservationService.js';

const PROVIDER = 'vnpay';

export class BookingNotFoundError extends Error {
  constructor() { super('Booking not found'); this.code = 'BOOKING_NOT_FOUND'; }
}

// Maps a known callback error to the IPN response VNPay receives; null means "not mapped",
// and the controller keeps its generic 99 response.
export const ipnErrorResponse = (error) => (
  error?.code === 'BOOKING_NOT_FOUND'
    ? { status: 404, body: { RspCode: '01', Message: 'Order not found' } }
    : null
);

const getOrCreateEvent = async ({ booking, orderId, amount }) => {
  let event = await ProviderPaymentEvent.findOne({ provider: PROVIDER, orderId });
  if (!event) {
    // Compatibility for orders created before the event ledger was deployed.
    if (booking.vnpayOrderId !== orderId || booking.paidAmount !== amount) {
      throw new Error('VNPay order is not registered for this Booking');
    }
    try {
      event = await ProviderPaymentEvent.create({
        provider: PROVIDER, booking: booking._id, orderId, amount, status: 'initiated'
      });
    } catch (error) {
      if (error.code !== 11000) throw error;
      event = await ProviderPaymentEvent.findOne({ provider: PROVIDER, orderId });
    }
  }
  if (!event || event.booking.toString() !== booking._id.toString() || event.amount !== amount) {
    throw new Error('VNPay order does not match its persisted payment record');
  }
  return event;
};

export const registerVnpayOrder = async ({ booking, orderId, amount }) => {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('Invalid VNPay amount');
  return ProviderPaymentEvent.create({
    provider: PROVIDER, booking: booking._id, orderId, amount, status: 'initiated'
  });
};

const runSettlementSideEffects = async (bookingId) => {
  const booking = await Booking.findById(bookingId)
    .populate('vehicle')
    .populate('user', 'name email phone');
  if (!booking) return;
  if (booking.user && booking.discountCode) {
    const user = await User.findById(booking.user._id);
    if (user) {
      user.addUsedDiscount(booking.discountCode);
      await user.save();
    }
  }
  const customerEmail = booking.customerInfo?.email || booking.user?.email || booking.guestInfo?.email;
  if (customerEmail) {
    try {
      await emailService.sendBookingConfirmation(booking, customerEmail);
    } catch (error) {
      console.error('Booking confirmation email failed:', error);
    }
  }
};

export const processVnpayCallback = async ({
  bookingId, orderId, amount, responseCode, transactionNo, bankCode, payDate
}) => {
  if (!bookingId || !orderId || !Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error('Invalid VNPay callback transaction data');
  }
  const booking = await Booking.findById(bookingId);
  if (!booking) throw new BookingNotFoundError();
  const event = await getOrCreateEvent({ booking, orderId, amount });

  if (responseCode !== '00') {
    if (!['received', 'settled', 'reconciliation_required'].includes(event.status)) {
      await ProviderPaymentEvent.updateOne(
        { _id: event._id, status: { $nin: ['received', 'settled', 'reconciliation_required'] } },
        { $set: { responseCode, status: 'failed' } }
      );
    }
    await Booking.updateOne(
      { _id: bookingId, status: 'pending', paymentStatus: { $nin: ['paid', 'refunded'] } },
      { $set: { paymentStatus: 'failed' } }
    );
    return { outcome: 'failed', settled: false };
  }

  if (!transactionNo) throw new Error('VNPay success callback has no transaction number');
  if (event.transactionNo && event.transactionNo !== transactionNo) {
    throw new Error('VNPay order was reported with conflicting transaction numbers');
  }

  await ProviderPaymentEvent.updateOne(
    { _id: event._id, status: { $nin: ['settled', 'reconciliation_required'] } },
    { $set: {
      responseCode, transactionNo, bankCode, status: 'received',
      providerPaidAt: payDate ? new Date(
        payDate.slice(0, 4) + '-' + payDate.slice(4, 6) + '-' + payDate.slice(6, 8) +
        'T' + payDate.slice(8, 10) + ':' + payDate.slice(10, 12) + ':' + payDate.slice(12, 14) + 'Z'
      ) : new Date()
    } }
  );

  const settlement = await runCouponTransaction(async (session) => {
    const currentEvent = await ProviderPaymentEvent.findById(event._id).session(session);
    if (!currentEvent) throw new Error('Persisted VNPay payment event disappeared');
    if (currentEvent.status === 'settled') {
      return { outcome: 'already_settled', newlySettled: false };
    }
    if (currentEvent.status === 'reconciliation_required') {
      return { outcome: 'reconciliation_required', newlySettled: false };
    }

    const current = await Booking.findById(bookingId).session(session);
    if (!current) {
      currentEvent.status = 'reconciliation_required';
      currentEvent.reconciliationReason = 'booking_missing';
      await currentEvent.save({ session });
      return { outcome: 'reconciliation_required', newlySettled: false };
    }

    const reservation = await CouponReservation.findOne({ booking: bookingId }).session(session);
    if (current.status === 'cancelled' || current.paymentStatus === 'refunded' || reservation?.status === 'released') {
      currentEvent.status = 'reconciliation_required';
      currentEvent.reconciliationReason = reservation?.status === 'released'
        ? 'coupon_reservation_released'
        : 'booking_not_payable';
      await currentEvent.save({ session });
      return { outcome: 'reconciliation_required', newlySettled: false };
    }

    if (current.paymentStatus === 'paid') {
      if (current.vnpayTransactionNo === transactionNo) {
        currentEvent.status = 'settled';
        currentEvent.reconciliationReason = undefined;
        await currentEvent.save({ session });
        return { outcome: 'already_settled', newlySettled: false };
      }
      currentEvent.status = 'reconciliation_required';
      currentEvent.reconciliationReason = 'booking_paid_by_another_transaction';
      await currentEvent.save({ session });
      return { outcome: 'reconciliation_required', newlySettled: false };
    }

    if (current.status !== 'pending' || !['pending', 'failed'].includes(current.paymentStatus)) {
      currentEvent.status = 'reconciliation_required';
      currentEvent.reconciliationReason = 'booking_not_payable';
      await currentEvent.save({ session });
      return { outcome: 'reconciliation_required', newlySettled: false };
    }

    // Các trường tiền của đơn phải phản ánh lệnh thanh toán thực sự đã được trả (currentEvent.amount),
    // không phải lệnh được tạo gần nhất: khách có thể tạo nhiều lệnh (giữ chỗ / trả đủ) cho cùng một đơn.
    const fullAmount = (current.finalAmount || 0) + (current.depositAmount || 0);
    current.paidAmount = currentEvent.amount;
    current.remainingAmount = Math.max(fullAmount - currentEvent.amount, 0);
    current.paymentType = current.remainingAmount === 0 ? 'full' : 'hold';

    current.paymentStatus = 'paid';
    current.status = 'confirmed';
    current.vnpayOrderId = orderId;
    current.vnpayTransactionNo = transactionNo;
    current.vnpayBankCode = bankCode;
    current.paidAt = new Date();
    await current.save({ session });
    await redeemCouponForBooking({ bookingId, session });

    currentEvent.status = 'settled';
    currentEvent.reconciliationReason = undefined;
    await currentEvent.save({ session });
    return { outcome: 'settled', newlySettled: true };
  });

  if (settlement.newlySettled) await runSettlementSideEffects(bookingId);
  return { outcome: settlement.outcome, settled: settlement.newlySettled };
};
