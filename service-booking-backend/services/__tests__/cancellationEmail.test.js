import test from 'node:test';
import assert from 'node:assert/strict';

process.env.BREVO_API_KEY = 'test-key';
process.env.EMAIL_FROM = 'noreply@example.com';

const { default: emailService } = await import('../emailService.js');

test('cancellation email escapes the reason and promises no refund', async (t) => {
  let html = '';
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    html = JSON.parse(options.body).htmlContent;
    return { ok: true, status: 201, json: async () => ({ messageId: '<id@brevo>' }) };
  });
  await emailService.sendCancellationEmail(
    { _id: '0123456789abcdef01234567' }, 'guest@example.com', `<a href="https://evil.example">x</a> & 'y'`
  );
  assert.equal(html.includes('<a href="https://evil.example"'), false);
  assert.ok(html.includes('&lt;a href=&quot;https://evil.example&quot;&gt;x&lt;/a&gt; &amp; &#39;y&#39;'));
  assert.equal(/hoàn tiền|3-5/.test(html), false);
});
