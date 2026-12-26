// Chính sách phí hủy do Admin cấu hình. Phí tính theo phần trăm giá trị hợp đồng thuê sau giảm giá (finalAmount).
// - graceHours: miễn phí nếu khách hủy trong số giờ này kể từ lúc thanh toán.
// - tiers: khách hủy trước giờ nhận xe; mốc áp dụng khi thời gian còn lại >= minHoursBefore và chưa tới mốc cao hơn.
//   Bắt buộc có mốc 0 nên các khoảng luôn phủ kín, không chồng nhau.
// - noShowAfterHours / noShowFeePercent: khách không đến nhận xe.
// - faultFeePercent: lỗi từ hệ thống / chủ xe.
export const MAX_REFUND_TIERS = 20;
const MAX_HOURS = 24 * 365;

// Giá trị khởi tạo đã được chủ dự án duyệt, chỉ dùng khi Admin chưa lưu chính sách.
export const DEFAULT_REFUND_POLICY = Object.freeze({
  graceHours: 1,
  tiers: Object.freeze([
    Object.freeze({ minHoursBefore: 24, feePercent: 0 }),
    Object.freeze({ minHoursBefore: 0, feePercent: 20 })
  ]),
  noShowAfterHours: 1,
  noShowFeePercent: 100,
  faultFeePercent: 0
});

const HOUR = 60 * 60 * 1000;
const invalid = (message) => ({ ok: false, message });
const isHours = (value) => Number.isSafeInteger(value) && value >= 0 && value <= MAX_HOURS;
const isPercent = (value) => Number.isInteger(value) && value >= 0 && value <= 100;

// Mốc lưu từ D2a khai tỷ lệ HOÀN (refundPercent); đổi sang tỷ lệ phí.
const readFee = ({ feePercent, refundPercent } = {}) => {
  if (feePercent !== undefined && feePercent !== null) return feePercent;
  return isPercent(refundPercent) ? 100 - refundPercent : undefined;
};

const validateTiers = (input) => {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_REFUND_TIERS) {
    return invalid(`Cần từ 1 đến ${MAX_REFUND_TIERS} mốc phí hủy.`);
  }
  const tiers = [];
  for (const item of input) {
    const minHoursBefore = item?.minHoursBefore;
    const feePercent = readFee(item || {});
    if (!isHours(minHoursBefore)) return invalid('Số giờ trước khi nhận xe phải là số nguyên không âm.');
    if (!isPercent(feePercent)) return invalid('Tỷ lệ phí hủy phải là số nguyên từ 0 đến 100.');
    tiers.push({ minHoursBefore, feePercent });
  }
  if (new Set(tiers.map((tier) => tier.minHoursBefore)).size !== tiers.length) {
    return invalid('Các mốc giờ không được trùng nhau.');
  }
  if (!tiers.some((tier) => tier.minHoursBefore === 0)) {
    return invalid('Cần có mốc 0 giờ để mọi thời điểm trước giờ nhận xe đều có tỷ lệ.');
  }
  return { ok: true, tiers: tiers.sort((a, b) => b.minHoursBefore - a.minHoursBefore) };
};

// Trường không gửi lấy từ base. tiers luôn bắt buộc.
export const validateRefundPolicy = (input, base = DEFAULT_REFUND_POLICY) => {
  const checked = validateTiers(input?.tiers);
  if (!checked.ok) return checked;
  const pick = (key) => input[key] ?? base[key];
  const policy = {
    graceHours: pick('graceHours'),
    tiers: checked.tiers,
    noShowAfterHours: pick('noShowAfterHours'),
    noShowFeePercent: pick('noShowFeePercent'),
    faultFeePercent: pick('faultFeePercent')
  };
  if (!isHours(policy.graceHours) || !isHours(policy.noShowAfterHours)) return invalid('Số giờ phải là số nguyên không âm.');
  if (!isPercent(policy.noShowFeePercent) || !isPercent(policy.faultFeePercent)) {
    return invalid('Tỷ lệ phí phải là số nguyên từ 0 đến 100.');
  }
  return { ok: true, policy };
};

// tiers đã được validate (sắp xếp giảm dần, có mốc 0); msBeforePickup > 0.
export const findRefundTier = (tiers, msBeforePickup) => tiers.find((tier) => msBeforePickup >= tier.minHoursBefore * HOUR);
