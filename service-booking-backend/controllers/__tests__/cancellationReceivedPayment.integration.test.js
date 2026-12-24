import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Booking from '../../models/Booking.js';
import BookingPaymentRecord from '../../models/BookingPaymentRecord.js';
import CouponReservation from '../../models/CouponReservation.js';
import ProviderPaymentEvent from '../../models/ProviderPaymentEvent.js';
import { processVnpayCallback, registerVnpayOrder } from '../../services/vnpayCallbackService.js';
import { updateBookingStatus, cancelBooking } from '../bookingController.js';

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const HOUR = 60 * 60 * 1000;

const call = async (handler, req) => {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  await handler(req, res);
  return res;
};
const admin = () => ({ _id: new mongoose.Types.ObjectId(), role: 'admin' });
const viaStatus = (booking) => call(updateBookingStatus, { params: { id: String(booking._id) }, body: { status: 'cancelled' } });
const viaCancel = (booking) => call(cancelBooking, { params: { id: String(booking._id) }, user: admin(), body: {} });

test('cancelling around VNPay payment events (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const databaseName = new URL(uri).pathname.replace(/^\/+/, '');
  if (!/test/i.test(databaseName)) throw new Error('Replica Set test URI must target a dedicated test database.');
  await mongoose.connect(uri);
  await Promise.all([Booking.init(), BookingPaymentRecord.init(), CouponReservation.init(), ProviderPaymentEvent.init()]);
  const created = [];
  t.after(async () => {
    try {
      await BookingPaymentRecord.deleteMany({ booking: { $in: created } });
      await ProviderPaymentEvent.deleteMany({ booking: { $in: created } });
      await Booking.deleteMany({ _id: { $in: created } });
    } finally {
      await mongoose.disconnect();
    }
  });

  const start = Date.now() + 200 * 24 * HOUR;
  const makeOrder = async () => {
    const booking = await Booking.create({
      vehicle: new mongoose.Types.ObjectId(), pickupDate: new Date(start), returnDate: new Date(start + 24 * HOUR),
      originalAmount: 2000000, finalAmount: 2000000, holdFee: 500000
    });
    created.push(booking._id);
    const orderId = `${booking._id}_HOLD`;
    await registerVnpayOrder({ booking, orderId, amount: 500000, allocation: { rental: 500000, deposit: 0 } });
    return { booking, orderId };
  };
  const pay = ({ booking, orderId }) => processVnpayCallback({
    bookingId: String(booking._id), orderId, amount: 500000, responseCode: '00',
    transactionNo: `TX-${orderId}`, bankCode: 'TEST', payDate: '20261201070000'
  });
  const reload = (booking) => Booking.findById(booking._id).lean();
  const eventOf = (orderId) => ProviderPaymentEvent.findOne({ orderId }).lean();

  await t.test('a received, unsettled event blocks both cancel routes while the booking is pending', async () => {
    const order = await makeOrder();
    await ProviderPaymentEvent.updateOne({ orderId: order.orderId }, { $set: { status: 'received' } });
    for (const res of [await viaStatus(order.booking), await viaCancel(order.booking)]) {
      assert.equal(res.statusCode, 409);
      assert.equal(res.body.code, 'payment_processing');
    }
    assert.equal((await reload(order.booking)).status, 'pending');
  });

  await t.test('an initiated event does not block; a later success goes to reconciliation', async () => {
    for (const cancel of [viaStatus, viaCancel]) {
      const order = await makeOrder();
      assert.equal((await cancel(order.booking)).statusCode, 200);
      assert.equal((await pay(order)).outcome, 'reconciliation_required');
      const after = await reload(order.booking);
      assert.equal(after.status, 'cancelled');
      assert.equal(after.needsReview, true);
      assert.equal((await eventOf(order.orderId)).status, 'reconciliation_required');
    }
  });

  await t.test('a callback racing a cancel never leaves a cancelled booking marked as paid', async () => {
    for (let i = 0; i < 10; i += 1) {
      const order = await makeOrder();
      const [paid, cancelled] = await Promise.all([pay(order), viaCancel(order.booking)]);
      const after = await reload(order.booking);
      const event = await eventOf(order.orderId);
      if (cancelled.statusCode === 200) {
        assert.equal(after.status, 'cancelled');
        assert.notEqual(after.paymentStatus, 'paid');
        assert.equal(paid.outcome, 'reconciliation_required');
        assert.equal(event.status, 'reconciliation_required');
      } else {
        assert.equal(after.status, 'confirmed');
        assert.equal(event.status, 'settled');
      }
    }
  });
});
