import mongoose from 'mongoose';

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
  providerPaidAt: { type: Date }
}, { timestamps: true });

providerPaymentEventSchema.index({ provider: 1, orderId: 1 }, { unique: true });
providerPaymentEventSchema.index(
  { provider: 1, transactionNo: 1 },
  { unique: true, partialFilterExpression: { transactionNo: { $type: 'string' } } }
);
providerPaymentEventSchema.index({ booking: 1, status: 1 });

export default mongoose.model('ProviderPaymentEvent', providerPaymentEventSchema);
