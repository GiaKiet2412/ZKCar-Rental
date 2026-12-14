import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.BREVO_API_KEY = 'test-key';
process.env.EMAIL_FROM = 'noreply@example.com';
process.env.CLIENT_URL = 'https://client.example';

const { default: emailService } = await import('../emailService.js');
const { BREVO_ENDPOINT } = await import('../mailer.js');

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const mockFetch = (response) => {
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    return response;
  };
  return calls;
};
const ok = { ok: true, status: 201, json: async () => ({ messageId: '<id@brevo>' }) };

const bookingId = '0123456789abcdef01234567';
const baseBooking = {
  _id: { toString: () => bookingId },
  vehicle: { name: 'VinFast VF e34' },
  pickupDate: new Date('2026-12-12T01:00:00Z'),
  returnDate: new Date('2026-12-12T09:00:00Z'),
  pickupType: 'self',
  finalAmount: 560000,
};

test('tracking code email is sent through Brevo with the code in the content', async () => {
  const calls = mockFetch(ok);
  const result = await emailService.sendTrackingCode('guest@example.com', 'ABCD1234', 2);
  assert.equal(result.success, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, BREVO_ENDPOINT);
  assert.equal(calls[0].options.headers['api-key'], 'test-key');
  assert.equal(calls[0].body.to[0].email, 'guest@example.com');
  assert.equal(calls[0].body.sender.email, 'noreply@example.com');
  assert.ok(calls[0].body.htmlContent.includes('ABCD1234'));
  assert.ok(calls[0].body.textContent.includes('ABCD1234'));
});

test('tracking email button carries the lookup and the code so the page verifies without a second email', async () => {
  const calls = mockFetch(ok);
  await emailService.sendTrackingCode('guest@example.com', 'ABCD1234', 2, { email: 'guest@example.com' });
  const html = calls[0].body.htmlContent;
  const text = calls[0].body.textContent;
  const expected = 'https://client.example/guest-tracking?email=guest%40example.com&code=ABCD1234';
  assert.ok(text.includes(expected));
  assert.ok(html.includes(expected.replace(/&/g, '&amp;')));
});

test('the tracking link uses the phone the guest searched with, not the recipient email', async () => {
  const calls = mockFetch(ok);
  await emailService.sendTrackingCode('found@example.com', 'ABCD1234', 1, { phone: '0901234567' });
  const text = calls[0].body.textContent;
  assert.ok(text.includes('https://client.example/guest-tracking?phone=0901234567&code=ABCD1234'));
  assert.equal(text.includes('email='), false);

  const both = mockFetch(ok);
  await emailService.sendTrackingCode('a@b.co', 'ABCD1234', 1, { email: 'a@b.co', phone: '0901234567' });
  assert.ok(both[0].body.textContent.includes('email=a%40b.co&phone=0901234567&code=ABCD1234'));
});

test('without lookup information the link falls back to the recipient email', () => {
  assert.equal(
    emailService.buildTrackingLink('guest@example.com', 'ABCD1234'),
    'https://client.example/guest-tracking?email=guest%40example.com&code=ABCD1234'
  );
});

test('booking confirmation for a guest links to the tracking page, not to a booking id page', async () => {
  const calls = mockFetch(ok);
  await emailService.sendBookingConfirmation(
    { ...baseBooking, user: null, guestInfo: { name: 'Khach', phone: '0900000000' } },
    'guest@example.com'
  );
  const html = calls[0].body.htmlContent;
  assert.ok(html.includes('https://client.example/guest-tracking'));
  assert.equal(html.includes(`/booking/${bookingId}`), false);
});

test('booking confirmation for an account holder links to the booking detail page', async () => {
  const calls = mockFetch(ok);
  await emailService.sendBookingConfirmation(
    { ...baseBooking, user: { name: 'Lan', email: 'lan@example.com' } },
    'lan@example.com'
  );
  assert.ok(calls[0].body.htmlContent.includes(`https://client.example/booking/${bookingId}`));
});

test('cancellation email is sent through Brevo', async () => {
  const calls = mockFetch(ok);
  const result = await emailService.sendCancellationEmail(
    { ...baseBooking, user: null, guestInfo: { name: 'Khach' } },
    'guest@example.com',
    'Khach doi lich'
  );
  assert.equal(result.success, true);
  assert.ok(calls[0].body.htmlContent.includes('Khach doi lich'));
});

test('a provider failure is reported to the caller instead of being swallowed', async () => {
  mockFetch({ ok: false, status: 401, json: async () => ({ code: 'unauthorized', message: 'Key not found' }) });
  await assert.rejects(
    () => emailService.sendTrackingCode('guest@example.com', 'ABCD1234', 1),
    /Failed to send email/
  );
});
