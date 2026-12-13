import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MOCK_RESULTS,
  buildMockCallback,
  buildMockPaymentUrl,
  buildMockRedirect,
  isMockPaymentEnabled,
} from '../mockPayment.js';

const event = { booking: '0123456789abcdef01234567', orderId: '0123456789abcdef01234567_1765000000000', amount: 500000 };

test('the mock gateway is off unless PAYMENT_PROVIDER is exactly "mock"', () => {
  assert.equal(isMockPaymentEnabled({}), false);
  assert.equal(isMockPaymentEnabled({ PAYMENT_PROVIDER: 'vnpay' }), false);
  assert.equal(isMockPaymentEnabled({ PAYMENT_PROVIDER: '' }), false);
  assert.equal(isMockPaymentEnabled({ PAYMENT_PROVIDER: 'mocked' }), false);
  assert.equal(isMockPaymentEnabled({ PAYMENT_PROVIDER: ' Mock ' }), true);
});

test('payment URL points to the client mock page and ignores trailing slashes', () => {
  const url = buildMockPaymentUrl({ clientUrl: 'https://app.example/', bookingId: 'b1', orderId: 'b1_123', amount: 500000 });
  assert.equal(url, 'https://app.example/payment/mock?bookingId=b1&orderId=b1_123&amount=500000');
});

test('a successful callback uses the stored amount and a deterministic transaction number', () => {
  const now = new Date('2026-12-12T05:14:59.123Z');
  const a = buildMockCallback({ event, result: 'success', now });
  const b = buildMockCallback({ event, result: 'success', now: new Date('2027-01-01T00:00:00Z') });
  assert.equal(a.responseCode, '00');
  assert.equal(a.amount, 500000);
  assert.equal(a.bookingId, event.booking);
  assert.equal(a.orderId, event.orderId);
  assert.equal(a.bankCode, 'MOCK');
  assert.equal(a.payDate, '20261212051459');
  assert.equal(a.transactionNo, `MOCK-${event.orderId}`);
  assert.equal(a.transactionNo, b.transactionNo);
});

test('cancel and failure produce non-success codes without a transaction number', () => {
  const cancel = buildMockCallback({ event, result: 'cancel' });
  const failed = buildMockCallback({ event, result: 'failed' });
  assert.equal(cancel.responseCode, MOCK_RESULTS.cancel);
  assert.equal(failed.responseCode, MOCK_RESULTS.failed);
  assert.equal(cancel.transactionNo, undefined);
  assert.equal(failed.transactionNo, undefined);
});

test('invalid requests are rejected', () => {
  assert.throws(() => buildMockCallback({ event, result: 'paid' }), /Invalid mock payment request/);
  assert.throws(() => buildMockCallback({ event, result: 'constructor' }), /Invalid mock payment request/);
  assert.throws(() => buildMockCallback({ event: null, result: 'success' }), /Invalid mock payment request/);
});

test('redirects match the pages the VNPay return flow uses', () => {
  assert.equal(
    buildMockRedirect({ outcome: 'settled', bookingId: 'b1', amount: 500000, result: 'success' }),
    '/payment/success?bookingId=b1&amount=500000'
  );
  assert.equal(
    buildMockRedirect({ outcome: 'already_settled', bookingId: 'b1', amount: 500000, result: 'success' }),
    '/payment/success?bookingId=b1&amount=500000'
  );
  assert.equal(
    buildMockRedirect({ outcome: 'reconciliation_required', bookingId: 'b1', amount: 1, result: 'success' }),
    '/payment/success?bookingId=b1&reconciliation=required'
  );
  const failed = buildMockRedirect({ outcome: 'failed', bookingId: 'b1', amount: 1, result: 'cancel' });
  assert.ok(failed.startsWith('/payment/failed?message='));
  assert.ok(failed.endsWith('&bookingId=b1'));
  assert.notEqual(failed, buildMockRedirect({ outcome: 'failed', bookingId: 'b1', amount: 1, result: 'failed' }));
});
