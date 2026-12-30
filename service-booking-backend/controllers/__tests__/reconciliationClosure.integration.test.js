import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import Booking from '../../models/Booking.js';
import BookingPaymentRecord from '../../models/BookingPaymentRecord.js';
import CouponReservation from '../../models/CouponReservation.js';
import Discount from '../../models/Discount.js';
import ProviderPaymentEvent from '../../models/ProviderPaymentEvent.js';
import RefundPolicy from '../../models/RefundPolicy.js';
import Vehicle from '../../models/Vehicle.js';
import { processVnpayCallback, registerVnpayOrder } from '../../services/vnpayCallbackService.js';
import { buildMockCallback } from '../../services/mockPayment.js';
import { closeReconciliation } from '../../services/booking/reconciliationClosure.js';

process.env.JWT_SECRET ||= 'test-jwt-secret';
process.env.VNP_TMN_CODE ||= 'TESTCODE';
process.env.VNP_HASH_SECRET ||= 'test-secret';
const { default: bookingRoutes } = await import('../../routes/bookingRoutes.js');

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const DAY = 24 * 60 * 60 * 1000;

test('admin closes a reconciliation safely (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const url = new URL(uri);
  if (!/test/i.test(url.pathname)) throw new Error('Replica Set test URI must target a dedicated test database.');
  url.pathname = `${url.pathname}_closure`;
  await mongoose.connect(url.toString());
  await mongoose.connection.dropDatabase();
  const models = [Booking, BookingPaymentRecord, CouponReservation, Discount, ProviderPaymentEvent, RefundPolicy, Vehicle];
  await Promise.all(models.map((model) => model.init()));
  const app = express();
  app.use(express.json());
  app.use('/api/bookings', bookingRoutes);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(async () => {
    try {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await mongoose.connection.dropDatabase();
    } finally {
      await mongoose.disconnect();
    }
  });

  const User = mongoose.model('User');
  const makeUser = async (role) => {
    const _id = new mongoose.Types.ObjectId();
    await User.collection.insertOne({ _id, name: `Name ${role}`, email: `${_id}@close.test`, phone: '0900000000', password: 'hashed-secret', role });
    return { _id, auth: { Authorization: `Bearer ${jwt.sign({ id: String(_id) }, process.env.JWT_SECRET)}` } };
  };
  const owner = await makeUser('user');
  const admin = await makeUser('admin');
  const otherAdmin = await makeUser('admin');

  const call = async (method, path, body, headers = admin.auth) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/bookings${path}`, {
      method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
  };
  let n = 0;
  const key = () => `close-key-${++n}`;
  const detail = async (b) => (await call('GET', `/${b._id}/reconciliation`)).body;
  const bodyFor = async (b, extra = {}) => ({
    reason: 'đã kiểm tra và hoàn đủ', snapshot: (await detail(b)).snapshot, idempotencyKey: key(), ...extra
  });
  const close = async (b, extra, headers) => call('POST', `/${b._id}/reconciliation/close`, await bodyFor(b, extra), headers);
  const verify = (events) => ({ verification: { reason: 'đã tra trên cổng thanh toán', eventIds: events.map((e) => String(e._id)) } });
  const stored = (b) => Booking.findById(b._id).select('+reviewResolutions').lean();
  const statuses = async (b) => (await ProviderPaymentEvent.find({ booking: b._id }).sort({ _id: 1 }).lean()).map((e) => e.status);

  const makeBooking = (extra = {}) => Booking.create({
    vehicle: new mongoose.Types.ObjectId(), user: owner._id,
    pickupDate: new Date(Date.now() + 100 * DAY), returnDate: new Date(Date.now() + 101 * DAY),
    originalAmount: 2000000, finalAmount: 2000000, depositAmount: 3000000, ...extra
  });
  const register = async (b, { rental = 500000, deposit = 0, purpose } = {}) => registerVnpayOrder({
    booking: await Booking.findById(b._id), orderId: `${b._id}_${++n}`, amount: rental + deposit,
    allocation: { rental, deposit }, purpose
  });
  const callback = (event, result = 'success') => processVnpayCallback(buildMockCallback({ event, result }));
  const refundUnapplied = async (b) => {
    const { preview } = (await call('GET', `/${b._id}/unapplied-refund`)).body;
    const res = await call('POST', `/${b._id}/unapplied-refund`,
      { reason: 'hoàn khoản trả trùng', expectedRefundAmount: preview.refundAmount, idempotencyKey: key() });
    assert.equal(res.status, 201);
  };
  // Đơn đã xác nhận, bị trả trùng và khoản trùng đã hoàn xong: đủ điều kiện đóng.
  const closable = async () => {
    const b = await makeBooking();
    const paid = await register(b);
    const duplicate = await register(b);
    await callback(paid);
    await callback(duplicate);
    await refundUnapplied(b);
    return { b, paid, duplicate };
  };
  const assertStillOpen = async (b) => {
    const booking = await stored(b);
    assert.equal(booking.needsReview, true);
    assert.equal(booking.reviewResolutions, undefined);
  };

  await t.test('closes a resolved case, keeps everything else and records the audit', async () => {
    const { b } = await closable();
    const before = await stored(b);
    const eventsBefore = await statuses(b);
    const ledgerBefore = await BookingPaymentRecord.find({ booking: b._id }).sort({ _id: 1 }).lean();

    const res = await close(b);
    assert.equal(res.status, 200);
    assert.deepEqual([res.body.alreadyClosed, res.body.needsReview], [false, false]);
    assert.equal('key' in res.body.resolution || 'requestHash' in res.body.resolution, false);

    const after = await stored(b);
    assert.equal(after.needsReview, false);
    assert.equal(after.reviewReason, undefined);
    assert.deepEqual([after.status, after.paymentStatus], [before.status, before.paymentStatus]);
    assert.deepEqual(await statuses(b), eventsBefore);
    assert.deepEqual(await BookingPaymentRecord.find({ booking: b._id }).sort({ _id: 1 }).lean(), ledgerBefore);

    const [entry] = after.reviewResolutions;
    assert.equal(String(entry.by), String(admin._id));
    assert.equal(entry.reason, 'đã kiểm tra và hoàn đủ');
    assert.equal(entry.reviewReason, 'booking_paid_by_another_transaction');
    assert.ok(entry.at && /^[a-f0-9]{64}$/.test(entry.snapshotToken));
    assert.equal(entry.snapshot.events.length, 2);
    assert.equal(entry.snapshot.records.length, 3);
    assert.equal(entry.snapshot.money.rental.unapplied.remaining, 0);
    assert.equal(entry.result.outcome, 'closed');
    assert.equal((await detail(b)).history.length, 1);

    // Cổng bàn giao vẫn tính đúng số còn thiếu (D3-0).
    const handover = await call('PATCH', `/${b._id}/status`, { status: 'ongoing', confirmHandover: true });
    assert.deepEqual(handover.body.outstanding, { rental: 1500000, deposit: 3000000 });
  });

  const row = (b, extra) => ({ booking: b._id, component: 'rental', type: 'payment', amount: 1000, method: 'cash', status: 'completed', ...extra });
  const insert = (b, extra) => BookingPaymentRecord.collection.insertOne(row(b, extra));
  const patch = (b, set) => Booking.collection.updateOne({ _id: b._id }, { $set: set });
  const setEvent = (event, set) => ProviderPaymentEvent.collection.updateOne({ _id: event._id }, { $set: set });
  const sourceOf = (event) => BookingPaymentRecord.findOne({ providerEvent: event._id, type: 'payment' }).lean();
  const refundOf = (event) => sourceOf(event).then((source) => BookingPaymentRecord.findOne({ parentRecord: source._id }).lean());
  const cancelTerms = (refundTotal) => ({ status: 'cancelled', cancellation: { cause: 'customer', refundTotal } });

  const BLOCKERS = {
    payment_processing: async ({ b }) => setEvent(await register(b), { status: 'received' }),
    refund_pending: async ({ b, paid }) => insert(b, { type: 'refund', status: 'pending', parentRecord: (await sourceOf(paid))._id }),
    no_reconciliation_event: ({ duplicate }) => setEvent(duplicate, { status: 'settled' }),
    ledger_missing: ({ paid }) => BookingPaymentRecord.deleteMany({ providerEvent: paid._id }),
    ledger_allocation_mismatch: ({ paid }) => setEvent(paid, { allocation: { rental: 1, deposit: 0 } }),
    ledger_broken_link: ({ b }) => insert(b, { type: 'refund', parentRecord: new mongoose.Types.ObjectId() }),
    ledger_over_refund: async ({ b, paid }) => insert(b, { type: 'refund', amount: 600000, parentRecord: (await sourceOf(paid))._id }),
    unapplied_rental_unrefunded: async ({ duplicate }) => BookingPaymentRecord.deleteOne({ _id: (await refundOf(duplicate))._id }),
    deposit_unresolved: ({ b }) => Promise.all([patch(b, { status: 'completed' }), insert(b, { component: 'deposit' })]),
    policy_refund_incomplete: ({ b }) => patch(b, cancelTerms(1000)),
    cancelled_payment_unresolved: ({ b }) => patch(b, { status: 'cancelled' }),
    legacy_unverifiable: ({ b }) => Booking.collection.updateOne({ _id: b._id }, { $unset: { ledgerVersion: 1 } }),
    payment_status_mismatch: ({ b }) => patch(b, { paymentStatus: 'refunded' }),
    booking_still_pending: ({ b }) => patch(b, { status: 'pending' }),
    vehicle_conflict: async ({ b }) => {
      const current = await Booking.findById(b._id).lean();
      await makeBooking({ vehicle: current.vehicle, status: 'confirmed', paymentStatus: 'paid' });
    }
  };

  await t.test('admin can close and cancel a pending booking after unapplied money is refunded', async () => {
    const discount = await Discount.create({
      code: 'CLOSE10', discountType: 'percent', discountValue: 10,
      quantity: 4, validFrom: new Date(Date.now() - DAY), validTo: new Date(Date.now() + 10 * DAY)
    });
    const b = await makeBooking({ discountCode: discount.code });
    await CouponReservation.create({ booking: b._id, discount: discount._id, status: 'reserved' });
    await makeBooking({
      vehicle: b.vehicle, pickupDate: b.pickupDate, returnDate: b.returnDate,
      status: 'confirmed', paymentStatus: 'paid'
    });
    const event = await register(b);
    assert.equal((await callback(event)).outcome, 'reconciliation_required');
    await refundUnapplied(b);

    const before = await stored(b);
    assert.equal(before.status, 'pending');
    // Toàn bộ tiền đã thu đã hoàn xong nên sổ chuyển đơn sang 'refunded' (D2b.3).
    assert.equal(before.paymentStatus, 'refunded');
    const res = await close(b, { cancelPendingBooking: true });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.resolution.result.outcome, 'cancelled');

    const after = await stored(b);
    assert.equal(after.status, 'cancelled');
    assert.equal(after.needsReview, false);
    assert.equal(after.paymentStatus, 'refunded');
    assert.equal(after.reviewResolutions.length, 1);
    assert.equal((await ProviderPaymentEvent.findById(event._id).lean()).status, 'reconciliation_required');
    const reservation = await CouponReservation.findOne({ booking: b._id }).lean();
    assert.equal(reservation.status, 'released');
    assert.equal((await Discount.findById(discount._id).lean()).quantity, 5);
  });

  await t.test('pending cancellation is rejected when money was already applied', async () => {
    const { b } = await closable();
    await Booking.collection.updateOne({ _id: b._id }, { $set: { status: 'pending' } });
    const res = await close(b, { cancelPendingBooking: true });
    assert.equal(res.body.code, 'pending_cancellation_unsafe');
    await assertStillOpen(b);
  });

  // paymentStatus không phải 'paid', nên chỉ còn điều kiện theo sổ thu chi chặn được.
  for (const component of ['rental', 'deposit']) {
    await t.test(`pending cancellation is rejected for applied ${component} on an unpaid booking`, async () => {
      const { b } = await closable();
      await patch(b, { status: 'pending', paymentStatus: 'pending' });
      // closable() đã có sẵn tiền thuê áp dụng; bỏ đi khi kiểm tra riêng tiền thế chấp.
      if (component === 'deposit') {
        const applied = await ProviderPaymentEvent.findOne({ booking: b._id, status: 'settled' }).lean();
        await BookingPaymentRecord.deleteMany({ providerEvent: applied._id });
        await ProviderPaymentEvent.deleteOne({ _id: applied._id });
        await insert(b, { component: 'deposit' });
      }
      const { money } = (await detail(b)).assessment;
      assert.ok(money[component].applied.collected > 0);
      assert.equal(money[component === 'rental' ? 'deposit' : 'rental'].applied.collected, 0);

      const res = await close(b, { cancelPendingBooking: true });
      assert.equal(res.body.code, 'pending_cancellation_unsafe', JSON.stringify(res.body));
      await assertStillOpen(b);
      assert.equal((await stored(b)).status, 'pending');
    });
  }

  // Sổ không còn tiền đã áp dụng, nên chỉ còn điều kiện paymentStatus === 'paid' trả đúng mã này.
  await t.test('pending cancellation is rejected for a paid status without applied money', async () => {
    const { b } = await closable();
    const applied = await ProviderPaymentEvent.findOne({ booking: b._id, status: 'settled' }).lean();
    await BookingPaymentRecord.deleteMany({ providerEvent: applied._id });
    await ProviderPaymentEvent.deleteOne({ _id: applied._id });
    await patch(b, { status: 'pending', paymentStatus: 'paid' });
    const { money } = (await detail(b)).assessment;
    assert.deepEqual([money.rental.applied.collected, money.deposit.applied.collected], [0, 0]);

    const res = await close(b, { cancelPendingBooking: true });
    assert.equal(res.body.code, 'pending_cancellation_unsafe', JSON.stringify(res.body));
    await assertStillOpen(b);
    assert.equal((await stored(b)).status, 'pending');
  });

  for (const [code, apply] of Object.entries(BLOCKERS)) {
    await t.test(`refuses to close: ${code}`, async () => {
      const data = await closable();
      await apply(data);
      const unverified = (await detail(data.b)).assessment.conditions
        .filter((c) => c.requiresAdminVerification).flatMap((c) => c.details.eventIds);
      const res = await close(data.b, unverified.length ? verify(unverified.map((_id) => ({ _id }))) : {});
      assert.equal(res.body.code, 'review_blocked', JSON.stringify(res.body));
      assert.ok(res.body.conditions.some((c) => c.code === code), JSON.stringify(res.body.conditions));
      await assertStillOpen(data.b);
    });
  }

  await t.test('unverified orders need the exact list and a reason; statuses stay; later orders count separately', async () => {
    const { b } = await closable();
    const open = await register(b);
    const failed = await register(b);
    await callback(failed, 'cancel');

    let res = await close(b);
    assert.equal(res.body.code, 'verification_required');
    assert.deepEqual(res.body.eventIds, [open, failed].map((e) => String(e._id)).sort());
    assert.equal((await close(b, verify([open]))).body.code, 'verification_mismatch');
    assert.equal((await close(b, verify([open, failed, { _id: new mongoose.Types.ObjectId() }]))).body.code, 'verification_mismatch');
    res = await close(b, { verification: { reason: 'ok', eventIds: [String(open._id), String(failed._id)] } });
    assert.equal(res.body.code, 'verification_reason_required');
    await assertStillOpen(b);

    const before = await statuses(b);
    res = await close(b, verify([open, failed]));
    assert.equal(res.status, 200);
    assert.deepEqual(await statuses(b), before);
    const [entry] = (await stored(b)).reviewResolutions;
    assert.deepEqual(entry.verification.eventIds, [open, failed].map((e) => String(e._id)).sort());
    assert.equal(String(entry.verification.by), String(admin._id));
    assert.equal(entry.verification.reason, 'đã tra trên cổng thanh toán');
    assert.ok(entry.verification.at);
    assert.deepEqual(entry.result.verifiedConditions, ['payment_unverified', 'payment_failed_unverified']);

    // Lệnh đã xác minh vẫn thu được tiền muộn: ghi nhận, bật lại cờ, lịch sử cũ còn nguyên.
    assert.equal((await callback(open)).outcome, 'reconciliation_required');
    assert.equal((await stored(b)).needsReview, true);
    assert.equal(await BookingPaymentRecord.countDocuments({ providerEvent: open._id }), 1);
    await refundUnapplied(b);
    const later = await register(b, { rental: 1500000, deposit: 3000000, purpose: 'balance' });
    res = await close(b, verify([failed]));
    assert.equal(res.body.code, 'verification_mismatch');
    assert.deepEqual(res.body.eventIds, [failed, later].map((e) => String(e._id)).sort());
    assert.equal((await stored(b)).reviewResolutions.length, 1);
  });

  // Mỗi trường hợp chỉ đổi đúng một field và không đổi updatedAt.
  const tamper = (model, row, set) => model.collection.updateOne({ _id: row._id }, { $set: set });
  const refundRow = (b) => BookingPaymentRecord.findOne({ booking: b._id, type: 'refund' }).lean();
  const SNAPSHOT_FIELDS = {
    'event allocation': ({ duplicate }) => tamper(ProviderPaymentEvent, duplicate, { allocation: { rental: 499999, deposit: 0 } }),
    'record providerEvent': async ({ b }) => tamper(BookingPaymentRecord, await refundRow(b), { providerEvent: new mongoose.Types.ObjectId() }),
    'record parentRecord': async ({ b }) => tamper(BookingPaymentRecord, await refundRow(b), { parentRecord: new mongoose.Types.ObjectId() })
  };
  for (const [field, change] of Object.entries(SNAPSHOT_FIELDS)) {
    await t.test(`snapshot detects a changed ${field} without timestamp changes`, async () => {
      const data = await closable();
      const body = await bodyFor(data.b);
      assert.equal((await change(data)).modifiedCount, 1);
      const res = await call('POST', `/${data.b._id}/reconciliation/close`, body);
      assert.equal(res.body.code, 'state_changed', JSON.stringify(res.body));
      await assertStillOpen(data.b);
    });
  }

  await t.test('stale snapshot is rejected', async () => {
    const { b } = await closable();
    const body = await bodyFor(b);
    await register(b);
    const res = await call('POST', `/${b._id}/reconciliation/close`, body);
    assert.equal(res.body.code, 'state_changed');
    await assertStillOpen(b);
  });

  await t.test('a repeated request returns the first result', async () => {
    const { b } = await closable();
    const body = await bodyFor(b);
    const path = `/${b._id}/reconciliation/close`;
    assert.equal((await call('POST', path, body)).status, 200);
    assert.equal((await call('POST', path, body)).body.alreadyClosed, true);
    assert.equal((await call('POST', path, { ...body, reason: 'lý do khác hẳn' })).body.code, 'idempotency_conflict');
    assert.equal((await call('POST', path, body, otherAdmin.auth)).body.code, 'idempotency_conflict');
    assert.equal((await close(b)).body.code, 'not_flagged');

    await callback(await register(b));
    const replay = await call('POST', path, body);
    assert.deepEqual([replay.body.alreadyClosed, replay.body.needsReview], [true, true]);
    assert.equal((await stored(b)).reviewResolutions.length, 1);
  });

  await t.test('two admins closing at once produce one resolution', async () => {
    for (let round = 0; round < 3; round += 1) {
      const { b } = await closable();
      const [first, second] = [await bodyFor(b), await bodyFor(b)];
      const path = `/${b._id}/reconciliation/close`;
      const results = await Promise.all([call('POST', path, first), call('POST', path, second, otherAdmin.auth)]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
      assert.equal((await stored(b)).reviewResolutions.length, 1);
    }
  });

  await t.test('the same request sent twice at once closes once', async () => {
    const { b } = await closable();
    const body = await bodyFor(b);
    const path = `/${b._id}/reconciliation/close`;
    const results = await Promise.all([call('POST', path, body), call('POST', path, body)]);
    assert.deepEqual(results.map((r) => r.status), [200, 200]);
    assert.deepEqual(results.map((r) => r.body.alreadyClosed).sort(), [false, true]);
    assert.equal((await stored(b)).reviewResolutions.length, 1);
  });

  // Đơn đủ điều kiện nhưng còn một lệnh chưa trả, sẽ được trả đúng lúc Admin đang đóng.
  const withOpenOrder = async () => {
    const { b } = await closable();
    const late = await register(b);
    return { b, late, body: await bodyFor(b, verify([late])) };
  };
  const assertLateMoneyKept = async (b, late) => {
    assert.equal((await stored(b)).needsReview, true);
    assert.equal((await ProviderPaymentEvent.findById(late._id).lean()).status, 'reconciliation_required');
    assert.equal(await BookingPaymentRecord.countDocuments({ providerEvent: late._id }), 1);
  };

  await t.test('late callback before the close', async () => {
    const { b, late, body } = await withOpenOrder();
    await callback(late);
    const res = await call('POST', `/${b._id}/reconciliation/close`, body);
    assert.equal(res.body.code, 'state_changed');
    await assertLateMoneyKept(b, late);
    await assertStillOpen(b);
  });

  await t.test('late callback after the assessment but before any write', async () => {
    const { b, late, body } = await withOpenOrder();
    let calls = 0;
    await assert.rejects(closeReconciliation({
      bookingId: String(b._id), actorId: admin._id, body,
      hooks: { afterAssessment: async () => { calls += 1; await callback(late); } }
    }), { code: 'state_changed' });
    assert.equal(calls, 1);
    await assertLateMoneyKept(b, late);
    await assertStillOpen(b);
  });

  await t.test('failed callback racing after assessment invalidates the close snapshot', async () => {
    const { b, late, body } = await withOpenOrder();
    let callbackResult;
    await assert.rejects(closeReconciliation({
      bookingId: String(b._id), actorId: admin._id, body,
      hooks: { afterAssessment: async () => { callbackResult = await callback(late, 'cancel'); } }
    }), { code: 'state_changed' });
    assert.equal(callbackResult.outcome, 'failed');
    assert.equal((await ProviderPaymentEvent.findById(late._id).lean()).status, 'failed');
    await assertStillOpen(b);
  });

  await t.test('late callback while the close is committing waits and reopens the review', async () => {
    const { b, late, body } = await withOpenOrder();
    let pending;
    const result = await closeReconciliation({
      bookingId: String(b._id), actorId: admin._id, body,
      hooks: {
        beforeCommit: async () => {
          pending = callback(late);
          await new Promise((resolve) => setTimeout(resolve, 300));
          // Callback đang chờ: giao dịch chưa bị đổi ở ngoài transaction.
          assert.equal((await ProviderPaymentEvent.findById(late._id).lean()).status, 'initiated');
        }
      }
    });
    assert.equal(result.alreadyClosed, false);
    assert.equal((await pending).outcome, 'reconciliation_required');
    await assertLateMoneyKept(b, late);
    assert.equal((await stored(b)).reviewResolutions.length, 1);
  });

  await t.test('late callback after the close', async () => {
    const { b, late, body } = await withOpenOrder();
    assert.equal((await call('POST', `/${b._id}/reconciliation/close`, body)).status, 200);
    await callback(late);
    await assertLateMoneyKept(b, late);
    assert.equal((await stored(b)).reviewResolutions.length, 1);
  });

  await t.test('a failure inside the transaction leaves nothing behind', async () => {
    const { b } = await closable();
    const body = await bodyFor(b);
    const dump = async () => JSON.stringify(await Promise.all(
      [Booking, ProviderPaymentEvent, BookingPaymentRecord].map((m) => m.collection.find({}).sort({ _id: 1 }).toArray())
    ));
    const before = await dump();
    await assert.rejects(closeReconciliation({
      bookingId: String(b._id), actorId: admin._id, body,
      hooks: { beforeCommit: async () => { throw new Error('boom'); } }
    }), /boom/);
    assert.equal(await dump(), before);
    assert.equal((await call('POST', `/${b._id}/reconciliation/close`, body)).status, 200);
  });

  await t.test('only admins can close, and customers never see the audit', async () => {
    const { b } = await closable();
    const body = await bodyFor(b);
    const path = `/${b._id}/reconciliation/close`;
    assert.equal((await call('POST', path, body, {})).status, 401);
    assert.equal((await call('POST', path, body, owner.auth)).status, 403);
    assert.equal((await call('POST', path, body)).status, 200);

    const views = [
      (await call('GET', `/${b._id}`, undefined, owner.auth)).body,
      (await call('GET', '/my-bookings', undefined, owner.auth)).body,
      (await call('GET', `/${b._id}`)).body,
      (await call('GET', `/admin/all?search=${b._id}`)).body
    ];
    for (const view of views) assert.equal(JSON.stringify(view).includes('reviewResolutions'), false);
    assert.equal('reviewResolutions' in (await Booking.findById(b._id).lean()), false);
  });

  await t.test('request validation', async () => {
    const { b } = await closable();
    const good = await bodyFor(b);
    const code = async (body, path = `/${b._id}/reconciliation/close`) => (await call('POST', path, body)).body.code;
    assert.equal(await code({ ...good, idempotencyKey: 'x' }), 'invalid_idempotency_key');
    assert.equal(await code({ ...good, snapshot: 'abc' }), 'invalid_snapshot');
    assert.equal(await code({ ...good, reason: ' ' }), 'reason_required');
    assert.equal(await code({ ...good, verification: { reason: 'đã kiểm tra', eventIds: [] } }), 'invalid_verification');
    assert.equal(await code(good, '/abc/reconciliation/close'), 'invalid_booking_id');
    assert.equal(await code(good, `/${new mongoose.Types.ObjectId()}/reconciliation/close`), 'not_found');
    await assertStillOpen(b);
  });
});
