import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import Booking from '../../models/Booking.js';
import BookingPaymentRecord from '../../models/BookingPaymentRecord.js';
import ProviderPaymentEvent from '../../models/ProviderPaymentEvent.js';
import RefundPolicy from '../../models/RefundPolicy.js';

process.env.JWT_SECRET ||= 'test-jwt-secret';
process.env.VNP_TMN_CODE ||= 'TESTCODE';
process.env.VNP_HASH_SECRET ||= 'test-secret';
const { default: bookingRoutes } = await import('../../routes/bookingRoutes.js');

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const HOUR = 60 * 60 * 1000;
const tier = (minHoursBefore, refundPercent) => ({ minHoursBefore, refundPercent });

test('refund policy API and its effect on the preview (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const url = new URL(uri);
  if (!/test/i.test(url.pathname)) throw new Error('Replica Set test URI must target a dedicated test database.');
  // Chính sách là tài liệu dùng chung, nên test này dùng database riêng để không ảnh hưởng test chạy song song.
  url.pathname = `${url.pathname}_refund_policy`;
  await mongoose.connect(url.toString());
  await mongoose.connection.dropDatabase();
  await Promise.all([Booking.init(), BookingPaymentRecord.init(), ProviderPaymentEvent.init(), RefundPolicy.init()]);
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
  const makeUser = async (role) => {
    const _id = new mongoose.Types.ObjectId();
    await User.collection.insertOne({ _id, name: 'Policy Test', email: `${_id}@policy.test`, role });
    return { _id, auth: { Authorization: `Bearer ${jwt.sign({ id: String(_id) }, process.env.JWT_SECRET)}` } };
  };
  const owner = await makeUser('user');
  const admin = await makeUser('admin');

  const request = async (path, { method = 'GET', headers = {}, body } = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/bookings${path}`, {
      method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
  };
  const getPolicy = (headers) => request('/admin/refund-policy', { headers });
  const putPolicy = (tiers, headers = admin.auth) => request('/admin/refund-policy', { method: 'PUT', headers, body: { tiers } });

  const makePaidBooking = async (hoursToPickup) => {
    const pickup = Date.now() + hoursToPickup * HOUR;
    const booking = await Booking.create({
      vehicle: new mongoose.Types.ObjectId(), user: owner._id,
      pickupDate: new Date(pickup), returnDate: new Date(pickup + 24 * HOUR),
      originalAmount: 1000000, finalAmount: 1000000, status: 'confirmed', paymentStatus: 'paid', ledgerVersion: 1
    });
    await BookingPaymentRecord.create({ booking: booking._id, component: 'rental', type: 'payment', method: 'cash', amount: 1000000 });
    return booking;
  };
  const preview = (booking, headers = owner.auth, query = '') => request(`/${booking._id}/refund-preview${query}`, { headers });

  const far = await makePaidBooking(100);
  const near = await makePaidBooking(10);

  await t.test('without a stored policy no customer refund is computed', async () => {
    const res = await getPolicy(admin.auth);
    assert.equal(res.status, 200);
    assert.deepEqual([res.body.policy.source, res.body.policy.tiers], ['unconfigured', []]);
    for (const booking of [far, near]) {
      const refused = await preview(booking);
      assert.equal(refused.status, 409);
      assert.equal(refused.body.code, 'policy_not_configured');
      assert.equal(refused.body.preview, undefined);
      assert.equal((await preview(booking, admin.auth, '?cause=system')).body.preview.refundPercent, 100);
    }
    assert.equal(await RefundPolicy.countDocuments(), 0);
  });

  await t.test('only an admin reads or writes the policy, and bad data is not stored', async () => {
    assert.equal((await getPolicy()).status, 401);
    assert.equal((await getPolicy(owner.auth)).status, 403);
    assert.equal((await putPolicy([tier(0, 100)], {})).status, 401);
    assert.equal((await putPolicy([tier(0, 100)], owner.auth)).status, 403);
    for (const tiers of [undefined, [], [tier(24, 100)], [tier(0, 101)], [tier(-1, 10), tier(0, 10)], [tier(0, 1), tier(0, 2)]]) {
      const res = await putPolicy(tiers);
      assert.equal(res.status, 400, JSON.stringify(tiers));
      assert.equal(res.body.code, 'invalid_policy');
    }
    assert.equal(await RefundPolicy.countDocuments(), 0);
  });

  await t.test('an update changes the preview; client values and lessor fault are unaffected', async () => {
    assert.equal((await putPolicy([tier(48, 90), tier(0, 30)])).status, 200);
    const stored = await getPolicy(admin.auth);
    assert.deepEqual([stored.body.policy.source, stored.body.policy.tiers], ['configured', [tier(48, 90), tier(0, 30)]]);
    assert.equal((await preview(far)).body.preview.refundAmount, 900000);
    assert.equal((await preview(near, owner.auth, '?refundPercent=100')).body.preview.refundAmount, 300000);
    for (const cause of ['owner', 'system']) {
      assert.equal((await preview(near, admin.auth, `?cause=${cause}`)).body.preview.refundAmount, 1000000);
    }
    assert.equal((await putPolicy([tier(0, 55)])).status, 200);
    assert.equal(await RefundPolicy.countDocuments(), 1);
    assert.equal((await preview(far)).body.preview.refundPercent, 55);
  });

  await t.test('a corrupted stored policy is not silently replaced', async () => {
    await RefundPolicy.collection.updateOne({}, { $set: { tiers: [tier(24, 100)] } });
    assert.equal((await preview(far)).body.code, 'policy_invalid');
    assert.equal((await getPolicy(admin.auth)).body.code, 'policy_invalid');
    assert.equal((await preview(far, admin.auth, '?cause=system')).body.preview.refundPercent, 100);
  });

  await t.test('no cause can be previewed once the pickup time has come', async () => {
    await RefundPolicy.deleteMany({});
    await RefundPolicy.create({ tiers: [tier(0, 80)] });
    const past = await makePaidBooking(-1);
    for (const cause of ['customer', 'owner', 'system']) {
      const res = await preview(past, admin.auth, `?cause=${cause}`);
      assert.equal(res.status, 409);
      assert.equal(res.body.code, 'pickup_time_passed');
    }
  });
});
