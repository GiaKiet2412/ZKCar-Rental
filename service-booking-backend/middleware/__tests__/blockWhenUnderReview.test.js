import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Booking from '../../models/Booking.js';
import { blockWhenUnderReview } from '../blockWhenUnderReview.js';
import bookingRouter from '../../routes/bookingRoutes.js';

// Không cần database: giả lập Booking.findById(...).select(...).lean().
const id = new mongoose.Types.ObjectId().toString();
const query = (value) => ({ select() { return this; }, lean: async () => value });

const run = async (t, { booking, params = { id }, failWith } = {}) => {
  t.mock.method(Booking, 'findById', () => (failWith ? { select() { return this; }, lean: async () => { throw failWith; } } : query(booking)));
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (payload) => { res.body = payload; return res; };
  let nextArg;
  let nextCalled = false;
  await blockWhenUnderReview({ params }, res, (arg) => { nextCalled = true; nextArg = arg; });
  return { res, nextCalled, nextArg };
};

test('đơn needsReview bị chặn bằng 409 và không đi tiếp tới controller', async (t) => {
  const { res, nextCalled } = await run(t, { booking: { needsReview: true } });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.success, false);
  assert.equal(res.body.code, 'needs_review');
  assert.match(res.body.message, /đối soát/);
});

test('đơn bình thường vẫn đi tiếp như trước', async (t) => {
  for (const booking of [{ needsReview: false }, {}]) {
    const { res, nextCalled } = await run(t, { booking });
    assert.equal(nextCalled, true);
    assert.equal(res.body, null);
  }
});

test('mã sai hoặc đơn không tồn tại được chuyển tiếp để controller trả lỗi như cũ', async (t) => {
  assert.equal((await run(t, { params: { id: 'not-an-id' } })).nextCalled, true);
  assert.equal((await run(t, { booking: null })).nextCalled, true);
});

test('lỗi truy vấn được chuyển cho error handler, không âm thầm cho qua', async (t) => {
  const failure = new Error('db down');
  const { nextArg, res } = await run(t, { failWith: failure });
  assert.equal(nextArg, failure);
  assert.equal(res.body, null);
});

test('cả ba route đổi trạng thái đều gắn middleware chặn đơn needsReview', () => {
  const guarded = ['/:id/status', '/:id/complete', '/:id/cancel'];
  for (const path of guarded) {
    const layer = bookingRouter.stack.find((l) => l.route?.path === path && l.route.methods.patch);
    assert.ok(layer, `không tìm thấy route PATCH ${path}`);
    assert.ok(layer.route.stack.some((l) => l.handle === blockWhenUnderReview), `PATCH ${path} thiếu blockWhenUnderReview`);
  }
});
