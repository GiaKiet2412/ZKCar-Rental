import { isLedgerComplete, summarizeLedger } from '../payment/bookingLedger.js';
import { findRefundTier } from './refundTiers.js';

// Tính tiền hoàn khi hủy đơn đã thanh toán. Hàm thuần: không đọc, không ghi dữ liệu.
// Xem trước và thực hiện hoàn tiền dùng chung hàm này.
// Phí tính trên giá trị hợp đồng thuê sau giảm giá; tiền hoàn chỉ lấy từ tiền thuê thực thu, khách không phải trả thêm.
// Tiền thế chấp không thuộc chính sách này (D4).
export const REFUND_CAUSES = ['customer', 'owner', 'system', 'no_show'];

const HOUR = 60 * 60 * 1000;
const sum = (rows) => rows.reduce((total, row) => total + row.amount, 0);
const time = (value) => new Date(value || 0).getTime();

// Đơn lưu trước khi sửa múi giờ có occurredAt của VNPay sớm hơn thực tế 7 giờ về phía tương lai. Thời điểm trả tiền
// không thể sau lúc server ghi sổ, nên lấy mốc sớm hơn.
const paymentTime = ({ occurredAt, createdAt }) => (
  createdAt ? Math.min(time(occurredAt), time(createdAt)) : time(occurredAt)
);

const getBlockReason = ({ booking, cause, now, hasReceivedPayment, policy, reviewExplained }) => {
  // Đơn đã hủy bị gắn cờ chỉ vì có tiền đến thêm: phần đó được tách riêng, khoản hoàn đã chốt vẫn làm tiếp được.
  const agreedRefund = booking.status === 'cancelled' && booking.cancellation?.cause && reviewExplained;
  if (booking.needsReview && !agreedRefund) return 'needs_review';
  // Đơn đã hủy qua luồng hoàn tiền: chỉ còn được hoàn lại phần lỗi/hủy lệnh, theo đúng điều khoản đã chốt.
  const { cancellation } = booking;
  if (booking.status === 'cancelled') {
    if (!cancellation?.cause) return 'booking_already_cancelled';
    if (cancellation.cause !== cause) return 'cause_mismatch';
    return hasReceivedPayment ? 'payment_processing' : null;
  }
  // Đã bàn giao thì không còn là hủy đơn.
  if (!['pending', 'confirmed'].includes(booking.status) || booking.handedOverAt) return 'booking_not_cancellable';
  if (hasReceivedPayment) return 'payment_processing';
  if (booking.paymentStatus !== 'paid') return 'not_paid';
  // Đơn thanh toán trước khi có sổ: không biết chính xác đã thu bao nhiêu.
  if (!isLedgerComplete(booking)) return 'legacy_booking';
  if (cause === 'customer' && now.getTime() >= time(booking.pickupDate)) return 'pickup_time_passed';
  if (cause === 'no_show') {
    if (booking.status !== 'confirmed') return 'booking_not_cancellable';
    if (now.getTime() < time(booking.pickupDate) + policy.noShowAfterHours * HOUR) return 'no_show_too_early';
  }
  return null;
};

const isVnd = (amount) => Number.isSafeInteger(amount) && amount > 0;

