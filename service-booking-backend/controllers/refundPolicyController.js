import { getActiveRefundPolicy, saveRefundPolicy } from '../services/booking/refundPolicyStore.js';
import { validateRefundPolicy } from '../services/booking/refundTiers.js';

// Route đã giới hạn cho admin.
export const getRefundPolicy = async (req, res) => {
  try {
    const policy = await getActiveRefundPolicy();
    if (!policy) {
      return res.status(409).json({ success: false, code: 'policy_invalid', message: 'Chính sách đã lưu không hợp lệ, hãy cập nhật lại.' });
    }
    return res.json({ success: true, policy });
  } catch (error) {
    console.error('Error getting refund policy:', error);
    return res.status(500).json({ success: false, message: 'Lỗi khi lấy chính sách hoàn tiền' });
  }
};

export const updateRefundPolicy = async (req, res) => {
  try {
    // Trường không gửi giữ giá trị đang áp dụng (chính sách hỏng thì lấy giá trị khởi tạo).
    const current = await getActiveRefundPolicy();
    const checked = validateRefundPolicy(req.body, current || undefined);
    if (!checked.ok) return res.status(400).json({ success: false, code: 'invalid_policy', message: checked.message });
    return res.json({ success: true, policy: await saveRefundPolicy(checked.policy, req.user._id) });
  } catch (error) {
    console.error('Error updating refund policy:', error);
    return res.status(500).json({ success: false, message: 'Lỗi khi cập nhật chính sách hoàn tiền' });
  }
};
