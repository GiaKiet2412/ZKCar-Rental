import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import querystring from 'qs';
import Booking from '../../models/Booking.js';
import BookingPaymentRecord from '../../models/BookingPaymentRecord.js';
import ProviderPaymentEvent from '../../models/ProviderPaymentEvent.js';
import RefundPolicy from '../../models/RefundPolicy.js';

process.env.PAYMENT_PROVIDER = 'vnpay';
process.env.VNP_TMN_CODE ||= 'TESTCODE';
process.env.VNP_HASH_SECRET ||= 'test-secret';
const { default: vnpayService } = await import('../vnpayService.js');
const { createPaymentUrl } = await import('../../controllers/paymentController.js');

// Múi giờ của server không được ảnh hưởng tới giá trị gửi VNPay.
const ZONES = ['UTC', 'Asia/Ho_Chi_Minh', 'America/New_York'];
// 18:30:05 UTC ngày 31/12 đã là 01:30:05 ngày 01/01 ở Việt Nam: sai múi giờ sẽ lệch cả ngày và năm.
const NOW = Date.parse('2026-12-31T18:30:05Z');
const VIETNAM = '20270101013005';

const useClock = (t) => {
  const original = process.env.TZ;
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  t.after(() => { if (original === undefined) delete process.env.TZ; else process.env.TZ = original; });
};
const paramsOf = (url) => Object.fromEntries(new URL(url).searchParams);
const req = { headers: {}, connection: {}, socket: {} };

test('payment URL carries the Vietnam time and a valid signature in every server timezone', (t) => {
  useClock(t);
  const urls = ZONES.map((zone) => {
    process.env.TZ = zone;
    return vnpayService.createPaymentUrl(req, 'order_1', 500000, 'Thanh toan thue xe 1', 'NCB');
  });
  assert.equal(new Set(urls).size, 1);
  const params = paramsOf(urls[0]);
  assert.equal(params.vnp_CreateDate, VIETNAM);
  assert.equal(params.vnp_Amount, '50000000');
  assert.equal(vnpayService.verifyReturnUrl(params).isValid, true);
});

test('refund request uses the Vietnam time, keeps the transaction date and signs as before', (t) => {
  useClock(t);
  const requests = ZONES.map((zone) => {
    process.env.TZ = zone;
    return vnpayService.createRefundRequest('order_1', 500000, '123', '20261201070000', 'admin');
  });
  for (const request of requests) assert.deepEqual(request, requests[0]);
  const { vnp_SecureHash: hash, ...signed } = requests[0];
  assert.equal(signed.vnp_CreateDate, VIETNAM);
  assert.equal(signed.vnp_RequestId, '013005');
  assert.equal(signed.vnp_TransactionDate, '20261201070000');
  const expected = crypto.createHmac('sha512', process.env.VNP_HASH_SECRET)
    .update(Buffer.from(querystring.stringify(signed, { encode: false }), 'utf-8')).digest('hex');
  assert.equal(hash, expected);
});

test('Full, Hold and Balance checkout all send the Vietnam time', async (t) => {
  useClock(t);
  const pending = {
    _id: { toString: () => 'b1' }, status: 'pending', paymentStatus: 'pending',
    finalAmount: 2000000, holdFee: 500000, depositAmount: 3000000
  };
  const confirmed = { ...pending, status: 'confirmed', paymentStatus: 'paid', ledgerVersion: 1 };
  let booking;
  t.mock.method(Booking, 'findById', async () => booking);
  t.mock.method(ProviderPaymentEvent, 'find', () => ({ select() { return this; }, session() { return this; }, lean: async () => [] }));
  t.mock.method(BookingPaymentRecord, 'find', () => ({
    lean: async () => [{ component: 'rental', type: 'payment', status: 'completed', amount: 500000 }]
  }));
  t.mock.method(ProviderPaymentEvent, 'create', async (data) => data);
  t.mock.method(RefundPolicy, 'findOne', () => ({ lean: async () => null }));

  for (const zone of ZONES) {
    process.env.TZ = zone;
    for (const [paymentType, state, amount] of [
      ['full', pending, 2000000], ['hold', pending, 500000], ['balance', confirmed, 4500000]
    ]) {
      booking = state;
      const res = { statusCode: 200 };
      res.status = (code) => { res.statusCode = code; return res; };
      res.json = (body) => { res.body = body; return res; };
      await createPaymentUrl({ ...req, body: { bookingId: 'b1', paymentType } }, res);
      assert.equal(res.statusCode, 200, `${paymentType} ${zone}`);
      const params = paramsOf(res.body.paymentUrl);
      assert.equal(params.vnp_CreateDate, VIETNAM, `${paymentType} ${zone}`);
      assert.equal(params.vnp_Amount, String(amount * 100), paymentType);
      assert.equal(vnpayService.verifyReturnUrl(params).isValid, true, paymentType);
    }
  }
});
