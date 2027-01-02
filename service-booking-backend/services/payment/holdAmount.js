// Phí giữ chỗ là khoản trả trước một phần tiền thuê, nên số thực thu không bao giờ vượt tiền thuê của đơn.
export const getHoldAmount = ({ holdFee, finalAmount }) => Math.min(holdFee, finalAmount);
