import ProviderPaymentEvent from '../../models/ProviderPaymentEvent.js';

// "Tiền chưa áp dụng": giao dịch đã nhận tiền nhưng không được tính vào đơn (đến muộn sau khi hủy, trả trùng,
// trùng lịch xe). Callback đánh dấu các giao dịch này reconciliation_required. Chúng không thuộc chính sách hủy:
// khách được hoàn đúng số đã trả, và không được làm thay đổi số tiền hoàn theo chính sách.
// bookingId: một mã đơn hoặc một mảng mã đơn (danh sách Admin).
export const findUnappliedEventIds = async (bookingId, session = null) => {
  const booking = Array.isArray(bookingId) ? { $in: bookingId } : bookingId;
  const events = await ProviderPaymentEvent.find({ booking, status: 'reconciliation_required' })
    .select('_id').session(session).lean();
  return new Set(events.map((event) => String(event._id)));
};

// Dòng hoàn đi theo khoản thu gốc của nó.
export const splitLedger = (records, unappliedEventIds) => {
  const sources = new Set(records
    .filter((record) => record.type === 'payment' && unappliedEventIds.has(String(record.providerEvent)))
    .map((record) => String(record._id)));
  const isUnapplied = (record) => sources.has(String(record._id)) || sources.has(String(record.parentRecord));
  return {
    applied: records.filter((record) => !isUnapplied(record)),
    unapplied: records.filter(isUnapplied)
  };
};
