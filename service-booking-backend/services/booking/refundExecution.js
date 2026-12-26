import mongoose from 'mongoose';
import Booking from '../../models/Booking.js';
import BookingPaymentRecord from '../../models/BookingPaymentRecord.js';
import ProviderPaymentEvent from '../../models/ProviderPaymentEvent.js';
import { runCouponTransaction } from '../couponReservationService.js';
import { buildRefundPreview, REFUND_CAUSES } from './refundPolicy.js';
import { getBookingRefundPolicy } from './refundPolicyStore.js';
import { RefundError } from './refundErrors.js';

// Admin hủy đơn đã thanh toán và hoàn tiền thuê. Mọi thao tác đều ghi vào document đơn trong cùng transaction,
// nên hai yêu cầu đồng thời (hoặc hoàn tiền với bàn giao / thu tiền / callback) chạy lần lượt.
// Mã giảm giá đã dùng không được trả lại; tiền thế chấp không được đụng tới (D4).
const RESOLUTIONS = ['completed', 'failed', 'cancelled'];

// Chỉ giao dịch của cổng giả lập được hoàn tất ngay; nhận biết từ dữ liệu giao dịch gốc, không từ biến môi trường.
const findMockEventIds = async (records, session) => {
  const ids = records.map((record) => record.providerEvent).filter(Boolean);
  const events = await ProviderPaymentEvent.find({ _id: { $in: ids }, bankCode: 'MOCK', transactionNo: /^MOCK-/ })
    .select('_id').session(session).lean();
  return new Set(events.map((event) => String(event._id)));
};

const validateRequest = ({ cause, reason, expectedRefundAmount, idempotencyKey }) => {
  if (!REFUND_CAUSES.includes(cause)) throw new RefundError('invalid_cause');
  if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(idempotencyKey)) {
    throw new RefundError('invalid_idempotency_key');
  }
  if (!Number.isSafeInteger(expectedRefundAmount) || expectedRefundAmount < 0) throw new RefundError('invalid_expected_amount');
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (text.length < 5 || text.length > 500) throw new RefundError('reason_required');
  return text;
};

// Đơn chỉ được coi là "đã hoàn tiền" khi mọi khoản phải hoàn đã hoàn xong thật.
const refreshPaymentStatus = (booking, records) => {
  const rentalRefunds = records.filter((record) => record.component === 'rental' && record.type === 'refund');
  const done = rentalRefunds.filter((record) => record.status === 'completed')
    .reduce((total, record) => total + record.amount, 0);
  const { refundTotal } = booking.cancellation;
  const settled = refundTotal > 0 && done >= refundTotal && !rentalRefunds.some((record) => record.status === 'pending');
  booking.paymentStatus = settled ? 'refunded' : 'paid';
};

const loadRecords = (bookingId, session) => BookingPaymentRecord.find({ booking: bookingId }).session(session).lean();

export const executeRefund = async ({ bookingId, actorId, cause, reason, expectedRefundAmount, idempotencyKey }) => {
  const text = validateRequest({ cause, reason, expectedRefundAmount, idempotencyKey });
  if (!mongoose.isValidObjectId(bookingId)) throw new RefundError('not_found');

  return runCouponTransaction(async (session) => {
    const booking = await Booking.findById(bookingId).session(session);
    if (!booking) throw new RefundError('not_found');
    const keyPrefix = `refund:${booking._id}:${idempotencyKey}:`;
    const records = await loadRecords(booking._id, session);

    // Gửi lại đúng yêu cầu đã thực hiện (bấm đúp, mạng chậm): trả kết quả cũ, không hoàn lần hai.
    const previous = booking.cancellation?.requests?.find((item) => item.key === idempotencyKey);
    if (previous) {
      if (booking.cancellation.cause !== cause || previous.expectedRefundAmount !== expectedRefundAmount) {
        throw new RefundError('idempotency_conflict');
      }
      const refunds = records.filter((record) => record.idempotencyKey?.startsWith(keyPrefix));
      return { alreadyExecuted: true, booking, refunds };
    }

    const cancelled = booking.status === 'cancelled';
    const policy = cancelled ? undefined : getBookingRefundPolicy(booking);
    if (policy === null) throw new RefundError('policy_invalid');
    const received = await ProviderPaymentEvent.exists({ booking: booking._id, status: 'received' }).session(session);
    const now = new Date();
    const result = buildRefundPreview({
      booking, records, cause, now, policy, hasReceivedPayment: Boolean(received)
    });
    if (!result.ok) throw new RefundError(result.code);
    const { preview } = result;
    if (preview.refundAmount !== expectedRefundAmount) throw new RefundError('amount_changed');

    const sources = new Map(records.map((record) => [String(record._id), record]));
    const mockEvents = await findMockEventIds(
      preview.allocations.map((item) => sources.get(item.recordId)), session
    );
    const rows = preview.allocations.map((item, index) => {
      const source = sources.get(item.recordId);
      return {
        booking: booking._id,
        component: 'rental',
        type: 'refund',
        amount: item.refundAmount,
        method: source.method,
        status: mockEvents.has(String(source.providerEvent)) ? 'completed' : 'pending',
        occurredAt: now,
        recordedBy: actorId,
        reason: text,
        parentRecord: source._id,
        idempotencyKey: `${keyPrefix}${index}`
      };
    });
    const refunds = rows.length ? await BookingPaymentRecord.create(rows, { session, ordered: true }) : [];

    if (!cancelled) {
      booking.status = 'cancelled';
      booking.cancellation = {
        cause, reason: text, feePercent: preview.feePercent, rentalContractAmount: preview.rentalContractAmount,
        policyFee: preview.policyFee, cancellationFee: preview.cancellationFee,
        refundTotal: preview.refundTotal, by: actorId, at: now, requests: []
      };
    }
    booking.cancellation.requests.push({ key: idempotencyKey, expectedRefundAmount, at: now });
    booking.cancellation.updatedAt = now;
    refreshPaymentStatus(booking, await loadRecords(booking._id, session));
    await booking.save({ session });

    return { alreadyExecuted: false, booking, refunds, preview };
  });
};

// Admin xác nhận kết quả một lệnh hoàn đang chờ. failed/cancelled giải phóng số tiền để hoàn lại bằng lệnh mới.
export const resolveRefund = async ({ bookingId, recordId, actorId, status, note }) => {
  if (!RESOLUTIONS.includes(status)) throw new RefundError('invalid_refund_status');
  if (note !== undefined && note !== null && (typeof note !== 'string' || note.length > 500)) {
    throw new RefundError('invalid_note');
  }
  if (!mongoose.isValidObjectId(bookingId) || !mongoose.isValidObjectId(recordId)) throw new RefundError('refund_not_found');

  return runCouponTransaction(async (session) => {
    const booking = await Booking.findById(bookingId).session(session);
    const record = await BookingPaymentRecord.findOne({ _id: recordId, booking: bookingId, type: 'refund' }).session(session);
    if (!booking?.cancellation || !record) throw new RefundError('refund_not_found');
    if (record.status === status) return { alreadyResolved: true, booking, refund: record };
    if (record.status !== 'pending') throw new RefundError('refund_already_resolved');

    const now = new Date();
    record.status = status;
    record.resolvedBy = actorId;
    record.resolvedAt = now;
    record.resolutionNote = note?.trim() || undefined;
    if (status === 'completed') record.occurredAt = now;
    await record.save({ session });

    booking.cancellation.updatedAt = now;
    refreshPaymentStatus(booking, await loadRecords(booking._id, session));
    await booking.save({ session });
    return { alreadyResolved: false, booking, refund: record };
  });
};
