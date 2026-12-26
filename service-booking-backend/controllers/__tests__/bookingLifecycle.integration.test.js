import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import Booking from '../../models/Booking.js';
import BookingPaymentRecord from '../../models/BookingPaymentRecord.js';
import CouponReservation from '../../models/CouponReservation.js';
import ProviderPaymentEvent from '../../models/ProviderPaymentEvent.js';
import Vehicle from '../../models/Vehicle.js';

process.env.JWT_SECRET ||= 'test-jwt-secret';
process.env.VNP_TMN_CODE ||= 'TESTCODE';
process.env.VNP_HASH_SECRET ||= 'test-secret';
const { default: bookingRoutes } = await import('../../routes/bookingRoutes.js');

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const HOUR = 60 * 60 * 1000;
const STATUSES = ['pending', 'confirmed', 'ongoing', 'completed', 'cancelled'];

test('booking lifecycle: handover, return, correction and report (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const url = new URL(uri);
  if (!/test/i.test(url.pathname)) throw new Error('Replica Set test URI must target a dedicated test database.');
  // Báo cáo quét toàn bộ đơn, nên dùng database riêng.
  url.pathname = `${url.pathname}_lifecycle`;
  await mongoose.connect(url.toString());
  await mongoose.connection.dropDatabase();
  await Promise.all([
    Booking.init(), BookingPaymentRecord.init(), CouponReservation.init(), ProviderPaymentEvent.init(), Vehicle.init()
  ]);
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

  const User = mongoose.model('User');
  const makeUser = async (role = 'user') => {
    const _id = new mongoose.Types.ObjectId();
    await User.collection.insertOne({ _id, name: 'Lifecycle Test', email: `${_id}@life.test`, role, completedBookings: 0 });
    return { _id, auth: { Authorization: `Bearer ${jwt.sign({ id: String(_id) }, process.env.JWT_SECRET)}` } };
  };
  const admin = await makeUser('admin');
  const customer = await makeUser();

  const request = async (method, path, body, headers = admin.auth) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/bookings${path}`, {
      method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
  };
  const setStatus = (b, status, extra = {}, headers) => request('PATCH', `/${b._id}/status`, { status, ...extra }, headers);
  const handover = (b, headers) => setStatus(b, 'ongoing', { confirmHandover: true }, headers);
  const giveBack = (b, headers) => request('PATCH', `/${b._id}/complete`, { confirmReturn: true }, headers);
  const correct = (b, status, reason, headers) => request('POST', `/${b._id}/status-correction`, { status, reason }, headers);

  const start = Date.now() + 100 * 24 * HOUR;
  const makeBooking = async (extra = {}) => Booking.create({
    vehicle: new mongoose.Types.ObjectId(), pickupDate: new Date(start), returnDate: new Date(start + 24 * HOUR),
    originalAmount: 1000000, finalAmount: 1000000, depositAmount: 0, status: 'confirmed', paymentStatus: 'paid', ...extra
  });
  const reload = (b) => Booking.findById(b._id).lean();
  const counter = async () => (await User.findById(customer._id).lean()).completedBookings;

  await t.test('handover (also before pickupDate) then return records who and when; the counter goes up once', async () => {
    const booking = await makeBooking({ user: customer._id });
    assert.equal((await handover(booking)).status, 200);
    let after = await reload(booking);
    assert.equal(after.status, 'ongoing');
    assert.equal(String(after.handedOverBy), String(admin._id));
    assert.ok(after.handedOverAt);

    const firstHandover = after.handedOverAt.getTime();
    assert.equal((await handover(booking)).status, 409);
    assert.equal((await reload(booking)).handedOverAt.getTime(), firstHandover);

    assert.equal((await giveBack(booking)).status, 200);
    after = await reload(booking);
    assert.equal(after.status, 'completed');
    assert.equal(String(after.returnedBy), String(admin._id));
    for (const res of [await giveBack(booking), await setStatus(booking, 'completed', { confirmReturn: true })]) {
      assert.equal(res.status, 409);
      assert.equal(res.body.code, 'invalid_transition');
    }
    assert.equal(await counter(), 1);
  });

  await t.test('every other transition is refused and writes nothing', async () => {
    const allowed = ['pending>confirmed', 'pending>cancelled', 'confirmed>ongoing', 'confirmed>cancelled', 'ongoing>completed', 'cancelled>cancelled'];
    for (const from of STATUSES) {
      for (const to of STATUSES) {
        if (allowed.includes(`${from}>${to}`)) continue;
        const booking = await makeBooking({ status: from, paymentStatus: 'pending' });
        const res = await setStatus(booking, to, { confirmHandover: true, confirmReturn: true });
        assert.equal(res.status, 409, `${from}>${to}`);
        assert.equal((await reload(booking)).status, from, `${from}>${to}`);
      }
    }
    const confirmed = await makeBooking();
    assert.equal((await giveBack(confirmed)).body.code, 'invalid_transition');
  });

  await t.test('confirmation, payment and needsReview are required', async () => {
    const booking = await makeBooking();
    for (const extra of [{}, { confirmHandover: 'true' }, { confirmReturn: true }]) {
      assert.equal((await setStatus(booking, 'ongoing', extra)).body.code, 'confirmation_required');
    }
    for (const paymentStatus of ['pending', 'failed', 'refunded']) {
      const unpaid = await makeBooking({ paymentStatus });
      assert.equal((await handover(unpaid)).body.code, 'payment_required', paymentStatus);
    }
    const owing = await makeBooking({ ledgerVersion: 1 });
    assert.equal((await handover(owing)).body.code, 'payment_outstanding');
    const flagged = await makeBooking({ needsReview: true });
    assert.equal((await handover(flagged)).body.code, 'needs_review');
    assert.equal((await correct(await makeBooking({ status: 'ongoing', needsReview: true }), 'confirmed', 'ghi nhầm')).body.code, 'needs_review');
    assert.equal((await reload(booking)).status, 'confirmed');
  });

  await t.test('only an admin can hand over, take back, correct or read the report', async () => {
    const booking = await makeBooking();
    for (const headers of [{}, customer.auth]) {
      const expected = headers.Authorization ? 403 : 401;
      assert.equal((await handover(booking, headers)).status, expected);
      assert.equal((await giveBack(booking, headers)).status, expected);
      assert.equal((await correct(booking, 'confirmed', 'ghi nhầm', headers)).status, expected);
      assert.equal((await request('GET', '/admin/lifecycle-report', undefined, headers)).status, expected);
    }
  });

  await t.test('concurrent requests change the booking once', async () => {
    for (let i = 0; i < 5; i += 1) {
      const booking = await makeBooking({ user: customer._id });
      const before = await counter();
      const handovers = await Promise.all([handover(booking), handover(booking)]);
      assert.deepEqual(handovers.map((res) => res.status).sort(), [200, 409]);
      const returns = await Promise.all([giveBack(booking), giveBack(booking)]);
      assert.deepEqual(returns.map((res) => res.status).sort(), [200, 409]);
      assert.equal(await counter(), before + 1);
    }
  });

  // D2-0: đơn đã thanh toán không hủy được qua luồng thông thường, kể cả khi đua với bàn giao.
  await t.test('a paid booking is handed over, never cancelled, when both arrive together', async () => {
    const cancels = [
      (b) => setStatus(b, 'cancelled'),
      (b) => request('PATCH', `/${b._id}/cancel`, { reason: 'đổi ý' }, customer.auth)
    ];
    for (const cancel of cancels) {
      for (let i = 0; i < 5; i += 1) {
        const booking = await makeBooking({ user: customer._id });
        const [handed, cancelled] = await Promise.all([handover(booking), cancel(booking)]);
        assert.equal(handed.status, 200);
        // Hủy chạy trước bàn giao: paid_booking; chạy sau: booking_not_cancellable.
        assert.ok(['paid_booking', 'booking_not_cancellable'].includes(cancelled.body.code), cancelled.body.code);
        const after = await reload(booking);
        assert.equal(after.status, 'ongoing');
        assert.ok(after.handedOverAt);
      }
    }
  });

  await t.test('an unpaid booking racing a handover is cancelled and never handed over', async () => {
    const booking = await makeBooking({ paymentStatus: 'pending' });
    const [handed, cancelled] = await Promise.all([handover(booking), setStatus(booking, 'cancelled')]);
    assert.ok(handed.status >= 400);
    assert.equal(cancelled.status, 200);
    const after = await reload(booking);
    assert.equal(after.status, 'cancelled');
    assert.equal(after.handedOverAt, undefined);
  });

  await t.test('the admin list reports the rental and deposit still due, matching the handover gate', async () => {
    const extra = { ledgerVersion: 1, depositAmount: 3000000, remainingAmount: 0 };
    const owing = await makeBooking(extra);
    const settled = await makeBooking(extra);
    const legacy = await makeBooking({ depositAmount: 3000000 });
    const pay = (b, component, amount) => BookingPaymentRecord.create({
      booking: b._id, component, type: 'payment', amount, method: 'cash'
    });
    await pay(owing, 'rental', 1000000);
    await pay(settled, 'rental', 1000000);
    await pay(settled, 'deposit', 3000000);

    const { body } = await request('GET', '/admin/all?limit=1000');
    const listed = (b) => body.bookings.find((item) => item._id === String(b._id));
    assert.deepEqual(listed(owing).collectionDue, { rental: 0, deposit: 3000000 });
    assert.deepEqual(listed(settled).collectionDue, { rental: 0, deposit: 0 });
    assert.equal(listed(legacy).collectionDue, undefined);
    assert.equal((await handover(owing)).body.code, 'payment_outstanding');
    assert.equal((await handover(settled)).status, 200);
  });

  await t.test('corrections need a reason, keep history and recompute the counter', async () => {
    const booking = await makeBooking({ user: customer._id });
    await handover(booking);
    await giveBack(booking);
    const before = await counter();
    for (const reason of [undefined, '  ', 'abc', 5]) {
      assert.equal((await correct(booking, 'ongoing', reason)).body.code, 'reason_required');
    }
    assert.equal((await correct(booking, 'pending', 'ghi nhầm')).body.code, 'invalid_correction');
    assert.equal((await correct(booking, 'ongoing', 'khách chưa trả xe')).status, 200);
    let after = await reload(booking);
    assert.equal(after.status, 'ongoing');
    assert.equal(after.returnedAt, undefined);
    assert.ok(after.handedOverAt);
    assert.equal(await counter(), before - 1);

    assert.equal((await correct(booking, 'confirmed', 'chưa hề giao xe')).status, 200);
    after = await reload(booking);
    assert.equal(after.handedOverAt, undefined);
    assert.equal(after.statusCorrections.length, 2);
    assert.equal(after.statusCorrections[1].reason, 'chưa hề giao xe');
    assert.ok(after.statusCorrections[0].previous.returnedAt);
    assert.equal((await correct(await makeBooking({ status: 'cancelled' }), 'confirmed', 'ghi nhầm')).status, 409);
  });

  await t.test('a completed trip is not reopened over another paid booking', async () => {
    const vehicle = new mongoose.Types.ObjectId();
    const done = await makeBooking({ vehicle, status: 'completed' });
    await makeBooking({ vehicle });
    assert.equal((await correct(done, 'confirmed', 'ghi nhầm')).body.code, 'vehicle_conflict');
  });

  await t.test('the report lists unconfirmed ongoing and completed bookings and changes nothing', async () => {
    const past = { pickupDate: new Date(Date.now() - 48 * HOUR), returnDate: new Date(Date.now() - 24 * HOUR) };
    const stuck = await makeBooking({ ...past, status: 'ongoing' });
    const auto = await makeBooking({ ...past, status: 'completed', user: customer._id });
    const clean = await makeBooking();
    await handover(clean);
    const snapshot = async () => JSON.stringify([
      await Booking.find().sort({ _id: 1 }).lean(), await User.find().sort({ _id: 1 }).lean()
    ]);
    const before = await snapshot();
    const { body } = await request('GET', '/admin/lifecycle-report');
    const byId = new Map(body.report.bookings.map((item) => [item._id, item]));
    assert.ok(byId.get(String(stuck._id)).flags.includes('return_overdue'));
    assert.ok(byId.get(String(auto._id)).flags.includes('completed_without_handover_record'));
    assert.equal(byId.has(String(clean._id)), false);
    assert.ok(body.report.completedCounterMismatches.some((row) => row.user === String(customer._id)));
    assert.equal(await snapshot(), before);
  });
});
