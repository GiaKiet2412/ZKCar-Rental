import { isLedgerComplete } from '../payment/bookingLedger.js';
import { findRefundTier } from './refundTiers.js';

// Chính sách hoàn tiền thuê khi hủy đơn đã thanh toán. Hàm thuần: không đọc, không ghi dữ liệu.
// Chỉ tính trên tiền thuê thực thu trong sổ; tiền thế chấp không thuộc chính sách này (D4).
export const REFUND_CAUSES = ['customer', 'owner', 'system'];

const sum = (rows) => rows.reduce((total, row) => total + row.amount, 0);
const time = (value) => new Date(value || 0).getTime();

const getBlockReason = ({ booking, now, hasReceivedPayment }) => {
  if (booking.needsReview) return 'needs_review';
  if (booking.status === 'cancelled') return 'booking_already_cancelled';
  if (!['pending', 'confirmed'].includes(booking.status)) return 'booking_not_cancellable';
  if (hasReceivedPayment) return 'payment_processing';
  if (booking.paymentStatus !== 'paid') return 'not_paid';
  // Đơn thanh toán trước khi có sổ: không biết chính xác đã thu bao nhiêu.
  if (!isLedgerComplete(booking)) return 'legacy_booking';
  // Từ giờ nhận xe trở đi không xem trước cho bất kỳ lý do hủy nào.
  if (now.getTime() >= time(booking.pickupDate)) return 'pickup_time_passed';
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

// Tổng số tiền thuê chính sách cho hoàn, chưa trừ các khoản đã hoàn. Cách tính phí hủy chỉ nằm ở đây:
// nếu nghiệp vụ đổi sang tính theo giá trị hợp đồng thì sửa hàm này (booking đã được truyền sẵn).
// Hiện tại: tỷ lệ trên tiền thuê đã thu.
const getPolicyRefundTotal = ({ rentalCollected, refundPercent }) => Math.round((rentalCollected * refundPercent) / 100);

// tiers: chính sách khách tự hủy (đã validate), rỗng nếu chưa cấu hình. Lỗi bên cho thuê/hệ thống luôn hoàn 100%.
export const buildRefundPreview = ({
  booking, records, cause = 'customer', now = new Date(), hasReceivedPayment = false, tiers = []
}) => {
  if (!REFUND_CAUSES.includes(cause)) return { ok: false, code: 'invalid_cause' };
  const blocked = getBlockReason({ booking, now, hasReceivedPayment });
  if (blocked) return { ok: false, code: blocked };
  if (cause === 'customer' && tiers.length === 0) return { ok: false, code: 'policy_not_configured' };

  const ledger = readRentalLedger(records);
  if (!ledger) return { ok: false, code: 'ledger_inconsistent' };
  const { collected: rentalCollected, refunded: rentalRefunded } = ledger;
  if (rentalCollected - rentalRefunded <= 0) return { ok: false, code: 'nothing_to_refund' };

  // Phí hủy là phần tiền đã thu không được hoàn, nên khách không bao giờ phải trả thêm.
  // Phần đã/đang hoàn được trừ vào mức chính sách cho hoàn.
  const tier = cause === 'customer' ? findRefundTier(tiers, time(booking.pickupDate) - now.getTime()) : null;
  const refundPercent = tier ? tier.refundPercent : 100;
  const policyTotal = getPolicyRefundTotal({ booking, rentalCollected, refundPercent });
  const refundAmount = Math.max(policyTotal - rentalRefunded, 0);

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
      cause, refundPercent, minHoursBefore: tier?.minHoursBefore ?? null, calculatedAt: now, pickupDate: booking.pickupDate,
      rentalCollected, rentalRefunded,
      cancellationFee: rentalCollected - rentalRefunded - refundAmount,
      refundAmount, allocations
    }
  };
};
