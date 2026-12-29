import crypto from 'node:crypto';
import mongoose from 'mongoose';
import Booking from '../../models/Booking.js';
import ProviderPaymentEvent from '../../models/ProviderPaymentEvent.js';
import { releaseCouponForBooking, runCouponTransaction } from '../couponReservationService.js';
import { loadReconciliations } from './reconciliationQueries.js';
import { findConflictingPaidBooking } from './vehicleAvailability.js';

// Đóng đối soát (D3b.3): gỡ needsReview khi không còn blocker; pending có thể được hủy cùng transaction.
// Không đổi trạng thái thanh toán, trạng thái giao dịch hay sổ thu chi.

export class ClosureError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const sha256 = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const id = (value) => (value === undefined || value === null ? null : String(value));

// Những dữ liệu Admin đã nhìn để quyết định. Bất kỳ thay đổi nào làm token đổi.
export const buildSnapshot = ({ booking, events, records, assessment }) => ({
  booking: {
    status: booking.status,
    paymentStatus: booking.paymentStatus,
    needsReview: Boolean(booking.needsReview),
    reviewReason: booking.reviewReason ?? null,
    ledgerVersion: booking.ledgerVersion ?? null,
    paidAt: booking.paidAt ?? null,
    cancellation: booking.cancellation ? {
      cause: booking.cancellation.cause ?? null,
      refundTotal: booking.cancellation.refundTotal ?? null
    } : null,
    vehicle: id(booking.vehicle),
    pickupDate: booking.pickupDate ?? null,
    returnDate: booking.returnDate ?? null,
    updatedAt: booking.updatedAt ?? null
  },
  events: events.map((event) => ({
    id: id(event._id), status: event.status, amount: event.amount,
    purpose: event.purpose ?? null,
    allocation: event.allocation ? {
      rental: event.allocation.rental ?? null,
      deposit: event.allocation.deposit ?? null
    } : null,
    transactionNo: event.transactionNo ?? null,
    reconciliationReason: event.reconciliationReason ?? null,
    updatedAt: event.updatedAt ?? null
  })),
  records: records.map((record) => ({
    id: id(record._id), type: record.type, component: record.component,
    status: record.status, amount: record.amount, method: record.method ?? null,
    providerEvent: id(record.providerEvent), parentRecord: id(record.parentRecord),
    updatedAt: record.updatedAt ?? null
  })),
  conflicts: assessment.conditions.find((condition) => condition.code === 'vehicle_conflict')?.details.bookingIds || []
});

export const snapshotToken = (data) => sha256(buildSnapshot(data));

const readText = (value, code, message) => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length < 5 || text.length > 500) throw new ClosureError(400, code, message);
  return text;
};

export const parseClosureRequest = (body = {}) => {
  const { reason, snapshot, idempotencyKey, verification, cancelPendingBooking } = body || {};
  if (cancelPendingBooking !== undefined && typeof cancelPendingBooking !== 'boolean') {
    throw new ClosureError(400, 'invalid_pending_cancellation', 'Lựa chọn hủy đơn chờ không hợp lệ.');
  }
  if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(idempotencyKey)) {
    throw new ClosureError(400, 'invalid_idempotency_key', 'Thiếu hoặc sai mã chống gửi trùng.');
  }
  if (typeof snapshot !== 'string' || !/^[a-f0-9]{64}$/.test(snapshot)) {
    throw new ClosureError(400, 'invalid_snapshot', 'Thiếu phiên bản dữ liệu đã xem.');
  }
  const parsed = {
    idempotencyKey, snapshot,
    reason: readText(reason, 'reason_required', 'Lý do đóng đối soát phải từ 5 đến 500 ký tự.'),
    cancelPendingBooking: cancelPendingBooking === true
  };
  if (verification !== undefined && verification !== null) {
    const { eventIds } = verification;
    const valid = Array.isArray(eventIds) && eventIds.length > 0 && eventIds.length <= 100
      && eventIds.every((value) => typeof value === 'string' && mongoose.isValidObjectId(value))
      && new Set(eventIds).size === eventIds.length;
    if (!valid) throw new ClosureError(400, 'invalid_verification', 'Danh sách giao dịch xác minh không hợp lệ.');
    parsed.verification = {
      eventIds: [...eventIds].sort(),
      reason: readText(verification.reason, 'verification_reason_required', 'Lý do xác minh phải từ 5 đến 500 ký tự.')
    };
  }
  return parsed;
};

