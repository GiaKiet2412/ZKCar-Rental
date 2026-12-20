import { getBookingFinancialSummary, isLedgerComplete } from './bookingLedger.js';

// Chặn bắt đầu chuyến (ongoing) hoặc hoàn thành (completed) khi đơn có sổ thu chi đầy đủ mà còn khoản chưa thu
// (tiền thuê còn thiếu hoặc tiền thế chấp chưa thu). Đơn thanh toán trước khi có sổ (không có ledgerVersion)
// được miễn: không đủ dữ liệu để biết số còn thiếu nên giữ nguyên cách làm cũ.
export const GATED_STATUSES = ['ongoing', 'completed'];

export class CollectionGateError extends Error {
  constructor(rental, deposit) {
    const money = (value) => `${value.toLocaleString('vi-VN')}đ`;
    const parts = [];
    if (rental > 0) parts.push(`tiền thuê ${money(rental)}`);
    if (deposit > 0) parts.push(`tiền thế chấp ${money(deposit)}`);
    super(`Đơn còn khoản chưa thu: ${parts.join(', ')}. Hãy ghi nhận thu tiền trước khi bắt đầu chuyến hoặc hoàn thành.`);
    this.code = 'payment_outstanding';
    this.status = 409;
    this.outstanding = { rental, deposit };
  }
}

// Phần quyết định thuần túy (không cần DB).
export const evaluateCollectionGate = (booking, summary) => {
  if (!isLedgerComplete(booking)) return null;
  const rental = summary.rental.outstanding;
  const deposit = summary.deposit.outstanding;
  return rental > 0 || deposit > 0 ? { rental, deposit } : null;
};

// Ném CollectionGateError nếu đơn chưa được thu đủ. Gọi trong transaction khi có session.
export const assertPaymentsCollected = async (booking, { session } = {}) => {
  if (!isLedgerComplete(booking)) return;
  const summary = await getBookingFinancialSummary(booking, { session });
  const outstanding = evaluateCollectionGate(booking, summary);
  if (outstanding) throw new CollectionGateError(outstanding.rental, outstanding.deposit);
};
