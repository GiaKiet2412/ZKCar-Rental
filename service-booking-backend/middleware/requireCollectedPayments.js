import mongoose from 'mongoose';
import Booking from '../models/Booking.js';
import { assertPaymentsCollected, CollectionGateError, GATED_STATUSES } from '../services/payment/handoverGate.js';

// Chặn bắt đầu chuyến / hoàn thành khi đơn có sổ thu chi đầy đủ mà còn khoản chưa thu.
// - always=false (route đổi trạng thái): chỉ kiểm tra khi trạng thái mới là ongoing hoặc completed.
// - always=true (route hoàn thành): luôn kiểm tra.
// Đơn không tồn tại hoặc mã sai được chuyển tiếp để controller trả lỗi như cũ.
export const requireCollectedPayments = ({ always = false } = {}) => async (req, res, next) => {
  try {
    if (!always && !GATED_STATUSES.includes(req.body?.status)) return next();
    if (!mongoose.isValidObjectId(req.params.id)) return next();
    const booking = await Booking.findById(req.params.id);
    if (!booking) return next();
    await assertPaymentsCollected(booking);
    return next();
  } catch (error) {
    if (error instanceof CollectionGateError) {
      return res.status(error.status).json({ success: false, code: error.code, message: error.message, outstanding: error.outstanding });
    }
    return next(error);
  }
};
