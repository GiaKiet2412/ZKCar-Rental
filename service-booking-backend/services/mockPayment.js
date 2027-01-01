import { formatVnpayDate, PAYMENT_LINK_TTL_MS } from './payment/vnpayTime.js';

// Simulated payment gateway for environments where the real VNPay sandbox is unavailable.
// Enabled only with PAYMENT_PROVIDER=mock. It re-uses the same callback processing as VNPay
// (ledger, idempotency, coupon redemption), so bookings move through the same states.
//
// The gateway behaves like a bank sandbox: the customer picks a bank, enters one of the documented
// TEST card numbers, then confirms with a fixed test OTP. Real card numbers are never accepted.

export const isMockPaymentEnabled = (env = process.env) =>
  String(env.PAYMENT_PROVIDER || '').trim().toLowerCase() === 'mock';

// VNPay-like response codes: 00 = success, 24 = customer cancelled, 51 = failed.
export const MOCK_RESULTS = Object.freeze({ success: '00', cancel: '24', failed: '51' });

export const MOCK_OTP = '123456';

export const MOCK_BANKS = Object.freeze([
  { code: 'NCB', name: 'Ngân hàng Quốc Dân (NCB)' },
  { code: 'VCB', name: 'Vietcombank' },
  { code: 'TCB', name: 'Techcombank' },
  { code: 'MB', name: 'MB Bank' },
  { code: 'BIDV', name: 'BIDV' },
  { code: 'ACB', name: 'ACB' },
]);

// Documented test cards (fictional numbers): the number decides the outcome.
export const MOCK_TEST_CARDS = Object.freeze([
  { number: '9704000000000018', scenario: 'success', label: 'Thẻ hợp lệ - thanh toán thành công' },
  { number: '9704000000000026', scenario: 'insufficient_funds', label: 'Thẻ không đủ số dư' },
  { number: '9704000000000034', scenario: 'card_locked', label: 'Thẻ bị khóa' },
  { number: '9704000000000042', scenario: 'card_expired', label: 'Thẻ hết hạn' },
]);

export const MOCK_CARD_HOLDER = 'NGUYEN VAN A';
export const MOCK_ISSUE_DATE = '07/15';

const SCENARIO_MESSAGES = Object.freeze({
  insufficient_funds: 'Tài khoản không đủ số dư để thực hiện giao dịch.',
  card_locked: 'Thẻ đang bị khóa. Vui lòng liên hệ ngân hàng.',
  card_expired: 'Thẻ đã hết hạn sử dụng.',
});

const bad = (code, message) => ({ ok: false, code, message });

const normalizeCardNumber = (value) => (typeof value === 'string' ? value.replace(/[\s-]+/g, '') : '');

// Validates the card form. Returns { ok: true } or { ok: false, code, message }.
export const evaluateMockCard = (card) => {
  const { bankCode, number, holderName, issueDate } = card || {};

  if (typeof bankCode !== 'string' || !MOCK_BANKS.some((bank) => bank.code === bankCode)) {
    return bad('invalid_bank', 'Vui lòng chọn ngân hàng.');
  }

  const cardNumber = normalizeCardNumber(number);
  if (!/^\d{16}$/.test(cardNumber)) {
    return bad('invalid_number', 'Số thẻ phải gồm 16 chữ số.');
  }

  if (typeof holderName !== 'string' || !/^[A-Za-z ]{2,50}$/.test(holderName.trim())) {
    return bad('invalid_holder', 'Tên chủ thẻ viết hoa, không dấu (ví dụ NGUYEN VAN A).');
  }

  if (typeof issueDate !== 'string' || !/^(0[1-9]|1[0-2])\/\d{2}$/.test(issueDate.trim())) {
    return bad('invalid_issue_date', 'Ngày phát hành theo dạng MM/YY (ví dụ 07/15).');
  }

  const testCard = MOCK_TEST_CARDS.find((item) => item.number === cardNumber);
  if (!testCard) {
    return bad(
      'unsupported_card',
      'Đây là cổng thanh toán giả lập, chỉ chấp nhận số thẻ thử được liệt kê. Không nhập thẻ thật.'
    );
  }
  if (testCard.scenario !== 'success') {
    return bad(testCard.scenario, SCENARIO_MESSAGES[testCard.scenario]);
  }
  return { ok: true };
};

export const checkMockOtp = (otp) =>
  typeof otp === 'string' && otp.trim() === MOCK_OTP
    ? { ok: true }
    : bad('invalid_otp', 'Mã OTP không đúng. Vui lòng nhập lại.');

export const buildMockPaymentUrl = ({ clientUrl, bookingId, orderId, amount }) => {
  const base = String(clientUrl || '').replace(/\/+$/, '');
  const params = new URLSearchParams({
    bookingId: String(bookingId),
    orderId: String(orderId),
    amount: String(amount),
  });
  return `${base}/payment/mock?${params.toString()}`;
};

// D3b.6: a mock order expires 15 minutes after it was created and never later than the return time.
// Both values are stored server-side and do not change, so the expiry is fixed when the order is created.
// Orders already confirmed or settled are not affected. Real VNPay callbacks never use this check.
export const isMockOrderExpired = ({ event, returnDate, now = new Date() }) => {
  if (!['initiated', 'failed'].includes(event.status)) return false;
  const expiresAt = Math.min(
    new Date(event.createdAt ?? NaN).getTime() + PAYMENT_LINK_TTL_MS,
    returnDate?.getTime() ?? Infinity
  );
  // A missing creation time gives NaN, which counts as expired.
  return !(now.getTime() < expiresAt);
};

// Builds the callback the real gateway would send. The amount always comes from the stored
// payment event, never from the request.
export const buildMockCallback = ({ event, result, now = new Date() }) => {
  if (!event || !Object.prototype.hasOwnProperty.call(MOCK_RESULTS, result)) {
    throw new Error('Invalid mock payment request');
  }
  return {
    bookingId: String(event.booking),
    orderId: event.orderId,
    amount: event.amount,
    responseCode: MOCK_RESULTS[result],
    // Deterministic per order so that a repeated click is idempotent.
    transactionNo: result === 'success' ? `MOCK-${event.orderId}` : undefined,
    bankCode: 'MOCK',
    payDate: formatVnpayDate(now),
  };
};

// Client-side path the browser is sent to after the simulated payment.
export const buildMockRedirect = ({ outcome, bookingId, amount, result, purpose }) => {
  // Thanh toán phần còn lại: trang kết quả cần biết để không nói như thanh toán khi đặt xe.
  const purposeQuery = purpose === 'balance' ? '&purpose=balance' : '';
  const id = encodeURIComponent(String(bookingId));
  if (outcome === 'failed') {
    const message = result === 'cancel'
      ? 'Bạn đã hủy thanh toán (cổng giả lập)'
      : 'Thanh toán thất bại (cổng giả lập)';
    return `/payment/failed?message=${encodeURIComponent(message)}&bookingId=${id}`;
  }
  if (outcome === 'reconciliation_required') {
    return `/payment/success?bookingId=${id}&reconciliation=required${purposeQuery}`;
  }
  return `/payment/success?bookingId=${id}&amount=${encodeURIComponent(String(amount))}${purposeQuery}`;
};
