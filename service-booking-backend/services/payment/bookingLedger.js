import BookingPaymentRecord, { LEDGER_COMPONENTS } from '../../models/BookingPaymentRecord.js';
import { findUnappliedEventIds, splitLedger } from '../booking/unappliedMoney.js';
import { getHoldAmount } from './holdAmount.js';

// Cách chia tiền của một lệnh thanh toán online lúc đặt xe. Chỉ có hai cách thanh toán:
//  - hold: chỉ trả phí giữ chỗ (tính vào tiền thuê); phần thuê còn lại trả khi nhận xe.
//  - full: trả đủ tiền thuê. Tiền thế chấp là khoản riêng, không nằm trong lệnh thanh toán lúc đặt xe;
//    mặc định thu khi nhận xe (hoặc khách trả trước qua "thanh toán phần còn lại").
// Tiền thế chấp chỉ được thu trọn một lần (0 hoặc đủ depositAmount), không thu một phần.
export const computePaymentAllocation = (booking, paymentType) => (
  paymentType === 'full'
    ? { rental: booking.finalAmount, deposit: 0 }
    : { rental: getHoldAmount(booking), deposit: 0 }
);

// Dùng cho lệnh thanh toán tạo trước khi có sổ (không lưu allocation): suy ra theo đúng quy tắc cũ,
// vì trước đây số tiền chỉ có thể bằng phí giữ chỗ hoặc bằng tiền thuê + thế chấp.
// Lệnh "trả đủ" cũ gồm cả thế chấp, khác với lệnh trả đủ hiện tại (chỉ tiền thuê), nên giữ riêng quy tắc cũ ở đây.
export const inferAllocationFromAmount = (booking, amount) => {
  const full = { rental: booking.finalAmount, deposit: booking.depositAmount || 0 };
  if (amount === full.rental + full.deposit) return full;
  const hold = computePaymentAllocation(booking, 'hold');
  if (amount === hold.rental) return hold;
  console.warn(`Payment amount ${amount} matches no known payment option for booking ${booking._id}; recorded as rental`);
  return { rental: amount, deposit: 0 };
};

