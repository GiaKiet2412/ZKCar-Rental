import mongoose from 'mongoose';

// Một tài liệu duy nhất: chính sách hoàn tiền khi khách tự hủy, do Admin cấu hình.
export const REFUND_POLICY_KEY = 'customer_cancellation';

const refundPolicySchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true, default: REFUND_POLICY_KEY },
  tiers: [{
    _id: false,
    minHoursBefore: { type: Number, required: true, min: 0 },
    refundPercent: { type: Number, required: true, min: 0, max: 100 }
  }],
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }
}, { timestamps: true });

export default mongoose.model('RefundPolicy', refundPolicySchema);
