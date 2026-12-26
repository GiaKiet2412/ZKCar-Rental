import mongoose from 'mongoose';

// Một tài liệu duy nhất: chính sách phí hủy do Admin cấu hình.
export const REFUND_POLICY_KEY = 'customer_cancellation';

const percent = { type: Number, min: 0, max: 100 };
const hours = { type: Number, min: 0 };

const refundPolicySchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true, default: REFUND_POLICY_KEY },
  graceHours: hours,
  tiers: [{
    _id: false,
    minHoursBefore: { type: Number, required: true, min: 0 },
    feePercent: percent,
    // Chỉ có ở chính sách lưu trước D2b.3.
    refundPercent: percent
  }],
  noShowAfterHours: hours,
  noShowFeePercent: percent,
  faultFeePercent: percent,
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }
}, { timestamps: true });

export default mongoose.model('RefundPolicy', refundPolicySchema);
