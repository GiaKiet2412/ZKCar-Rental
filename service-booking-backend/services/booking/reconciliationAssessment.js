import { isLedgerComplete, hasUnrecordedPayment } from '../payment/bookingLedger.js';
import { splitLedger } from './unappliedMoney.js';

// Đánh giá (chỉ đọc) vì sao một đơn needsReview chưa thể đóng đối soát. Hàm thuần: không truy vấn, không ghi.
// Mã điều kiện là hợp đồng với D3b.3: chỉ thêm mã mới, không đổi nghĩa mã cũ.
export const CONDITIONS = {
  payment_processing: 'Cổng đã báo thu tiền nhưng giao dịch chưa được chốt vào đơn.',
  payment_unverified: 'Có lệnh thanh toán chưa có kết quả; dữ liệu hiện có không chứng minh được lệnh đã hết hiệu lực.',
  refund_pending: 'Còn lệnh hoàn tiền đang chờ xác nhận.',
  no_reconciliation_event: 'Đơn bị gắn cờ nhưng không có giao dịch đối soát nào giải thích.',
  ledger_missing: 'Giao dịch đã nhận tiền nhưng không có dòng thu trong sổ.',
  ledger_allocation_mismatch: 'Dòng thu trong sổ không khớp số tiền hoặc cách chia của giao dịch.',
  ledger_broken_link: 'Dòng sổ liên kết sai với giao dịch hoặc khoản thu gốc.',
  ledger_over_refund: 'Số tiền hoàn vượt khoản được phép hoàn.',
  unapplied_rental_unrefunded: 'Còn tiền thuê chưa áp dụng vào đơn chưa được hoàn xong.',
  deposit_unresolved: 'Còn tiền thế chấp chưa được giải quyết.',
  policy_refund_incomplete: 'Đơn đã hủy chưa được hoàn đủ số tiền theo chính sách đã chốt.',
  cancelled_payment_unresolved: 'Đơn đã hủy còn tiền thuê đã áp dụng nhưng không có điều khoản hủy giải thích.',
  legacy_unverifiable: 'Đơn thanh toán trước khi có sổ thu chi: không đủ dữ liệu để xác minh số tiền.',
  payment_status_mismatch: 'Trạng thái đơn và trạng thái thanh toán không khớp.',
  booking_still_pending: 'Đơn vẫn đang chờ: cần quyết định hủy đơn trước khi gỡ cờ.',
  vehicle_conflict: 'Lịch xe của đơn đang trùng với đơn đã thanh toán khác.'
};
const DEFERRED_TO_D4 = new Set(['deposit_unresolved']);
const ACTIVE_PAID = ['confirmed', 'ongoing', 'completed'];

const sum = (rows) => rows.reduce((total, row) => total + row.amount, 0);
const pick = (rows, component, type, status = 'completed') => rows
  .filter((row) => row.component === component && row.type === type && row.status === status);

const totals = (rows, component) => {
  const collected = sum(pick(rows, component, 'payment'));
  const refunded = sum(pick(rows, component, 'refund'));
  const deducted = sum(pick(rows, component, 'deduction'));
  return {
    collected,
    refunded,
    pendingRefund: sum(pick(rows, component, 'refund', 'pending')),
    deducted,
    // Phần chưa được giải quyết xong: lệnh hoàn đang chờ chưa được tính là đã trả.
    remaining: collected - refunded - deducted
  };
};

export const summarizeReconciliationMoney = (records, unappliedEventIds) => {
  const { applied, unapplied } = splitLedger(records, unappliedEventIds);
  const component = (name) => ({
    total: totals(records, name), applied: totals(applied, name), unapplied: totals(unapplied, name)
  });
  return { rental: component('rental'), deposit: component('deposit') };
};

const checkEventLedger = (events, records, ledgerComplete) => {
  const missing = [];
  const mismatched = [];
  for (const event of events) {
    const expectsRows = event.status === 'reconciliation_required' || (event.status === 'settled' && ledgerComplete);
    if (!expectsRows) continue;
    const rows = records.filter((row) => row.type === 'payment' && row.status === 'completed'
      && String(row.providerEvent) === String(event._id));
    if (!rows.length) {
      missing.push(String(event._id));
      continue;
    }
    const { rental, deposit } = event.allocation || {};
    const hasAllocation = Number.isSafeInteger(rental) && Number.isSafeInteger(deposit);
    const matches = sum(rows) === event.amount && (!hasAllocation
      || (sum(rows.filter((row) => row.component === 'rental')) === rental
        && sum(rows.filter((row) => row.component === 'deposit')) === deposit));
    if (!matches) mismatched.push(String(event._id));
  }
  return { missing, mismatched };
};

