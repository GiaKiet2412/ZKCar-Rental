import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Booking from '../../../models/Booking.js';
import Discount from '../../../models/Discount.js';
import CouponReservation from '../../../models/CouponReservation.js';
import ProviderPaymentEvent from '../../../models/ProviderPaymentEvent.js';
import BookingPaymentRecord from '../../../models/BookingPaymentRecord.js';
import Vehicle from '../../../models/Vehicle.js';
import { processVnpayCallback, registerVnpayOrder } from '../../vnpayCallbackService.js';
import { computePaymentAllocation } from '../bookingLedger.js';
import { collectBalanceAtPickup } from '../pickupCollection.js';

process.env.VNP_TMN_CODE ||= 'TESTCODE';
process.env.VNP_HASH_SECRET ||= 'test-secret';
const { updateBookingStatus, completeBooking } = await import('../../../controllers/bookingController.js');
const { requireCollectedPayments } = await import('../../../middleware/requireCollectedPayments.js');

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const HOUR = 60 * 60 * 1000;

test('starting or completing a trip requires every amount to be collected (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const databaseName = new URL(uri).pathname.replace(/^\/+/, '');
  if (!/test/i.test(databaseName)) throw new Error('Replica Set test URI must target a dedicated test database.');
  await mongoose.connect(uri);
  await Promise.all([
    Booking.init(), Discount.init(), CouponReservation.init(), ProviderPaymentEvent.init(),
    BookingPaymentRecord.init(), Vehicle.init()
  ]);
  const ids = { bookings: [], events: [] };
  t.after(async () => {
    try {
      if (ids.bookings.length) await BookingPaymentRecord.deleteMany({ booking: { $in: ids.bookings } });
      if (ids.events.length) await ProviderPaymentEvent.deleteMany({ _id: { $in: ids.events } });
      if (ids.bookings.length) await Booking.deleteMany({ _id: { $in: ids.bookings } });
    } finally {
      await mongoose.disconnect();
    }
  });

  const base = Date.now() + 150 * 24 * HOUR;
  const newBooking = async (extra = {}) => {
    const booking = await Booking.create({
      vehicle: new mongoose.Types.ObjectId(),
      pickupDate: new Date(base), returnDate: new Date(base + 24 * HOUR),
      originalAmount: 2000000, finalAmount: 2000000, depositAmount: 3000000, holdFee: 500000, ...extra
    });
    ids.bookings.push(booking._id);
    return booking;
  };
  const confirmedHoldBooking = async () => {
    const booking = await newBooking();
    const orderId = `${booking._id}_HOLD`;
    const event = await registerVnpayOrder({
      booking, orderId, amount: 500000, allocation: computePaymentAllocation(booking, 'hold')
    });
    ids.events.push(event._id);
    await processVnpayCallback({
      bookingId: booking._id.toString(), orderId, amount: 500000, responseCode: '00',
      transactionNo: `TX-${orderId}`, bankCode: 'TEST', payDate: '20261201070000'
    });
    return Booking.findById(booking._id);
  };
  const collectAll = (booking) => collectBalanceAtPickup({
    bookingId: booking._id.toString(), actorId: new mongoose.Types.ObjectId(), method: 'cash',
    idempotencyKey: `key-${new mongoose.Types.ObjectId()}`, expectedAmount: 4500000
  });
  // Chạy đúng chuỗi của route: middleware chặn trước, qua được mới tới controller.
  const call = async (handler, booking, body = {}) => {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (payload) => { res.body = payload; return res; };
    const req = { params: { id: booking._id.toString() }, body };
    const gate = handler === completeBooking ? requireCollectedPayments({ always: true }) : requireCollectedPayments();
    let passed = false;
    await gate(req, res, (error) => { if (error) throw error; passed = true; });
    if (passed) await handler(req, res);
    return res;
  };
  const statusOf = async (booking) => (await Booking.findById(booking._id)).status;

  await t.test('cannot start the trip while rental or deposit is still owed', async () => {
    const booking = await confirmedHoldBooking();
    const res = await call(updateBookingStatus, booking, { status: 'ongoing', confirmHandover: true });

    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'payment_outstanding');
    assert.deepEqual(res.body.outstanding, { rental: 1500000, deposit: 3000000 });
    assert.equal(await statusOf(booking), 'confirmed');
  });

  await t.test('cannot complete a booking straight from confirmed while money is owed', async () => {
    const booking = await confirmedHoldBooking();
    const viaComplete = await call(completeBooking, booking, { confirmReturn: true });
    const viaStatus = await call(updateBookingStatus, booking, { status: 'completed', confirmReturn: true });

    assert.equal(viaComplete.statusCode, 409);
    assert.equal(viaStatus.statusCode, 409);
    assert.equal(await statusOf(booking), 'confirmed');
  });

  await t.test('after the balance is collected the trip can start and finish', async () => {
    const booking = await confirmedHoldBooking();
    await collectAll(booking);

    const started = await call(updateBookingStatus, booking, { status: 'ongoing', confirmHandover: true });
    assert.equal(started.statusCode, 200);
    assert.equal(await statusOf(booking), 'ongoing');

    const completed = await call(completeBooking, booking, { confirmReturn: true });
    assert.equal(completed.statusCode, 200);
    assert.equal(await statusOf(booking), 'completed');
  });

  await t.test('a booking whose rental was paid online still needs the deposit before the trip starts', async () => {
    const booking = await newBooking();
    const orderId = `${booking._id}_FULL`;
    const event = await registerVnpayOrder({
      booking, orderId, amount: 2000000, allocation: computePaymentAllocation(booking, 'full')
    });
    ids.events.push(event._id);
    await processVnpayCallback({
      bookingId: booking._id.toString(), orderId, amount: 2000000, responseCode: '00',
      transactionNo: `TX-${orderId}`, bankCode: 'TEST', payDate: '20261201070000'
    });

    const blocked = await call(updateBookingStatus, booking, { status: 'ongoing', confirmHandover: true });
    assert.equal(blocked.statusCode, 409);
    assert.equal(blocked.body.code, 'payment_outstanding');
    assert.deepEqual(blocked.body.outstanding, { rental: 0, deposit: 3000000 });
    assert.equal(await statusOf(booking), 'confirmed');

    await collectBalanceAtPickup({
      bookingId: booking._id.toString(), actorId: new mongoose.Types.ObjectId(), method: 'cash',
      idempotencyKey: `key-${new mongoose.Types.ObjectId()}`, expectedAmount: 3000000
    });
    const started = await call(updateBookingStatus, booking, { status: 'ongoing', confirmHandover: true });
    assert.equal(started.statusCode, 200);
    assert.equal(await statusOf(booking), 'ongoing');
    assert.equal((await Booking.findById(booking._id)).paymentType, 'full');
  });

  await t.test('a booking fully paid online before this change (rental + deposit) can start without any extra collection', async () => {
    const booking = await newBooking();
    const orderId = `${booking._id}_FULL`;
    const event = await registerVnpayOrder({
      booking, orderId, amount: 5000000, allocation: { rental: 2000000, deposit: 3000000 }
    });
    ids.events.push(event._id);
    await processVnpayCallback({
      bookingId: booking._id.toString(), orderId, amount: 5000000, responseCode: '00',
      transactionNo: `TX-${orderId}`, bankCode: 'TEST', payDate: '20261201070000'
    });

    const res = await call(updateBookingStatus, booking, { status: 'ongoing', confirmHandover: true });
    assert.equal(res.statusCode, 200);
    assert.equal(await statusOf(booking), 'ongoing');
  });

  await t.test('a booking paid before the ledger existed keeps the old behaviour', async () => {
    const booking = await newBooking({ status: 'confirmed', paymentStatus: 'paid', paidAmount: 500000, remainingAmount: 4500000 });
    const res = await call(updateBookingStatus, booking, { status: 'ongoing', confirmHandover: true });
    assert.equal(res.statusCode, 200);
    assert.equal(await statusOf(booking), 'ongoing');
  });

  await t.test('cancelling is never blocked by the collection gate', async () => {
    const booking = await confirmedHoldBooking();
    const res = await call(updateBookingStatus, booking, { status: 'cancelled' });
    // Cổng thu tiền không áp dụng cho hủy; đơn đã thanh toán bị chặn bởi quy tắc hủy (D2-0).
    assert.equal(res.body.code, 'paid_booking');
    assert.equal(await statusOf(booking), 'confirmed');
  });
});
