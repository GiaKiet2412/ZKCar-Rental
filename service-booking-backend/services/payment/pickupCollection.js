import Booking from '../../models/Booking.js';
import BookingPaymentRecord, { LEDGER_COMPONENTS } from '../../models/BookingPaymentRecord.js';
import { runCouponTransaction } from '../couponReservationService.js';
import { findUnappliedEventIds } from '../booking/unappliedMoney.js';
import { getBalanceBlockReason, planBalancePayment, getBookingFinancialSummary } from './bookingLedger.js';

// Admin ghi nhận khoản khách trả thêm khi nhận xe (tiền mặt / chuyển khoản).
// Số tiền KHÔNG do admin nhập: hệ thống tự tính đúng phần còn thiếu của từng khoản (tiền thuê, thế chấp);
// admin chỉ xác nhận lại con số đang thấy (expectedAmount) và chọn hình thức thu.
export const COLLECTION_METHODS = ['cash', 'transfer'];

export class CollectionError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const BLOCKED = {
  needs_review: [409, 'Đơn đang ở trạng thái "Cần xử lý", hãy xử lý đơn trước khi ghi nhận thu tiền.'],
  not_payable: [400, 'Chỉ ghi nhận thu tiền cho đơn đã xác nhận và đã thanh toán.'],
  legacy_booking: [409, 'Đơn được tạo trước khi có sổ thu chi nên chưa ghi nhận thu tiền bằng cách này.'],
  nothing_due: [400, 'Đơn không còn khoản nào cần thu.']
};
const fail = (code) => new CollectionError(BLOCKED[code][0], code, BLOCKED[code][1]);

export const parseCollectionInput = ({ method, idempotencyKey, expectedAmount, note } = {}) => {
  if (!COLLECTION_METHODS.includes(method)) throw new CollectionError(400, 'invalid_method', 'Hình thức thu phải là tiền mặt hoặc chuyển khoản.');
  // Khóa chống trùng: mỗi lần mở form tạo một khóa; được ghép thêm tên khoản để thành khóa duy nhất của từng dòng sổ.
  if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(idempotencyKey)) {
    throw new CollectionError(400, 'invalid_idempotency_key', 'Thiếu hoặc sai mã chống gửi trùng.');
  }
  if (!Number.isSafeInteger(expectedAmount) || expectedAmount <= 0) {
    throw new CollectionError(400, 'invalid_expected_amount', 'Thiếu số tiền cần thu để xác nhận.');
  }
  if (note !== undefined && note !== null && (typeof note !== 'string' || note.length > 500)) {
    throw new CollectionError(400, 'invalid_note', 'Ghi chú tối đa 500 ký tự.');
  }
  return { method, idempotencyKey, expectedAmount, note: note ? note.trim() : undefined };
};

export const collectBalanceAtPickup = async ({ bookingId, actorId, ...input }) => {
  const { method, idempotencyKey, expectedAmount, note } = parseCollectionInput(input);

  return runCouponTransaction(async (session) => {
    // Gửi lại cùng một yêu cầu (bấm đúp, mạng chậm): trả kết quả đã ghi, không thu lần hai.
    const keys = LEDGER_COMPONENTS.map((component) => `${idempotencyKey}:${component}`);
    const existing = await BookingPaymentRecord.find({ idempotencyKey: { $in: keys } }).session(session).lean();
    if (existing.length) {
      if (existing.some((record) => record.booking.toString() !== String(bookingId))) {
        throw new CollectionError(409, 'idempotency_conflict', 'Mã chống gửi trùng đã được dùng cho đơn khác.');
      }
      const done = await Booking.findById(bookingId).session(session);
      return { alreadyRecorded: true, booking: done, summary: await getBookingFinancialSummary(done, { session }) };
    }

    const booking = await Booking.findById(bookingId).session(session);
    if (!booking) throw new CollectionError(404, 'not_found', 'Không tìm thấy đơn đặt xe.');
    const blocked = getBalanceBlockReason(booking);
    if (blocked) throw fail(blocked);

    const records = await BookingPaymentRecord.find({ booking: booking._id }).session(session).lean();
    const plan = planBalancePayment(booking, records, await findUnappliedEventIds(booking._id, session));
    if (!plan.ok) throw fail(plan.code);
    if (plan.amount !== expectedAmount) {
      throw new CollectionError(409, 'amount_changed', 'Số tiền còn thiếu đã thay đổi, vui lòng tải lại đơn rồi thử lại.');
    }

    const rows = LEDGER_COMPONENTS
      .filter((component) => plan.allocation[component] > 0)
      .map((component) => ({
        booking: booking._id,
        component,
        type: 'payment',
        amount: plan.allocation[component],
        method,
        status: 'completed',
        recordedBy: actorId,
        reason: note,
        idempotencyKey: `${idempotencyKey}:${component}`
      }));
    await BookingPaymentRecord.create(rows, { session, ordered: true });

    // Thu đủ cả hai khoản: số liệu hiển thị của đơn phản ánh đã thu đủ.
    booking.paidAmount = (booking.paidAmount || 0) + plan.amount;
    booking.remainingAmount = 0;
    booking.paymentType = 'full';
    await booking.save({ session });

    return { alreadyRecorded: false, booking, summary: await getBookingFinancialSummary(booking, { session }) };
  });
};
