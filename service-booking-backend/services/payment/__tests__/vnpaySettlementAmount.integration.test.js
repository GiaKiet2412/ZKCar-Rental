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

test('settlement records the amount that was actually paid (MongoDB Replica Set)', { skip: !uri }, async (t) => {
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

  // Mỗi đơn: finalAmount 90000 + depositAmount mặc định 3000000 = 3090000 phải trả đủ; giữ chỗ = holdFee mặc định.
  const makeBooking = async () => {
    const booking = await Booking.create({
      vehicle: new mongoose.Types.ObjectId(), pickupDate: new Date(Date.now() + 86400000),
      returnDate: new Date(Date.now() + 172800000), originalAmount: 100000, finalAmount: 90000,
      status: 'pending', paymentStatus: 'pending'
    });
    ids.bookings.push(booking._id);
    return booking;
  };
  const registerOrder = async (booking, suffix, amount) => {
    const orderId = `${booking._id}_${suffix}`;
    const event = await registerVnpayOrder({ booking, orderId, amount });
    ids.events.push(event._id);
    return orderId;
  };
  const pay = (booking, orderId, amount, transactionNo, responseCode = '00') =>
    processVnpayCallback({
      bookingId: booking._id.toString(), orderId, amount, responseCode,
      transactionNo, bankCode: 'TEST', payDate: '20261201070000'
    });

  await t.test('paying the older hold order after a full order was created keeps the hold amounts', async () => {
    const booking = await makeBooking();
    const fullAmount = booking.finalAmount + booking.depositAmount;
    const holdOrder = await registerOrder(booking, 'HOLD', booking.holdFee);
    await registerOrder(booking, 'FULL', fullAmount);
    // createPaymentUrl của lệnh "trả đủ" (tạo sau) đã ghi đè các trường tiền của đơn
    await Booking.updateOne({ _id: booking._id }, {
      $set: { paymentType: 'full', paidAmount: fullAmount, remainingAmount: 0, vnpayOrderId: `${booking._id}_FULL` }
    });

    const result = await pay(booking, holdOrder, booking.holdFee, 'HOLD-TX');
    const after = await Booking.findById(booking._id);

    assert.equal(result.outcome, 'settled');
    assert.equal(after.paymentStatus, 'paid');
    assert.equal(after.paidAmount, booking.holdFee);
    assert.equal(after.paymentType, 'hold');
    assert.equal(after.remainingAmount, fullAmount - booking.holdFee);
    assert.equal(after.vnpayOrderId, holdOrder);
  });

  await t.test('paying the full order after a hold order was created records a full payment', async () => {
    const booking = await makeBooking();
    const fullAmount = booking.finalAmount + booking.depositAmount;
    await registerOrder(booking, 'HOLD', booking.holdFee);
    const fullOrder = await registerOrder(booking, 'FULL', fullAmount);
    // lệnh "giữ chỗ" tạo sau cùng (khách quay lại chọn giữ chỗ) rồi khách vẫn trả lệnh "trả đủ" cũ
    await Booking.updateOne({ _id: booking._id }, {
      $set: { paymentType: 'hold', paidAmount: booking.holdFee, remainingAmount: fullAmount - booking.holdFee }
    });

    const result = await pay(booking, fullOrder, fullAmount, 'FULL-TX');
    const after = await Booking.findById(booking._id);

    assert.equal(result.outcome, 'settled');
    assert.equal(after.paidAmount, fullAmount);
    assert.equal(after.paymentType, 'full');
    assert.equal(after.remainingAmount, 0);
    assert.equal(after.vnpayOrderId, fullOrder);
  });

  await t.test('a failure callback after a successful payment keeps the booking paid', async () => {
    const booking = await makeBooking();
    const order = await registerOrder(booking, 'HOLD', booking.holdFee);
    await pay(booking, order, booking.holdFee, 'PAID-TX');

    const result = await pay(booking, order, booking.holdFee, '', '24');
    const after = await Booking.findById(booking._id);
    const event = await ProviderPaymentEvent.findOne({ orderId: order });

    assert.equal(result.outcome, 'failed');
    assert.equal(after.paymentStatus, 'paid');
    assert.equal(after.status, 'confirmed');
    assert.equal(after.vnpayTransactionNo, 'PAID-TX');
    assert.equal(event.status, 'settled');
  });
});
