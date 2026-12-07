import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Booking from '../../../models/Booking.js';
import Discount from '../../../models/Discount.js';
import CouponReservation from '../../../models/CouponReservation.js';
import { persistBookingWithCoupon } from '../../couponReservationService.js';

// Covers the persistence helper used by bookingController.createBooking (the controller itself is
// not exercised over HTTP here). Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;

test('Booking creation transaction (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const databaseName = new URL(uri).pathname.replace(/^\/+/, '');
  if (!/test/i.test(databaseName)) {
    throw new Error('MONGODB_REPLICA_SET_TEST_URI must target a dedicated database whose name contains "test".');
  }
  await mongoose.connect(uri);
  await Promise.all([Booking.init(), Discount.init(), CouponReservation.init()]);

  const ids = { bookings: [], discounts: [] };
  t.after(async () => {
    try {
      if (ids.bookings.length) {
        await CouponReservation.deleteMany({ booking: { $in: ids.bookings } });
        await Booking.deleteMany({ _id: { $in: ids.bookings } });
      }
      if (ids.discounts.length) await Discount.deleteMany({ _id: { $in: ids.discounts } });
    } finally {
      await mongoose.disconnect();
    }
  });

  const makeDiscount = async (quantity) => {
    const discount = await Discount.create({
      code: `TXR${new mongoose.Types.ObjectId().toString().slice(-8).toUpperCase()}`,
      discountValue: 10, quantity,
      validFrom: new Date(Date.now() - 60000), validTo: new Date(Date.now() + 600000)
    });
    ids.discounts.push(discount._id);
    return discount;
  };
  // Instantiated before the transaction starts, exactly like createBooking does.
  const makeBooking = (discount) => {
    const booking = new Booking({
      vehicle: new mongoose.Types.ObjectId(), pickupDate: new Date(Date.now() + 86400000),
      returnDate: new Date(Date.now() + 172800000), originalAmount: 100000, finalAmount: 90000,
      discountCode: discount.code, status: 'pending', paymentStatus: 'pending'
    });
    ids.bookings.push(booking._id);
    return booking;
  };

  await t.test('persists the Booking and its reservation in one transaction', async () => {
    const discount = await makeDiscount(2);
    const booking = makeBooking(discount);
    await persistBookingWithCoupon({ booking, discountId: discount._id });
    assert.ok(await Booking.exists({ _id: booking._id }));
    assert.equal((await Discount.findById(discount._id)).quantity, 1);
    assert.equal((await CouponReservation.findOne({ booking: booking._id })).status, 'reserved');
  });

  await t.test('unavailable coupon rolls back the Booking insert', async () => {
    const discount = await makeDiscount(0);
    const booking = makeBooking(discount);
    await assert.rejects(persistBookingWithCoupon({ booking, discountId: discount._id }), { code: 'COUPON_UNAVAILABLE' });
    assert.equal(await Booking.exists({ _id: booking._id }), null);
    assert.equal((await Discount.findById(discount._id)).quantity, 0);
    assert.equal(await CouponReservation.countDocuments({ booking: booking._id }), 0);
  });

  await t.test('forced TransientTransactionError retries and still inserts the pre-built Booking once', async () => {
    const discount = await makeDiscount(2);
    const booking = makeBooking(discount);
    const original = Discount.findOneAndUpdate;
    let attempts = 0;
    // The first attempt has already saved the Booking inside the transaction when this fails,
    // so the retry runs with the same Booking instance (its $isNew was flipped by the first save).
    Discount.findOneAndUpdate = function (...args) {
      attempts += 1;
      if (attempts === 1) {
        throw new mongoose.mongo.MongoServerError({
          message: 'forced transient failure', errorLabels: ['TransientTransactionError']
        });
      }
      return Reflect.apply(original, this, args);
    };
    try {
      await persistBookingWithCoupon({ booking, discountId: discount._id });
    } finally {
      delete Discount.findOneAndUpdate;
    }
    assert.equal(attempts, 2);
    assert.equal(await Booking.countDocuments({ _id: booking._id }), 1);
    assert.equal((await Discount.findById(discount._id)).quantity, 1);
    assert.equal(await CouponReservation.countDocuments({ booking: booking._id }), 1);
  });
});
