import express from 'express';
import { sendTrackingCode, verifyTrackingCode, getGuestBookingDetail,} from '../controllers/guestBookingController.js';
import rateLimit from 'express-rate-limit';
import { customerBookingView } from '../middleware/customerBookingView.js';

const router = express.Router();

const otpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 phút
  max: 5, // Tối đa 5 request
  message: { 
    message: 'Quá nhiều yêu cầu từ IP này. Vui lòng thử lại sau 15 phút.' 
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Giới hạn số lần thử mã xác thực theo IP (ngoài giới hạn số lần nhập sai trên mỗi mã)
const verifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: {
    message: 'Quá nhiều lần thử mã xác thực từ IP này. Vui lòng thử lại sau 15 phút.'
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Giới hạn tra cứu chi tiết đơn để hạn chế dò tìm
const detailLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  message: {
    message: 'Quá nhiều lần tra cứu từ IP này. Vui lòng thử lại sau 15 phút.'
  },
  standardHeaders: true,
  legacyHeaders: false,
});

router.post('/request-tracking', otpLimiter, sendTrackingCode);
router.post('/verify-tracking', verifyLimiter, customerBookingView(), verifyTrackingCode);
router.get('/:bookingId', detailLimiter, customerBookingView(), getGuestBookingDetail);

export default router;
