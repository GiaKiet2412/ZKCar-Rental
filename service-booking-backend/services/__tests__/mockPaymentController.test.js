import test from 'node:test';
import assert from 'node:assert/strict';

const { completeMockPayment } = await import('../../controllers/mockPaymentController.js');

const makeRes = () => ({
  statusCode: 200,
  body: undefined,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(payload) {
    this.body = payload;
    return this;
  },
});

test('the mock endpoint answers 404 while the mock gateway is not enabled', async () => {
  delete process.env.PAYMENT_PROVIDER;
  const res = makeRes();
  await completeMockPayment({ body: { orderId: 'a_1', result: 'success' } }, res);
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.success, false);
});

test('invalid input is rejected with 400 before any database access', async () => {
  process.env.PAYMENT_PROVIDER = 'mock';
  try {
    const bodies = [
      undefined,
      {},
      { orderId: 123, result: 'success' },
      { orderId: { $ne: '' }, result: 'success' },
      { orderId: 'a_1', result: 'paid' },
      { orderId: 'a_1', result: 'constructor' },
    ];
    for (const body of bodies) {
      const res = makeRes();
      await completeMockPayment({ body }, res);
      assert.equal(res.statusCode, 400, JSON.stringify(body));
    }
  } finally {
    delete process.env.PAYMENT_PROVIDER;
  }
});
