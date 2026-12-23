// Hiển thị tiền theo chính sách của backend: thanh toán đặt xe chỉ là phí giữ chỗ (hold) hoặc tiền thuê (full);
// tiền thế chấp là khoản riêng, thu khi nhận xe.

// Số tiền gửi lên khi thanh toán đặt xe. Phải khớp với số server tính, nếu không server trả 400.
export const getCheckoutAmount = (booking, option) => (
  option === 'full' ? booking.finalAmount : booking.holdFee
);

// Với đơn đã thanh toán, chỉ dùng số đã lưu trên đơn (không suy ra từ công thức), để đơn cũ từng trả
// cả thế chấp vẫn hiển thị đúng. paidAmount = null nghĩa là không có dữ liệu.
export const getRecordedPayment = (booking) => {
  const paidAmount = booking.paidAmount > 0 ? booking.paidAmount : null;
  const deposit = booking.depositAmount || 0;
  return {
    paidAmount,
    remaining: booking.remainingAmount > 0 ? booking.remainingAmount : 0,
    includesDeposit: deposit > 0 && paidAmount !== null && paidAmount >= booking.finalAmount + deposit
  };
};

// Đơn đã từng nhận tiền: chỉ khi đó paymentType mới phản ánh lựa chọn thật của khách.
export const hasRecordedPayment = (booking) => ['paid', 'refunded'].includes(booking.paymentStatus);
