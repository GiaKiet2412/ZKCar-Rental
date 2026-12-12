// Simulated payment gateway for environments where the real VNPay sandbox is unavailable.
// Enabled only with PAYMENT_PROVIDER=mock. It re-uses the same callback processing as VNPay
// (ledger, idempotency, coupon redemption), so bookings move through the same states.

export const isMockPaymentEnabled = (env = process.env) =>
  String(env.PAYMENT_PROVIDER || '').trim().toLowerCase() === 'mock';

// VNPay-like response codes: 00 = success, 24 = customer cancelled, 51 = failed.
export const MOCK_RESULTS = Object.freeze({ success: '00', cancel: '24', failed: '51' });

export const buildMockPaymentUrl = ({ clientUrl, bookingId, orderId, amount }) => {
  const base = String(clientUrl || '').replace(/\/+$/, '');
  const params = new URLSearchParams({
    bookingId: String(bookingId),
    orderId: String(orderId),
    amount: String(amount),
  });
  return `${base}/payment/mock?${params.toString()}`;
};

const toPayDate = (date) => date.toISOString().replace(/[-:T]/g, '').slice(0, 14);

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
    payDate: toPayDate(now),
  };
};

// Client-side path the browser is sent to after the simulated payment.
export const buildMockRedirect = ({ outcome, bookingId, amount, result }) => {
  const id = encodeURIComponent(String(bookingId));
  if (outcome === 'failed') {
    const message = result === 'cancel'
      ? 'Bạn đã hủy thanh toán (cổng giả lập)'
      : 'Thanh toán thất bại (cổng giả lập)';
    return `/payment/failed?message=${encodeURIComponent(message)}&bookingId=${id}`;
  }
  if (outcome === 'reconciliation_required') {
    return `/payment/success?bookingId=${id}&reconciliation=required`;
  }
  return `/payment/success?bookingId=${id}&amount=${encodeURIComponent(String(amount))}`;
};
