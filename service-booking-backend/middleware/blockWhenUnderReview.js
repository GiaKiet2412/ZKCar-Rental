import mongoose from 'mongoose';
import Booking from '../models/Booking.js';

export const UNDER_REVIEW_MESSAGE =
  'Đơn đang chờ xử lý đối soát (đã nhận thanh toán nhưng chưa thể xác nhận). Chưa thể xác nhận, bắt đầu chuyến, hoàn thành hoặc hủy đơn này.';

// Ném trong transaction/controller khi đơn đang needsReview; controller bắt lại và trả cùng một phản hồi 409.
export class BookingUnderReviewError extends Error {
  constructor() {
    super(UNDER_REVIEW_MESSAGE);
    this.code = 'needs_review';
  }
}

export const sendUnderReview = (res) =>
  res.status(409).json({ success: false, code: 'needs_review', message: UNDER_REVIEW_MESSAGE });

// Chặn mọi thao tác đổi trạng thái thông thường (xác nhận, bắt đầu chuyến, hoàn thành, hủy) với đơn needsReview.
// Đây là lớp chặn sớm; việc kiểm tra an toàn khi ghi dữ liệu nằm trong controller (trong transaction / điều kiện cập nhật).
// Việc xử lý tiền và giải quyết đối soát thuộc D2, không đi qua các route này.
// Đơn không tồn tại hoặc mã sai được chuyển tiếp để controller trả lỗi như cũ.
export const blockWhenUnderReview = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return next();
    const booking = await Booking.findById(req.params.id).select('needsReview').lean();
    if (booking?.needsReview) {
      return sendUnderReview(res);
    }
    return next();
  } catch (error) {
    return next(error);
  }
};
