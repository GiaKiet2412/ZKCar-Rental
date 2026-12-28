import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Booking from '../../models/Booking.js';
import BookingPaymentRecord from '../../models/BookingPaymentRecord.js';
import ProviderPaymentEvent from '../../models/ProviderPaymentEvent.js';
import { requireCollectedPayments } from '../requireCollectedPayments.js';

// Không cần database: giả lập đơn và sổ thu chi để kiểm tra việc chặn bắt đầu chuyến / hoàn thành.
const id = new mongoose.Types.ObjectId().toString();
const holdBooking = { _id: id, status: 'confirmed', paymentStatus: 'paid', ledgerVersion: 1, finalAmount: 2000000, depositAmount: 3000000 };
const payment = (component, amount) => ({ component, type: 'payment', amount, status: 'completed' });

const run = async (t, { middleware, params = { id }, body = {}, booking = holdBooking, records = [] }) => {
  t.mock.method(Booking, 'findById', async () => booking);
  t.mock.method(ProviderPaymentEvent, 'find', () => ({ select() { return this; }, session() { return this; }, lean: async () => [] }));
  t.mock.method(BookingPaymentRecord, 'find', () => ({ session() { return this; }, lean: async () => records }));
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (payload) => { res.body = payload; return res; };
  let nextCalled = false;
  await middleware({ params, body }, res, () => { nextCalled = true; });
  return { res, nextCalled };
};

test('đổi sang ongoing khi còn khoản chưa thu bị chặn với thông tin số tiền còn thiếu', async (t) => {
  const { res, nextCalled } = await run(t, { middleware: requireCollectedPayments(), body: { status: 'ongoing' }, records: [payment('rental', 500000)] });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'payment_outstanding');
  assert.deepEqual(res.body.outstanding, { rental: 1500000, deposit: 3000000 });
});

test('đổi sang completed khi còn khoản chưa thu cũng bị chặn', async (t) => {
  const { res, nextCalled } = await run(t, { middleware: requireCollectedPayments(), body: { status: 'completed' }, records: [payment('rental', 2000000)] });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 409);
  assert.deepEqual(res.body.outstanding, { rental: 0, deposit: 3000000 });
});

test('đã thu đủ thì được đi tiếp', async (t) => {
  const { nextCalled } = await run(t, {
    middleware: requireCollectedPayments(), body: { status: 'ongoing' },
    records: [payment('rental', 2000000), payment('deposit', 3000000)]
  });
  assert.equal(nextCalled, true);
});

test('các trạng thái khác (hủy, xác nhận) không bị kiểm tra', async (t) => {
  for (const status of ['cancelled', 'confirmed', 'pending']) {
    const { nextCalled } = await run(t, { middleware: requireCollectedPayments(), body: { status }, records: [] });
    assert.equal(nextCalled, true, status);
  }
});

test('đơn cũ trước khi có sổ được miễn', async (t) => {
  const { nextCalled } = await run(t, {
    middleware: requireCollectedPayments(), body: { status: 'ongoing' }, booking: { ...holdBooking, ledgerVersion: undefined }
  });
  assert.equal(nextCalled, true);
});

test('route hoàn thành luôn kiểm tra, không cần gửi trạng thái', async (t) => {
  const { res, nextCalled } = await run(t, { middleware: requireCollectedPayments({ always: true }), body: {}, records: [] });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 409);
});

test('mã đơn sai hoặc không tìm thấy đơn thì chuyển tiếp để controller trả lỗi như cũ', async (t) => {
  const invalid = await run(t, { middleware: requireCollectedPayments(), params: { id: 'abc' }, body: { status: 'ongoing' } });
  assert.equal(invalid.nextCalled, true);
  const missing = await run(t, { middleware: requireCollectedPayments(), body: { status: 'ongoing' }, booking: null });
  assert.equal(missing.nextCalled, true);
});
