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

test('VNPay callback settlement integration (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const databaseName = new URL(uri).pathname.replace(/^\/+/, '');
  if (!/test/i.test(databaseName)) throw new Error('Replica Set test URI must target a dedicated test database.');
  await mongoose.connect(uri);
  await Promise.all([Booking.init(), Discount.init(), CouponReservation.init(), ProviderPaymentEvent.init(), Vehicle.init()]);
  const barrierCollection = mongoose.connection.collection('__price007a_test_suite_barriers');
  const runId = `${process.env.GITHUB_RUN_ID || 'local'}:${process.env.GITHUB_RUN_ATTEMPT || '1'}`;
  const ownBarrierId = `${runId}:vnpay`;
  const peerBarrierId = `${runId}:coupon`;
  t.after(async () => {
    await barrierCollection.deleteOne({ _id: ownBarrierId });
  });
  await barrierCollection.updateOne(
    { _id: ownBarrierId },
    { $set: { startedAt: new Date() } },
    { upsert: true }
  );
  const barrierDeadline = Date.now() + 15000;
  let bothSuitesStarted = false;
  while (Date.now() < barrierDeadline) {
    bothSuitesStarted = await barrierCollection.countDocuments({
      _id: { $in: [ownBarrierId, peerBarrierId] }
    }) === 2;
    if (bothSuitesStarted) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  if (!bothSuitesStarted) {
    throw new Error('Coupon and VNPay integration suites did not start concurrently.');
  }
  const ids = { bookings: [], discounts: [], events: [] };
  const cleanupFixtures = async ({ bookings, discounts, events }) => {
    if (events.length) await ProviderPaymentEvent.deleteMany({ _id: { $in: events } });
    if (bookings.length) {
      await CouponReservation.deleteMany({ booking: { $in: bookings } });
      await Booking.deleteMany({ _id: { $in: bookings } });
    }
    if (discounts.length) await Discount.deleteMany({ _id: { $in: discounts } });
  };
  t.after(async () => {
    try {
      await cleanupFixtures(ids);
    } finally {
      await mongoose.disconnect();
    }
  });

  const makeCase = async ({ status = 'pending', paymentStatus = 'pending', coupon = true } = {}) => {
    const code = `T${new mongoose.Types.ObjectId().toString().slice(-10)}`.toUpperCase();
    const discount = coupon ? await Discount.create({
      code, discountValue: 10, quantity: 2,
      validFrom: new Date(Date.now() - 60000), validTo: new Date(Date.now() + 600000)
    }) : null;
    if (discount) ids.discounts.push(discount._id);
    const booking = await Booking.create({
      vehicle: new mongoose.Types.ObjectId(), pickupDate: new Date(Date.now() + 86400000),
      returnDate: new Date(Date.now() + 172800000), originalAmount: 100000,
      finalAmount: 90000, discountCode: discount?.code, status, paymentStatus,
      paidAmount: 50000, vnpayOrderId: null
    });
    ids.bookings.push(booking._id);
    const orderId = `${booking._id}_${new mongoose.Types.ObjectId()}`;
    booking.vnpayOrderId = orderId;
    await booking.save();
    if (discount) await runCouponTransaction(s => reserveCouponForBooking({
      bookingId: booking._id, discountId: discount._id, session: s
    }));
    const event = await registerVnpayOrder({ booking, orderId, amount: 50000 });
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
    const c = await makeCase();
    await Booking.updateOne({ _id: c.booking._id }, { $set: { status: 'cancelled' } });
    await runCouponTransaction(s => releaseCouponForBooking({ bookingId: c.booking._id, session: s }));
    const result = await c.call();
    const event = await ProviderPaymentEvent.findOne({ orderId: c.orderId });
    assert.equal(result.outcome, 'reconciliation_required');
    assert.equal(event.status, 'reconciliation_required');
    assert.equal((await Booking.findById(c.booking._id)).paymentStatus, 'pending');
    assert.equal((await CouponReservation.findOne({ booking: c.booking._id })).status, 'released');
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

  await t.test('cleanup preserves fixtures not owned by VNPay suite', async () => {
    let foreignDiscount, foreignBooking, foreignEvent;
    try {
      foreignDiscount = await Discount.create({
        code: `FOREIGN${new mongoose.Types.ObjectId().toString().slice(-8).toUpperCase()}`,
        discountValue: 10, quantity: 1,
        validFrom: new Date(Date.now() - 60000), validTo: new Date(Date.now() + 600000)
      });
      foreignBooking = await Booking.create({
        vehicle: new mongoose.Types.ObjectId(), pickupDate: new Date(Date.now() + 86400000),
        returnDate: new Date(Date.now() + 172800000), originalAmount: 100000,
        finalAmount: 90000, discountCode: foreignDiscount.code, status: 'pending', paymentStatus: 'pending'
      });
      await runCouponTransaction(s => reserveCouponForBooking({
        bookingId: foreignBooking._id, discountId: foreignDiscount._id, session: s
      }));
      foreignEvent = await registerVnpayOrder({
        booking: foreignBooking, orderId: `FOREIGN_${new mongoose.Types.ObjectId()}`, amount: 50000
      });

      await cleanupFixtures(ids);

      assert.ok(await Booking.exists({ _id: foreignBooking._id }));
      assert.ok(await Discount.exists({ _id: foreignDiscount._id }));
      assert.ok(await CouponReservation.exists({ booking: foreignBooking._id }));
      assert.ok(await ProviderPaymentEvent.exists({ _id: foreignEvent._id }));
    } finally {
      if (foreignEvent) await ProviderPaymentEvent.deleteOne({ _id: foreignEvent._id });
      if (foreignBooking) await CouponReservation.deleteMany({ booking: foreignBooking._id });
      if (foreignBooking) await Booking.deleteOne({ _id: foreignBooking._id });
      if (foreignDiscount) await Discount.deleteOne({ _id: foreignDiscount._id });
    }
  });
});
