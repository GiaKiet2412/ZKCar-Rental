import mongoose from 'mongoose';
import Booking from '../models/Booking.js';
import Discount from '../models/Discount.js';
import CouponReservation from '../models/CouponReservation.js';

export class CouponUnavailableError extends Error {
  constructor() { super('Coupon is unavailable'); this.code = 'COUPON_UNAVAILABLE'; }
}
const requireSession = (session) => {
  if (!session) throw new TypeError('MongoDB session is required');
};

const TRANSACTION_OPTIONS = {
  readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary'
};

export const runCouponTransaction = async (operation) => {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(() => operation(session), TRANSACTION_OPTIONS);
  } finally { await session.endSession(); }
};

// Persists a Booking that was instantiated before the transaction starts, together with
// its coupon reservation. Mongoose's Connection#transaction() is used on purpose: unlike a
// raw session.withTransaction(), it resets the document state ($isNew) when the callback
// is retried after a TransientTransactionError, so the retried save() inserts the Booking again.
export const persistBookingWithCoupon = ({ booking, discountId }) =>
  mongoose.connection.transaction(async (session) => {
    await booking.save({ session });
    if (discountId) {
      await reserveCouponForBooking({ bookingId: booking._id, discountId, session });
    }
  }, TRANSACTION_OPTIONS);

export const reserveCouponForBooking = async ({ bookingId, discountId, session }) => {
  requireSession(session);
  const booking = await Booking.findById(bookingId).session(session);
  if (!booking || !booking.discountCode) throw new Error('Booking with coupon code is required');

  const existing = await CouponReservation.findOne({ booking: bookingId }).session(session);
  if (existing) {
    if (existing.discount.toString() !== discountId.toString()) throw new Error('Booking already owns another coupon');
    if (['reserved', 'redeemed'].includes(existing.status)) return existing;
    throw new Error('Released coupon reservation cannot be reopened');
  }

  const now = new Date();
  const discount = await Discount.findOneAndUpdate({
    _id: discountId, code: booking.discountCode.toUpperCase(), isActive: true,
    validFrom: { $lte: now }, validTo: { $gte: now }, quantity: { $gt: 0 }
  }, { $inc: { quantity: -1 } }, { new: true, session });
  if (!discount) throw new CouponUnavailableError();

  try {
    const [reservation] = await CouponReservation.create([{
      booking: booking._id, discount: discount._id, status: 'reserved'
    }], { session });
    return reservation;
  } catch (error) {
    if (error.code !== 11000) throw error;
    const winner = await CouponReservation.findOne({ booking: bookingId }).session(session);
    if (winner && winner.discount.toString() === discountId.toString() && ['reserved', 'redeemed'].includes(winner.status)) return winner;
    throw error;
  }
};

export const redeemCouponForBooking = async ({ bookingId, session }) => {
  requireSession(session);
  const booking = await Booking.findById(bookingId).session(session);
  if (!booking || booking.paymentStatus !== 'paid') throw new Error('Only a paid Booking can redeem a coupon');
  const reservation = await CouponReservation.findOne({ booking: bookingId }).session(session);
  if (!reservation) return null; // Legacy Booking: no reservation; never decrement here.
  if (reservation.status === 'redeemed') return reservation;
  if (reservation.status !== 'reserved') throw new Error('Only reserved coupon can be redeemed');
  const result = await CouponReservation.findOneAndUpdate(
    { _id: reservation._id, status: 'reserved' },
    { $set: { status: 'redeemed', redeemedAt: new Date() } },
    { new: true, session }
  );
  if (!result) throw new Error('Reservation changed during redemption');
  return result;
};

export const releaseCouponForBooking = async ({ bookingId, session }) => {
  requireSession(session);
  const booking = await Booking.findById(bookingId).session(session);
  if (!booking || booking.status !== 'cancelled' || booking.paymentStatus === 'paid') return null;
  const reservation = await CouponReservation.findOne({ booking: bookingId }).session(session);
  if (!reservation || reservation.status !== 'reserved') return reservation || null;

  const released = await CouponReservation.findOneAndUpdate(
    { _id: reservation._id, status: 'reserved' },
    { $set: { status: 'released', releasedAt: new Date() } },
    { new: true, session }
  );
  if (!released) throw new Error('Reservation changed during release');

  const inventory = await Discount.updateOne({ _id: released.discount }, { $inc: { quantity: 1 } }, { session });
  if (inventory.matchedCount !== 1) throw new Error('Discount missing; abort release transaction');
  return released;
};
