import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Booking from '../../models/Booking.js';
import BookingPaymentRecord from '../../models/BookingPaymentRecord.js';
import CouponReservation from '../../models/CouponReservation.js';
import ProviderPaymentEvent from '../../models/ProviderPaymentEvent.js';
import Vehicle from '../../models/Vehicle.js';
import { updateBookingStatus, cancelBooking, completeBooking } from '../bookingController.js';

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const HOUR = 60 * 60 * 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const makeRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
};

const call = async (handler, req) => {
  const res = makeRes();
  await handler(req, res);
  return res;
};

const actions = {
  status: (id, status) => call(updateBookingStatus, { params: { id: String(id) }, body: { status } }),
  cancel: (id) => call(cancelBooking, { params: { id: String(id) }, user: { _id: new mongoose.Types.ObjectId(), role: 'admin' }, body: {} }),
  complete: (id) => call(completeBooking, { params: { id: String(id) }, body: { confirmReturn: true } })
};

test('needsReview bookings cannot change status; concurrent flagging wins over Admin (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const databaseName = new URL(uri).pathname.replace(/^\/+/, '');
  if (!/test/i.test(databaseName)) throw new Error('Replica Set test URI must target a dedicated test database.');
  await mongoose.connect(uri);
  await Promise.all([
    Booking.init(), BookingPaymentRecord.init(), CouponReservation.init(), ProviderPaymentEvent.init(), Vehicle.init()
  ]);
  const created = [];
  t.after(async () => {
    try {
      await Booking.deleteMany({ _id: { $in: created } });
    } finally {
      await mongoose.disconnect();
    }
  });

  const start = Date.now() + 90 * 24 * HOUR;
  const makeBooking = async (fields = {}) => {
    const booking = await Booking.create({
      vehicle: new mongoose.Types.ObjectId(),
      pickupDate: new Date(start), returnDate: new Date(start + 24 * HOUR),
      originalAmount: 100000, finalAmount: 90000,
      ...fields
    });
    created.push(booking._id);
    return booking;
  };
  const reload = (booking) => Booking.findById(booking._id).lean();

  // Mô phỏng callback VNPay vừa gắn cờ needsReview nhưng CHƯA commit, trong lúc Admin gửi thao tác đổi trạng thái.
  const flagWhileAdminActs = async (booking, act) => {
    const session = await mongoose.startSession();
    session.startTransaction();
    try {
      await Booking.updateOne({ _id: booking._id }, { $set: { needsReview: true, reviewReason: 'vehicle_not_available' } }, { session });
      const pending = act();
      await sleep(400);
      await session.commitTransaction();
      return await pending;
    } finally {
      await session.endSession();
    }
  };

  await t.test('đơn đã gắn cờ: xác nhận, bắt đầu, hoàn thành, hủy đều bị 409 và trạng thái giữ nguyên', async () => {
    for (const status of ['confirmed', 'ongoing', 'completed', 'cancelled', 'pending']) {
      const booking = await makeBooking({ needsReview: true, reviewReason: 'vehicle_not_available' });
      const res = await actions.status(booking._id, status);
      assert.equal(res.statusCode, 409, `status=${status}`);
      assert.equal(res.body.code, 'needs_review');
      const after = await reload(booking);
      assert.equal(after.status, 'pending');
      assert.equal(after.paymentStatus, 'pending');
      assert.equal(after.needsReview, true);
    }
    const toCancel = await makeBooking({ needsReview: true });
    const cancelRes = await actions.cancel(toCancel._id);
    assert.equal(cancelRes.statusCode, 409);
    assert.equal(cancelRes.body.code, 'needs_review');
    assert.equal((await reload(toCancel)).status, 'pending');

    const toComplete = await makeBooking({ needsReview: true, status: 'confirmed', paymentStatus: 'paid' });
    const completeRes = await actions.complete(toComplete._id);
    assert.equal(completeRes.statusCode, 409);
    assert.equal(completeRes.body.code, 'needs_review');
    assert.equal((await reload(toComplete)).status, 'confirmed');
  });

  await t.test('đơn bình thường vẫn đổi trạng thái như trước', async () => {
    const booking = await makeBooking({ paymentStatus: 'paid' });
    const confirmed = await actions.status(booking._id, 'confirmed');
    assert.equal(confirmed.statusCode, 200);
    assert.equal((await reload(booking)).status, 'confirmed');
    await Booking.updateOne({ _id: booking._id }, { $set: { status: 'ongoing' } });

    const completed = await actions.complete(booking._id);
    assert.equal(completed.statusCode, 200);
    assert.equal(completed.body.booking.status, 'completed');
    assert.equal((await reload(booking)).status, 'completed');

    const again = await actions.complete(booking._id);
    assert.equal(again.statusCode, 409);

    const toCancel = await makeBooking();
    const cancelled = await actions.cancel(toCancel._id);
    assert.equal(cancelled.statusCode, 200);
    assert.equal((await reload(toCancel)).status, 'cancelled');

    assert.equal((await actions.status(new mongoose.Types.ObjectId(), 'confirmed')).statusCode, 404);
    assert.equal((await actions.complete(new mongoose.Types.ObjectId())).statusCode, 404);
  });

  await t.test('đồng thời: callback gắn cờ trước khi commit thì thao tác Admin đổi trạng thái bị chặn', async () => {
    const booking = await makeBooking();
    const res = await flagWhileAdminActs(booking, () => actions.status(booking._id, 'confirmed'));
    assert.equal(res.statusCode, 409);
    const after = await reload(booking);
    assert.equal(after.status, 'pending');
    assert.equal(after.needsReview, true);
  });

  await t.test('đồng thời: callback gắn cờ trước khi commit thì hủy đơn bị chặn', async () => {
    const booking = await makeBooking();
    const res = await flagWhileAdminActs(booking, () => actions.cancel(booking._id));
    assert.equal(res.statusCode, 409);
    const after = await reload(booking);
    assert.equal(after.status, 'pending');
    assert.equal(after.needsReview, true);
  });

  await t.test('đồng thời: callback gắn cờ trước khi commit thì hoàn thành chuyến bị chặn', async () => {
    const booking = await makeBooking({ status: 'ongoing', paymentStatus: 'paid' });
    const res = await flagWhileAdminActs(booking, () => actions.complete(booking._id));
    assert.equal(res.statusCode, 409);
    const after = await reload(booking);
    assert.equal(after.status, 'ongoing');
    assert.equal(after.needsReview, true);
  });
});
