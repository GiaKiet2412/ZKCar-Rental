import { isLedgerComplete } from '../payment/bookingLedger.js';

// Chính sách hoàn tiền thuê khi hủy đơn đã thanh toán. Hàm thuần: không đọc, không ghi dữ liệu.
// Chỉ tính trên tiền thuê thực thu trong sổ; tiền thế chấp không thuộc chính sách này (D4).
export const REFUND_CAUSES = ['customer', 'owner', 'system'];
export const FULL_REFUND_HOURS = 24;
export const LATE_REFUND_PERCENT = 80;

const HOUR = 60 * 60 * 1000;
const sum = (rows) => rows.reduce((total, row) => total + row.amount, 0);
const time = (value) => new Date(value || 0).getTime();

// Phí hủy là phần tiền đã thu không được hoàn, nên khách không bao giờ phải trả thêm.
const getRefundPercent = ({ booking, cause, now }) => {
  if (cause !== 'customer') return 100;
  return time(booking.pickupDate) - now.getTime() >= FULL_REFUND_HOURS * HOUR ? 100 : LATE_REFUND_PERCENT;
};

const getBlockReason = ({ booking, cause, now, hasReceivedPayment }) => {
  if (booking.needsReview) return 'needs_review';
  if (booking.status === 'cancelled') return 'booking_already_cancelled';
  if (!['pending', 'confirmed'].includes(booking.status)) return 'booking_not_cancellable';
  if (hasReceivedPayment) return 'payment_processing';
  if (booking.paymentStatus !== 'paid') return 'not_paid';
  // Đơn thanh toán trước khi có sổ: không biết chính xác đã thu bao nhiêu.
  if (!isLedgerComplete(booking)) return 'legacy_booking';
  // Chính sách chưa quy định việc khách hủy sau giờ nhận xe.
  if (cause === 'customer' && now.getTime() >= time(booking.pickupDate)) return 'pickup_time_passed';
  return null;
};

const isVnd = (amount) => Number.isSafeInteger(amount) && amount > 0;

// Đọc các khoản thu tiền thuê và số còn được hoàn của từng khoản. Trả null nếu sổ không nhất quán: dòng hoàn
// không trỏ đúng khoản thu, khác thành phần, hoàn quá khoản gốc, hoặc số tiền không hợp lệ.
const readRentalLedger = (records) => {
  const payments = records.filter((record) => record.component === 'rental'
    && record.type === 'payment' && record.status === 'completed');
  if (!payments.every((payment) => isVnd(payment.amount))) return null;
  const sources = new Map(payments.map((payment) => [String(payment._id), { payment, refundable: payment.amount }]));

  let refunded = 0;
  for (const row of records) {
    // Dòng hoàn đang chờ cũng giữ chỗ số tiền của khoản gốc.
    if (row.type === 'payment' || !['pending', 'completed'].includes(row.status)) continue;
    const source = sources.get(String(row.parentRecord));
    if (!source) {
      // Hoàn/khấu trừ thế chấp không thuộc phạm vi này.
      if (row.component !== 'rental') continue;
      return null;
    }
    if (row.component !== 'rental' || row.type !== 'refund' || !isVnd(row.amount)) return null;
    source.refundable -= row.amount;
    if (source.refundable < 0) return null;
    refunded += row.amount;
  }
  return { sources: [...sources.values()], collected: sum(payments), refunded };
};

export const buildRefundPreview = ({ booking, records, cause = 'customer', now = new Date(), hasReceivedPayment = false }) => {
  if (!REFUND_CAUSES.includes(cause)) return { ok: false, code: 'invalid_cause' };
  const blocked = getBlockReason({ booking, cause, now, hasReceivedPayment });
  if (blocked) return { ok: false, code: blocked };

  const ledger = readRentalLedger(records);
  if (!ledger) return { ok: false, code: 'ledger_inconsistent' };
  const { collected: rentalCollected, refunded: rentalRefunded } = ledger;
  if (rentalCollected - rentalRefunded <= 0) return { ok: false, code: 'nothing_to_refund' };

  // Tỷ lệ áp trên tổng tiền thuê đã thu; phần đã/đang hoàn được trừ vào mức đó.
  const refundPercent = getRefundPercent({ booking, cause, now });
  const refundAmount = Math.max(Math.round((rentalCollected * refundPercent) / 100) - rentalRefunded, 0);

  // Khoản thu mới nhất đứng trước.
  const sources = ledger.sources.sort(({ payment: a }, { payment: b }) => time(b.occurredAt) - time(a.occurredAt)
    || time(b.createdAt) - time(a.createdAt)
    || String(b._id).localeCompare(String(a._id)));

  let left = refundAmount;
  const allocations = [];
  for (const { payment, refundable } of sources) {
    const amount = Math.min(left, refundable);
    if (amount <= 0) continue;
    left -= amount;
    allocations.push({
      recordId: String(payment._id), method: payment.method, paidAt: payment.occurredAt,
      paidAmount: payment.amount, refundAmount: amount
    });
  }
  // Không đưa ra con số mà các khoản thu không đủ để hoàn.
  if (left !== 0) return { ok: false, code: 'ledger_inconsistent' };

  return {
    ok: true,
    preview: {
      cause, refundPercent, calculatedAt: now, pickupDate: booking.pickupDate,
      rentalCollected, rentalRefunded,
      cancellationFee: rentalCollected - rentalRefunded - refundAmount,
      refundAmount, allocations
    }
  };
};
