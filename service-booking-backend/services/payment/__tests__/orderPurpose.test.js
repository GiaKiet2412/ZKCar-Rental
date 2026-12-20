import test from 'node:test';
import assert from 'node:assert/strict';
import ProviderPaymentEvent from '../../../models/ProviderPaymentEvent.js';
import { getOrderPurpose, purposeQuery } from '../orderPurpose.js';
import { buildMockRedirect } from '../../mockPayment.js';

// Không cần database: giả lập việc tra cứu lệnh thanh toán.
const lookup = (t, result) => t.mock.method(ProviderPaymentEvent, 'findOne', () => ({
  select() { return this; },
  lean: async () => { if (result instanceof Error) throw result; return result; }
}));

test('lệnh trả phần còn lại được nhận ra, mọi trường hợp khác là thanh toán thường', async (t) => {
  lookup(t, { purpose: 'balance' });
  assert.equal(await getOrderPurpose('b1_1'), 'balance');
  t.mock.restoreAll();
  lookup(t, { purpose: 'checkout' });
  assert.equal(await getOrderPurpose('b1_1'), 'checkout');
  t.mock.restoreAll();
  lookup(t, null);
  assert.equal(await getOrderPurpose('b1_1'), 'checkout');
});

test('lỗi tra cứu không làm hỏng việc chuyển hướng sau thanh toán', async (t) => {
  t.mock.method(console, 'error', () => {});
  lookup(t, new Error('db down'));
  assert.equal(await getOrderPurpose('b1_1'), 'checkout');
});

test('phần thêm vào đường dẫn chỉ có với thanh toán phần còn lại', () => {
  assert.equal(purposeQuery('balance'), '&purpose=balance');
  assert.equal(purposeQuery('checkout'), '');
  assert.equal(purposeQuery(undefined), '');
});

test('cổng giả lập: đường dẫn trả về mang purpose=balance, các trường hợp cũ giữ nguyên', () => {
  assert.equal(
    buildMockRedirect({ outcome: 'settled', bookingId: 'b1', amount: 4500000, result: 'success', purpose: 'balance' }),
    '/payment/success?bookingId=b1&amount=4500000&purpose=balance'
  );
  assert.equal(
    buildMockRedirect({ outcome: 'reconciliation_required', bookingId: 'b1', amount: 1, result: 'success', purpose: 'balance' }),
    '/payment/success?bookingId=b1&reconciliation=required&purpose=balance'
  );
  assert.equal(
    buildMockRedirect({ outcome: 'settled', bookingId: 'b1', amount: 500000, result: 'success', purpose: 'checkout' }),
    '/payment/success?bookingId=b1&amount=500000'
  );
  assert.equal(
    buildMockRedirect({ outcome: 'settled', bookingId: 'b1', amount: 500000, result: 'success' }),
    '/payment/success?bookingId=b1&amount=500000'
  );
  // Thất bại / hủy không có purpose.
  assert.ok(!buildMockRedirect({ outcome: 'failed', bookingId: 'b1', amount: 1, result: 'cancel', purpose: 'balance' }).includes('purpose'));
});
