import mongoose from 'mongoose';

// Nhật ký chốt tiền lỗi và phục hồi (D3b.4). Chỉ thêm dòng; không thay dữ liệu callback gốc.
const recoveryAttemptSchema = new mongoose.Schema({
  at: { type: Date, required: true },
  source: { type: String, enum: ['callback', 'admin'], required: true },
  by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  reason: { type: String },
  outcome: { type: String, enum: ['settled', 'reconciliation_required', 'failed'], required: true },
  detail: { type: String }
}, { _id: false });

const providerPaymentEventSchema = new mongoose.Schema({
  provider: { type: String, enum: ['vnpay'], required: true },
  booking: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking', required: true },
  orderId: { type: String, required: true },
  amount: { type: Number, required: true, min: 1 },
  // checkout: thanh toán khi đặt xe (giữ chỗ / trả đủ). balance: khách trả phần còn lại cho đơn đã xác nhận.
  purpose: { type: String, enum: ['checkout', 'balance'], default: 'checkout' },
  // Cách chia số tiền giữa tiền thuê và tiền thế chấp, chốt ở server lúc tạo lệnh thanh toán.
  // Lệnh tạo trước khi có sổ thu chi không có trường này (được suy ra khi ghi sổ).
  allocation: {
    rental: { type: Number, min: 0 },
    deposit: { type: Number, min: 0 }
  },
  // Chính sách hoàn tiền tại lúc tạo lệnh checkout (D3b.7), được chép vào đơn khi khoản đầu tiên được chốt.
  // Lệnh balance và lệnh tạo trước D3b.7 không có trường này.
  refundPolicySnapshot: { type: mongoose.Schema.Types.Mixed },
  transactionNo: { type: String },
  bankCode: { type: String },
  responseCode: { type: String },
  status: {
    type: String,
    enum: ['initiated', 'failed', 'received', 'settled', 'reconciliation_required'],
    default: 'initiated',
    required: true
  },
  reconciliationReason: { type: String },
  providerPaidAt: { type: Date },
  recoveryAttempts: { type: [recoveryAttemptSchema], default: undefined }
}, { timestamps: true });

providerPaymentEventSchema.index({ provider: 1, orderId: 1 }, { unique: true });
providerPaymentEventSchema.index(
  { provider: 1, transactionNo: 1 },
  { unique: true, partialFilterExpression: { transactionNo: { $type: 'string' } } }
);
providerPaymentEventSchema.index({ booking: 1, status: 1 });

export default mongoose.model('ProviderPaymentEvent', providerPaymentEventSchema);
