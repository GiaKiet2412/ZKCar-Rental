// Mã lỗi dùng chung cho xem trước và thực hiện hoàn tiền: [HTTP status, thông báo].
export const REFUND_ERRORS = {
  invalid_cause: [400, 'Lý do hủy không hợp lệ.'],
  not_found: [404, 'Không tìm thấy đơn đặt xe.'],
  needs_review: [409, 'Đơn này đang chờ nhân viên xử lý.'],
  booking_already_cancelled: [409, 'Đơn này đã được hủy trước đó.'],
  booking_not_cancellable: [409, 'Không thể hủy đơn đang diễn ra hoặc đã hoàn thành.'],
  payment_processing: [409, 'Đơn này có khoản thanh toán đang được xử lý, chưa thể hủy.'],
  not_paid: [409, 'Đơn này chưa thanh toán nên không có khoản hoàn.'],
  legacy_booking: [409, 'Đơn này được tạo trước khi có sổ thu chi, cần nhân viên tính tay.'],
  pickup_time_passed: [409, 'Đã quá giờ nhận xe. Vui lòng liên hệ hỗ trợ.'],
  no_show_too_early: [409, 'Chưa tới thời điểm được ghi nhận khách không đến nhận xe.'],
  cause_mismatch: [409, 'Đơn đã hủy với lý do khác, không thể đổi lý do.'],
  policy_invalid: [409, 'Chính sách hoàn tiền đang cấu hình không hợp lệ, cần nhân viên kiểm tra.'],
  ledger_inconsistent: [409, 'Số liệu thu chi của đơn không khớp, cần nhân viên kiểm tra.'],
  no_unapplied_payment: [409, 'Đơn này không có khoản tiền nào nằm ngoài đơn cần hoàn.'],
  nothing_to_refund: [409, 'Đơn này không còn khoản tiền thuê nào để hoàn.'],
  invalid_idempotency_key: [400, 'Thiếu hoặc sai mã chống gửi trùng.'],
  invalid_expected_amount: [400, 'Thiếu số tiền hoàn để xác nhận.'],
  reason_required: [400, 'Cần nhập lý do (5 đến 500 ký tự).'],
  idempotency_conflict: [409, 'Mã chống gửi trùng đã được dùng cho một yêu cầu khác.'],
  amount_changed: [409, 'Số tiền hoàn đã thay đổi, hãy xem trước lại rồi thử lại.'],
  invalid_refund_status: [400, 'Kết quả hoàn tiền phải là completed, failed hoặc cancelled.'],
  invalid_note: [400, 'Ghi chú tối đa 500 ký tự.'],
  resolution_note_required: [400, 'Cần ghi chú hoặc mã giao dịch chuyển tiền trước khi xác nhận đã hoàn.'],
  refund_not_found: [404, 'Không tìm thấy lệnh hoàn tiền của đơn này.'],
  refund_already_resolved: [409, 'Lệnh hoàn này đã được xử lý trước đó.']
};

export class RefundError extends Error {
  constructor(code) {
    const [status, message] = REFUND_ERRORS[code];
    super(message);
    this.status = status;
    this.code = code;
  }
}
