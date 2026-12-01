import mongoose from 'mongoose';

const providerPaymentEventSchema = new mongoose.Schema({
  provider: { type: String, enum: ['vnpay'], required: true },
  booking: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking', required: true },
  orderId: { type: String, required: true },
  amount: { type: Number, required: true, min: 1 },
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
