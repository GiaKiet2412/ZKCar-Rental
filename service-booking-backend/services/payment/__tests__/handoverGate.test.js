import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateCollectionGate, CollectionGateError, GATED_STATUSES } from '../handoverGate.js';
import { summarizeLedger } from '../bookingLedger.js';

// Không cần database: quyết định chặn bắt đầu chuyến / hoàn thành theo sổ thu chi.
const booking = { finalAmount: 2000000, depositAmount: 3000000, ledgerVersion: 1 };
const payment = (component, amount) => ({ component, type: 'payment', amount, status: 'completed' });
const gate = (b, records) => evaluateCollectionGate(b, summarizeLedger(b, records));

test('chỉ chặn bắt đầu chuyến và hoàn thành', () => {
  assert.deepEqual(GATED_STATUSES, ['ongoing', 'completed']);
});

test('đơn giữ chỗ chưa thu thêm bị chặn, nêu rõ tiền thuê và thế chấp còn thiếu', () => {
  assert.deepEqual(gate(booking, [payment('rental', 500000)]), { rental: 1500000, deposit: 3000000 });
});

test('đã trả đủ tiền thuê nhưng chưa thu thế chấp vẫn bị chặn', () => {
  assert.deepEqual(gate(booking, [payment('rental', 2000000)]), { rental: 0, deposit: 3000000 });
});

test('thu đủ cả hai khoản thì được qua', () => {
  assert.equal(gate(booking, [payment('rental', 2000000), payment('deposit', 3000000)]), null);
  // Thu một phần ở nhiều lần nhưng cộng lại đủ.
  assert.equal(gate(booking, [payment('rental', 500000), payment('rental', 1500000), payment('deposit', 3000000)]), null);
});

test('đơn cũ trước khi có sổ được miễn dù sổ trống', () => {
  assert.equal(gate({ ...booking, ledgerVersion: undefined }, []), null);
});

test('thông báo lỗi nêu số tiền còn thiếu và mã lỗi', () => {
  const error = new CollectionGateError(1500000, 3000000);
  assert.equal(error.status, 409);
  assert.equal(error.code, 'payment_outstanding');
  assert.match(error.message, /tiền thuê 1\.500\.000đ/);
  assert.match(error.message, /tiền thế chấp 3\.000\.000đ/);
  assert.deepEqual(error.outstanding, { rental: 1500000, deposit: 3000000 });
  assert.doesNotMatch(new CollectionGateError(0, 3000000).message, /tiền thuê/);
});
