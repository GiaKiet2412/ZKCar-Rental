import test from 'node:test';
import assert from 'node:assert/strict';
import { BREVO_ENDPOINT, MailerError, buildBrevoPayload, isMailerConfigured, sendMail } from '../mailer.js';

const okFetch = (calls) => async (url, options) => {
  calls.push({ url, options });
  return { ok: true, status: 201, json: async () => ({ messageId: '<abc@brevo>' }) };
};
const config = { apiKey: 'test-key', fromEmail: 'noreply@example.com' };

test('isMailerConfigured needs both the API key and the sender address', () => {
  assert.equal(isMailerConfigured({ BREVO_API_KEY: 'k', EMAIL_FROM: 'a@b.co' }), true);
  assert.equal(isMailerConfigured({ BREVO_API_KEY: 'k' }), false);
  assert.equal(isMailerConfigured({ EMAIL_FROM: 'a@b.co' }), false);
  assert.equal(isMailerConfigured({}), false);
});

test('payload follows the Brevo transactional email format', () => {
  const payload = buildBrevoPayload({
    to: 'x@y.co', subject: 'Hi', html: '<p>Hi</p>', text: 'Hi', fromEmail: 'n@e.co', fromName: 'Shop',
  });
  assert.deepEqual(payload, {
    sender: { email: 'n@e.co', name: 'Shop' },
    to: [{ email: 'x@y.co' }],
    subject: 'Hi',
    htmlContent: '<p>Hi</p>',
    textContent: 'Hi',
  });
  assert.equal('textContent' in buildBrevoPayload({ to: 'x@y.co', subject: 'Hi', html: '<p/>', fromEmail: 'n@e.co', fromName: 'S' }), false);
});

test('sendMail posts to Brevo with the api-key header and returns the message id', async () => {
  const calls = [];
  const result = await sendMail(
    { to: ' user@example.com ', subject: 'Mã xác thực', html: '<b>1234</b>', text: '1234' },
    { fetchImpl: okFetch(calls), ...config }
  );
  assert.deepEqual(result, { messageId: '<abc@brevo>' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, BREVO_ENDPOINT);
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers['api-key'], 'test-key');
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.to[0].email, 'user@example.com');
  assert.equal(body.sender.email, 'noreply@example.com');
  assert.equal(body.subject, 'Mã xác thực');
});

test('provider errors keep the status and details and never expose the api key', async () => {
  const failing = async () => ({ ok: false, status: 401, json: async () => ({ code: 'unauthorized', message: 'Key not found' }) });
  await assert.rejects(
    () => sendMail({ to: 'u@e.co', subject: 'S', html: '<p/>' }, { fetchImpl: failing, ...config }),
    (error) => {
      assert.ok(error instanceof MailerError);
      assert.equal(error.status, 401);
      assert.equal(error.details.code, 'unauthorized');
      assert.equal(String(error.message).includes('test-key'), false);
      return true;
    }
  );
});

test('missing configuration, bad recipients and empty content are rejected before any request', async () => {
  const calls = [];
  const fetchImpl = okFetch(calls);
  await assert.rejects(() => sendMail({ to: 'u@e.co', subject: 'S', html: '<p/>' }, { fetchImpl, apiKey: '', fromEmail: 'n@e.co' }), /not configured/);
  await assert.rejects(() => sendMail({ to: 'nope', subject: 'S', html: '<p/>' }, { fetchImpl, ...config }), /Invalid recipient/);
  await assert.rejects(() => sendMail({ to: ['a@b.co'], subject: 'S', html: '<p/>' }, { fetchImpl, ...config }), /Invalid recipient/);
  await assert.rejects(() => sendMail({ to: 'u@e.co', subject: '', html: '<p/>' }, { fetchImpl, ...config }), /required/);
  assert.equal(calls.length, 0);
});

test('a network failure surfaces as an error instead of a silent success', async () => {
  const broken = async () => { throw new Error('ECONNRESET'); };
  await assert.rejects(() => sendMail({ to: 'u@e.co', subject: 'S', html: '<p/>' }, { fetchImpl: broken, ...config }), /ECONNRESET/);
});
