import mongoose from 'mongoose';
import ProviderPaymentEvent from '../models/ProviderPaymentEvent.js';
import { recoverReceivedPayment, RecoveryError } from '../services/vnpayCallbackService.js';

// D3b.4: giao dịch VNPay đã báo thành công nhưng chưa chốt vào đơn. Đơn loại này không bị gắn needsReview
// nên không có trong danh sách đối soát.
export const listStuckPayments = async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
    const filter = { status: 'received' };
    const [total, events] = await Promise.all([
      ProviderPaymentEvent.countDocuments(filter),
      ProviderPaymentEvent.find(filter).sort({ createdAt: 1, _id: 1 }).skip((page - 1) * limit).limit(limit)
        .select('booking orderId amount purpose transactionNo bankCode responseCode providerPaidAt updatedAt recoveryAttempts')
        .populate('booking', 'status paymentStatus pickupDate returnDate')
        .lean()
    ]);
    const items = events.map(({ _id, ...event }) => ({
      eventId: _id,
      ...event,
      recoverable: event.responseCode === '00' && Boolean(event.transactionNo)
    }));
    return res.json({ success: true, items, total, currentPage: page, totalPages: Math.ceil(total / limit), limit });
  } catch (error) {
    console.error('Error listing stuck payments:', error);
    return res.status(500).json({ success: false, message: 'Lỗi khi tải giao dịch chưa chốt' });
  }
};

export const recoverPayment = async (req, res) => {
  try {
    const { id, eventId } = req.params;
    if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(eventId)) {
      throw new RecoveryError(400, 'invalid_id', 'Mã đơn hoặc mã giao dịch không hợp lệ.');
    }
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    if (reason.length < 5 || reason.length > 500) {
      throw new RecoveryError(400, 'reason_required', 'Lý do phục hồi phải từ 5 đến 500 ký tự.');
    }
    const result = await recoverReceivedPayment({ bookingId: id, eventId, actorId: req.user._id, reason });
    return res.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof RecoveryError) {
      return res.status(error.status).json({ success: false, code: error.code, message: error.message });
    }
    console.error('Error recovering payment:', error);
    return res.status(500).json({ success: false, message: 'Lỗi khi phục hồi giao dịch' });
  }
};
