import Booking from '../models/Booking.js';
import ProviderPaymentEvent from '../models/ProviderPaymentEvent.js';
import { processVnpayCallback } from '../services/vnpayCallbackService.js';
import {
  buildMockCallback,
  buildMockRedirect,
  checkMockOtp,
  evaluateMockCard,
  isMockOrderExpired,
  isMockPaymentEnabled,
} from '../services/mockPayment.js';

const STEPS = ['card', 'pay', 'cancel'];

// POST /api/payment/mock/complete
// Simulated bank gateway, only available when PAYMENT_PROVIDER=mock. Body: { orderId, step, card?, otp? }
//   step "card":   validates the card form (no state change)
// "card" and "pay" are refused once the order has expired; nothing is changed in that case.
//   step "pay":    validates the card and the OTP, then records a successful payment
//   step "cancel": records a cancelled payment
// The route is protected by requireBookingAccess (booking owner, guest access token or admin). The amount
// comes from the stored payment event. Card data is only compared with the documented test cards; it is
// never stored or logged.
export const completeMockPayment = async (req, res) => {
  try {
    if (!isMockPaymentEnabled()) {
      return res.status(404).json({ success: false, message: 'Cổng thanh toán giả lập chưa được bật' });
    }

    const { orderId, step, card, otp } = req.body || {};
    if (typeof orderId !== 'string' || !STEPS.includes(step)) {
      return res.status(400).json({ success: false, message: 'Yêu cầu thanh toán giả lập không hợp lệ' });
    }

    if (step === 'card' || step === 'pay') {
      const cardCheck = evaluateMockCard(card);
      if (!cardCheck.ok) {
        return res.status(400).json({ success: false, code: cardCheck.code, message: cardCheck.message });
      }
      if (step === 'pay') {
        const otpCheck = checkMockOtp(otp);
        if (!otpCheck.ok) {
          return res.status(400).json({ success: false, code: otpCheck.code, message: otpCheck.message });
        }
      }
    }

    const event = await ProviderPaymentEvent.findOne({ provider: 'vnpay', orderId });
    if (!event) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy giao dịch thanh toán' });
    }

    if (step !== 'cancel') {
      const booking = await Booking.findById(event.booking).select('returnDate').lean();
      if (isMockOrderExpired({ event, returnDate: booking?.returnDate })) {
        return res.status(410).json({
          success: false,
          code: 'payment_expired',
          message: 'Liên kết thanh toán đã hết hạn. Vui lòng quay lại đơn đặt xe và tạo thanh toán mới.',
        });
      }
      if (step === 'card') return res.json({ success: true, cardOk: true });
    }

    const result = step === 'pay' ? 'success' : 'cancel';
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
        purpose: event.purpose,
      }),
    });
  } catch (error) {
    console.error('completeMockPayment error:', error);
    return res.status(500).json({ success: false, message: 'Lỗi khi xử lý thanh toán giả lập' });
  }
};
