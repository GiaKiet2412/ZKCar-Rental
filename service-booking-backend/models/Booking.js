import mongoose from 'mongoose';
import { getHoldAmount } from '../services/payment/holdAmount.js';

const bookingSchema = new mongoose.Schema({
  vehicle: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Vehicle',
    required: true
  },
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  
  customerInfo: {
    name: { type: String },
    email: { type: String },
    phone: { type: String }
  },
  
  guestInfo: {
    name: { type: String },
    email: { type: String },
    phone: { type: String }
  },
  
  pickupDate: { type: Date, required: true },
  returnDate: { type: Date, required: true },
  
  pickupType: { 
    type: String, 
    enum: ['self', 'delivery'], 
    default: 'self' 
  },
  deliveryLocation: { type: String },

  pickupLocation: { type: String },
  
  originalAmount: { type: Number, required: true },
  discountCode: { type: String, uppercase: true },
  discountAmount: { type: Number, default: 0 },
  finalAmount: { type: Number, required: true },

  totalPrice: { type: Number },
  
  insuranceFee: { type: Number, default: 0 },
  deliveryFee: { type: Number, default: 0 },
  VAT: { type: Number, default: 0 },
  
  depositAmount: { type: Number, default: 3000000 },
  holdFee: { type: Number, default: 500000 },
  
  status: {
    type: String,
    enum: ['pending', 'confirmed', 'ongoing', 'completed', 'cancelled'],
    default: 'pending'
  },
  
  paymentMethod: { 
    type: String, 
    enum: ['vnpay', 'cash', 'transfer'], 
    default: 'vnpay' 
  },

  paymentType: {
    type: String,
    enum: ['hold', 'full'],
    default: 'hold'
  },
  
  paidAmount: { type: Number, default: 0 },
  remainingAmount: { type: Number, default: 0 },

  paymentStatus: { 
    type: String, 
    enum: ['pending', 'paid', 'failed', 'refunded'], 
    default: 'pending' 
  },
  paidAt: { type: Date },
  
  vnpayOrderId: { type: String },
  vnpayTransactionNo: { type: String },
  vnpayBankCode: { type: String },

  // Đơn có sổ thu chi đầy đủ (BookingPaymentRecord) khi ledgerVersion >= 1. Đơn thanh toán trước khi có sổ
  // thì không có trường này và không bao giờ bị tạo lịch sử thu tiền.
  ledgerVersion: { type: Number },

  // Admin xác nhận bàn giao / nhận lại xe.
  handedOverAt: { type: Date },
  handedOverBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  returnedAt: { type: Date },
  returnedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  // Lịch sử sửa trạng thái ghi nhầm (chỉ thêm, không sửa).
  statusCorrections: [{
    _id: false,
    from: String,
    to: String,
    reason: String,
    by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    at: Date,
    previous: {
      handedOverAt: Date,
      handedOverBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      returnedAt: Date,
      returnedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }
    }
  }],

  // Chính sách phí hủy tại lúc thanh toán; đổi chính sách không đổi điều khoản của đơn đã trả tiền.
  refundPolicySnapshot: { type: mongoose.Schema.Types.Mixed },
  // Điều khoản đã chốt khi Admin hủy đơn đã thanh toán; dùng cho chống gửi trùng và hoàn lại lần lỗi.
  cancellation: {
    type: new mongoose.Schema({
      cause: String,
      reason: String,
      feePercent: Number,
      rentalContractAmount: Number,
      policyFee: Number,
      cancellationFee: Number,
      refundTotal: Number,
      by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      at: Date,
      updatedAt: Date,
      requests: [{ _id: false, key: String, expectedRefundAmount: Number, at: Date }]
    }, { _id: false }),
    default: undefined
  },

  // Đơn cần admin xem xét (ví dụ: khách đã thanh toán nhưng xe đã có người đặt trùng giờ)
  needsReview: { type: Boolean, default: false },
  reviewReason: { type: String },
  // Lịch sử đóng đối soát, chỉ ghi thêm. select: false để không truy vấn nào vô tình trả ra ngoài.
  reviewResolutions: {
    type: [new mongoose.Schema({
      key: { type: String, required: true },
      requestHash: { type: String, required: true },
      by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
      at: { type: Date, required: true },
      reason: { type: String, required: true },
      reviewReason: String,
      verification: {
        type: new mongoose.Schema({
          by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
          at: Date,
          reason: String,
          eventIds: [String]
        }, { _id: false }),
        default: undefined
      },
      snapshotToken: String,
      snapshot: mongoose.Schema.Types.Mixed,
      result: mongoose.Schema.Types.Mixed
    }, { _id: false })],
    default: undefined,
    select: false
  },
  
  notes: { type: String },
  
  rating: { type: Number, min: 1, max: 5 },
  review: { type: String }
}, { timestamps: true });

bookingSchema.pre('save', function(next) {
  // Calculate totalPrice if not set
  if (!this.totalPrice) {
    this.totalPrice = this.finalAmount + (this.depositAmount || 0);
  }
  
  // Set pickupLocation if not set and pickupType is self
  if (!this.pickupLocation && this.pickupType === 'self' && this.vehicle) {
    // Will be populated from vehicle location
  } else if (this.pickupType === 'delivery' && this.deliveryLocation) {
    this.pickupLocation = this.deliveryLocation;
  }
  
  next();
});

// API trả về số giữ chỗ thực thu để frontend hiển thị và gửi đúng. Giá trị lưu trong database không đổi.
bookingSchema.set('toJSON', {
  transform: (_doc, ret) => {
    if (Number.isFinite(ret.holdFee) && Number.isFinite(ret.finalAmount)) ret.holdFee = getHoldAmount(ret);
    return ret;
  }
});

bookingSchema.index({ user: 1, createdAt: -1 });
bookingSchema.index({ vehicle: 1, pickupDate: 1, returnDate: 1 });
bookingSchema.index({ status: 1 });

export default mongoose.model('Booking', bookingSchema);