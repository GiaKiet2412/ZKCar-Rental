import Booking from '../models/Booking.js';
import CouponReservation from '../models/CouponReservation.js';
import ProviderPaymentEvent from '../models/ProviderPaymentEvent.js';
import User from '../models/User.js';
import emailService from './emailService.js';
import { runCouponTransaction, redeemCouponForBooking } from './couponReservationService.js';
import { findConflictingPaidBooking } from './booking/vehicleAvailability.js';
import BookingPaymentRecord from '../models/BookingPaymentRecord.js';
import { getRefundPolicySnapshot } from './booking/refundPolicyStore.js';
import { findUnappliedEventIds } from './booking/unappliedMoney.js';
import { parseVnpayDate } from './payment/vnpayTime.js';
import {
  inferAllocationFromAmount, validateAllocation, recordOnlinePayment,
  getEventAllocation, summarizeLedger, isLedgerComplete
} from './payment/bookingLedger.js';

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
        provider: PROVIDER, booking: booking._id, orderId, amount, status: 'initiated',
        allocation: inferAllocationFromAmount(booking, amount)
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

export const registerVnpayOrder = async ({ booking, orderId, amount, allocation, purpose = 'checkout' }) => {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('Invalid VNPay amount');
  // Cách chia tiền được chốt ngay lúc tạo lệnh; thiếu thì suy ra theo quy tắc hai cách thanh toán hiện có.
  const resolved = validateAllocation(booking, amount, allocation || inferAllocationFromAmount(booking, amount));
  return ProviderPaymentEvent.create({
    provider: PROVIDER, booking: booking._id, orderId, amount, status: 'initiated', allocation: resolved, purpose
  });
};

// Đánh dấu đơn để admin thấy cần xử lý (tiền đã nhận nhưng đơn không thể xác nhận).
const markNeedsReview = (bookingId, reason, session) => Booking.updateOne(
  { _id: bookingId },
  { $set: { needsReview: true, reviewReason: reason } },
  { session }
);

