import test from 'node:test';
import assert from 'node:assert/strict';
import Booking from '../../models/Booking.js';

process.env.VNP_TMN_CODE ||= 'TESTCODE';
process.env.VNP_HASH_SECRET ||= 'test-secret';
const { createPaymentUrl } = await import('../paymentController.js');

// Không cần database: các điều kiện chặn thanh toán phần còn lại được kiểm tra trước khi đọc sổ.
const makeRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
};
const confirmed = {
  _id: 'b1', status: 'confirmed', paymentStatus: 'paid', ledgerVersion: 1, needsReview: false,
  finalAmount: 2000000, depositAmount: 3000000, holdFee: 500000
};
const attempt = async (t, booking) => {
  t.mock.method(Booking, 'findById', async () => booking);
  const res = makeRes();
  await createPaymentUrl({ body: { bookingId: 'b1', paymentType: 'balance' } }, res);
  return res;
};

test('balance payment is rejected for a booking that is not confirmed and paid', async (t) => {
  const res = await attempt(t, { ...confirmed, status: 'pending', paymentStatus: 'pending' });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.success, false);
});

test('balance payment is rejected for a booking flagged needsReview', async (t) => {
  const res = await attempt(t, { ...confirmed, needsReview: true });
  assert.equal(res.statusCode, 409);
});

test('balance payment is rejected for a booking paid before the ledger existed', async (t) => {
  const res = await attempt(t, { ...confirmed, ledgerVersion: undefined });
  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /nhận xe/);
});
