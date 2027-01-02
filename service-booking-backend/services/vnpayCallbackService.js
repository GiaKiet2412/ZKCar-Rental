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
  // Khoản balance không bao giờ đặt điều khoản cho đơn nên không lưu.
  const refundPolicySnapshot = purpose === 'balance' ? undefined : await getRefundPolicySnapshot();
  return ProviderPaymentEvent.create({
    provider: PROVIDER, booking: booking._id, orderId, amount, status: 'initiated', allocation: resolved, purpose,
    refundPolicySnapshot
  });
};

// Đánh dấu đơn để admin thấy cần xử lý (tiền đã nhận nhưng đơn không thể xác nhận).
const markNeedsReview = (bookingId, reason, session) => Booking.updateOne(
  { _id: bookingId },
  { $set: { needsReview: true, reviewReason: reason } },
  { session }
);

// Đã qua ngày trả xe: không khoản nào còn được chốt vào đơn, dù do callback hay phục hồi kích hoạt.
const hasRentalEnded = (booking) => booking.returnDate <= new Date();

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
  } else if (hasRentalEnded(current)) {
    reason = 'booking_not_payable';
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

// Chốt một giao dịch đã lưu ở trạng thái 'received' vào đơn. Callback và phục hồi dùng chung hàm này.
// recovery: { by, reason } khi Admin phục hồi; nhật ký được ghi cùng transaction.
const applySettlement = async ({ eventId, fallbackPolicy, session }) => {
  const currentEvent = await ProviderPaymentEvent.findById(eventId).session(session);
  if (!currentEvent) throw new Error('Persisted VNPay payment event disappeared');
  // Mọi giá trị lấy từ dữ liệu callback đã lưu, nên phục hồi không cần request gốc.
  const { booking: bookingId, orderId, transactionNo, bankCode } = currentEvent;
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

  // Lệnh tạo trước đây (ví dụ giữ chỗ 500.000đ cho đơn có tiền thuê thấp hơn) trả nhiều hơn tiền thuê:
  // không tính vào đơn, không cắt bớt; ghi đủ số tiền đã nhận và chuyển đối soát.
  if (getEventAllocation(current, currentEvent).rental > current.finalAmount) {
    currentEvent.status = 'reconciliation_required';
    currentEvent.reconciliationReason = 'payment_exceeds_rental';
    await currentEvent.save({ session });
    await recordOnlinePayment({ booking: current, event: currentEvent, reason: 'payment_exceeds_rental', session });
    await markNeedsReview(bookingId, 'payment_exceeds_rental', session);
    return { outcome: 'reconciliation_required', newlySettled: false };
  }

  // Chuyến đã qua thì không tự xác nhận đơn, giữ tiền để Admin đối soát.
  if (hasRentalEnded(current)) {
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
  // Ghi đúng lúc khách trả theo cổng (dù chốt muộn), không kéo dài thời gian hủy miễn phí.
  // providerPaidAt là lúc nhận callback đầu tiên nếu payDate thiếu hoặc sai.
  current.paidAt = currentEvent.providerPaidAt || new Date();
  // Đơn chưa từng thu tiền nên sổ thu chi của nó đầy đủ kể từ lần chốt này.
  current.ledgerVersion = 1;
  // Chỉ lưu một lần: điều khoản của đơn không đổi theo các khoản thanh toán sau.
  if (!current.refundPolicySnapshot) current.refundPolicySnapshot = currentEvent.refundPolicySnapshot || fallbackPolicy;
  await current.save({ session });
  await redeemCouponForBooking({ bookingId, session });

  currentEvent.status = 'settled';
  currentEvent.reconciliationReason = undefined;
  await currentEvent.save({ session });
  await recordOnlinePayment({ booking: current, event: currentEvent, session });
  return { outcome: 'settled', newlySettled: true };
};

const addAttempt = (eventId, attempt, session) => ProviderPaymentEvent.updateOne(
  { _id: eventId },
  { $push: { recoveryAttempts: { $each: [{ at: new Date(), ...attempt }], $slice: -50 } } },
  { session }
);

const settleReceivedEvent = async (eventId, recovery) => {
  try {
    // Chỉ lệnh checkout tạo trước D3b.7 (không có bản lưu) mới đọc chính sách đang áp dụng.
    const order = await ProviderPaymentEvent.findById(eventId).select('purpose refundPolicySnapshot').lean();
    const fallbackPolicy = order?.purpose === 'balance' || order?.refundPolicySnapshot
      ? undefined
      : await getRefundPolicySnapshot();
    return await runCouponTransaction(async (session) => {
      if (recovery) {
        const stored = await ProviderPaymentEvent.findById(eventId).select('status').session(session).lean();
        if (stored.status !== 'received') return { outcome: stored.status, newlySettled: false, alreadyProcessed: true };
      }
      const result = await applySettlement({ eventId, fallbackPolicy, session });
      if (recovery) {
        await addAttempt(eventId, {
          source: 'admin', ...recovery,
          outcome: result.outcome === 'reconciliation_required' ? 'reconciliation_required' : 'settled'
        }, session);
      }
      return result;
    });
  } catch (error) {
    // Ghi ngoài transaction đã hủy. Lỗi ghi nhật ký không được che mất lỗi gốc.
    await addAttempt(eventId, {
      source: recovery ? 'admin' : 'callback', ...recovery, outcome: 'failed', detail: String(error.message).slice(0, 500)
    }).catch((auditError) => console.error('Could not record settlement failure:', auditError));
    throw error;
  }
};

export class RecoveryError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// Chỉ phục hồi giao dịch cổng đã xác nhận thành công mà chưa chốt. Không sửa dữ liệu callback đã lưu.
export const recoverReceivedPayment = async ({ bookingId, eventId, actorId, reason }) => {
  const event = await ProviderPaymentEvent.findOne({ _id: eventId, booking: bookingId }).lean();
  if (!event) throw new RecoveryError(404, 'not_found', 'Không tìm thấy giao dịch của đơn này.');
  if (['settled', 'reconciliation_required'].includes(event.status)) {
    return { outcome: event.status, alreadyProcessed: true, reconciliationReason: event.reconciliationReason ?? null };
  }
  if (event.status !== 'received') {
    throw new RecoveryError(409, 'not_recoverable', 'Giao dịch chưa được cổng thanh toán xác nhận thành công.');
  }
  if (event.responseCode !== '00' || !event.transactionNo) {
    throw new RecoveryError(409, 'missing_success_evidence', 'Dữ liệu callback đã lưu không đủ chứng minh giao dịch thành công.');
  }

  let settlement;
  try {
    settlement = await settleReceivedEvent(event._id, { by: actorId, reason });
  } catch (error) {
    console.error('Payment recovery failed:', error);
    throw new RecoveryError(500, 'settlement_failed', 'Chưa chốt được giao dịch. Lỗi đã được ghi vào nhật ký phục hồi.');
  }
  if (settlement.newlySettled && !settlement.balance) {
    // Tiền đã chốt: lỗi email/mã giảm giá không được báo thành phục hồi thất bại.
    await runSettlementSideEffects(event.booking).catch((error) => console.error('Settlement side effects failed:', error));
  }
  const stored = await ProviderPaymentEvent.findById(event._id).select('status reconciliationReason').lean();
  return {
    outcome: stored.status,
    alreadyProcessed: Boolean(settlement.alreadyProcessed),
    reconciliationReason: stored.reconciliationReason ?? null
  };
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

  // Bằng chứng callback chỉ ghi một lần: lần gửi lại không thay ngân hàng hay giờ trả đã lưu.
  await ProviderPaymentEvent.updateOne(
    { _id: event._id, status: { $nin: ['received', 'settled', 'reconciliation_required'] } },
    { $set: {
      responseCode, transactionNo, bankCode, status: 'received',
      providerPaidAt: parseVnpayDate(payDate) || new Date()
    } }
  );
  // Hai callback có thể cùng qua bước kiểm tra phía trên; chỉ mã giao dịch đã được lưu mới được đi tiếp.
  const stored = await ProviderPaymentEvent.findById(event._id).select('transactionNo').lean();
  if (stored?.transactionNo !== transactionNo) {
    throw new Error('VNPay order was reported with conflicting transaction numbers');
  }

  const settlement = await settleReceivedEvent(event._id);

  if (settlement.newlySettled && !settlement.balance) await runSettlementSideEffects(bookingId);
  return { outcome: settlement.outcome, settled: settlement.newlySettled };
};