export const validateAllocation = (booking, amount, allocation) => {
  const { rental, deposit } = allocation || {};
  if (![rental, deposit].every((value) => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error('Invalid payment allocation');
  }
  if (rental + deposit !== amount) throw new Error('Payment allocation does not add up to the payment amount');
  if (deposit !== 0 && deposit !== (booking.depositAmount || 0)) {
    throw new Error('Deposit must be paid in full or not at all');
  }
  return { rental, deposit };
};

const readEventAllocation = (event) => {
  const { rental, deposit } = event.allocation || {};
  return Number.isSafeInteger(rental) && Number.isSafeInteger(deposit) ? { rental, deposit } : null;
};

export const getEventAllocation = (booking, event) => (
  readEventAllocation(event) || inferAllocationFromAmount(booking, event.amount)
);

// Ghi các dòng thu cho một giao dịch VNPay đã nhận tiền (cả khi đơn không xác nhận được: tiền vẫn là tiền
// đã thu và D2 cần khoản gốc để hoàn). Gọi trong transaction; ghi lại nhiều lần vẫn không sinh dòng trùng.
export const recordOnlinePayment = async ({ booking, event, reason, session }) => {
  const allocation = getEventAllocation(booking, event);
  const rows = [];
  for (const component of LEDGER_COMPONENTS) {
    const amount = allocation[component];
    if (!(amount > 0)) continue;
    const existing = await BookingPaymentRecord
      .findOne({ providerEvent: event._id, component, type: 'payment' })
      .select('_id').session(session).lean();
    if (existing) continue;
    rows.push({
      booking: booking._id,
      component,
      type: 'payment',
      amount,
      method: 'vnpay',
      status: 'completed',
      occurredAt: event.providerPaidAt || new Date(),
      reason,
      providerEvent: event._id
    });
  }
  if (rows.length) await BookingPaymentRecord.create(rows, { session, ordered: true });
  return rows.length;
};

const sumOf = (records, component, type) => records
  .filter((record) => record.status === 'completed' && record.component === component && record.type === type)
  .reduce((total, record) => total + record.amount, 0);

// Số liệu tách riêng từng khoản. collected / refunded / held là tiền thực có trong sổ, kể cả tiền chưa áp dụng.
// "Còn phải thu" chỉ trừ tiền đã áp dụng vào đơn: khoản trả trùng / đến muộn (và dòng hoàn của nó) không được tính.
// Hoàn tiền của khoản đã áp dụng không làm "còn phải thu" tăng lại.
// Tiền thế chấp đang giữ = đã thu - đã hoàn - đã khấu trừ.
// unappliedEventIds: kết quả findUnappliedEventIds; bắt buộc truyền khi dùng "outstanding" của một đơn thật.
export const summarizeLedger = ({ finalAmount = 0, depositAmount = 0 }, records = [], unappliedEventIds = new Set()) => {
  const { applied } = splitLedger(records, unappliedEventIds);
  const rentalCollected = sumOf(records, 'rental', 'payment');
  const depositCollected = sumOf(records, 'deposit', 'payment');
  const depositRefunded = sumOf(records, 'deposit', 'refund');
  const depositDeducted = sumOf(records, 'deposit', 'deduction');
  return {
    rental: {
      due: finalAmount,
      collected: rentalCollected,
      refunded: sumOf(records, 'rental', 'refund'),
      outstanding: Math.max(finalAmount - sumOf(applied, 'rental', 'payment'), 0)
    },
    deposit: {
      due: depositAmount,
      collected: depositCollected,
      refunded: depositRefunded,
      deducted: depositDeducted,
      held: depositCollected - depositRefunded - depositDeducted,
      outstanding: Math.max(depositAmount - sumOf(applied, 'deposit', 'payment'), 0)
    }
  };
};

// Đơn đã thanh toán trước khi có sổ (không có ledgerVersion) có sổ không đầy đủ: không dùng số liệu sổ để
// chặn hay quyết định tiền cho các đơn này.
export const isLedgerComplete = (booking) => (booking.ledgerVersion || 0) >= 1;

// Đơn đã thanh toán trước khi có sổ: khoản gốc không nằm trong sổ, nên không thể suy ra từ sổ là đã hoàn hết.
export const hasUnrecordedPayment = (booking) => (
  !isLedgerComplete(booking) && (booking.paymentStatus === 'paid' || Boolean(booking.paidAt))
);

// Thanh toán phần còn lại (tiền thuê còn thiếu + tiền thế chấp còn thiếu) cho đơn đã xác nhận.
// Chỉ kiểm tra theo thông tin đơn, không cần truy vấn sổ.
export const getBalanceBlockReason = (booking) => {
  if (booking.needsReview) return 'needs_review';
  if (booking.status !== 'confirmed' || booking.paymentStatus !== 'paid') return 'not_payable';
  // Đơn thanh toán trước khi có sổ: không đủ dữ liệu để biết số còn thiếu.
  if (!isLedgerComplete(booking)) return 'legacy_booking';
  return null;
};

// Số tiền khách phải trả thêm: đúng phần còn thiếu của từng khoản, do server tính từ sổ.
// Thế chấp luôn là 0 hoặc đủ (sổ không bao giờ có thế chấp thu một phần).
export const planBalancePayment = (booking, records, unappliedEventIds) => {
  const blocked = getBalanceBlockReason(booking);
  if (blocked) return { ok: false, code: blocked };
  const summary = summarizeLedger(booking, records, unappliedEventIds);
  const allocation = { rental: summary.rental.outstanding, deposit: summary.deposit.outstanding };
  const amount = allocation.rental + allocation.deposit;
  if (amount <= 0) return { ok: false, code: 'nothing_due' };
  return { ok: true, allocation, amount, summary };
};

export const getBookingFinancialSummary = async (booking, { session } = {}) => {
  const records = await BookingPaymentRecord.find({ booking: booking._id }).session(session || null).lean();
  const unappliedIds = await findUnappliedEventIds(booking._id, session || null);
  return { ledgerComplete: isLedgerComplete(booking), ...summarizeLedger(booking, records, unappliedIds) };
};
