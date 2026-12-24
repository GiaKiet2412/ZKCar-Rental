import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Booking from '../../models/Booking.js';
import BookingPaymentRecord from '../../models/BookingPaymentRecord.js';
import CouponReservation from '../../models/CouponReservation.js';
import { updateBookingStatus, cancelBooking } from '../bookingController.js';

// paymentController loads the VNPay service, which refuses to start without configuration.
process.env.VNP_TMN_CODE ||= 'TESTCODE';
process.env.VNP_HASH_SECRET ||= 'test-secret';
const { refundPayment } = await import('../paymentController.js');

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const HOUR = 60 * 60 * 1000;

const call = async (handler, req) => {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  await handler(req, res);
  return res;
};
const newId = () => new mongoose.Types.ObjectId();
const setStatus = (booking, status) => call(updateBookingStatus, { params: { id: String(booking._id) }, body: { status } });
const cancel = (booking, user) => call(cancelBooking, { params: { id: String(booking._id) }, user, body: {} });
const admin = () => ({ _id: newId(), role: 'admin' });

test('cancellation safety (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const databaseName = new URL(uri).pathname.replace(/^\/+/, '');
  if (!/test/i.test(databaseName)) throw new Error('Replica Set test URI must target a dedicated test database.');
  await mongoose.connect(uri);
  await Promise.all([Booking.init(), BookingPaymentRecord.init(), CouponReservation.init()]);
  const User = mongoose.model('User');
  const created = [];
  const users = [];
  t.after(async () => {
    try {
      await Booking.deleteMany({ _id: { $in: created } });
      await User.collection.deleteMany({ _id: { $in: users } });
    } finally {
      await mongoose.disconnect();
    }
  });

  const start = Date.now() + 120 * 24 * HOUR;
  const makeBooking = async (fields = {}) => {
    const booking = await Booking.create({
      vehicle: newId(), pickupDate: new Date(start), returnDate: new Date(start + 24 * HOUR),
      originalAmount: 100000, finalAmount: 90000, ...fields
    });
    created.push(booking._id);
    return booking;
  };
  // cancelBooking populates the owner, so the account has to exist.
  const makeUser = async () => {
    const _id = newId();
    users.push(_id);
    await User.collection.insertOne({ _id, name: 'Cancel Test', email: `${_id}@cancel.test`, role: 'user' });
    return { _id, role: 'user' };
  };
  const assertUnchanged = async (booking) => {
    const after = await Booking.findById(booking._id).lean();
    assert.equal(after.status, booking.status);
    assert.equal(after.paymentStatus, booking.paymentStatus);
  };

  await t.test('a cancelled booking cannot be reopened', async () => {
    const booking = await makeBooking({ status: 'cancelled' });
    for (const status of ['pending', 'confirmed', 'ongoing', 'completed']) {
      const res = await setStatus(booking, status);
      assert.equal(res.statusCode, 409, status);
      assert.equal(res.body.code, 'booking_cancelled');
    }
    assert.equal((await setStatus(booking, 'cancelled')).statusCode, 200);
    const again = await cancel(booking, admin());
    assert.equal(again.statusCode, 409);
    assert.equal(again.body.code, 'booking_already_cancelled');
    await assertUnchanged(booking);
  });

  await t.test('ongoing and completed bookings cannot be cancelled by either route', async () => {
    for (const status of ['ongoing', 'completed']) {
      for (const paymentStatus of ['pending', 'paid']) {
        const booking = await makeBooking({ status, paymentStatus });
        for (const res of [await setStatus(booking, 'cancelled'), await cancel(booking, admin())]) {
          assert.equal(res.statusCode, 409);
          assert.equal(res.body.code, 'booking_not_cancellable');
        }
        await assertUnchanged(booking);
      }
    }
  });

  await t.test('paid bookings cannot be cancelled, by the owner or by the admin status API', async () => {
    const owner = await makeUser();
    for (const status of ['pending', 'confirmed']) {
      const booking = await makeBooking({ status, paymentStatus: 'paid', user: owner._id });
      for (const res of [await setStatus(booking, 'cancelled'), await cancel(booking, owner)]) {
        assert.equal(res.statusCode, 400);
        assert.equal(res.body.code, 'paid_booking');
      }
      await assertUnchanged(booking);
    }
  });

  await t.test('only the owner cancels an account booking; only an admin cancels a guest booking', async () => {
    const owner = await makeUser();
    const other = await makeUser();
    const owned = await makeBooking({ user: owner._id });
    assert.equal((await cancel(owned, other)).statusCode, 403);
    assert.equal((await cancel(owned, admin())).statusCode, 403);
    await assertUnchanged(owned);
    assert.equal((await cancel(owned, owner)).statusCode, 200);

    const guest = await makeBooking();
    assert.equal((await cancel(guest, other)).statusCode, 403);
    await assertUnchanged(guest);
    assert.equal((await cancel(guest, admin())).statusCode, 200);
  });

  await t.test('a payment committing during a cancel wins', async () => {
    const booking = await makeBooking();
    const session = await mongoose.startSession();
    session.startTransaction();
    try {
      await Booking.updateOne({ _id: booking._id }, { $set: { status: 'confirmed', paymentStatus: 'paid' } }, { session });
      const pending = cancel(booking, admin());
      await new Promise((resolve) => setTimeout(resolve, 400));
      await session.commitTransaction();
      assert.equal((await pending).body.code, 'paid_booking');
    } finally {
      await session.endSession();
    }
    assert.equal((await Booking.findById(booking._id).lean()).status, 'confirmed');
  });

  await t.test('the old refund endpoint changes nothing', async () => {
    const booking = await makeBooking({ status: 'confirmed', paymentStatus: 'paid' });
    const res = await call(refundPayment, { params: { bookingId: String(booking._id) }, user: admin() });
    assert.equal(res.statusCode, 410);
    assert.equal(res.body.success, false);
    await assertUnchanged(booking);
    assert.equal(await BookingPaymentRecord.countDocuments({ booking: booking._id }), 0);
  });
});
