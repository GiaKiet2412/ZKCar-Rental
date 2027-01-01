import test from 'node:test';
import assert from 'node:assert/strict';

const { completeMockPayment } = await import('../../controllers/mockPaymentController.js');
const { default: Booking } = await import('../../models/Booking.js');
const { default: ProviderPaymentEvent } = await import('../../models/ProviderPaymentEvent.js');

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

const goodCard = {
  bankCode: 'NCB',
  number: '9704000000000018',
  holderName: 'NGUYEN VAN A',
  issueDate: '07/15',
};

const call = async (body) => {
  const res = makeRes();
  await completeMockPayment({ body }, res);
  return res;
};

test('the mock endpoint answers 404 while the mock gateway is not enabled', async () => {
  delete process.env.PAYMENT_PROVIDER;
  const res = await call({ orderId: 'a_1', step: 'cancel' });
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.success, false);
});

test('invalid requests are rejected with 400 before any database access', async () => {
  process.env.PAYMENT_PROVIDER = 'mock';
  try {
    const bodies = [
      undefined,
      {},
      { orderId: 123, step: 'cancel' },
      { orderId: { $ne: '' }, step: 'cancel' },
      { orderId: 'a_1', step: 'success' },
      { orderId: 'a_1', step: 'constructor' },
      { orderId: 'a_1', result: 'success' },
    ];
    for (const body of bodies) {
      const res = await call(body);
      assert.equal(res.statusCode, 400, JSON.stringify(body));
    }
  } finally {
    delete process.env.PAYMENT_PROVIDER;
  }
});

test('the card step validates the form before looking up the order', async (t) => {
  process.env.PAYMENT_PROVIDER = 'mock';
  // A valid form reads the order to check its expiry.
  const findOne = t.mock.method(ProviderPaymentEvent, 'findOne', async () => ({ status: 'initiated', createdAt: new Date() }));
  t.mock.method(Booking, 'findById', () => ({
    select: () => ({ lean: async () => ({ returnDate: new Date(Date.now() + 60 * 60 * 1000) }) }),
  }));
  try {
    const ok = await call({ orderId: 'a_1', step: 'card', card: goodCard });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body.cardOk, true);

    const locked = await call({ orderId: 'a_1', step: 'card', card: { ...goodCard, number: '9704000000000034' } });
    assert.equal(locked.statusCode, 400);
    assert.equal(locked.body.code, 'card_locked');

    const real = await call({ orderId: 'a_1', step: 'card', card: { ...goodCard, number: '4111111111111111' } });
    assert.equal(real.statusCode, 400);
    assert.equal(real.body.code, 'unsupported_card');
    assert.equal(findOne.mock.callCount(), 1);
  } finally {
    delete process.env.PAYMENT_PROVIDER;
  }
});

test('the pay step refuses a wrong OTP or a bad card before any payment is recorded', async () => {
  process.env.PAYMENT_PROVIDER = 'mock';
  try {
    const wrongOtp = await call({ orderId: 'a_1', step: 'pay', card: goodCard, otp: '000000' });
    assert.equal(wrongOtp.statusCode, 400);
    assert.equal(wrongOtp.body.code, 'invalid_otp');

    const noOtp = await call({ orderId: 'a_1', step: 'pay', card: goodCard });
    assert.equal(noOtp.statusCode, 400);

    const badCard = await call({ orderId: 'a_1', step: 'pay', card: { ...goodCard, number: '9704000000000042' }, otp: '123456' });
    assert.equal(badCard.statusCode, 400);
    assert.equal(badCard.body.code, 'card_expired');
  } finally {
    delete process.env.PAYMENT_PROVIDER;
  }
});
