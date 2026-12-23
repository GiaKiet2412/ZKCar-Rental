import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Booking from '../../models/Booking.js';
import BookingPaymentRecord from '../../models/BookingPaymentRecord.js';
import CouponReservation from '../../models/CouponReservation.js';
import Discount from '../../models/Discount.js';
import ProviderPaymentEvent from '../../models/ProviderPaymentEvent.js';
import Vehicle from '../../models/Vehicle.js';
import { processVnpayCallback } from '../../services/vnpayCallbackService.js';
import { getBookingFinancialSummary } from '../../services/payment/bookingLedger.js';

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI. Dùng cổng giả lập nên không gọi VNPay thật.
process.env.PAYMENT_PROVIDER = 'mock';
process.env.CLIENT_URL ||= 'http://localhost:3000';
process.env.VNP_TMN_CODE ||= 'TESTCODE';
process.env.VNP_HASH_SECRET ||= 'test-secret';
const { createPaymentUrl } = await import('../paymentController.js');

const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const HOUR = 60 * 60 * 1000;

const makeRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
};

test('checkout creates rental-only payment orders and leaves the booking untouched (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const databaseName = new URL(uri).pathname.replace(/^\/+/, '');
  if (!/test/i.test(databaseName)) throw new Error('Replica Set test URI must target a dedicated test database.');
  await mongoose.connect(uri);
  await Promise.all([
    Booking.init(), Discount.init(), CouponReservation.init(), ProviderPaymentEvent.init(),
    BookingPaymentRecord.init(), Vehicle.init()
  ]);
  const bookings = [];
  t.after(async () => {
    try {
      await BookingPaymentRecord.deleteMany({ booking: { $in: bookings } });
      await ProviderPaymentEvent.deleteMany({ booking: { $in: bookings } });
      await Booking.deleteMany({ _id: { $in: bookings } });
    } finally {
      await mongoose.disconnect();
    }
  });

  const base = Date.now() + 120 * 24 * HOUR;
  const makeBooking = async (extra = {}) => {
    const booking = await Booking.create({
      vehicle: new mongoose.Types.ObjectId(),
      pickupDate: new Date(base), returnDate: new Date(base + 24 * HOUR),
      originalAmount: 2000000, finalAmount: 2000000, depositAmount: 3000000, holdFee: 500000, ...extra
    });
    bookings.push(booking._id);
    return booking;
  };
  const create = async (booking, body) => {
    const res = makeRes();
    await createPaymentUrl({ body: { bookingId: booking._id.toString(), ...body }, headers: {}, socket: {} }, res);
    return res;
  };
  const pay = (booking, orderId, amount) => processVnpayCallback({
    bookingId: booking._id.toString(), orderId, amount, responseCode: '00',
    transactionNo: `TX-${orderId}`, bankCode: 'TEST', payDate: '20261201070000'
  });
  const cacheOf = (b) => ({ paidAmount: b.paidAmount, remainingAmount: b.remainingAmount, paymentType: b.paymentType, vnpayOrderId: b.vnpayOrderId });

  await t.test('full creates a rental-only order and does not write money fields on the booking', async () => {
    const booking = await makeBooking();
    const before = cacheOf(await Booking.findById(booking._id));
    const res = await create(booking, { paymentType: 'full', amount: 2000000 });

    assert.equal(res.statusCode, 200);
    const event = await ProviderPaymentEvent.findOne({ orderId: res.body.orderId });
    assert.equal(event.amount, 2000000);
    assert.deepEqual({ rental: event.allocation.rental, deposit: event.allocation.deposit }, { rental: 2000000, deposit: 0 });
    // Tạo link xong khách bỏ ngang: đơn không được mang số liệu của khoản chưa thanh toán.
    assert.deepEqual(cacheOf(await Booking.findById(booking._id)), before);
  });

  await t.test('hold creates the hold order and does not write money fields on the booking', async () => {
    const booking = await makeBooking();
    const before = cacheOf(await Booking.findById(booking._id));
    const res = await create(booking, { paymentType: 'hold', amount: 500000 });

    assert.equal(res.statusCode, 200);
    const event = await ProviderPaymentEvent.findOne({ orderId: res.body.orderId });
    assert.equal(event.amount, 500000);
    assert.deepEqual({ rental: event.allocation.rental, deposit: event.allocation.deposit }, { rental: 500000, deposit: 0 });
    assert.deepEqual(cacheOf(await Booking.findById(booking._id)), before);
  });

  await t.test('an amount from an old client (rental + deposit) is rejected with the reload message and creates nothing', async () => {
    const booking = await makeBooking();
    const res = await create(booking, { paymentType: 'full', amount: 5000000 });

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
    assert.equal(res.body.message, 'Vui lòng tải lại trang và thử lại.');
    assert.equal(await ProviderPaymentEvent.countDocuments({ booking: booking._id }), 0);
  });

  await t.test('paying a full order: rental paid, deposit still due; the balance is then the deposit only', async () => {
    const booking = await makeBooking();
    const checkout = await create(booking, { paymentType: 'full', amount: 2000000 });
    const settled = await pay(booking, checkout.body.orderId, 2000000);
    assert.equal(settled.outcome, 'settled');

    const afterCheckout = await Booking.findById(booking._id);
    assert.equal(afterCheckout.status, 'confirmed');
    assert.equal(afterCheckout.paymentType, 'full');
    assert.equal(afterCheckout.paidAmount, 2000000);
    assert.equal(afterCheckout.remainingAmount, 3000000);
    let summary = await getBookingFinancialSummary(afterCheckout);
    assert.deepEqual([summary.rental.outstanding, summary.deposit.outstanding], [0, 3000000]);

    // D1d: khách trả trước phần còn thiếu (chỉ còn thế chấp).
    const balance = await create(booking, { paymentType: 'balance', amount: 3000000 });
    assert.equal(balance.statusCode, 200);
    assert.deepEqual(balance.body.allocation, { rental: 0, deposit: 3000000 });
    assert.equal((await pay(booking, balance.body.orderId, 3000000)).outcome, 'settled');

    const afterBalance = await Booking.findById(booking._id);
    assert.equal(afterBalance.paymentType, 'full');
    assert.equal(afterBalance.remainingAmount, 0);
    assert.equal(afterBalance.paidAmount, 5000000);
    summary = await getBookingFinancialSummary(afterBalance);
    assert.deepEqual([summary.rental.outstanding, summary.deposit.outstanding, summary.deposit.held], [0, 0, 3000000]);
  });

  await t.test('after a hold, paying the balance turns paymentType to full only once the rental is complete', async () => {
    const booking = await makeBooking();
    const checkout = await create(booking, { paymentType: 'hold', amount: 500000 });
    await pay(booking, checkout.body.orderId, 500000);
    assert.equal((await Booking.findById(booking._id)).paymentType, 'hold');

    const balance = await create(booking, { paymentType: 'balance', amount: 4500000 });
    assert.deepEqual(balance.body.allocation, { rental: 1500000, deposit: 3000000 });
    await pay(booking, balance.body.orderId, 4500000);
    const after = await Booking.findById(booking._id);
    assert.equal(after.paymentType, 'full');
    assert.equal(after.remainingAmount, 0);
  });

  await t.test('E1: a booking flagged needsReview cannot create a payment order and is not modified', async () => {
    const booking = await makeBooking({ needsReview: true, reviewReason: 'vehicle_not_available' });
    const before = cacheOf(await Booking.findById(booking._id));
    const res = await create(booking, { paymentType: 'full', amount: 2000000 });

    assert.equal(res.statusCode, 409);
    assert.equal(await ProviderPaymentEvent.countDocuments({ booking: booking._id }), 0);
    assert.deepEqual(cacheOf(await Booking.findById(booking._id)), before);
  });
});
