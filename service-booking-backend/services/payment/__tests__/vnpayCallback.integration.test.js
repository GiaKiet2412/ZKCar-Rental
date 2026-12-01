import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Booking from '../../../models/Booking.js';
import Discount from '../../../models/Discount.js';
import CouponReservation from '../../../models/CouponReservation.js';
import ProviderPaymentEvent from '../../../models/ProviderPaymentEvent.js';
import Vehicle from '../../../models/Vehicle.js';
import {
  runCouponTransaction, reserveCouponForBooking, releaseCouponForBooking
} from '../../couponReservationService.js';
import { processVnpayCallback, registerVnpayOrder } from '../../vnpayCallbackService.js';

const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;

const diagnosticStep = async (label, bookingId, operation) => {
  const exists = async (id) => id ? Boolean(await Booking.findById(id).select('_id').lean()) : null;
  console.log('[PRICE007A-DIAG] BEFORE', JSON.stringify({
    label, bookingId: bookingId?.toString() || null, bookingExists: await exists(bookingId)
  }));
  try {
    const result = await operation();
    const id = bookingId || result?._id;
    console.log('[PRICE007A-DIAG] AFTER', JSON.stringify({
      label, bookingId: id?.toString() || null, bookingExists: await exists(id),
      matchedCount: result?.matchedCount, modifiedCount: result?.modifiedCount
    }));
    return result;
  } catch (error) {
    console.error('[PRICE007A-DIAG] REJECTED', label, error?.stack || error);
    throw error;
  }
};
test('VNPay callback settlement integration (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const databaseName = new URL(uri).pathname.replace(/^\/+/, '');
  if (!/test/i.test(databaseName)) throw new Error('Replica Set test URI must target a dedicated test database.');
  await mongoose.connect(uri);
  await Promise.all([Booking.init(), Discount.init(), CouponReservation.init(), ProviderPaymentEvent.init(), Vehicle.init()]);
  const ids = { bookings: [], discounts: [], events: [] };
  t.after(async () => {
    await Promise.all([
      ProviderPaymentEvent.deleteMany({ _id: { $in: ids.events } }),
      CouponReservation.deleteMany({ booking: { $in: ids.bookings } }),
      Booking.deleteMany({ _id: { $in: ids.bookings } }),
      Discount.deleteMany({ _id: { $in: ids.discounts } })
    ]);
    await mongoose.disconnect();
  });

  const makeCase = async ({ status = 'pending', paymentStatus = 'pending', coupon = true, diagnostic = false } = {}) => {
    const code = `T${new mongoose.Types.ObjectId().toString().slice(-10)}`.toUpperCase();
    const discount = coupon ? await Discount.create({
      code, discountValue: 10, quantity: 2,
      validFrom: new Date(Date.now() - 60000), validTo: new Date(Date.now() + 600000)
    }) : null;
    if (discount) ids.discounts.push(discount._id);
    const step = diagnostic ? diagnosticStep : async (_label, _id, operation) => operation();
    const booking = await step('makeCase.Booking.create', null, () => Booking.create({
      vehicle: new mongoose.Types.ObjectId(), pickupDate: new Date(Date.now() + 86400000),
      returnDate: new Date(Date.now() + 172800000), originalAmount: 100000,
      finalAmount: 90000, discountCode: discount?.code, status, paymentStatus,
      paidAmount: 50000, vnpayOrderId: null
    }));
    ids.bookings.push(booking._id);
    const orderId = `${booking._id}_${new mongoose.Types.ObjectId()}`;
    booking.vnpayOrderId = orderId;
    await step('makeCase.booking.save-vnpayOrderId', booking._id, () => booking.save());
    if (discount) await step('makeCase.reserveCouponForBooking', booking._id, () => runCouponTransaction(s => reserveCouponForBooking({
      bookingId: booking._id, discountId: discount._id, session: s
    })));
    const event = await step('makeCase.registerVnpayOrder', booking._id, () => registerVnpayOrder({ booking, orderId, amount: 50000 }));
    ids.events.push(event._id);
    const defaultTransactionNo = `TX${new mongoose.Types.ObjectId()}`;
    const call = (responseCode = '00', transactionNo = defaultTransactionNo) =>
      processVnpayCallback({
        bookingId: booking._id.toString(), orderId, amount: 50000,
        responseCode, transactionNo, bankCode: 'TEST', payDate: '20261201070000'
      });
    return { booking, discount, orderId, transactionNo: defaultTransactionNo, call };
  };

  await t.test('failure callback keeps payable Booking and reservation reserved', async () => {
    const c = await makeCase();
    await c.call('24', '');
    assert.equal((await Booking.findById(c.booking._id)).status, 'pending');
    assert.equal((await Booking.findById(c.booking._id)).paymentStatus, 'failed');
    assert.equal((await CouponReservation.findOne({ booking: c.booking._id })).status, 'reserved');
  });

  await t.test('duplicate failure callback is idempotent', async () => {
    const c = await makeCase();
    await c.call('51', ''); await c.call('51', '');
    assert.equal(await ProviderPaymentEvent.countDocuments({ orderId: c.orderId }), 1);
    assert.equal((await CouponReservation.findOne({ booking: c.booking._id })).status, 'reserved');
  });

  await t.test('payable late success settles and redeems exactly once', async () => {
    const c = await makeCase();
    await c.call('24', '');
    const first = await c.call();
    const bookingAfterFirst = await Booking.findById(c.booking._id);
    const reservationAfterFirst = await CouponReservation.findOne({ booking: c.booking._id });
    const eventAfterFirst = await ProviderPaymentEvent.findOne({ orderId: c.orderId });
    const inventoryAfterFirst = await Discount.findById(c.discount._id);

    assert.equal(first.outcome, 'settled');
    assert.equal(first.settled, true);
    assert.equal(bookingAfterFirst.paymentStatus, 'paid');
    assert.equal(bookingAfterFirst.status, 'confirmed');
    assert.equal(reservationAfterFirst.status, 'redeemed');
    assert.equal(inventoryAfterFirst.quantity, 1);
    assert.equal(eventAfterFirst.status, 'settled');
    assert.equal(eventAfterFirst.transactionNo, c.transactionNo);
    assert.equal(await ProviderPaymentEvent.countDocuments({ orderId: c.orderId }), 1);

    const second = await c.call();
    const bookingAfterSecond = await Booking.findById(c.booking._id);
    const reservationAfterSecond = await CouponReservation.findOne({ booking: c.booking._id });
    const eventAfterSecond = await ProviderPaymentEvent.findOne({ orderId: c.orderId });
    const inventoryAfterSecond = await Discount.findById(c.discount._id);

    assert.equal(second.outcome, 'already_settled');
    assert.equal(second.settled, false);
    assert.equal(bookingAfterSecond.paymentStatus, 'paid');
    assert.equal(bookingAfterSecond.status, 'confirmed');
    assert.equal(reservationAfterSecond.status, 'redeemed');
    assert.equal(inventoryAfterSecond.quantity, 1);
    assert.equal(eventAfterSecond.status, 'settled');
    assert.equal(eventAfterSecond.transactionNo, eventAfterFirst.transactionNo);
    assert.equal(await ProviderPaymentEvent.countDocuments({ orderId: c.orderId }), 1);
  });

  await t.test('late success after cancellation is persisted for reconciliation', async () => {
    const c = await makeCase({ diagnostic: true });
    const cancellation = await diagnosticStep('test.Booking.updateOne.cancel', c.booking._id, () =>
      Booking.updateOne({ _id: c.booking._id }, { $set: { status: 'cancelled' } }));
    console.log('[PRICE007A-DIAG] CANCELLATION_RESULT', JSON.stringify({
      bookingId: c.booking._id.toString(),
      matchedCount: cancellation.matchedCount,
      modifiedCount: cancellation.modifiedCount
    }));
    await diagnosticStep('test.read.beforeCouponRelease', c.booking._id, () => Booking.findById(c.booking._id).lean());
    await diagnosticStep('test.runCouponTransaction.releaseCoupon', c.booking._id, () =>
      runCouponTransaction(s => releaseCouponForBooking({ bookingId: c.booking._id, session: s })));
    await diagnosticStep('test.read.afterCouponRelease', c.booking._id, () => Booking.findById(c.booking._id).lean());
    const result = await diagnosticStep('test.c.call.processVnpayCallback', c.booking._id, () => c.call());
    const event = await diagnosticStep('test.ProviderPaymentEvent.findOne', c.booking._id, () =>
      ProviderPaymentEvent.findOne({ orderId: c.orderId }).lean());
    const finalBooking = await diagnosticStep('test.final.Booking.findById', c.booking._id, () =>
      Booking.findById(c.booking._id).lean());
    const finalReservation = await diagnosticStep('test.final.CouponReservation.findOne', c.booking._id, () =>
      CouponReservation.findOne({ booking: c.booking._id }).lean());
    assert.equal(result.outcome, 'reconciliation_required');
    assert.equal(event.status, 'reconciliation_required');
    assert.equal(finalBooking.paymentStatus, 'pending');
    assert.equal(finalReservation.status, 'released');
  });

  await t.test('late success never redeems a released reservation', async () => {
    const c = await makeCase();
    await Booking.updateOne({ _id: c.booking._id }, { $set: { status: 'cancelled' } });
    await runCouponTransaction(s => releaseCouponForBooking({ bookingId: c.booking._id, session: s }));
    await c.call();
    assert.equal((await CouponReservation.findOne({ booking: c.booking._id })).status, 'released');
    assert.equal((await Discount.findById(c.discount._id)).quantity, 2);
  });

  await t.test('second successful order after Booking paid requires reconciliation', async () => {
    const c = await makeCase({ coupon: false });
    await c.call('00', 'FIRST-TX');
    const secondOrder = `${c.booking._id}_SECOND`;
    const secondEvent = await registerVnpayOrder({ booking: c.booking, orderId: secondOrder, amount: 50000 });
    ids.events.push(secondEvent._id);
    const result = await processVnpayCallback({
      bookingId: c.booking._id.toString(), orderId: secondOrder, amount: 50000,
      responseCode: '00', transactionNo: 'SECOND-TX', bankCode: 'TEST'
    });
    assert.equal(result.outcome, 'reconciliation_required');
    assert.equal((await Booking.findById(c.booking._id)).vnpayTransactionNo, 'FIRST-TX');
    assert.equal((await ProviderPaymentEvent.findOne({ orderId: secondOrder })).status, 'reconciliation_required');
  });

  await t.test('duplicate late success does not duplicate provider evidence', async () => {
    const c = await makeCase();
    await Booking.updateOne({ _id: c.booking._id }, { $set: { status: 'cancelled' } });
    await runCouponTransaction(s => releaseCouponForBooking({ bookingId: c.booking._id, session: s }));
    await c.call('00', 'LATE-TX'); await c.call('00', 'LATE-TX');
    assert.equal(await ProviderPaymentEvent.countDocuments({ orderId: c.orderId }), 1);
  });

  await t.test('provider success remains durable when settlement transaction fails', async () => {
    const c = await makeCase();
    await Booking.collection.updateOne({ _id: c.booking._id }, { $set: { vehicle: null } });
    await assert.rejects(c.call());
    const event = await ProviderPaymentEvent.findOne({ orderId: c.orderId });
    assert.equal(event.responseCode, '00');
    assert.equal(event.status, 'received');
    assert.equal((await Booking.findById(c.booking._id)).paymentStatus, 'pending');
  });

  await t.test('concurrent duplicate success callbacks settle once', async () => {
    const c = await makeCase();
    const results = await Promise.all([c.call('00', 'CONCURRENT-TX'), c.call('00', 'CONCURRENT-TX')]);
    assert.ok(results.every(result => ['settled', 'already_settled'].includes(result.outcome)));
    assert.equal((await Booking.findById(c.booking._id)).paymentStatus, 'paid');
    assert.equal((await CouponReservation.findOne({ booking: c.booking._id })).status, 'redeemed');
    assert.equal((await Discount.findById(c.discount._id)).quantity, 1);
  });
});
