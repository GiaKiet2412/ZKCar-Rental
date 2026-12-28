import test from 'node:test';
import assert from 'node:assert/strict';
import Booking from '../../models/Booking.js';
import BookingPaymentRecord from '../../models/BookingPaymentRecord.js';
import ProviderPaymentEvent from '../../models/ProviderPaymentEvent.js';
import { getBalanceDue } from '../bookingPaymentController.js';

// Không cần database: giả lập đơn và sổ thu chi để kiểm tra số tiền khách thấy ở trang chi tiết đơn.
const confirmed = {
  _id: 'b1', status: 'confirmed', paymentStatus: 'paid', ledgerVersion: 1, needsReview: false,
  finalAmount: 2000000, depositAmount: 3000000
};
const payment = (component, amount) => ({ component, type: 'payment', amount, status: 'completed' });

const ask = async (t, { booking = confirmed, records = [] } = {}) => {
  t.mock.method(Booking, 'findById', async () => booking);
  t.mock.method(ProviderPaymentEvent, 'find', () => ({ select() { return this; }, session() { return this; }, lean: async () => [] }));
  t.mock.method(BookingPaymentRecord, 'find', () => ({ lean: async () => records }));
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (payload) => { res.body = payload; return res; };
  await getBalanceDue({ params: { id: 'b1' } }, res);
  return res;
};

test('đơn giữ chỗ: trả về tiền thuê còn thiếu và toàn bộ thế chấp để khách trả ngay', async (t) => {
  const res = await ask(t, { records: [payment('rental', 500000)] });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { success: true, payable: true, amount: 4500000, allocation: { rental: 1500000, deposit: 3000000 } });
});

test('đã thu đủ thì không còn gì để trả', async (t) => {
  const res = await ask(t, { records: [payment('rental', 2000000), payment('deposit', 3000000)] });
  assert.deepEqual(res.body, { success: true, payable: false, reason: 'nothing_due' });
});

test('đơn không thể trả phần còn lại: nêu lý do, không có số tiền', async (t) => {
  assert.deepEqual((await ask(t, { booking: { ...confirmed, needsReview: true } })).body, { success: true, payable: false, reason: 'needs_review' });
  assert.deepEqual((await ask(t, { booking: { ...confirmed, status: 'pending', paymentStatus: 'pending' } })).body, { success: true, payable: false, reason: 'not_payable' });
  assert.deepEqual((await ask(t, { booking: { ...confirmed, ledgerVersion: undefined } })).body, { success: true, payable: false, reason: 'legacy_booking' });
});

test('không tìm thấy đơn thì trả 404', async (t) => {
  const res = await ask(t, { booking: null });
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.success, false);
});
