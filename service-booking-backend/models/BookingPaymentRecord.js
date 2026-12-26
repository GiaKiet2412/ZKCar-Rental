import mongoose from 'mongoose';

// Sổ thu chi của từng đơn: mỗi dòng là MỘT khoản của MỘT thành phần (tiền thuê hoặc tiền thế chấp).
// Sổ chỉ thêm dòng, không sửa/xóa dòng cũ. Hoàn tiền (D2), trả/khấu trừ thế chấp (D4) cũng chỉ thêm dòng
// mới, gắn với khoản thu gốc qua parentRecord.
export const LEDGER_COMPONENTS = ['rental', 'deposit'];
export const LEDGER_TYPES = ['payment', 'refund', 'deduction'];
export const LEDGER_METHODS = ['vnpay', 'cash', 'transfer'];
export const LEDGER_STATUSES = ['pending', 'completed', 'failed', 'cancelled'];

const bookingPaymentRecordSchema = new mongoose.Schema({
  booking: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking', required: true },
  component: { type: String, enum: LEDGER_COMPONENTS, required: true },
  type: { type: String, enum: LEDGER_TYPES, required: true },
  amount: {
    type: Number,
    required: true,
    min: 1,
    validate: { validator: Number.isSafeInteger, message: 'amount must be an integer number of VND' }
  },
  // Khấu trừ là bút toán nội bộ, không đi qua phương thức thanh toán nào.
  method: { type: String, enum: LEDGER_METHODS },
  status: { type: String, enum: LEDGER_STATUSES, default: 'completed', required: true },
  occurredAt: { type: Date, default: Date.now },
  // Người thực hiện: để trống với giao dịch online do hệ thống ghi nhận.
  recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  reason: { type: String },
  // Khoản thu gốc mà dòng hoàn/khấu trừ này tham chiếu.
  parentRecord: { type: mongoose.Schema.Types.ObjectId, ref: 'BookingPaymentRecord' },
  // Giao dịch VNPay đã sinh ra dòng này (để đối chiếu với nhà cung cấp và chống ghi trùng).
  providerEvent: { type: mongoose.Schema.Types.ObjectId, ref: 'ProviderPaymentEvent' },
  // Admin xác nhận kết quả của lệnh hoàn đang chờ.
  resolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  resolvedAt: { type: Date },
  resolutionNote: { type: String },
  // Mã chống trùng cho các khoản nhập tay (D1c).
  idempotencyKey: { type: String }
}, { timestamps: true });

bookingPaymentRecordSchema.pre('validate', function enforceRules(next) {
  if (this.type !== 'deduction' && !this.method) {
    return next(new Error('method is required unless the record is a deduction'));
  }
  if (this.type === 'deduction' && this.component !== 'deposit') {
    return next(new Error('only deposit can be deducted'));
  }
  if (this.type === 'refund' && !this.parentRecord) {
    return next(new Error('a refund must reference the original payment record'));
  }
  if (this.type === 'payment' && this.parentRecord) {
    return next(new Error('a payment cannot have a parent record'));
  }
  return next();
});

bookingPaymentRecordSchema.index({ booking: 1, createdAt: 1 });
// Mỗi giao dịch VNPay chỉ sinh tối đa một dòng thu cho mỗi thành phần.
bookingPaymentRecordSchema.index(
  { providerEvent: 1, component: 1, type: 1 },
  { unique: true, partialFilterExpression: { providerEvent: { $type: 'objectId' } } }
);
bookingPaymentRecordSchema.index(
  { idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } }
);

export default mongoose.model('BookingPaymentRecord', bookingPaymentRecordSchema);
