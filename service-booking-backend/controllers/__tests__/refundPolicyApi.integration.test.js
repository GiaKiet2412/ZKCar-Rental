import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import Booking from '../../models/Booking.js';
import BookingPaymentRecord from '../../models/BookingPaymentRecord.js';
import ProviderPaymentEvent from '../../models/ProviderPaymentEvent.js';
import RefundPolicy from '../../models/RefundPolicy.js';

import { getRefundPolicySnapshot } from '../../services/booking/refundPolicyStore.js';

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
    // Như lúc chốt thanh toán: lưu chính sách đang áp dụng vào đơn.
    const refundPolicySnapshot = await getRefundPolicySnapshot();
    const pickup = Date.now() + hoursToPickup * HOUR;
    const booking = await Booking.create({
      vehicle: new mongoose.Types.ObjectId(), user: owner._id,
      pickupDate: new Date(pickup), returnDate: new Date(pickup + 24 * HOUR),
      originalAmount: 1000000, finalAmount: 1000000, status: 'confirmed', paymentStatus: 'paid', ledgerVersion: 1,
      // Ngoài giờ miễn phí kể từ lúc thanh toán.
      paidAt: new Date(Date.now() - 48 * HOUR), refundPolicySnapshot
    });
    await BookingPaymentRecord.create({ booking: booking._id, component: 'rental', type: 'payment', method: 'cash', amount: 1000000 });
    return booking;
  };
  const preview = (booking, headers = owner.auth, query = '') => request(`/${booking._id}/refund-preview${query}`, { headers });

  const far = await makePaidBooking(100);
  const near = await makePaidBooking(10);

  await t.test('without a stored policy the approved defaults apply and nothing is written', async () => {
    const { body } = await getPolicy(admin.auth);
    assert.deepEqual(
      [body.policy.source, body.policy.graceHours, body.policy.noShowFeePercent, body.policy.faultFeePercent],
      ['default', 1, 100, 0]
    );
    assert.equal((await preview(far)).body.preview.refundAmount, 1000000);
    assert.equal((await preview(near)).body.preview.refundAmount, 800000);
    assert.equal((await preview(near, admin.auth, '?cause=system')).body.preview.refundPercent, 100);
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

  // Đơn không có bản lưu (thanh toán trước D2b.3).
  const legacy = async (hoursToPickup) => {
    const booking = await makePaidBooking(hoursToPickup);
    await Booking.updateOne({ _id: booking._id }, { $unset: { refundPolicySnapshot: 1 } });
    return booking;
  };

  await t.test('an update applies to later payments only; earlier and legacy bookings keep their terms', async () => {
    const oldNear = await legacy(10);
    assert.equal((await putPolicy([tier(48, 90), tier(0, 30)])).status, 200);
    const stored = await getPolicy(admin.auth);
    assert.deepEqual([stored.body.policy.source, stored.body.policy.tiers], ['configured', [{ minHoursBefore: 48, feePercent: 10 }, { minHoursBefore: 0, feePercent: 70 }]]);
    assert.equal((await preview(far)).body.preview.refundAmount, 1000000);
    assert.equal((await preview(near)).body.preview.refundAmount, 800000);
    assert.equal((await preview(oldNear)).body.preview.refundAmount, 800000);
    assert.equal((await preview(await makePaidBooking(100))).body.preview.refundAmount, 900000);
    const later = await makePaidBooking(10);
    assert.equal((await preview(later, owner.auth, '?refundPercent=100')).body.preview.refundAmount, 300000);
    for (const cause of ['owner', 'system']) {
      assert.equal((await preview(later, admin.auth, `?cause=${cause}`)).body.preview.refundAmount, 1000000);
    }
    assert.equal((await putPolicy([tier(0, 55)])).status, 200);
    assert.equal(await RefundPolicy.countDocuments(), 1);
    assert.equal((await preview(later)).body.preview.refundAmount, 300000);
  });

  await t.test('a corrupted stored policy is reported to the Admin; new payments fall back to the defaults', async () => {
    await RefundPolicy.collection.updateOne({}, { $set: { tiers: [tier(24, 100)] } });
    assert.equal((await getPolicy(admin.auth)).body.code, 'policy_invalid');
    assert.equal((await preview(await makePaidBooking(10))).body.preview.refundAmount, 800000);
  });

  await t.test('after pickup the customer is refused but lessor fault can still be previewed', async () => {
    await RefundPolicy.deleteMany({});
    const past = await makePaidBooking(-1);
    assert.equal((await preview(past)).body.code, 'pickup_time_passed');
    assert.equal((await preview(past, admin.auth, '?cause=owner')).body.preview.refundAmount, 1000000);
  });

  await t.test('a partial update keeps the other configured values', async () => {
    const body = { tiers: [tier(0, 100)], graceHours: 3, noShowFeePercent: 50 };
    assert.equal((await request('/admin/refund-policy', { method: 'PUT', headers: admin.auth, body })).status, 200);
    assert.equal((await putPolicy([tier(0, 90)])).status, 200);
    const { policy } = (await getPolicy(admin.auth)).body;
    assert.deepEqual([policy.graceHours, policy.noShowFeePercent, policy.tiers[0].feePercent], [3, 50, 10]);
  });
});
