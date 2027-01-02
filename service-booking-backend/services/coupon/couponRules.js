// Quy tắc giá trị coupon, dùng chung cho Admin create/update và lúc tạo booking.
const isNonNegative = (value) => Number.isFinite(value) && value >= 0;

/** Trả về thông báo lỗi, hoặc null nếu giá trị coupon hợp lệ. */
export const getCouponValueError = ({ discountType, discountValue, maxDiscountAmount }) => {
  if (discountType !== 'percent' && discountType !== 'amount') return 'Loại giảm giá không hợp lệ';
  if (!isNonNegative(discountValue)) return 'Giá trị giảm phải là số không âm';
  if (discountType === 'percent' && discountValue > 100) return 'Phần trăm giảm phải từ 0 đến 100';
  // null/không có = không giới hạn, giống mặc định 0.
  if (maxDiscountAmount != null && !isNonNegative(maxDiscountAmount)) return 'Mức giảm tối đa phải là số không âm';
  return null;
};
