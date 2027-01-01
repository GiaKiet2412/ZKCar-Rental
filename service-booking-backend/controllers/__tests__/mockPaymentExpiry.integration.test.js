import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Booking from '../../models/Booking.js';
import BookingPaymentRecord from '../../models/BookingPaymentRecord.js';
import CouponReservation from '../../models/CouponReservation.js';
import ProviderPaymentEvent from '../../models/ProviderPaymentEvent.js';
import RefundPolicy from '../../models/RefundPolicy.js';
import Vehicle from '../../models/Vehicle.js';
import '../../models/User.js';

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
process.env.PAYMENT_PROVIDER = 'mock';
process.env.CLIENT_URL ||= 'http://localhost:3000';
process.env.VNP_TMN_CODE ||= 'TESTCODE';
process.env.VNP_HASH_SECRET ||= 'test-secret';
const { createPaymentUrl } = await import('../paymentController.js');
const { completeMockPayment } = await import('../mockPaymentController.js');

const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const card = { bankCode: 'NCB', number: '9704000000000018', holderName: 'NGUYEN VAN A', issueDate: '07/15' };

const makeRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
};

test('a mock payment order expires like a VNPay link (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const url = new URL(uri);
  if (!/test/i.test(url.pathname)) throw new Error('Replica Set test URI must target a dedicated test database.');
  url.pathname = `${url.pathname}_mock_expiry`;
  await mongoose.connect(url.toString());
  await mongoose.connection.dropDatabase();
  const models = [Booking, BookingPaymentRecord, CouponReservation, ProviderPaymentEvent, RefundPolicy, Vehicle];
  await Promise.all(models.map((model) => model.init()));
  t.after(async () => {
    try {
      await mongoose.connection.dropDatabase();
    } finally {
      await mongoose.disconnect();
    }
  });

  const at = async (now, run) => {
    t.mock.timers.enable({ apis: ['Date'], now });
    try {
      return await run();
    } finally {
      t.mock.timers.reset();
    }
  };
  const makeBooking = (extra = {}) => Booking.create({
    vehicle: new mongoose.Types.ObjectId(),
    pickupDate: new Date(Date.now() - 24 * HOUR), returnDate: new Date(Date.now() + 2 * HOUR),
    originalAmount: 2000000, finalAmount: 2000000, depositAmount: 3000000, holdFee: 500000, ...extra
  });
  // Tạo order qua API rồi đọc lại event: createdAt là mốc server dùng để tính hạn.
  const order = async (booking, paymentType, now = Date.now()) => {
    const res = makeRes();
    await at(now, () => createPaymentUrl({ body: { bookingId: String(booking._id), paymentType }, headers: {} }, res));
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    return ProviderPaymentEvent.findOne({ orderId: res.body.orderId }).lean();
  };
  const submit = async (event, step, now, extra = {}) => {
    const res = makeRes();
    await at(now, () => completeMockPayment({ body: { orderId: event.orderId, step, card, otp: '123456', ...extra } }, res));
    return res;
  };
  const partlyPaid = async () => {
    const booking = await makeBooking();
    const first = await order(booking, 'hold');
    assert.equal((await submit(first, 'pay', first.createdAt.getTime())).statusCode, 200);
    return booking;
  };
  const state = async (booking) => JSON.stringify(await Promise.all([
    Booking.findById(booking._id).lean(),
    ProviderPaymentEvent.find({ booking: booking._id }).sort({ _id: 1 }).lean(),
    BookingPaymentRecord.find({ booking: booking._id }).sort({ _id: 1 }).lean()
  ]));
  const assertExpired = async (booking, event, now, extra) => {
    const before = await state(booking);
    for (const step of ['card', 'pay']) {
      const res = await submit(event, step, now, extra);
      assert.deepEqual([res.statusCode, res.body.success, res.body.code], [410, false, 'payment_expired'], step);
      assert.match(res.body.message, /hết hạn/);
    }
    assert.equal(await state(booking), before);
    assert.equal(await BookingPaymentRecord.countDocuments({ providerEvent: event._id }), 0);
  };
  const assertPaid = async (event, now) => {
    assert.equal((await submit(event, 'card', now)).body.cardOk, true);
    const res = await submit(event, 'pay', now);
    assert.deepEqual([res.statusCode, res.body.outcome], [200, 'settled'], JSON.stringify(res.body));
    assert.equal((await ProviderPaymentEvent.findById(event._id).lean()).status, 'settled');
  };

  for (const [paymentType, make] of [['hold', makeBooking], ['full', makeBooking], ['balance', partlyPaid]]) {
    await t.test(`${paymentType}: payable just before 15 minutes, expired from then on`, async () => {
      const booking = await make();
      const event = await order(booking, paymentType);
      const expiry = event.createdAt.getTime() + 15 * MINUTE;
      // Giá trị client gửi lên không kéo dài được hạn.
      await assertExpired(booking, event, expiry, { expiresAt: '2099-01-01T00:00:00Z', createdAt: '2099-01-01T00:00:00Z' });
      await assertExpired(booking, event, expiry + HOUR);
      await assertPaid(event, expiry - 1);
    });

    await t.test(`${paymentType}: expires at the return time when that is sooner`, async () => {
      const booking = await make();
      const end = booking.returnDate.getTime();
      const event = await order(booking, paymentType, end - 5 * MINUTE);
      await assertExpired(booking, event, end);
      await assertExpired(booking, event, end + 1);
      await assertPaid(event, end - 1);
    });

    await t.test(`${paymentType}: a new order works after the old one expired`, async () => {
      const booking = await make();
      const old = await order(booking, paymentType);
      const later = old.createdAt.getTime() + 20 * MINUTE;
      await assertExpired(booking, old, later);
      const fresh = await order(booking, paymentType, later);
      await assertPaid(fresh, later + MINUTE);
      assert.equal((await ProviderPaymentEvent.findById(old._id).lean()).status, 'initiated');
    });
  }

  await t.test('an order confirmed in time keeps its answer after the expiry', async () => {
    const booking = await makeBooking();
    const event = await order(booking, 'hold');
    await assertPaid(event, event.createdAt.getTime());
    const res = await submit(event, 'pay', event.createdAt.getTime() + HOUR);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.outcome, 'already_settled');
    assert.equal(await BookingPaymentRecord.countDocuments({ providerEvent: event._id }), 1);
  });

  await t.test('cancelling an expired order still only records the cancellation', async () => {
    const booking = await makeBooking();
    const event = await order(booking, 'hold');
    const res = await submit(event, 'cancel', event.createdAt.getTime() + HOUR);
    assert.equal(res.body.outcome, 'failed');
    assert.equal(await BookingPaymentRecord.countDocuments({ booking: booking._id }), 0);
  });
});