const checkLinks = (events, records) => {
  const eventsById = new Map(events.map((event) => [String(event._id), event]));
  const rowsById = new Map(records.map((row) => [String(row._id), row]));
  const broken = [];
  const refundedBySource = new Map();
  for (const row of records) {
    if (row.type === 'payment') {
      const event = row.providerEvent ? eventsById.get(String(row.providerEvent)) : null;
      const badEvent = row.providerEvent
        ? !event || !['settled', 'reconciliation_required'].includes(event.status)
        : row.method === 'vnpay';
      if (badEvent) broken.push(String(row._id));
    } else if (row.type === 'refund' && ['pending', 'completed'].includes(row.status)) {
      const source = rowsById.get(String(row.parentRecord));
      if (!source || source.type !== 'payment' || source.status !== 'completed' || source.component !== row.component) {
        broken.push(String(row._id));
        continue;
      }
      refundedBySource.set(String(source._id), (refundedBySource.get(String(source._id)) || 0) + row.amount);
    }
  }
  const overRefunded = [...refundedBySource].filter(([id, amount]) => amount > rowsById.get(id).amount).map(([id]) => id);
  return { broken, overRefunded };
};

// events / records: của đúng đơn này. conflicts: id các đơn đã thanh toán đang trùng lịch xe.
export const assessReconciliation = ({ booking, events = [], records = [], conflicts = [] }) => {
  const conditions = [];
  const add = (code, details) => conditions.push({
    code,
    message: CONDITIONS[code],
    ...(DEFERRED_TO_D4.has(code) ? { deferredTo: 'D4' } : {}),
    ...(details ? { details } : {})
  });
  const idsWithStatus = (status) => events.filter((event) => event.status === status).map((event) => String(event._id));

  const unappliedIds = new Set(idsWithStatus('reconciliation_required'));
  const money = summarizeReconciliationMoney(records, unappliedIds);
  const ledgerComplete = isLedgerComplete(booking);
  // Đơn chưa có sổ nhưng đã từng được coi là đã trả tiền, hoặc đã đi quá bước chờ: số tiền gốc không kiểm được.
  const legacy = !ledgerComplete && (hasUnrecordedPayment(booking) || ACTIVE_PAID.includes(booking.status));

  const received = idsWithStatus('received');
  if (received.length) add('payment_processing', { eventIds: received });
  const initiated = idsWithStatus('initiated');
  if (initiated.length) add('payment_unverified', { eventIds: initiated });

  const pending = records.filter((row) => row.type === 'refund' && row.status === 'pending');
  if (pending.length) add('refund_pending', { recordIds: pending.map((row) => String(row._id)), amount: sum(pending) });

  if (booking.needsReview && !unappliedIds.size) add('no_reconciliation_event');

  const eventLedger = checkEventLedger(events, records, ledgerComplete);
  if (eventLedger.missing.length) add('ledger_missing', { eventIds: eventLedger.missing });
  if (eventLedger.mismatched.length) add('ledger_allocation_mismatch', { eventIds: eventLedger.mismatched });
  const links = checkLinks(events, records);
  if (links.broken.length) add('ledger_broken_link', { recordIds: links.broken });

  const terms = booking.status === 'cancelled' && booking.cancellation?.cause ? booking.cancellation : null;
  const committed = money.rental.applied.refunded + money.rental.applied.pendingRefund;
  if (links.overRefunded.length || (terms && committed > terms.refundTotal)) {
    add('ledger_over_refund', { recordIds: links.overRefunded });
  }

  if (money.rental.unapplied.remaining > 0) {
    add('unapplied_rental_unrefunded', { amount: money.rental.unapplied.remaining });
  }

  // Thế chấp chưa áp dụng luôn phải giải quyết. Thế chấp đã áp dụng chỉ được giữ hợp lệ khi chuyến chưa kết thúc.
  const heldAfterEnd = ['cancelled', 'completed'].includes(booking.status) ? money.deposit.applied.remaining : 0;
  if (money.deposit.unapplied.remaining > 0 || heldAfterEnd > 0) {
    add('deposit_unresolved', { unapplied: money.deposit.unapplied.remaining, heldAfterBookingEnded: heldAfterEnd });
  }

  if (terms && money.rental.applied.refunded < terms.refundTotal) {
    add('policy_refund_incomplete', { refundTotal: terms.refundTotal, refunded: money.rental.applied.refunded });
  }
  if (booking.status === 'cancelled' && !terms && money.rental.applied.remaining > 0) {
    add('cancelled_payment_unresolved', { amount: money.rental.applied.remaining });
  }

  if (legacy) add('legacy_unverifiable');
  if (ACTIVE_PAID.includes(booking.status) && booking.paymentStatus !== 'paid') {
    add('payment_status_mismatch', { status: booking.status, paymentStatus: booking.paymentStatus });
  }
  if (booking.status === 'pending') add('booking_still_pending', { paymentStatus: booking.paymentStatus });
  if (conflicts.length) add('vehicle_conflict', { bookingIds: conflicts.map(String) });

  return {
    // Chỉ là đánh giá tại thời điểm đọc; thao tác đóng phải tự đánh giá lại trong transaction của nó.
    eligibleToClose: Boolean(booking.needsReview) && conditions.length === 0,
    ledgerComplete,
    money,
    conditions
  };
};
