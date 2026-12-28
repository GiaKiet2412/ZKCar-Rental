import mongoose from 'mongoose';
import Booking from '../../models/Booking.js';
import BookingPaymentRecord from '../../models/BookingPaymentRecord.js';
import ProviderPaymentEvent from '../../models/ProviderPaymentEvent.js';
import { runCouponTransaction } from '../couponReservationService.js';
import { allocateNewestFirst, buildRefundPreview, readRentalLedger, REFUND_CAUSES } from './refundPolicy.js';
import { findUnappliedEventIds, splitLedger } from './unappliedMoney.js';
import { getBookingRefundPolicy } from './refundPolicyStore.js';
import { hasUnrecordedPayment, summarizeLedger } from '../payment/bookingLedger.js';
import { RefundError } from './refundErrors.js';

// Admin hủy đơn đã thanh toán và hoàn tiền thuê, hoặc hoàn khoản tiền chưa áp dụng vào đơn. Mọi thao tác đều ghi vào document đơn trong cùng transaction,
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

const validateRequest = ({ reason, expectedRefundAmount, idempotencyKey }) => {
  if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(idempotencyKey)) {
    throw new RefundError('invalid_idempotency_key');
  }
  if (!Number.isSafeInteger(expectedRefundAmount) || expectedRefundAmount < 0) throw new RefundError('invalid_expected_amount');
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (text.length < 5 || text.length > 500) throw new RefundError('reason_required');
  return text;
};

// Đơn chỉ được coi là "đã hoàn tiền" khi toàn bộ tiền đã thu (kể cả thế chấp) đã hoàn xong thật.
// Hoàn một phần giữ trạng thái thanh toán cũ. Đơn trả tiền trước khi có sổ cũng giữ nguyên: sổ chỉ có các khoản
// đến sau, hoàn hết chúng không có nghĩa là đã hoàn khoản gốc.
const refreshPaymentStatus = (booking, records) => {
  if (hasUnrecordedPayment(booking)) return;
  const total = (type, status) => records.filter((record) => record.type === type && record.status === status)
    .reduce((sum, record) => sum + record.amount, 0);
  const done = total('refund', 'completed');
  const settled = done > 0 && done >= total('payment', 'completed') && total('refund', 'pending') === 0;
  if (settled) booking.paymentStatus = 'refunded';
  else if (booking.paymentStatus === 'refunded') booking.paymentStatus = 'paid';
};

const loadRecords = (bookingId, session) => BookingPaymentRecord.find({ booking: bookingId }).session(session).lean();

// Một dòng hoàn cho mỗi khoản thu gốc; chỉ giao dịch cổng giả lập hoàn tất ngay.
const createRefundRows = async ({ booking, records, allocations, keyPrefix, actorId, reason, now, session }) => {
  if (!allocations.length) return [];
  const sources = new Map(records.map((record) => [String(record._id), record]));
  const mockEvents = await findMockEventIds(allocations.map((item) => sources.get(item.recordId)), session);
  const rows = allocations.map((item, index) => {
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
      reason,
      parentRecord: source._id,
      idempotencyKey: `${keyPrefix}${index}`
    };
  });
  return BookingPaymentRecord.create(rows, { session, ordered: true });
};

const hasReceivedEvent = (bookingId, session) => ProviderPaymentEvent
  .exists({ booking: bookingId, status: 'received' }).session(session);

