import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Booking from '../../models/Booking.js';
import BookingPaymentRecord from '../../models/BookingPaymentRecord.js';
import CouponReservation from '../../models/CouponReservation.js';
import ProviderPaymentEvent from '../../models/ProviderPaymentEvent.js';
import { updateBookingStatus } from '../bookingLifecycleController.js';
import { processVnpayCallback } from '../../services/vnpayCallbackService.js';
import { collectBalanceAtPickup } from '../../services/payment/pickupCollection.js';
import { getBookingFinancialSummary } from '../../services/payment/bookingLedger.js';

process.env.VNP_TMN_CODE ||= 'TESTCODE';
process.env.VNP_HASH_SECRET ||= 'test-secret';
const { createPaymentUrl } = await import('../paymentController.js');

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const HOUR = 60 * 60 * 1000;
const HOLD = 500000;

const call = async (handler, req) => {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  await handler(req, res);
  return res;
};

test('payment amounts around holdFee (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const databaseName = new URL(uri).pathname.replace(/^\/+/, '');
  if (!/test/i.test(databaseName)) throw new Error('Replica Set test URI must target a dedicated test database.');
  const env = { PAYMENT_PROVIDER: process.env.PAYMENT_PROVIDER, CLIENT_URL: process.env.CLIENT_URL };
  Object.assign(process.env, { PAYMENT_PROVIDER: 'mock', CLIENT_URL: 'http://localhost:3000' });
  await mongoose.connect(uri);
  await Promise.all([Booking, BookingPaymentRecord, CouponReservation, ProviderPaymentEvent].map((m) => m.init()));

  const ids = [];
  t.after(async () => {
    Object.entries(env).forEach(([key, value]) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; });
    try {
      await ProviderPaymentEvent.deleteMany({ booking: { $in: ids } });
      await BookingPaymentRecord.collection.deleteMany({ booking: { $in: ids } });
      await Booking.deleteMany({ _id: { $in: ids } });
    } finally {
      await mongoose.disconnect();
    }
  });

  const makeBooking = async (finalAmount, depositAmount) => {
    const booking = await Booking.create({
      vehicle: new mongoose.Types.ObjectId(),
      pickupDate: new Date(Date.now() + 48 * HOUR), returnDate: new Date(Date.now() + 72 * HOUR),
      originalAmount: 800000, finalAmount, depositAmount
    });
    ids.push(booking._id);
    return booking;
  };

  const pay = (booking, paymentType, amount) => call(createPaymentUrl, { body: { bookingId: booking.id, paymentType, amount } });

  // Đi đúng đường callback: cổng báo thành công cho lệnh đã lưu.
  const settle = async (booking, orderId) => {
    const event = await ProviderPaymentEvent.findOne({ orderId });
    return processVnpayCallback({
      bookingId: booking.id, orderId, amount: event.amount, responseCode: '00',
      transactionNo: `T${orderId}`, bankCode: 'NCB'
    });
  };
  const handover = (booking) => call(updateBookingStatus, {
    params: { id: booking.id }, body: { status: 'ongoing', confirmHandover: true }, user: { _id: new mongoose.Types.ObjectId(), role: 'admin' }
  });
  const rentalRecorded = async (booking) => (await BookingPaymentRecord.find({ booking: booking._id, component: 'rental', type: 'payment' }))
    .reduce((sum, row) => sum + row.amount, 0);

  // 91.200 = phí còn lại của đơn dùng mã giảm 100% tiền thuê (bảo hiểm + VAT).
  for (const finalAmount of [91200, HOLD - 1, HOLD, HOLD + 1, 891200]) {
    for (const paymentType of ['hold', 'full']) {
      for (const depositAmount of [0, 3000000]) {
        await t.test(`final ${finalAmount}, ${paymentType}, deposit ${depositAmount}`, async () => {
          const booking = await makeBooking(finalAmount, depositAmount);
          const expected = paymentType === 'full' ? finalAmount : Math.min(HOLD, finalAmount);
          assert.equal(booking.toJSON().holdFee, Math.min(HOLD, finalAmount));
          assert.equal((await Booking.findById(booking.id).lean()).holdFee, HOLD);

          const order = await pay(booking, paymentType, expected);
          assert.equal(order.statusCode, 200, JSON.stringify(order.body));
          assert.equal(await BookingPaymentRecord.countDocuments({ booking: booking._id }), 0);

          assert.equal((await settle(booking, order.body.orderId)).outcome, 'settled');
          const paid = await Booking.findById(booking.id);
          assert.equal(paid.paidAmount, expected);
          assert.equal(paid.remainingAmount, finalAmount + depositAmount - expected);
          assert.equal(paid.paymentType, expected >= finalAmount ? 'full' : 'hold');
          assert.equal(await rentalRecorded(booking), expected);
          const summary = await getBookingFinancialSummary(paid);
          assert.equal(summary.rental.outstanding, finalAmount - expected);
          assert.equal(summary.deposit.collected, 0);
          assert.equal(summary.deposit.outstanding, depositAmount);

          const due = finalAmount - expected + depositAmount;
          if (due > 0) {
            assert.equal((await handover(booking)).statusCode, 409);
            // Thu phần còn lại: một nửa ca trả online, một nửa admin thu khi nhận xe.
            if (paymentType === 'hold') {
              const balance = await pay(booking, 'balance', due);
              assert.equal(balance.statusCode, 200, JSON.stringify(balance.body));
              await settle(booking, balance.body.orderId);
            } else {
              await collectBalanceAtPickup({
                bookingId: booking.id, actorId: new mongoose.Types.ObjectId(),
                method: 'cash', expectedAmount: due, idempotencyKey: `edge-${booking.id}`
              });
            }
          }
          assert.equal(await rentalRecorded(booking), finalAmount);
          assert.equal((await handover(booking)).statusCode, 200);
        });
      }
    }
  }

  await t.test('the amount a stale page would send (full holdFee) is refused', async () => {
    const booking = await makeBooking(91200, 3000000);
    const res = await pay(booking, 'hold', HOLD);
    assert.equal(res.statusCode, 400);
    assert.equal(await ProviderPaymentEvent.countDocuments({ booking: booking._id }), 0);
  });

  await t.test('a 0đ booking creates no order, event or ledger record', async () => {
    for (const paymentType of ['hold', 'full']) {
      const booking = await makeBooking(0, 3000000);
      const res = await pay(booking, paymentType);
      assert.equal(res.statusCode, 400);
      assert.match(res.body.message, /0đ/);
      assert.equal(await ProviderPaymentEvent.countDocuments({ booking: booking._id }), 0);
      assert.equal(await BookingPaymentRecord.countDocuments({ booking: booking._id }), 0);
      const stored = await Booking.findById(booking.id);
      assert.deepEqual([stored.status, stored.paymentStatus], ['pending', 'pending']);
    }
  });
});