// Đọc các khoản thu tiền thuê và số còn được hoàn của từng khoản. Trả null nếu sổ không nhất quán: dòng hoàn
// không trỏ đúng khoản thu, khác thành phần, hoàn quá khoản gốc, hoặc số tiền không hợp lệ.
export const readRentalLedger = (records) => {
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

// Chia số tiền cần hoàn vào các khoản thu, khoản mới nhất trước. left > 0: các khoản thu không đủ để hoàn.
export const allocateNewestFirst = (sources, total) => {
  let left = total;
  const allocations = [];
  const ordered = [...sources].sort(({ payment: a }, { payment: b }) => paymentTime(b) - paymentTime(a)
    || time(b.createdAt) - time(a.createdAt)
    || String(b._id).localeCompare(String(a._id)));
  for (const { payment, refundable } of ordered) {
    const amount = Math.min(left, refundable);
    if (amount <= 0) continue;
    left -= amount;
    allocations.push({
      recordId: String(payment._id), method: payment.method, paidAt: payment.occurredAt,
      paidAmount: payment.amount, refundAmount: amount
    });
  }
  return { allocations, left };
};

// Miễn phí trong những giờ đầu kể từ lúc thanh toán. paidAt do server ghi khi chốt thanh toán.
const isWithinGrace = ({ booking, payments, now, graceHours }) => {
  const paidAt = booking.paidAt
    ? time(booking.paidAt)
    : Math.min(...payments.map((payment) => time(payment.createdAt) || Infinity));
  // Không biết lúc thanh toán thì không áp dụng miễn phí.
  return graceHours > 0 && Number.isFinite(paidAt) && now.getTime() - paidAt <= graceHours * HOUR;
};

// Tỷ lệ phí hủy.
const getFee = ({ booking, payments, cause, now, policy }) => {
  if (cause === 'no_show') return { feePercent: policy.noShowFeePercent };
  if (cause !== 'customer') return { feePercent: policy.faultFeePercent };
  if (isWithinGrace({ booking, payments, now, graceHours: policy.graceHours })) {
    return { feePercent: 0, withinGracePeriod: true };
  }
  const tier = findRefundTier(policy.tiers, time(booking.pickupDate) - now.getTime());
  return { feePercent: tier.feePercent, minHoursBefore: tier.minHoursBefore };
};

// records: chỉ phần tiền đã áp dụng vào đơn (xem unappliedMoney).
// policy: chính sách đã validate (bản lưu trên đơn hoặc bản hiện hành); không cần khi đơn đã hủy.
export const buildRefundPreview = ({
  booking, records, cause = 'customer', now = new Date(), hasReceivedPayment = false, policy, reviewExplained = false
}) => {
  if (!REFUND_CAUSES.includes(cause)) return { ok: false, code: 'invalid_cause' };
  const blocked = getBlockReason({ booking, cause, now, hasReceivedPayment, policy, reviewExplained });
  if (blocked) return { ok: false, code: blocked };

  const ledger = readRentalLedger(records);
  if (!ledger) return { ok: false, code: 'ledger_inconsistent' };
  const { collected: rentalCollected, refunded: rentalRefunded } = ledger;
  if (rentalCollected - rentalRefunded <= 0) return { ok: false, code: 'nothing_to_refund' };

  const cancelled = booking.status === 'cancelled';
  const terms = cancelled
    ? booking.cancellation
    : getFee({ booking, payments: ledger.sources.map(({ payment }) => payment), cause, now, policy });
  const { feePercent } = terms;
  const rentalContractAmount = cancelled ? terms.rentalContractAmount : booking.finalAmount;
  if (!isVnd(rentalContractAmount)) return { ok: false, code: 'ledger_inconsistent' };
  // policyFee là phí theo hợp đồng; chỉ giữ tối đa bằng số đã thu, phần thiếu không thu thêm.
  const policyFee = cancelled ? terms.policyFee : Math.round((rentalContractAmount * feePercent) / 100);
  // Mức được hoàn gồm cả phần đã/đang hoàn trước đó.
  const refundTotal = cancelled ? terms.refundTotal : Math.max(rentalCollected - policyFee, 0);
  const refundAmount = Math.max(refundTotal - rentalRefunded, 0);
  if (cancelled && refundAmount === 0) return { ok: false, code: 'nothing_to_refund' };

  const { allocations, left } = allocateNewestFirst(ledger.sources, refundAmount);
  // Không đưa ra con số mà các khoản thu không đủ để hoàn.
  if (left !== 0) return { ok: false, code: 'ledger_inconsistent' };

  return {
    ok: true,
    preview: {
      cause, feePercent, refundPercent: 100 - feePercent, minHoursBefore: terms.minHoursBefore ?? null,
      withinGracePeriod: Boolean(terms.withinGracePeriod), calculatedAt: now, pickupDate: booking.pickupDate,
      rentalContractAmount, policyFee,
      rentalCollected, rentalRefunded, refundTotal,
      // Thế chấp đang giữ: chỉ để Admin biết, chưa xử lý ở đây (D4).
      depositHeld: summarizeLedger(booking, records).deposit.held,
      cancellationFee: rentalCollected - rentalRefunded - refundAmount,
      refundAmount, allocations
    }
  };
};
