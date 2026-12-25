import Booking from '../models/Booking.js';
import BookingPaymentRecord from '../models/BookingPaymentRecord.js';
import ProviderPaymentEvent from '../models/ProviderPaymentEvent.js';
import { buildRefundPreview } from '../services/booking/refundPolicy.js';
import { getActiveRefundPolicy } from '../services/booking/refundPolicyStore.js';

const ERRORS = {
  invalid_cause: [400, 'Lý do hủy không hợp lệ.'],
  needs_review: [409, 'Đơn này đang chờ nhân viên xử lý.'],
  booking_already_cancelled: [409, 'Đơn này đã được hủy trước đó.'],
  booking_not_cancellable: [409, 'Không thể hủy đơn đang diễn ra hoặc đã hoàn thành.'],
  payment_processing: [409, 'Đơn này có khoản thanh toán đang được xử lý, chưa thể hủy.'],
  not_paid: [409, 'Đơn này chưa thanh toán nên không có khoản hoàn.'],
  legacy_booking: [409, 'Đơn này được tạo trước khi có sổ thu chi, cần nhân viên tính tay.'],
  pickup_time_passed: [409, 'Đã quá giờ nhận xe. Vui lòng liên hệ hỗ trợ.'],
  policy_not_configured: [409, 'Chưa cấu hình chính sách hoàn tiền. Vui lòng liên hệ hỗ trợ.'],
  policy_invalid: [409, 'Chính sách hoàn tiền đang cấu hình không hợp lệ, cần nhân viên kiểm tra.'],
  ledger_inconsistent: [409, 'Số liệu thu chi của đơn không khớp, cần nhân viên kiểm tra.'],
  nothing_to_refund: [409, 'Đơn này không còn khoản tiền thuê nào để hoàn.']
};

const reject = (res, code) => {
  const [status, message] = ERRORS[code];
  return res.status(status).json({ success: false, code, message });
};

// Xem trước số tiền hoàn nếu hủy ngay lúc này. Chỉ đọc. Route đã kiểm tra quyền xem đơn (requireBookingAccess).
export const getRefundPreview = async (req, res) => {
  try {
    const cause = req.query.cause ?? 'customer';
    // Chỉ nhân viên được khẳng định lỗi thuộc về bên cho thuê (hoàn 100%).
    if (cause !== 'customer' && req.user?.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Không có quyền chọn lý do hủy này.' });
    }

    const booking = await Booking.findById(req.params.id).lean();
    if (!booking) return res.status(404).json({ success: false, message: 'Không tìm thấy đơn đặt xe' });

    // Lỗi bên cho thuê/hệ thống không phụ thuộc chính sách cấu hình.
    const policy = cause === 'customer' ? await getActiveRefundPolicy() : undefined;
    if (policy === null) return reject(res, 'policy_invalid');

    const [records, received] = await Promise.all([
      BookingPaymentRecord.find({ booking: booking._id }).lean(),
      ProviderPaymentEvent.exists({ booking: booking._id, status: 'received' })
    ]);
    const result = buildRefundPreview({
      booking, records, cause, tiers: policy?.tiers, hasReceivedPayment: Boolean(received)
    });
    if (!result.ok) return reject(res, result.code);
    return res.json({ success: true, preview: { ...result.preview, policySource: policy?.source ?? null } });
  } catch (error) {
    console.error('Error getting refund preview:', error);
    return res.status(500).json({ success: false, message: 'Lỗi khi tính số tiền hoàn' });
  }
};
