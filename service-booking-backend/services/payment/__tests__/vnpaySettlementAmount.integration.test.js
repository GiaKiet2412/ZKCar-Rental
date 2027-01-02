import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Booking from '../../../models/Booking.js';
import Discount from '../../../models/Discount.js';
import CouponReservation from '../../../models/CouponReservation.js';
import ProviderPaymentEvent from '../../../models/ProviderPaymentEvent.js';
import Vehicle from '../../../models/Vehicle.js';
import { processVnpayCallback, registerVnpayOrder } from '../../vnpayCallbackService.js';
import { computePaymentAllocation } from '../bookingLedger.js';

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
  const makeBooking = async (extra = {}) => {
    const booking = await Booking.create({
      vehicle: new mongoose.Types.ObjectId(), pickupDate: new Date(Date.now() + 86400000),
      returnDate: new Date(Date.now() + 172800000), originalAmount: 100000, finalAmount: 90000,
      status: 'pending', paymentStatus: 'pending', ...extra
    });
    ids.bookings.push(booking._id);
    return booking;
  };
  const registerOrder = async (booking, suffix, amount, allocation) => {
    const orderId = `${booking._id}_${suffix}`;
    const event = await registerVnpayOrder({ booking, orderId, amount, allocation });
    ids.events.push(event._id);
    return orderId;
  };
  const pay = (booking, orderId, amount, transactionNo, responseCode = '00') =>
    processVnpayCallback({
      bookingId: booking._id.toString(), orderId, amount, responseCode,
      transactionNo, bankCode: 'TEST', payDate: '20261201070000'
    });

  await t.test('paying the older hold order after a full order was created keeps the hold amounts', async () => {
    // Tiền thuê lớn hơn phí giữ chỗ: giữ chỗ mới trả một phần tiền thuê nên paymentType phải là 'hold'.
    const booking = await makeBooking({ originalAmount: 2000000, finalAmount: 2000000 });
    const totalDue = booking.finalAmount + booking.depositAmount;
    const holdOrder = await registerOrder(booking, 'HOLD', booking.holdFee, computePaymentAllocation(booking, 'hold'));
    await registerOrder(booking, 'FULL', booking.finalAmount, computePaymentAllocation(booking, 'full'));
    // Đơn tạo trước thay đổi này: createPaymentUrl từng ghi đè các trường tiền của đơn trước khi khách trả.
    await Booking.updateOne({ _id: booking._id }, {
      $set: { paymentType: 'full', paidAmount: booking.finalAmount, remainingAmount: 0, vnpayOrderId: `${booking._id}_FULL` }
    });

    const result = await pay(booking, holdOrder, booking.holdFee, 'HOLD-TX');
    const after = await Booking.findById(booking._id);

    assert.equal(result.outcome, 'settled');
    assert.equal(after.paymentStatus, 'paid');
    assert.equal(after.paidAmount, booking.holdFee);
    assert.equal(after.paymentType, 'hold');
    assert.equal(after.remainingAmount, totalDue - booking.holdFee);
    assert.equal(after.vnpayOrderId, holdOrder);
  });

  await t.test('paying the full order after a hold order was created records a full (rental) payment', async () => {
    // Tiền thuê lớn hơn phí giữ chỗ để lệnh giữ chỗ và lệnh trả đủ khác nhau.
    const booking = await makeBooking({ originalAmount: 2000000, finalAmount: 2000000 });
    await registerOrder(booking, 'HOLD', booking.holdFee, computePaymentAllocation(booking, 'hold'));
    const fullOrder = await registerOrder(booking, 'FULL', booking.finalAmount, computePaymentAllocation(booking, 'full'));
    // Đơn tạo trước thay đổi này: lệnh "giữ chỗ" tạo sau cùng đã ghi đè các trường tiền của đơn
    await Booking.updateOne({ _id: booking._id }, {
      $set: { paymentType: 'hold', paidAmount: booking.holdFee, remainingAmount: booking.finalAmount + booking.depositAmount - booking.holdFee }
    });

    const result = await pay(booking, fullOrder, booking.finalAmount, 'FULL-TX');
    const after = await Booking.findById(booking._id);

    assert.equal(result.outcome, 'settled');
    assert.equal(after.paidAmount, booking.finalAmount);
    assert.equal(after.paymentType, 'full');
    assert.equal(after.remainingAmount, booking.depositAmount);
    assert.equal(after.vnpayOrderId, fullOrder);
  });

  await t.test('a full order created before this change (rental + deposit) leaves nothing remaining', async () => {
    const booking = await makeBooking();
    const totalDue = booking.finalAmount + booking.depositAmount;
    const oldOrder = await registerOrder(booking, 'OLDFULL', totalDue, { rental: booking.finalAmount, deposit: booking.depositAmount });

    const result = await pay(booking, oldOrder, totalDue, 'OLDFULL-TX');
    const after = await Booking.findById(booking._id);

    assert.equal(result.outcome, 'settled');
    assert.equal(after.paidAmount, totalDue);
    assert.equal(after.paymentType, 'full');
    assert.equal(after.remainingAmount, 0);
  });

  await t.test('a failure callback after a successful payment keeps the booking paid', async () => {
    const booking = await makeBooking({ originalAmount: 2000000, finalAmount: 2000000 });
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
