import RefundPolicy, { REFUND_POLICY_KEY } from '../../models/RefundPolicy.js';
import { DEFAULT_REFUND_POLICY, validateRefundPolicy } from './refundTiers.js';

// Chưa lưu: dùng giá trị khởi tạo. Dữ liệu trong DB sai: trả null, không âm thầm áp tỷ lệ khác.
export const getActiveRefundPolicy = async () => {
  const stored = await RefundPolicy.findOne({ key: REFUND_POLICY_KEY }).lean();
  if (!stored) return { source: 'default', ...DEFAULT_REFUND_POLICY, updatedAt: null };
  const checked = validateRefundPolicy(stored);
  return checked.ok ? { source: 'configured', ...checked.policy, updatedAt: stored.updatedAt } : null;
};

// Đơn giữ chính sách của lệnh thanh toán đầu tiên được chốt, ghi lại từ lúc tạo lệnh (D3b.7). Đơn cũ (thanh toán trước D2b.3, hoặc lúc đó
// chính sách đang lưu bị hỏng) dùng cố định giá trị khởi tạo, nên Admin đổi cấu hình không ảnh hưởng đơn đã trả tiền.
export const getBookingRefundPolicy = (booking) => {
  if (!booking.refundPolicySnapshot) return { source: 'legacy_default', ...DEFAULT_REFUND_POLICY };
  const checked = validateRefundPolicy(booking.refundPolicySnapshot);
  return checked.ok ? { source: 'booking', ...checked.policy } : null;
};

// Bản lưu vào lệnh thanh toán. Chính sách đang lưu bị hỏng thì lưu giá trị khởi tạo, không chặn việc thanh toán.
export const getRefundPolicySnapshot = async () => {
  const active = await getActiveRefundPolicy();
  const { source, updatedAt, ...policy } = active || DEFAULT_REFUND_POLICY;
  return policy;
};

// policy phải là kết quả của validateRefundPolicy.
export const saveRefundPolicy = async (policy, userId) => {
  const stored = await RefundPolicy.findOneAndUpdate(
    { key: REFUND_POLICY_KEY },
    { $set: { ...policy, updatedBy: userId } },
    { upsert: true, new: true, runValidators: true }
  ).lean();
  return { source: 'configured', ...policy, updatedAt: stored.updatedAt };
};
