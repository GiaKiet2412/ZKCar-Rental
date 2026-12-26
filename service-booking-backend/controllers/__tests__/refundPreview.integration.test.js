import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import Booking from '../../models/Booking.js';
import BookingAccess from '../../models/BookingAccess.js';
import BookingPaymentRecord from '../../models/BookingPaymentRecord.js';
import CouponReservation from '../../models/CouponReservation.js';
import ProviderPaymentEvent from '../../models/ProviderPaymentEvent.js';
import RefundPolicy from '../../models/RefundPolicy.js';
import { processVnpayCallback, registerVnpayOrder } from '../../services/vnpayCallbackService.js';
import { collectBalanceAtPickup } from '../../services/payment/pickupCollection.js';
import { ACCESS_TOKEN_HEADER, generateAccessToken, hashAccessToken } from '../../services/booking/bookingAccess.js';

process.env.JWT_SECRET ||= 'test-jwt-secret';
process.env.VNP_TMN_CODE ||= 'TESTCODE';
process.env.VNP_HASH_SECRET ||= 'test-secret';
const { default: bookingRoutes } = await import('../../routes/bookingRoutes.js');

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const HOUR = 60 * 60 * 1000;

test('refund preview API (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const url = new URL(uri);
  if (!/test/i.test(url.pathname)) throw new Error('Replica Set test URI must target a dedicated test database.');
  // Chính sách là tài liệu dùng chung, nên test này dùng database riêng.
  url.pathname = `${url.pathname}_refund_preview`;
  await mongoose.connect(url.toString());
  await mongoose.connection.dropDatabase();
  await Promise.all([
    Booking.init(), BookingPaymentRecord.init(), CouponReservation.init(), ProviderPaymentEvent.init()
  ]);
  await RefundPolicy.create({ tiers: [{ minHoursBefore: 24, refundPercent: 100 }, { minHoursBefore: 0, refundPercent: 80 }] });
  const User = mongoose.model('User');
  const app = express();
  app.use(express.json());
  app.use('/api/bookings', bookingRoutes);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(async () => {
    try {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await mongoose.connection.dropDatabase();
    } finally {
      await mongoose.disconnect();
    }
  });

  const makeUser = async (role = 'user') => {
    const _id = new mongoose.Types.ObjectId();
    await User.collection.insertOne({ _id, name: 'Preview Test', email: `${_id}@preview.test`, role });
    return { _id, auth: { Authorization: `Bearer ${jwt.sign({ id: String(_id) }, process.env.JWT_SECRET)}` } };
  };
  const owner = await makeUser();
  const other = await makeUser();
  const admin = await makeUser('admin');

  const preview = async (booking, headers = {}, query = '') => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/bookings/${booking._id}/refund-preview${query}`, { headers });
    return { status: res.status, body: await res.json() };
  };

  const start = Date.now() + 250 * 24 * HOUR;
  const makeBooking = async (extra = {}) => {
    const booking = await Booking.create({
      vehicle: new mongoose.Types.ObjectId(), pickupDate: new Date(start), returnDate: new Date(start + 24 * HOUR),
      originalAmount: 2000000, finalAmount: 2000000, holdFee: 500000, depositAmount: 3000000, user: owner._id, ...extra
    });
    return booking;
  };
  const payOnline = async (booking, allocation, suffix = 'A', purpose) => {
    const amount = allocation.rental + allocation.deposit;
    const orderId = `${booking._id}_${suffix}`;
    await registerVnpayOrder({ booking: await Booking.findById(booking._id), orderId, amount, allocation, purpose });
    await processVnpayCallback({
      bookingId: String(booking._id), orderId, amount, responseCode: '00',
      transactionNo: `TX-${orderId}`, bankCode: 'TEST', payDate: '20261201070000'
    });
    // Ngoài giờ miễn phí kể từ lúc thanh toán.
    await Booking.updateOne({ _id: booking._id }, { $set: { paidAt: new Date(Date.now() - 48 * HOUR) } });
  };
  const snapshot = async (booking) => JSON.stringify([
    await Booking.findById(booking._id).lean(),
    await BookingPaymentRecord.find({ booking: booking._id }).sort({ _id: 1 }).lean(),
    await ProviderPaymentEvent.find({ booking: booking._id }).sort({ _id: 1 }).lean()
  ]);

  await t.test('hold and full payments; only the owner or an admin can read; nothing is written', async () => {
    for (const [rental, suffix] of [[500000, 'HOLD'], [2000000, 'FULL']]) {
      const booking = await makeBooking({ pickupDate: new Date(start + (rental === 500000 ? 0 : 48 * HOUR)), returnDate: new Date(start + 72 * HOUR) });
      await payOnline(booking, { rental, deposit: 0 }, suffix);
      const before = await snapshot(booking);
      const res = await preview(booking, owner.auth);
      assert.equal(res.status, 200);
      assert.equal(res.body.preview.rentalCollected, rental);
      assert.equal(res.body.preview.refundAmount, rental);
      assert.equal((await preview(booking, admin.auth, '?cause=system')).status, 200);
      assert.equal((await preview(booking, owner.auth, '?cause=system')).status, 403);
      assert.equal((await preview(booking, other.auth)).status, 403);
      assert.equal((await preview(booking)).status, 403);
      assert.equal(await snapshot(booking), before);
    }
  });

  await t.test('hold then balance paid online: deposit excluded, balance refunded first at 80%', async () => {
    const booking = await makeBooking({ pickupDate: new Date(Date.now() + 2 * HOUR), returnDate: new Date(Date.now() + 26 * HOUR) });
    await payOnline(booking, { rental: 500000, deposit: 0 }, 'HOLD');
    const hold = await BookingPaymentRecord.findOne({ booking: booking._id }).lean();
    await BookingPaymentRecord.collection.updateOne({ _id: hold._id }, { $set: { occurredAt: new Date(Date.now() - HOUR) } });
    await payOnline(booking, { rental: 1500000, deposit: 3000000 }, 'BAL', 'balance');
    await BookingPaymentRecord.collection.updateMany(
      { booking: booking._id, _id: { $ne: hold._id } }, { $set: { occurredAt: new Date() } }
    );
    const { body } = await preview(booking, owner.auth);
    assert.deepEqual(
      [body.preview.rentalCollected, body.preview.refundAmount, body.preview.cancellationFee],
      [2000000, 1600000, 400000]
    );
    assert.deepEqual(body.preview.allocations.map((item) => item.refundAmount), [1500000, 100000]);
  });

  await t.test('balance collected in cash at pickup is included', async () => {
    const booking = await makeBooking({ pickupDate: new Date(start + 96 * HOUR), returnDate: new Date(start + 120 * HOUR) });
    await payOnline(booking, { rental: 500000, deposit: 0 });
    await collectBalanceAtPickup({
      bookingId: String(booking._id), actorId: admin._id, method: 'cash',
      idempotencyKey: `preview-${booking._id}`, expectedAmount: 4500000
    });
    const { body } = await preview(booking, owner.auth);
    assert.equal(body.preview.refundAmount, 2000000);
    assert.deepEqual(body.preview.allocations.map((item) => item.method), ['cash', 'vnpay']);
  });

  await t.test('guest booking needs its access token', async () => {
    const booking = await makeBooking({ user: null, pickupDate: new Date(start + 144 * HOUR), returnDate: new Date(start + 168 * HOUR) });
    const token = generateAccessToken();
    await BookingAccess.create({ booking: booking._id, tokenHash: hashAccessToken(token) });
    await payOnline(booking, { rental: 500000, deposit: 0 });
    assert.equal((await preview(booking)).status, 403);
    assert.equal((await preview(booking, other.auth)).status, 403);
    assert.equal((await preview(booking, { [ACCESS_TOKEN_HEADER]: token })).status, 200);
  });

  await t.test('needsReview, received event and unpaid bookings are rejected', async () => {
    const booking = await makeBooking({ pickupDate: new Date(start + 192 * HOUR), returnDate: new Date(start + 216 * HOUR) });
    assert.equal((await preview(booking, owner.auth)).body.code, 'not_paid');
    await payOnline(booking, { rental: 500000, deposit: 0 });
    await ProviderPaymentEvent.updateOne({ booking: booking._id }, { $set: { status: 'received' } });
    assert.equal((await preview(booking, owner.auth)).body.code, 'payment_processing');
    await Booking.updateOne({ _id: booking._id }, { $set: { needsReview: true } });
    assert.equal((await preview(booking, admin.auth, '?cause=system')).body.code, 'needs_review');
  });
});
