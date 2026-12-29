import { isLedgerComplete, hasUnrecordedPayment } from '../payment/bookingLedger.js';
import { splitLedger } from './unappliedMoney.js';

// Đánh giá (chỉ đọc) vì sao một đơn needsReview chưa thể đóng đối soát. Hàm thuần: không truy vấn, không ghi.
// Mã điều kiện là hợp đồng với D3b.3: chỉ thêm mã mới, không đổi nghĩa mã cũ.
//
// Contract callback hiện tại (vnpayCallbackService): 'initiated' chưa có kết quả; 'failed' KHÔNG phải trạng thái
// kết thúc, vì callback thành công đến sau cho cùng lệnh vẫn được nhận. Lệnh không có hạn, nên dữ liệu không
// chứng minh được hai loại này sẽ không còn tiền về.
//
// Yêu cầu cho D3b.3 (chưa làm ở đây):
//  1. Điều kiện có requiresAdminVerification chỉ được bỏ qua khi Admin đã xác minh với cổng thanh toán, và phải
//     lưu người xác minh, thời điểm, lý do, đúng danh sách eventIds đã xác minh. Lệnh phát sinh sau đó lại vướng.
//  2. Không đổi event.status khi xác minh hay đóng: callback đến muộn phải còn được xử lý, và tiền chưa áp dụng
//     được nhận diện bằng trạng thái này.
//  3. Callback đến muộn luôn phải được ghi nhận; đơn không nhận được khoản đó thì vào đối soát và bật lại cờ.
//     Đơn còn nhận được (đang chờ và còn lịch xe, hoặc còn thiếu đúng khoản đó) hiện được chốt bình thường,
//     nên D3b.3 không được giả định mọi callback muộn đều quay lại đối soát.
export const CONDITIONS = {
  payment_processing: 'Cổng đã báo thu tiền nhưng giao dịch chưa được chốt vào đơn.',
  payment_unverified: 'Có lệnh thanh toán chưa có kết quả; dữ liệu hiện có không chứng minh được lệnh đã hết hiệu lực.',
  payment_failed_unverified: 'Có lệnh thanh toán được báo thất bại; lệnh này vẫn có thể nhận kết quả thành công đến muộn.',
  refund_pending: 'Còn lệnh hoàn tiền đang chờ xác nhận.',
  no_reconciliation_event: 'Đơn đang bị gắn cờ nhưng không có giao dịch nào ở trạng thái reconciliation_required, nên dữ liệu không cho biết cờ này ứng với khoản tiền nào.',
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
const NEEDS_VERIFICATION = new Set(['payment_unverified', 'payment_failed_unverified']);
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
    ...(NEEDS_VERIFICATION.has(code) ? { requiresAdminVerification: true } : {}),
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
  const failed = idsWithStatus('failed');
  if (failed.length) add('payment_failed_unverified', { eventIds: failed });

  const pending = records.filter((row) => row.type === 'refund' && row.status === 'pending');
  if (pending.length) add('refund_pending', { recordIds: pending.map((row) => String(row._id)), amount: sum(pending) });

  if (booking.needsReview && !unappliedIds.size) {
    add('no_reconciliation_event', {
      reviewReason: booking.reviewReason ?? null,
      eventStatuses: [...new Set(events.map((event) => event.status))].sort()
    });
  }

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
