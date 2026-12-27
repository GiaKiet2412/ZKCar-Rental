import Booking from '../models/Booking.js';
import BookingPaymentRecord from '../models/BookingPaymentRecord.js';
import ProviderPaymentEvent from '../models/ProviderPaymentEvent.js';
import { buildRefundPreview } from '../services/booking/refundPolicy.js';
import { getBookingRefundPolicy } from '../services/booking/refundPolicyStore.js';
import { REFUND_ERRORS } from '../services/booking/refundErrors.js';
import { findUnappliedEventIds, splitLedger } from '../services/booking/unappliedMoney.js';

const reject = (res, code) => {
  const [status, message] = REFUND_ERRORS[code];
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

    const cancelled = booking.status === 'cancelled';
    const policy = cancelled ? undefined : getBookingRefundPolicy(booking);
    if (policy === null) return reject(res, 'policy_invalid');

    const [records, received, unappliedIds] = await Promise.all([
      BookingPaymentRecord.find({ booking: booking._id }).lean(),
      ProviderPaymentEvent.exists({ booking: booking._id, status: 'received' }),
      findUnappliedEventIds(booking._id)
    ]);
    const result = buildRefundPreview({
      booking, records: splitLedger(records, unappliedIds).applied, cause, policy,
      hasReceivedPayment: Boolean(received), reviewExplained: unappliedIds.size > 0
    });
    if (!result.ok) return reject(res, result.code);
    return res.json({ success: true, preview: { ...result.preview, policySource: policy?.source ?? null } });
  } catch (error) {
    console.error('Error getting refund preview:', error);
    return res.status(500).json({ success: false, message: 'Lỗi khi tính số tiền hoàn' });
  }
};