// hooks chỉ dùng cho test (chèn callback đúng giữa transaction); request không truyền được.
export const closeReconciliation = async ({ bookingId, actorId, body, hooks = {} }) => {
  const request = parseClosureRequest(body);
  if (!mongoose.isValidObjectId(bookingId)) throw new ClosureError(400, 'invalid_booking_id', 'Mã đơn không hợp lệ');
  const requestHash = sha256([
    id(actorId), request.reason, request.snapshot, request.verification ?? null, request.cancelPendingBooking
  ]);

  return runCouponTransaction(async (session) => {
    const booking = await Booking.findById(bookingId).select('+reviewResolutions').session(session).lean();
    if (!booking) throw new ClosureError(404, 'not_found', 'Không tìm thấy đơn đặt xe');

    const previous = booking.reviewResolutions?.find((item) => item.key === request.idempotencyKey);
    if (previous) {
      if (previous.requestHash !== requestHash) {
        throw new ClosureError(409, 'idempotency_conflict', 'Mã chống gửi trùng đã được dùng cho yêu cầu khác.');
      }
      // Trả đúng kết quả cũ, kể cả khi đơn đã bị gắn cờ lại sau đó.
      return { alreadyClosed: true, needsReview: Boolean(booking.needsReview), resolution: previous };
    }
    if (!booking.needsReview) throw new ClosureError(409, 'not_flagged', 'Đơn không còn ở trạng thái cần xử lý.');

    // Khóa lịch xe như lúc chốt thanh toán, để không đơn nào được xác nhận chèn vào khi đang đóng.
    if (['confirmed', 'ongoing'].includes(booking.status) || (booking.status === 'pending' && booking.paymentStatus === 'paid')) {
      await findConflictingPaidBooking({
        vehicleId: booking.vehicle, pickupDate: booking.pickupDate, returnDate: booking.returnDate,
        excludeBookingId: booking._id, session
      });
    }

    // Đánh giá lại toàn bộ trong transaction; không dùng kết quả nào từ client.
    const [data] = await loadReconciliations([booking], session);
    const token = snapshotToken(data);
    if (token !== request.snapshot) {
      throw new ClosureError(409, 'state_changed', 'Dữ liệu đã thay đổi sau khi bạn xem. Hãy tải lại và kiểm tra.');
    }
    const { conditions, money } = data.assessment;
    const cancelPending = request.cancelPendingBooking;
    if (cancelPending && booking.status !== 'pending') {
      throw new ClosureError(409, 'pending_cancellation_not_applicable', 'Chỉ có thể hủy booking đang pending trong thao tác này.');
    }
    if (cancelPending && (
      booking.paymentStatus === 'paid'
      || money.rental.applied.total.collected > 0
      || money.deposit.applied.total.collected > 0
    )) {
      throw new ClosureError(409, 'pending_cancellation_unsafe', 'Booking pending vẫn có khoản tiền đã áp dụng; cần xử lý theo quy trình hủy và hoàn tiền riêng.');
    }
    const blockers = conditions.filter((condition) => !condition.requiresAdminVerification
      && !(cancelPending && condition.code === 'booking_still_pending'));
    if (blockers.length) {
      throw new ClosureError(409, 'review_blocked', 'Chưa thể đóng đối soát vì còn điều kiện chưa đạt.', { conditions: blockers });
    }
    const verifiable = conditions.filter((condition) => condition.requiresAdminVerification);
    const unverified = verifiable.flatMap((condition) => condition.details.eventIds).sort();
    if (unverified.length && !request.verification) {
      throw new ClosureError(409, 'verification_required', 'Cần xác minh các lệnh thanh toán chưa có kết quả chắc chắn.', { eventIds: unverified });
    }
    if (request.verification && request.verification.eventIds.join() !== unverified.join()) {
      throw new ClosureError(409, 'verification_mismatch', 'Danh sách giao dịch xác minh không khớp dữ liệu hiện tại.', { eventIds: unverified });
    }
    await hooks.afterAssessment?.();

    const now = new Date();
    const resolution = {
      key: request.idempotencyKey,
      requestHash,
      by: actorId,
      at: now,
      reason: request.reason,
      reviewReason: booking.reviewReason ?? null,
      ...(request.verification ? {
        verification: { by: actorId, at: now, reason: request.verification.reason, eventIds: request.verification.eventIds }
      } : {}),
      snapshotToken: token,
      snapshot: { ...buildSnapshot(data), money },
      result: {
        outcome: cancelPending ? 'cancelled' : 'closed',
        ...(cancelPending ? { bookingStatus: 'cancelled' } : {}),
        verifiedConditions: verifiable.map((condition) => condition.code)
      }
    };

    // Chạm vào các giao dịch (không đổi status) để callback đến trong lúc này phải chờ transaction kết thúc,
    // hoặc làm transaction này chạy lại và thấy dữ liệu mới.
    await ProviderPaymentEvent.updateMany(
      { booking: booking._id }, { $set: { updatedAt: now } }, { session, timestamps: false }
    );
    const updated = await Booking.updateOne(
      {
        _id: booking._id,
        needsReview: true,
        ...(cancelPending ? { status: 'pending', paymentStatus: { $ne: 'paid' } } : {})
      },
      {
        $set: { needsReview: false, ...(cancelPending ? { status: 'cancelled' } : {}) },
        $unset: { reviewReason: 1 },
        $push: { reviewResolutions: resolution }
      },
      { session }
    );
    if (updated.modifiedCount !== 1) {
      throw new ClosureError(409, 'state_changed', 'Dữ liệu đã thay đổi sau khi bạn xem. Hãy tải lại và kiểm tra.');
    }
    if (cancelPending) {
      await releaseCouponForBooking({ bookingId: booking._id, session });
    }
    await hooks.beforeCommit?.();
    return { alreadyClosed: false, needsReview: false, resolution };
  });
};

// Phần trả cho Admin: bỏ mã chống gửi trùng.
export const toHistoryEntry = (entry) => {
  const view = { ...entry };
  delete view.key;
  delete view.requestHash;
  return view;
};
