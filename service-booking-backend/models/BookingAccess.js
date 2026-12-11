import mongoose from 'mongoose';

// One row per guest booking: stores only a SHA-256 hash of the secret access token.
// The token itself is returned once, when the booking is created.
const bookingAccessSchema = new mongoose.Schema(
  {
    booking: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking', required: true, unique: true },
    tokenHash: { type: String, required: true },
  },
  { timestamps: true }
);

export default mongoose.model('BookingAccess', bookingAccessSchema);
