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
import { parseVnpayDate } from '../../services/payment/vnpayTime.js';

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
// Link VNPay được ký tại chỗ, không có request nào gửi ra ngoài.
process.env.PAYMENT_PROVIDER = 'vnpay';
process.env.CLIENT_URL ||= 'http://localhost:3000';
process.env.VNP_TMN_CODE ||= 'TESTCODE';
process.env.VNP_HASH_SECRET ||= 'test-secret';
const { default: vnpayService } = await import('../../services/vnpayService.js');
const { createPaymentUrl } = await import('../paymentController.js');

const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

test('the VNPay link expires no later than the return time (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const url = new URL(uri);
  if (!/test/i.test(url.pathname)) throw new Error('Replica Set test URI must target a dedicated test database.');
  url.pathname = `${url.pathname}_url_expiry`;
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

  // Mốc tròn giây để các phép so sánh quanh giờ trả xe là xác định.
  const returnTime = () => Math.floor(Date.now() / SECOND) * SECOND + 2 * HOUR;
  const makeBooking = (extra = {}) => {
    const end = returnTime();
    return Booking.create({
      vehicle: new mongoose.Types.ObjectId(), pickupDate: new Date(end - 24 * HOUR), returnDate: new Date(end),
      originalAmount: 2000000, finalAmount: 2000000, depositAmount: 3000000, holdFee: 500000, ...extra
    });
  };
  const at = async (now, run) => {
    t.mock.timers.enable({ apis: ['Date'], now });
    try {
      return await run();
    } finally {
      t.mock.timers.reset();
    }
  };
  const create = async (booking, paymentType, extra = {}) => {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    await createPaymentUrl({ body: { bookingId: String(booking._id), paymentType, ...extra }, headers: {}, connection: {}, socket: {} }, res);
    return res;
  };
  // Đọc link như cổng thanh toán: tham số đã ký và hai mốc theo giờ Việt Nam.
  const linkOf = (res) => {
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const params = Object.fromEntries(new URL(res.body.paymentUrl).searchParams);
    assert.equal(vnpayService.verifyReturnUrl(params).isValid, true);
    return {
      params,
      createdAt: parseVnpayDate(params.vnp_CreateDate).getTime(),
      expiresAt: parseVnpayDate(params.vnp_ExpireDate).getTime()
    };
  };
  const pay = (booking, orderId, amount) => processVnpayCallback({
    bookingId: String(booking._id), orderId, amount, responseCode: '00',
    transactionNo: `TX-${orderId}`, bankCode: 'TEST', payDate: '20261201070000'
  });
  const eventsOf = (booking) => ProviderPaymentEvent.countDocuments({ booking: booking._id });
  // Đơn đã trả giữ chỗ, còn phần còn lại để trả trực tuyến.
  const partlyPaid = async () => {
    const booking = await makeBooking();
    const first = await create(booking, 'hold');
    await pay(booking, first.body.orderId, 500000);
    return booking;
  };

  for (const [paymentType, make] of [['hold', makeBooking], ['full', makeBooking], ['balance', partlyPaid]]) {
    await t.test(`${paymentType}: expiry is 15 minutes, capped at the return time`, async () => {
      const booking = await make();
      const end = booking.returnDate.getTime();

      const early = linkOf(await at(end - HOUR, () => create(booking, paymentType)));
      assert.deepEqual([early.createdAt, early.expiresAt], [end - HOUR, end - HOUR + 15 * MINUTE]);

      const near = linkOf(await at(end - 5 * MINUTE + 400, () => create(booking, paymentType)));
      assert.deepEqual([near.createdAt, near.expiresAt], [end - 5 * MINUTE, end]);

      const last = linkOf(await at(end - SECOND, () => create(booking, paymentType)));
      assert.deepEqual([last.createdAt, last.expiresAt], [end - SECOND, end]);
    });

    await t.test(`${paymentType}: less than one second left creates no link and no order`, async () => {
      const booking = await make();
      const end = booking.returnDate.getTime() + 500;
      await Booking.updateOne({ _id: booking._id }, { $set: { returnDate: new Date(end) } });
      const before = await eventsOf(booking);

      const res = await at(end - 400, () => create(booking, paymentType));
      assert.deepEqual([res.statusCode, res.body.success, res.body.paymentUrl], [400, false, undefined]);
      assert.match(res.body.message, /sát thời gian trả xe/);
      assert.equal(await eventsOf(booking), before);

      // Hạn làm tròn xuống giây nên không vượt giờ trả xe có phần lẻ.
      const link = linkOf(await at(end - 1500, () => create(booking, paymentType)));
      assert.equal(link.expiresAt, end - 500);
    });
  }

  await t.test('the expiry is the same in every server timezone and ignores client values', async () => {
    const original = process.env.TZ;
    t.after(() => { if (original === undefined) delete process.env.TZ; else process.env.TZ = original; });
    const booking = await makeBooking();
    const now = booking.returnDate.getTime() - 5 * MINUTE;
    const seen = [];
    for (const zone of ['UTC', 'Asia/Ho_Chi_Minh', 'America/New_York']) {
      process.env.TZ = zone;
      const res = await at(now, () => create(booking, 'full', {
        expiresAt: '2030-01-01T00:00:00Z', vnp_ExpireDate: '20300101000000', returnDate: '2030-01-01T00:00:00Z'
      }));
      const { params, expiresAt } = linkOf(res);
      assert.equal(expiresAt, booking.returnDate.getTime());
      seen.push(`${params.vnp_CreateDate}-${params.vnp_ExpireDate}`);
      // Đồng hồ đứng yên nên mã lệnh (theo mili giây) sẽ trùng ở vòng sau.
      await ProviderPaymentEvent.deleteMany({ booking: booking._id });
    }
    assert.equal(new Set(seen).size, 1);
  });

  await t.test('a success callback after the link expiry but before the return time still settles', async () => {
    const booking = await makeBooking();
    const end = booking.returnDate.getTime();
    const res = await at(end - HOUR, () => create(booking, 'hold'));
    // IPN có thể tới muộn dù khách trả đúng hạn (VNPay gửi lại), nên không từ chối theo hạn link.
    const result = await at(linkOf(res).expiresAt + MINUTE, () => pay(booking, res.body.orderId, 500000));
    assert.equal(result.outcome, 'settled');
  });

  await t.test('a success callback after the return time is held for reconciliation', async () => {
    for (const [make, paymentType] of [[makeBooking, 'full'], [partlyPaid, 'balance']]) {
      const booking = await make();
      const end = booking.returnDate.getTime();
      const res = await at(end - 5 * MINUTE, () => create(booking, paymentType));
      assert.equal(linkOf(res).expiresAt, end);
      const event = await ProviderPaymentEvent.findOne({ orderId: res.body.orderId }).lean();
      const before = (await Booking.findById(booking._id).lean()).status;

      const result = await at(end + MINUTE, () => pay(booking, event.orderId, event.amount));
      assert.equal(result.outcome, 'reconciliation_required');
      const rows = await BookingPaymentRecord.find({ providerEvent: event._id }).lean();
      assert.equal(rows.reduce((sum, row) => sum + row.amount, 0), event.amount);
      const after = await Booking.findById(booking._id).lean();
      assert.deepEqual([after.status, after.needsReview], [before, true]);
    }
  });
});
