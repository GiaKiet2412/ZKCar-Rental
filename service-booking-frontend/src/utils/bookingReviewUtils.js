// Giải thích cho admin vì sao một đơn bị gắn cờ "Cần xử lý" (Booking.needsReview / Booking.reviewReason).
// Các mã lý do do backend ghi trong services/vnpayCallbackService.js.
const REVIEW_REASON_TEXT = {
  vehicle_not_available:
    "Khách đã thanh toán nhưng xe bị trùng lịch với một đơn khác đã thanh toán. Cần liên hệ khách để hoàn tiền hoặc đổi xe/khung giờ.",
  booking_paid_by_another_transaction:
    "Đơn này đã được thanh toán bằng một giao dịch khác, nhưng khách lại trả thêm một khoản nữa. Cần kiểm tra và hoàn khoản trả thừa.",
  booking_not_payable:
    "Tiền về khi đơn đã hủy hoặc không còn khả năng thanh toán. Cần hoàn tiền cho khách.",
  payment_exceeds_rental:
    "Khách trả nhiều hơn tiền thuê của đơn (lệnh thanh toán cũ). Khoản này chưa được tính vào đơn, cần hoàn tiền cho khách.",
  coupon_reservation_released:
    "Tiền về sau khi mã giảm giá của đơn đã được giải phóng. Cần kiểm tra và hoàn tiền cho khách.",
};

export const getReviewReasonText = (reason) => {
  if (!reason) return "Cần kiểm tra thủ công.";
  return REVIEW_REASON_TEXT[reason] || `Cần kiểm tra thủ công (mã lý do: ${reason}).`;
};
