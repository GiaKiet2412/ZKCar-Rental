import ProviderPaymentEvent from '../models/ProviderPaymentEvent.js';
import { processVnpayCallback } from '../services/vnpayCallbackService.js';
import {
  MOCK_RESULTS,
  buildMockCallback,
  buildMockRedirect,
  isMockPaymentEnabled,
} from '../services/mockPayment.js';

// POST /api/payment/mock/complete
// Simulates the gateway telling us how a payment ended. Only available when PAYMENT_PROVIDER=mock.
// The route is protected by requireBookingAccess (booking owner, guest access token or admin), and
// the amount comes from the stored payment event, never from the request.
export const completeMockPayment = async (req, res) => {
  try {
    if (!isMockPaymentEnabled()) {
      return res.status(404).json({ success: false, message: 'Cổng thanh toán giả lập chưa được bật' });
    }

    const { orderId, result } = req.body || {};
    if (typeof orderId !== 'string' || !Object.prototype.hasOwnProperty.call(MOCK_RESULTS, result)) {
      return res.status(400).json({ success: false, message: 'Yêu cầu thanh toán giả lập không hợp lệ' });
    }

    const event = await ProviderPaymentEvent.findOne({ provider: 'vnpay', orderId });
    if (!event) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy giao dịch thanh toán' });
    }

    const callback = buildMockCallback({ event, result });
    const processed = await processVnpayCallback(callback);

    return res.json({
      success: true,
      outcome: processed.outcome,
      redirectUrl: buildMockRedirect({
        outcome: processed.outcome,
        bookingId: callback.bookingId,
        amount: callback.amount,
        result,
      }),
    });
  } catch (error) {
    console.error('completeMockPayment error:', error);
    return res.status(500).json({ success: false, message: 'Lỗi khi xử lý thanh toán giả lập' });
  }
};
