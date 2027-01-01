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
import { processVnpayCallback } from '../../services/vnpayCallbackService.js';

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI. Dùng cổng giả lập nên không gọi VNPay thật.
process.env.PAYMENT_PROVIDER = 'mock';
process.env.CLIENT_URL ||= 'http://localhost:3000';
process.env.VNP_TMN_CODE ||= 'TESTCODE';
process.env.VNP_HASH_SECRET ||= 'test-secret';
const { createPaymentUrl } = await import('../paymentController.js');

const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const HOUR = 60 * 60 * 1000;
const ENDED_MESSAGE = /quá thời gian trả xe/;

const makeRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
};

test('no payment order is created from the return time on (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const url = new URL(uri);
  if (!/test/i.test(url.pathname)) throw new Error('Replica Set test URI must target a dedicated test database.');
  url.pathname = `${url.pathname}_order_expiry`;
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

  // Ngày trả xe cách hiện tại 1 giờ; đồng hồ được đặt quanh đúng thời điểm đó.
  const makeBooking = (extra = {}) => Booking.create({
    vehicle: new mongoose.Types.ObjectId(),
    pickupDate: new Date(Date.now() - 24 * HOUR), returnDate: new Date(Date.now() + HOUR),
    originalAmount: 2000000, finalAmount: 2000000, depositAmount: 3000000, holdFee: 500000, ...extra
  });
  const at = async (now, run) => {
    t.mock.timers.enable({ apis: ['Date'], now });
    try {
      return await run();
    } finally {
      t.mock.timers.reset();
    }
  };
  const create = async (booking, paymentType) => {
    const res = makeRes();
    await createPaymentUrl({ body: { bookingId: String(booking._id), paymentType }, headers: {}, socket: {} }, res);
    return res;
  };
  const pay = (booking, orderId, amount) => processVnpayCallback({
    bookingId: String(booking._id), orderId, amount, responseCode: '00',
    transactionNo: `TX-${orderId}`, bankCode: 'TEST', payDate: '20261201070000'
  });
  const eventsOf = (booking) => ProviderPaymentEvent.countDocuments({ booking: booking._id });
  const snapshot = async (booking) => JSON.stringify(await Booking.findById(booking._id).lean());
  // Đơn đã trả giữ chỗ: còn lại 1.500.000 tiền thuê và 3.000.000 thế chấp.
  const partlyPaid = async () => {
    const booking = await makeBooking();
    const first = await create(booking, 'hold');
    await pay(booking, first.body.orderId, 500000);
    return booking;
  };

  const SCENARIOS = {
    'checkout hold, unpaid booking': [makeBooking, 'hold'],
    'checkout full, unpaid booking': [makeBooking, 'full'],
    'checkout after a failed payment': [() => makeBooking({ paymentStatus: 'failed' }), 'hold'],
    'balance of a partly paid booking': [partlyPaid, 'balance']
  };
  for (const [name, [make, paymentType]] of Object.entries(SCENARIOS)) {
    await t.test(`${name}: allowed just before, rejected at and after the return time`, async () => {
      const booking = await make();
      const end = booking.returnDate.getTime();
      const existing = await eventsOf(booking);

      const before = await at(end - 1000, () => create(booking, paymentType));
      assert.equal(before.statusCode, 200, JSON.stringify(before.body));
      assert.ok(before.body.paymentUrl);
      assert.equal(await eventsOf(booking), existing + 1);

      const stored = await snapshot(booking);
      for (const now of [end, end + 1, end + 24 * HOUR]) {
        const res = await at(now, () => create(booking, paymentType));
        assert.equal(res.statusCode, 400);
        assert.equal(res.body.success, false);
        assert.match(res.body.message, ENDED_MESSAGE);
        assert.equal(res.body.paymentUrl, undefined);
      }
      assert.equal(await eventsOf(booking), existing + 1);
      assert.equal(await snapshot(booking), stored);
    });
  }

  const ENDED = () => ({ returnDate: new Date(Date.now() - HOUR) });
  const KEPT = {
    'checkout under reconciliation': [{ needsReview: true, reviewReason: 'vehicle_not_available' }, 'hold', 409, /chờ nhân viên xử lý/],
    'balance under reconciliation': [{ status: 'confirmed', paymentStatus: 'paid', ledgerVersion: 1, needsReview: true }, 'balance', 409, /chờ nhân viên xử lý/],
    'checkout of a paid booking': [{ status: 'confirmed', paymentStatus: 'paid' }, 'full', 400, /không còn khả năng thanh toán/],
    'balance of an unpaid booking': [{}, 'balance', 400, /chưa ở trạng thái/],
    'balance of a legacy booking': [{ status: 'confirmed', paymentStatus: 'paid' }, 'balance', 409, /sổ thu chi/]
  };
  for (const [name, [extra, paymentType, status, message]] of Object.entries(KEPT)) {
    await t.test(`${name} keeps its existing answer after the return time`, async () => {
      const booking = await makeBooking({ ...extra, ...ENDED() });
      const res = await create(booking, paymentType);
      assert.equal(res.statusCode, status);
      assert.match(res.body.message, message);
      assert.equal(await eventsOf(booking), 0);
    });
  }

  await t.test('a success callback for an order created in time is still recorded for reconciliation', async () => {
    for (const [make, paymentType] of [[makeBooking, 'hold'], [partlyPaid, 'balance']]) {
      const booking = await make();
      const end = booking.returnDate.getTime();
      const order = await create(booking, paymentType);
      const event = await ProviderPaymentEvent.findOne({ orderId: order.body.orderId }).lean();
      const result = await at(end + HOUR, () => pay(booking, event.orderId, event.amount));
      assert.equal(result.outcome, 'reconciliation_required');
      const rows = await BookingPaymentRecord.find({ providerEvent: event._id }).lean();
      assert.equal(rows.reduce((sum, row) => sum + row.amount, 0), event.amount);
      assert.equal((await Booking.findById(booking._id).lean()).needsReview, true);
    }
  });
});