export const executeRefund = async ({ bookingId, actorId, cause, reason, expectedRefundAmount, idempotencyKey }) => {
  if (!REFUND_CAUSES.includes(cause)) throw new RefundError('invalid_cause');
  const text = validateRequest({ reason, expectedRefundAmount, idempotencyKey });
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
    const received = await hasReceivedEvent(booking._id, session);
    const unappliedIds = await findUnappliedEventIds(booking._id, session);
    const now = new Date();
    const result = buildRefundPreview({
      booking, records: splitLedger(records, unappliedIds).applied, cause, now, policy,
      hasReceivedPayment: Boolean(received), reviewExplained: unappliedIds.size > 0
    });
    if (!result.ok) throw new RefundError(result.code);
    const { preview } = result;
    if (preview.refundAmount !== expectedRefundAmount) throw new RefundError('amount_changed');

    const refunds = await createRefundRows({
      booking, records, allocations: preview.allocations, keyPrefix, actorId, reason: text, now, session
    });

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

// Số tiền thuê chưa áp dụng vào đơn còn có thể hoàn. Phần thế chấp trong các giao dịch đó chỉ được báo ra (D4).
const planUnappliedRefund = (booking, records, unappliedIds) => {
  if (!unappliedIds.size) return { ok: false, code: 'no_unapplied_payment' };
  const { unapplied } = splitLedger(records, unappliedIds);
  if (!unapplied.length) return { ok: false, code: 'no_unapplied_payment' };
  const ledger = readRentalLedger(unapplied);
  if (!ledger) return { ok: false, code: 'ledger_inconsistent' };
  const refundAmount = ledger.collected - ledger.refunded;
  const { allocations, left } = allocateNewestFirst(ledger.sources, refundAmount);
  if (left !== 0) return { ok: false, code: 'ledger_inconsistent' };
  return {
    ok: true,
    plan: {
      reviewReason: booking.reviewReason ?? null,
      rentalCollected: ledger.collected,
      rentalRefunded: ledger.refunded,
      depositUnapplied: summarizeLedger(booking, unapplied).deposit.held,
      refundAmount,
      allocations
    }
  };
};

export const previewUnappliedRefund = async (bookingId) => {
  if (!mongoose.isValidObjectId(bookingId)) throw new RefundError('not_found');
  const booking = await Booking.findById(bookingId).lean();
  if (!booking) throw new RefundError('not_found');
  if (await hasReceivedEvent(booking._id, null)) throw new RefundError('payment_processing');
  const result = planUnappliedRefund(booking, await loadRecords(booking._id, null), await findUnappliedEventIds(booking._id));
  if (!result.ok) throw new RefundError(result.code);
  return result.plan;
};

// Hoàn đúng phần tiền thuê khách đã trả mà không được tính vào đơn. Không đổi trạng thái đơn, không gỡ cờ needsReview.
export const executeUnappliedRefund = async ({ bookingId, actorId, reason, expectedRefundAmount, idempotencyKey }) => {
  const text = validateRequest({ reason, expectedRefundAmount, idempotencyKey });
  if (!mongoose.isValidObjectId(bookingId)) throw new RefundError('not_found');

  return runCouponTransaction(async (session) => {
    const booking = await Booking.findById(bookingId).session(session);
    if (!booking) throw new RefundError('not_found');
    const keyPrefix = `refund-unapplied:${booking._id}:${idempotencyKey}:`;
    const records = await loadRecords(booking._id, session);

    const previous = records.filter((record) => record.idempotencyKey?.startsWith(keyPrefix));
    if (previous.length) {
      if (previous.reduce((sum, record) => sum + record.amount, 0) !== expectedRefundAmount) {
        throw new RefundError('idempotency_conflict');
      }
      return { alreadyExecuted: true, booking, refunds: previous };
    }

    if (await hasReceivedEvent(booking._id, session)) throw new RefundError('payment_processing');
    const result = planUnappliedRefund(booking, records, await findUnappliedEventIds(booking._id, session));
    if (!result.ok) throw new RefundError(result.code);
    const { plan } = result;
    if (plan.refundAmount === 0) throw new RefundError('nothing_to_refund');
    if (plan.refundAmount !== expectedRefundAmount) throw new RefundError('amount_changed');

    const now = new Date();
    const refunds = await createRefundRows({
      booking, records, allocations: plan.allocations, keyPrefix, actorId, reason: text, now, session
    });
    refreshPaymentStatus(booking, await loadRecords(booking._id, session));
    await booking.save({ session });
    // Luôn ghi vào document đơn để hai yêu cầu đồng thời xung đột với nhau và chạy lần lượt.
    await Booking.updateOne({ _id: booking._id }, { $set: { updatedAt: now } }, { session });

    return { alreadyExecuted: false, booking, refunds };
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
    if (!booking || !record) throw new RefundError('refund_not_found');
    if (record.status === status) return { alreadyResolved: true, booking, refund: record };
    if (record.status !== 'pending') throw new RefundError('refund_already_resolved');
    if (status === 'completed' && !(typeof note === 'string' && note.trim())) {
      throw new RefundError('resolution_note_required');
    }

    const now = new Date();
    record.status = status;
    record.resolvedBy = actorId;
    record.resolvedAt = now;
    record.resolutionNote = note?.trim() || undefined;
    if (status === 'completed') record.occurredAt = now;
    await record.save({ session });

    if (booking.cancellation) booking.cancellation.updatedAt = now;
    refreshPaymentStatus(booking, await loadRecords(booking._id, session));
    await booking.save({ session });
    await Booking.updateOne({ _id: booking._id }, { $set: { updatedAt: now } }, { session });
    return { alreadyResolved: false, booking, refund: record };
  });
};
