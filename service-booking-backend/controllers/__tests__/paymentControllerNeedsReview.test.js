import test from 'node:test';
import assert from 'node:assert/strict';
import Booking from '../../models/Booking.js';

// vnpayService đọc cấu hình lúc được nạp, nên phải có giá trị giả trước khi nạp controller (không gọi VNPay thật).
process.env.VNP_TMN_CODE ||= 'TESTCODE';
process.env.VNP_HASH_SECRET ||= 'test-secret';
const { createPaymentUrl } = await import('../paymentController.js');

// Không cần database: giả lập Booking.findById để kiểm tra việc chặn tạo lệnh thanh toán cho đơn needsReview.
const makeRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
};

test('createPaymentUrl rejects a booking flagged needsReview and never saves it', async (t) => {
  let saved = false;
  const fake = {
    status: 'pending', paymentStatus: 'pending', needsReview: true,
    finalAmount: 100000, depositAmount: 0, holdFee: 30000,
    save: async () => { saved = true; }
  };
  t.mock.method(Booking, 'findById', async () => fake);

  const res = makeRes();
  await createPaymentUrl({ body: { bookingId: 'b1', paymentType: 'hold' } }, res);

  assert.equal(res.statusCode, 409);
  assert.equal(res.body.success, false);
  assert.equal(saved, false);
});

test('createPaymentUrl still works for a normal pending booking', async (t) => {
  let saved = false;
  const fake = {
    status: 'pending', paymentStatus: 'pending', needsReview: false,
    finalAmount: 100000, depositAmount: 0, holdFee: 30000,
    save: async () => { saved = true; }
  };
  t.mock.method(Booking, 'findById', async () => fake);

  const res = makeRes();
  // Thiếu DB nên bước ghi lệnh thanh toán sẽ lỗi; ở đây chỉ cần chắc chắn đơn thường KHÔNG bị chặn bằng 409.
  await createPaymentUrl({ body: { bookingId: 'b1', paymentType: 'hold' } }, res);
  assert.notEqual(res.statusCode, 409);
});
