import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Booking from '../../../models/Booking.js';
import Discount from '../../../models/Discount.js';
import CouponReservation from '../../../models/CouponReservation.js';
import ProviderPaymentEvent from '../../../models/ProviderPaymentEvent.js';
import { runCouponTransaction, reserveCouponForBooking, redeemCouponForBooking, releaseCouponForBooking } from '../../couponReservationService.js';

const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
test('coupon reservation integration (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const databaseName = new URL(uri).pathname.replace(/^\/+/, '');
  if (!/test/i.test(databaseName)) {
    throw new Error('MONGODB_REPLICA_SET_TEST_URI must target a dedicated database whose name contains "test".');
  }
  await mongoose.connect(uri);
  await Promise.all([Booking.init(), Discount.init(), CouponReservation.init(), ProviderPaymentEvent.init()]);
  const barrierCollection = mongoose.connection.collection('__price007a_test_suite_barriers');
  const runId = `${process.env.GITHUB_RUN_ID || 'local'}:${process.env.GITHUB_RUN_ATTEMPT || '1'}`;
  const ownBarrierId = `${runId}:coupon`;
  const peerBarrierId = `${runId}:vnpay`;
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
  const fixtureIds = { bookings: [], discounts: [] };
  const cleanupFixtures = async ({ bookings, discounts }) => {
    if (bookings.length) {
      await CouponReservation.deleteMany({ booking: { $in: bookings } });
      await Booking.deleteMany({ _id: { $in: bookings } });
    }
    if (discounts.length) await Discount.deleteMany({ _id: { $in: discounts } });
  };
  t.after(async () => {
    try {
      await cleanupFixtures(fixtureIds);
    } finally {
      await mongoose.disconnect();
    }
  });
  const discountFactory = async (quantity) => {
    const discount = await Discount.create({
      code: `TEST${new mongoose.Types.ObjectId().toString().slice(-8).toUpperCase()}`,
      discountValue: 10, quantity, validFrom: new Date(Date.now()-60000), validTo: new Date(Date.now()+60000)
    });
    fixtureIds.discounts.push(discount._id);
    return discount;
  };
  const bookingFactory = async (discount) => {
    const booking = await Booking.create({
      vehicle: new mongoose.Types.ObjectId(), pickupDate: new Date(Date.now()+86400000),
      returnDate: new Date(Date.now()+172800000), originalAmount: 100000,
      finalAmount: 90000, discountCode: discount.code, status: 'pending', paymentStatus: 'pending'
    });
    fixtureIds.bookings.push(booking._id);
    return booking;
  };
  const reserve = (b,d) => runCouponTransaction(session => reserveCouponForBooking({bookingId:b._id,discountId:d._id,session}));

  await t.test('reserve success and inventory decrement', async () => {
    const d=await discountFactory(2), b=await bookingFactory(d); await reserve(b,d);
    assert.equal((await Discount.findById(d._id)).quantity,1);
    assert.equal((await CouponReservation.findOne({booking:b._id})).status,'reserved');
  });
  await t.test('reserve fails at zero inventory', async () => {
    const d=await discountFactory(0), b=await bookingFactory(d);
    await assert.rejects(reserve(b,d),{code:'COUPON_UNAVAILABLE'});
    assert.equal((await Discount.findById(d._id)).quantity,0);
  });
  await t.test('concurrent bookings cannot oversell', async () => {
    const d=await discountFactory(1), bs=await Promise.all([bookingFactory(d),bookingFactory(d)]);
    const outcomes=await Promise.allSettled(bs.map(b=>reserve(b,d)));
    assert.equal(outcomes.filter(x=>x.status==='fulfilled').length,1);
    assert.equal((await Discount.findById(d._id)).quantity,0);
  });
  await t.test('same Booking reserve is idempotent', async () => {
    const d=await discountFactory(2), b=await bookingFactory(d);
    await reserve(b,d); await reserve(b,d);
    assert.equal((await Discount.findById(d._id)).quantity,1);
    assert.equal(await CouponReservation.countDocuments({booking:b._id}),1);
  });
  await t.test('redeem does not decrement inventory again', async () => {
    const d=await discountFactory(1), b=await bookingFactory(d); await reserve(b,d);
    await Booking.updateOne({_id:b._id},{$set:{paymentStatus:'paid',status:'confirmed'}});
    await runCouponTransaction(s=>redeemCouponForBooking({bookingId:b._id,session:s}));
    await runCouponTransaction(s=>redeemCouponForBooking({bookingId:b._id,session:s}));
    assert.equal((await Discount.findById(d._id)).quantity,0);
    assert.equal((await CouponReservation.findOne({booking:b._id})).status,'redeemed');
  });
  await t.test('release restores inventory once', async () => {
    const d=await discountFactory(1), b=await bookingFactory(d); await reserve(b,d);
    await Booking.updateOne({_id:b._id},{$set:{status:'cancelled'}});
    await runCouponTransaction(s=>releaseCouponForBooking({bookingId:b._id,session:s}));
    await runCouponTransaction(s=>releaseCouponForBooking({bookingId:b._id,session:s}));
    assert.equal((await Discount.findById(d._id)).quantity,1);
    assert.equal((await CouponReservation.findOne({booking:b._id})).status,'released');
  });
  await t.test('release without reservation leaves inventory unchanged', async () => {
    const d=await discountFactory(3), b=await bookingFactory(d);
    await Booking.updateOne({_id:b._id},{$set:{status:'cancelled'}});
    await runCouponTransaction(s=>releaseCouponForBooking({bookingId:b._id,session:s}));
    assert.equal((await Discount.findById(d._id)).quantity,3);
  });
  await t.test('transaction rollback reverts inventory and reservation insert', async () => {
    const d=await discountFactory(1), b=await bookingFactory(d);
    await assert.rejects(runCouponTransaction(async s=>{await reserveCouponForBooking({bookingId:b._id,discountId:d._id,session:s});throw Error('rollback');}),/rollback/);
    assert.equal((await Discount.findById(d._id)).quantity,1);
    assert.equal(await CouponReservation.countDocuments({booking:b._id}),0);
  });
  await t.test('failed attempt does not release while Booking remains payable', async () => {
    const d=await discountFactory(1), b=await bookingFactory(d); await reserve(b,d);
    await Booking.updateOne({_id:b._id},{$set:{paymentStatus:'failed',status:'pending'}});
    await runCouponTransaction(s=>releaseCouponForBooking({bookingId:b._id,session:s}));
    assert.equal((await Discount.findById(d._id)).quantity,0);
    assert.equal((await CouponReservation.findOne({booking:b._id})).status,'reserved');
  });
  await t.test('another Booking cannot release the owner reservation', async () => {
    const d=await discountFactory(1), [owner,other]=await Promise.all([bookingFactory(d),bookingFactory(d)]);
    await reserve(owner,d);
    await Booking.updateOne({_id:other._id},{$set:{status:'cancelled'}});
    await runCouponTransaction(s=>releaseCouponForBooking({bookingId:other._id,session:s}));
    assert.equal((await CouponReservation.findOne({booking:owner._id})).status,'reserved');
    assert.equal((await Discount.findById(d._id)).quantity,0);
  });
  await t.test('cleanup preserves fixtures not owned by Coupon Reservation suite', async () => {
    let foreignDiscount, foreignBooking, foreignEvent;
    try {
      foreignDiscount = await Discount.create({
        code: `FOREIGN${new mongoose.Types.ObjectId().toString().slice(-8).toUpperCase()}`,
        discountValue: 10, quantity: 1,
        validFrom: new Date(Date.now()-60000), validTo: new Date(Date.now()+60000)
      });
      foreignBooking = await Booking.create({
        vehicle: new mongoose.Types.ObjectId(), pickupDate: new Date(Date.now()+86400000),
        returnDate: new Date(Date.now()+172800000), originalAmount: 100000,
        finalAmount: 90000, discountCode: foreignDiscount.code, status: 'pending', paymentStatus: 'pending'
      });
      await reserve(foreignBooking, foreignDiscount);
      foreignEvent = await ProviderPaymentEvent.create({
        provider: 'vnpay', booking: foreignBooking._id,
        orderId: `FOREIGN_${new mongoose.Types.ObjectId()}`, amount: 50000, status: 'received'
      });

      await cleanupFixtures(fixtureIds);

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
