import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MOCK_CARD_HOLDER,
  MOCK_ISSUE_DATE,
  MOCK_OTP,
  MOCK_RESULTS,
  MOCK_TEST_CARDS,
  buildMockCallback,
  buildMockPaymentUrl,
  buildMockRedirect,
  checkMockOtp,
  evaluateMockCard,
  isMockPaymentEnabled,
} from '../mockPayment.js';

const event = { booking: '0123456789abcdef01234567', orderId: '0123456789abcdef01234567_1765000000000', amount: 500000 };
const card = (overrides = {}) => ({
  bankCode: 'NCB',
  number: MOCK_TEST_CARDS[0].number,
  holderName: MOCK_CARD_HOLDER,
  issueDate: MOCK_ISSUE_DATE,
  ...overrides,
});

test('the mock gateway is off unless PAYMENT_PROVIDER is exactly "mock"', () => {
  assert.equal(isMockPaymentEnabled({}), false);
  assert.equal(isMockPaymentEnabled({ PAYMENT_PROVIDER: 'vnpay' }), false);
  assert.equal(isMockPaymentEnabled({ PAYMENT_PROVIDER: '' }), false);
  assert.equal(isMockPaymentEnabled({ PAYMENT_PROVIDER: 'mocked' }), false);
  assert.equal(isMockPaymentEnabled({ PAYMENT_PROVIDER: ' Mock ' }), true);
});

test('the success test card is accepted, with or without spaces', () => {
  assert.deepEqual(evaluateMockCard(card()), { ok: true });
  assert.deepEqual(evaluateMockCard(card({ number: '9704 0000 0000 0018' })), { ok: true });
  assert.deepEqual(evaluateMockCard(card({ holderName: ' nguyen van b ', issueDate: '12/30' })), { ok: true });
});

test('each failure test card produces its own scenario', () => {
  assert.equal(evaluateMockCard(card({ number: MOCK_TEST_CARDS[1].number })).code, 'insufficient_funds');
  assert.equal(evaluateMockCard(card({ number: MOCK_TEST_CARDS[2].number })).code, 'card_locked');
  assert.equal(evaluateMockCard(card({ number: MOCK_TEST_CARDS[3].number })).code, 'card_expired');
  for (const failure of MOCK_TEST_CARDS.slice(1)) {
    const result = evaluateMockCard(card({ number: failure.number }));
    assert.equal(result.ok, false);
    assert.ok(result.message.length > 0);
  }
});

test('real-looking or unknown card numbers are never accepted', () => {
  for (const number of ['4111111111111111', '9704198526191432198', '9704000000000000', '0000000000000000']) {
    const result = evaluateMockCard(card({ number }));
    assert.equal(result.ok, false, number);
    assert.equal(result.code, number.length === 16 ? 'unsupported_card' : 'invalid_number');
  }
});

test('malformed form fields are rejected with specific codes', () => {
  assert.equal(evaluateMockCard(undefined).code, 'invalid_bank');
  assert.equal(evaluateMockCard(card({ bankCode: 'XYZ' })).code, 'invalid_bank');
  assert.equal(evaluateMockCard(card({ bankCode: { $ne: '' } })).code, 'invalid_bank');
  assert.equal(evaluateMockCard(card({ number: '1234' })).code, 'invalid_number');
  assert.equal(evaluateMockCard(card({ number: 9704000000000018 })).code, 'invalid_number');
  assert.equal(evaluateMockCard(card({ holderName: 'Nguyễn Văn A' })).code, 'invalid_holder');
  assert.equal(evaluateMockCard(card({ holderName: '' })).code, 'invalid_holder');
  assert.equal(evaluateMockCard(card({ issueDate: '13/15' })).code, 'invalid_issue_date');
  assert.equal(evaluateMockCard(card({ issueDate: '7/15' })).code, 'invalid_issue_date');
});

test('only the fixed test OTP is accepted', () => {
  assert.deepEqual(checkMockOtp(MOCK_OTP), { ok: true });
  assert.deepEqual(checkMockOtp(' 123456 '), { ok: true });
  assert.equal(checkMockOtp('000000').code, 'invalid_otp');
  assert.equal(checkMockOtp(undefined).code, 'invalid_otp');
  assert.equal(checkMockOtp(123456).code, 'invalid_otp');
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

test('invalid callback requests are rejected', () => {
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
});
