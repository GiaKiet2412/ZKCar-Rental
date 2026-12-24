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

export const buildRefundPreview = ({ booking, records, cause = 'customer', now = new Date(), hasReceivedPayment = false }) => {
  if (!REFUND_CAUSES.includes(cause)) return { ok: false, code: 'invalid_cause' };
  const blocked = getBlockReason({ booking, cause, now, hasReceivedPayment });
  if (blocked) return { ok: false, code: blocked };

  const rental = records.filter((record) => record.component === 'rental');
  const payments = rental.filter((record) => record.type === 'payment' && record.status === 'completed');
  // Dòng hoàn đang chờ cũng giữ chỗ số tiền của khoản gốc.
  const refunds = rental.filter((record) => record.type === 'refund' && ['pending', 'completed'].includes(record.status));

  // Khoản thu mới nhất đứng trước.
  const sources = payments
    .slice()
    .sort((a, b) => time(b.occurredAt) - time(a.occurredAt)
      || time(b.createdAt) - time(a.createdAt)
      || String(b._id).localeCompare(String(a._id)))
    .map((payment) => ({
      payment,
      refundable: payment.amount - sum(refunds.filter((row) => String(row.parentRecord) === String(payment._id)))
    }));

  const rentalCollected = sum(payments);
  const rentalRefunded = sum(refunds);
  const refundableBase = rentalCollected - rentalRefunded;
  if (refundableBase <= 0) return { ok: false, code: 'nothing_to_refund' };

  const refundPercent = getRefundPercent({ booking, cause, now });
  const refundAmount = Math.round((refundableBase * refundPercent) / 100);

  let left = refundAmount;
  const allocations = [];
  for (const { payment, refundable } of sources) {
    const amount = Math.min(left, Math.max(refundable, 0));
    if (amount <= 0) continue;
    left -= amount;
    allocations.push({
      recordId: String(payment._id), method: payment.method, paidAt: payment.occurredAt,
      paidAmount: payment.amount, refundAmount: amount
    });
  }

  return {
    ok: true,
    preview: {
      cause, refundPercent, calculatedAt: now, pickupDate: booking.pickupDate,
      rentalCollected, rentalRefunded,
      cancellationFee: refundableBase - refundAmount,
      refundAmount, allocations
    }
  };
};
