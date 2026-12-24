import ProviderPaymentEvent from '../../models/ProviderPaymentEvent.js';

// Quy tắc an toàn khi hủy / đổi trạng thái đơn. Chưa có quy trình hoàn tiền, nên đơn đã thanh toán
// chưa được hủy bằng bất kỳ luồng thông thường nào. needsReview được kiểm tra riêng (ưu tiên trước).
const RULES = {
  booking_cancelled: [409, 'Đơn đã hủy, không thể mở lại.'],
  booking_already_cancelled: [409, 'Đơn này đã được hủy trước đó.'],
  booking_not_cancellable: [409, 'Không thể hủy đơn đang diễn ra hoặc đã hoàn thành.'],
  payment_processing: [409, 'Đơn này có khoản thanh toán đang được xử lý, chưa thể hủy.'],
  paid_booking: [400, 'Không thể hủy booking đã thanh toán. Vui lòng liên hệ hỗ trợ.']
};

export class CancellationRuleError extends Error {
  constructor(code) {
    const [status, message] = RULES[code];
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const getCancelBlockReason = (booking) => {
  if (booking.status === 'cancelled') return 'booking_already_cancelled';
  if (['ongoing', 'completed'].includes(booking.status)) return 'booking_not_cancellable';
  if (['paid', 'refunded'].includes(booking.paymentStatus)) return 'paid_booking';
  return null;
};

export const getStatusChangeBlockReason = (booking, nextStatus) => {
  if (booking.status === 'cancelled') return nextStatus === 'cancelled' ? null : 'booking_cancelled';
  return nextStatus === 'cancelled' ? getCancelBlockReason(booking) : null;
};

// 'received': cổng đã báo thu tiền nhưng chưa chốt vào đơn, nên chưa được hủy. 'initiated' không chặn:
// nếu tiền về sau khi hủy, callback tự chuyển sang đối soát. Gọi trong cùng transaction với lần ghi hủy.
export const getReceivedPaymentBlockReason = async (bookingId, session) => (
  await ProviderPaymentEvent.exists({ booking: bookingId, status: 'received' }).session(session)
    ? 'payment_processing'
    : null
);
