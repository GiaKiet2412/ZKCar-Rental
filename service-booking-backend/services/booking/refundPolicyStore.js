import RefundPolicy, { REFUND_POLICY_KEY } from '../../models/RefundPolicy.js';
import { validateRefundTiers } from './refundTiers.js';

// Không có tỷ lệ mặc định: khi Admin chưa lưu chính sách, khách tự hủy không được tính tiền hoàn.
// Dữ liệu trong DB sai: trả null, không âm thầm áp tỷ lệ khác.
export const getActiveRefundPolicy = async () => {
  const stored = await RefundPolicy.findOne({ key: REFUND_POLICY_KEY }).lean();
  if (!stored) return { source: 'unconfigured', tiers: [], updatedAt: null };
  const checked = validateRefundTiers(stored.tiers);
  return checked.ok ? { source: 'configured', tiers: checked.tiers, updatedAt: stored.updatedAt } : null;
};

// tiers phải là kết quả của validateRefundTiers.
export const saveRefundPolicy = async (tiers, userId) => {
  const stored = await RefundPolicy.findOneAndUpdate(
    { key: REFUND_POLICY_KEY },
    { $set: { tiers, updatedBy: userId } },
    { upsert: true, new: true, runValidators: true }
  ).lean();
  return { source: 'configured', tiers, updatedAt: stored.updatedAt };
};
