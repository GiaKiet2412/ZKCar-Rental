// Các mốc hoàn tiền cho khách tự hủy. Mỗi mốc áp dụng khi thời gian còn lại trước giờ nhận xe
// >= minHoursBefore và chưa tới mốc cao hơn. Vì mỗi mốc chỉ khai cận dưới và bắt buộc có mốc 0,
// các khoảng luôn phủ kín, không hở và không chồng nhau.
export const DEFAULT_REFUND_TIERS = Object.freeze([
  Object.freeze({ minHoursBefore: 24, refundPercent: 100 }),
  Object.freeze({ minHoursBefore: 0, refundPercent: 80 })
]);
export const MAX_REFUND_TIERS = 20;

const HOUR = 60 * 60 * 1000;
const invalid = (message) => ({ ok: false, message });

export const validateRefundTiers = (input) => {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_REFUND_TIERS) {
    return invalid(`Cần từ 1 đến ${MAX_REFUND_TIERS} mốc hoàn tiền.`);
  }
  const tiers = [];
  for (const item of input) {
    const { minHoursBefore, refundPercent } = item || {};
    if (!Number.isSafeInteger(minHoursBefore) || minHoursBefore < 0) {
      return invalid('Số giờ trước khi nhận xe phải là số nguyên không âm.');
    }
    if (!Number.isInteger(refundPercent) || refundPercent < 0 || refundPercent > 100) {
      return invalid('Tỷ lệ hoàn phải là số nguyên từ 0 đến 100.');
    }
    tiers.push({ minHoursBefore, refundPercent });
  }
  if (new Set(tiers.map((tier) => tier.minHoursBefore)).size !== tiers.length) {
    return invalid('Các mốc giờ không được trùng nhau.');
  }
  if (!tiers.some((tier) => tier.minHoursBefore === 0)) {
    return invalid('Cần có mốc 0 giờ để mọi thời điểm trước giờ nhận xe đều có tỷ lệ.');
  }
  return { ok: true, tiers: tiers.sort((a, b) => b.minHoursBefore - a.minHoursBefore) };
};

// tiers đã được validate (sắp xếp giảm dần, có mốc 0); msBeforePickup > 0.
export const findRefundTier = (tiers, msBeforePickup) => tiers.find((tier) => msBeforePickup >= tier.minHoursBefore * HOUR);
