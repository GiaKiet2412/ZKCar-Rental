// Số xem trước theo cùng quy tắc giới hạn với backend (createBooking). Backend vẫn là nguồn tính tiền cuối cùng.
export const getPreviewAmounts = ({ rentFee, insuranceFee, VAT, deliveryFee, discountAmount }) => {
  const totalBeforeDiscount = Math.round(rentFee + insuranceFee + VAT + deliveryFee);
  const applied = Math.max(0, Math.min(Math.round(discountAmount || 0), totalBeforeDiscount));
  return { discountAmount: applied, totalRounded: totalBeforeDiscount - applied };
};