// Khách trả phần còn lại cho đơn đã xác nhận: ghi sổ và cập nhật số liệu hiển thị, không xác nhận lại đơn,
// không dùng lại mã giảm giá, không gửi lại email xác nhận. Nếu đơn không còn ở trạng thái nhận được khoản này
// hoặc khoản trả vượt phần còn thiếu thì tiền vẫn được ghi sổ (tiền thật đã về) và đơn chuyển sang đối soát.
const settleBalancePayment = async ({ current, currentEvent, bookingId, session }) => {
  const records = await BookingPaymentRecord.find({ booking: current._id }).session(session).lean();
  const summary = summarizeLedger(current, records, await findUnappliedEventIds(current._id, session));
  const allocation = getEventAllocation(current, currentEvent);

  let reason = null;
  if (current.status !== 'confirmed' || current.paymentStatus !== 'paid' || !isLedgerComplete(current)) {
    reason = 'booking_not_payable';
  } else if (allocation.rental > summary.rental.outstanding || allocation.deposit > summary.deposit.outstanding) {
    reason = 'booking_paid_by_another_transaction';
  }

  if (reason) {
    currentEvent.status = 'reconciliation_required';
    currentEvent.reconciliationReason = reason;
    await currentEvent.save({ session });
    await recordOnlinePayment({ booking: current, event: currentEvent, reason, session });
    await markNeedsReview(bookingId, reason, session);
    return { outcome: 'reconciliation_required', newlySettled: false };
  }

  const remaining = (summary.rental.outstanding - allocation.rental) + (summary.deposit.outstanding - allocation.deposit);
  current.paidAmount = (current.paidAmount || 0) + currentEvent.amount;
  current.remainingAmount = remaining;
  // paymentType chỉ phản ánh tiền thuê: 'full' khi tiền thuê đã thu đủ (thế chấp không ảnh hưởng).
  current.paymentType = summary.rental.outstanding - allocation.rental <= 0 ? 'full' : 'hold';
  await current.save({ session });

  currentEvent.status = 'settled';
  currentEvent.reconciliationReason = undefined;
  await currentEvent.save({ session });
  await recordOnlinePayment({ booking: current, event: currentEvent, session });
  return { outcome: 'settled', newlySettled: true, balance: true };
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
      providerPaidAt: parseVnpayDate(payDate) || new Date()
    } }
  );

  const refundPolicy = await getRefundPolicySnapshot();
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
      await recordOnlinePayment({ booking: current, event: currentEvent, reason: currentEvent.reconciliationReason, session });
      await markNeedsReview(bookingId, currentEvent.reconciliationReason, session);
      return { outcome: 'reconciliation_required', newlySettled: false };
    }

    if (currentEvent.purpose === 'balance') {
      return settleBalancePayment({ current, currentEvent, bookingId, session });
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
      await recordOnlinePayment({ booking: current, event: currentEvent, reason: 'booking_paid_by_another_transaction', session });
      await markNeedsReview(bookingId, 'booking_paid_by_another_transaction', session);
      return { outcome: 'reconciliation_required', newlySettled: false };
    }

    if (current.status !== 'pending' || !['pending', 'failed'].includes(current.paymentStatus)) {
      currentEvent.status = 'reconciliation_required';
      currentEvent.reconciliationReason = 'booking_not_payable';
      await currentEvent.save({ session });
      await recordOnlinePayment({ booking: current, event: currentEvent, reason: 'booking_not_payable', session });
      await markNeedsReview(bookingId, 'booking_not_payable', session);
      return { outcome: 'reconciliation_required', newlySettled: false };
    }

    // Kiểm tra lại trùng lịch ngay khi chốt: lúc tạo đơn chỉ các đơn đã thanh toán mới chặn nhau, nên hai khách
    // có thể cùng thanh toán cho một khung giờ. Khách thanh toán sau không được xác nhận mà chuyển sang đối soát.
    const conflict = await findConflictingPaidBooking({
      vehicleId: current.vehicle,
      pickupDate: current.pickupDate,
      returnDate: current.returnDate,
      excludeBookingId: current._id,
      session
    });
    if (conflict) {
      currentEvent.status = 'reconciliation_required';
      currentEvent.reconciliationReason = 'vehicle_not_available';
      await currentEvent.save({ session });
      await recordOnlinePayment({ booking: current, event: currentEvent, reason: 'vehicle_not_available', session });
      await markNeedsReview(bookingId, 'vehicle_not_available', session);
      return { outcome: 'reconciliation_required', newlySettled: false };
    }

    // Các trường tiền của đơn phải phản ánh lệnh thanh toán thực sự đã được trả (currentEvent.amount),
    // không phải lệnh được tạo gần nhất: khách có thể tạo nhiều lệnh (giữ chỗ / trả đủ) cho cùng một đơn.
    const fullAmount = (current.finalAmount || 0) + (current.depositAmount || 0);
    current.paidAmount = currentEvent.amount;
    current.remainingAmount = Math.max(fullAmount - currentEvent.amount, 0);
    // paymentType chỉ phản ánh tiền thuê: 'full' khi lệnh này đã trả đủ tiền thuê (thế chấp không ảnh hưởng).
    current.paymentType = getEventAllocation(current, currentEvent).rental >= (current.finalAmount || 0) ? 'full' : 'hold';

    current.paymentStatus = 'paid';
    current.status = 'confirmed';
    current.vnpayOrderId = orderId;
    current.vnpayTransactionNo = transactionNo;
    current.vnpayBankCode = bankCode;
    current.paidAt = new Date();
    // Đơn chưa từng thu tiền nên sổ thu chi của nó đầy đủ kể từ lần chốt này.
    current.ledgerVersion = 1;
    // Chỉ lưu một lần: điều khoản của đơn không đổi theo các khoản thanh toán sau.
    if (!current.refundPolicySnapshot) current.refundPolicySnapshot = refundPolicy;
    await current.save({ session });
    await redeemCouponForBooking({ bookingId, session });

    currentEvent.status = 'settled';
    currentEvent.reconciliationReason = undefined;
    await currentEvent.save({ session });
    await recordOnlinePayment({ booking: current, event: currentEvent, session });
    return { outcome: 'settled', newlySettled: true };
  });

  if (settlement.newlySettled && !settlement.balance) await runSettlementSideEffects(bookingId);
  return { outcome: settlement.outcome, settled: settlement.newlySettled };
};
