import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Booking from '../../../models/Booking.js';
import Discount from '../../../models/Discount.js';
import CouponReservation from '../../../models/CouponReservation.js';
import ProviderPaymentEvent from '../../../models/ProviderPaymentEvent.js';
import Vehicle from '../../../models/Vehicle.js';
import { processVnpayCallback, registerVnpayOrder } from '../../vnpayCallbackService.js';

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const HOUR = 60 * 60 * 1000;

test('settlement re-checks vehicle availability (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const databaseName = new URL(uri).pathname.replace(/^\/+/, '');
  if (!/test/i.test(databaseName)) throw new Error('Replica Set test URI must target a dedicated test database.');
  await mongoose.connect(uri);
  await Promise.all([
    Booking.init(), Discount.init(), CouponReservation.init(), ProviderPaymentEvent.init(), Vehicle.init()
  ]);
  const ids = { bookings: [], events: [] };
  t.after(async () => {
    try {
      if (ids.events.length) await ProviderPaymentEvent.deleteMany({ _id: { $in: ids.events } });
      if (ids.bookings.length) await Booking.deleteMany({ _id: { $in: ids.bookings } });
    } finally {
      await mongoose.disconnect();
    }
  });

  // Mỗi test dùng một xe riêng và một mốc thời gian cố định trong tương lai: không ảnh hưởng nhau hay dữ liệu khác.
  const base = Date.now() + 30 * 24 * HOUR;
  const makeBooking = async ({ vehicle, startHours, endHours, paid = false }) => {
    const booking = await Booking.create({
      vehicle, pickupDate: new Date(base + startHours * HOUR), returnDate: new Date(base + endHours * HOUR),
      originalAmount: 2000000, finalAmount: 2000000,
      status: paid ? 'confirmed' : 'pending', paymentStatus: paid ? 'paid' : 'pending'
    });
    ids.bookings.push(booking._id);
    return booking;
  };
  const payHold = async (booking) => {
    const orderId = `${booking._id}_HOLD`;
    const event = await registerVnpayOrder({ booking, orderId, amount: booking.holdFee });
    ids.events.push(event._id);
    const result = await processVnpayCallback({
      bookingId: booking._id.toString(), orderId, amount: booking.holdFee, responseCode: '00',
      transactionNo: `TX-${booking._id}`, bankCode: 'TEST', payDate: '20261201070000'
    });
    return { orderId, result };
  };

  await t.test('second customer paying for an overlapping slot is not confirmed and is flagged', async () => {
    const vehicle = new mongoose.Types.ObjectId();
    await makeBooking({ vehicle, startHours: 0, endHours: 24, paid: true });
    const second = await makeBooking({ vehicle, startHours: 10, endHours: 34 });

    const { orderId, result } = await payHold(second);
    const after = await Booking.findById(second._id);
    const event = await ProviderPaymentEvent.findOne({ orderId });

    assert.equal(result.outcome, 'reconciliation_required');
    assert.equal(result.settled, false);
    assert.equal(after.status, 'pending');
    assert.equal(after.paymentStatus, 'pending');
    assert.equal(after.needsReview, true);
    assert.equal(after.reviewReason, 'vehicle_not_available');
    assert.equal(event.status, 'reconciliation_required');
    assert.equal(event.reconciliationReason, 'vehicle_not_available');
  });

  await t.test('the one-hour buffer counts as a conflict', async () => {
    const vehicle = new mongoose.Types.ObjectId();
    await makeBooking({ vehicle, startHours: 0, endHours: 24, paid: true });
    const second = await makeBooking({ vehicle, startHours: 24.5, endHours: 48 });

    const { result } = await payHold(second);
    assert.equal(result.outcome, 'reconciliation_required');
  });

  await t.test('a non-overlapping slot settles normally and is not flagged', async () => {
    const vehicle = new mongoose.Types.ObjectId();
    await makeBooking({ vehicle, startHours: 0, endHours: 24, paid: true });
    const second = await makeBooking({ vehicle, startHours: 26, endHours: 50 });

    const { result } = await payHold(second);
    const after = await Booking.findById(second._id);

    assert.equal(result.outcome, 'settled');
    assert.equal(after.paymentStatus, 'paid');
    assert.equal(after.status, 'confirmed');
    assert.equal(after.needsReview, false);
  });

  await t.test('another vehicle at the same time does not conflict', async () => {
    await makeBooking({ vehicle: new mongoose.Types.ObjectId(), startHours: 0, endHours: 24, paid: true });
    const second = await makeBooking({ vehicle: new mongoose.Types.ObjectId(), startHours: 0, endHours: 24 });

    const { result } = await payHold(second);
    assert.equal(result.outcome, 'settled');
  });

  await t.test('repeating the callback of a settled booking stays settled and never flags it', async () => {
    const vehicle = new mongoose.Types.ObjectId();
    const only = await makeBooking({ vehicle, startHours: 0, endHours: 24 });
    const first = await payHold(only);
    assert.equal(first.result.outcome, 'settled');

    const again = await processVnpayCallback({
      bookingId: only._id.toString(), orderId: first.orderId, amount: only.holdFee, responseCode: '00',
      transactionNo: `TX-${only._id}`, bankCode: 'TEST', payDate: '20261201070000'
    });
    const after = await Booking.findById(only._id);
    assert.equal(again.outcome, 'already_settled');
    assert.equal(after.paymentStatus, 'paid');
    assert.equal(after.needsReview, false);
  });
});
