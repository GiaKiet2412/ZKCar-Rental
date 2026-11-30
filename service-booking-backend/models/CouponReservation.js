import mongoose from 'mongoose';

const couponReservationSchema = new mongoose.Schema({
  booking: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking', required: true, unique: true },
  discount: { type: mongoose.Schema.Types.ObjectId, ref: 'Discount', required: true },
  status: { type: String, enum: ['reserved', 'redeemed', 'released'], default: 'reserved', required: true },
  reservedAt: { type: Date, default: Date.now, required: true },
  redeemedAt: { type: Date },
  releasedAt: { type: Date }
}, { timestamps: true });

couponReservationSchema.index({ discount: 1, status: 1 });
export default mongoose.model('CouponReservation', couponReservationSchema);
