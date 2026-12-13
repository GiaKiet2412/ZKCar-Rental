import express from 'express';
import {
  createPaymentUrl,
  vnpayIPN,
  vnpayReturn,
  getPaymentInfo,
  refundPayment
} from '../controllers/paymentController.js';
import { completeMockPayment } from '../controllers/mockPaymentController.js';
import { protect, checkRole, optionalAuth } from '../middleware/authMiddleware.js';
import { requireBookingAccess } from '../middleware/bookingAccess.js';

const router = express.Router();

// Tạo URL thanh toán (user hoặc guest) - chỉ chủ đơn, guest có mã truy cập, hoặc admin
router.post(
  '/create-payment-url',
  optionalAuth,
  requireBookingAccess((req) => req.body?.bookingId),
  createPaymentUrl
);

// Cổng thanh toán giả lập (chỉ hoạt động khi PAYMENT_PROVIDER=mock). Mã đơn có dạng <bookingId>_<timestamp>.
router.post(
  '/mock/complete',
  optionalAuth,
  requireBookingAccess((req) => String(req.body?.orderId || '').split('_')[0]),
  completeMockPayment
);

// VNPay callbacks (server-to-server / redirect từ VNPay, không dùng mã truy cập)
router.get('/vnpay-ipn', vnpayIPN); // Webhook từ VNPay
router.get('/vnpay-return', vnpayReturn); // Return URL sau khi thanh toán

// Lấy thông tin thanh toán
router.get(
  '/:bookingId',
  optionalAuth,
  requireBookingAccess((req) => req.params.bookingId),
  getPaymentInfo
);

// Hoàn tiền (admin only)
router.post('/:bookingId/refund', protect, checkRole('admin'), refundPayment);

export default router;
