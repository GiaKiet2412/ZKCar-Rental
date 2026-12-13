// Transactional email through the Brevo HTTP API (no SMTP, no extra dependency).
// Required environment variables: BREVO_API_KEY and EMAIL_FROM (an address verified as a sender in Brevo).

export const BREVO_ENDPOINT = 'https://api.brevo.com/v3/smtp/email';
export const DEFAULT_FROM_NAME = 'KIETCAR - Thuê Xe Tự Lái';

export class MailerError extends Error {
  constructor(message, { status, details } = {}) {
    super(message);
    this.name = 'MailerError';
    this.status = status;
    this.details = details;
  }
}

export const isMailerConfigured = (env = process.env) => Boolean(env.BREVO_API_KEY && env.EMAIL_FROM);

export const buildBrevoPayload = ({ to, subject, html, text, fromEmail, fromName }) => ({
  sender: { email: fromEmail, name: fromName },
  to: [{ email: to }],
  subject,
  htmlContent: html,
  ...(text ? { textContent: text } : {}),
});

export const sendMail = async (
  { to, subject, html, text, fromName = DEFAULT_FROM_NAME },
  { fetchImpl = globalThis.fetch, apiKey = process.env.BREVO_API_KEY, fromEmail = process.env.EMAIL_FROM } = {}
) => {
  if (!apiKey || !fromEmail) {
    throw new MailerError('Email service not configured');
  }
  if (typeof to !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to.trim())) {
    throw new MailerError('Invalid recipient email');
  }
  if (!subject || !html) {
    throw new MailerError('Email subject and content are required');
  }

  const response = await fetchImpl(BREVO_ENDPOINT, {
    method: 'POST',
    headers: { 'api-key': apiKey, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(buildBrevoPayload({ to: to.trim(), subject, html, text, fromEmail, fromName })),
    signal: AbortSignal.timeout(15000),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new MailerError(`Brevo responded with status ${response.status}`, { status: response.status, details: data });
  }
  return { messageId: data.messageId };
};
