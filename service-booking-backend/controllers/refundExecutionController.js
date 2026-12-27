import { executeRefund, executeUnappliedRefund, previewUnappliedRefund, resolveRefund } from '../services/booking/refundExecution.js';
import { RefundError } from '../services/booking/refundErrors.js';

// Route đã giới hạn cho admin.
const bookingView = (booking) => ({
  _id: booking._id,
  status: booking.status,
  paymentStatus: booking.paymentStatus,
  cancellation: booking.cancellation
});

const sendError = (res, error, fallback) => {
  if (error instanceof RefundError) {
    return res.status(error.status).json({ success: false, code: error.code, message: error.message });
  }
  console.error(fallback, error);
  return res.status(500).json({ success: false, message: fallback });
};

export const executeBookingRefund = async (req, res) => {
  try {
    const { cause, reason, expectedRefundAmount, idempotencyKey } = req.body || {};
    const result = await executeRefund({
      bookingId: req.params.id, actorId: req.user._id, cause, reason, expectedRefundAmount, idempotencyKey
    });
    return res.status(result.alreadyExecuted ? 200 : 201).json({
      success: true,
      alreadyExecuted: result.alreadyExecuted,
      booking: bookingView(result.booking),
      refunds: result.refunds
    });
  } catch (error) {
    return sendError(res, error, 'Lỗi khi hoàn tiền');
  }
};

export const getUnappliedRefund = async (req, res) => {
  try {
    return res.json({ success: true, preview: await previewUnappliedRefund(req.params.id) });
  } catch (error) {
    return sendError(res, error, 'Lỗi khi tính khoản tiền cần hoàn');
  }
};

export const executeUnappliedBookingRefund = async (req, res) => {
  try {
    const { reason, expectedRefundAmount, idempotencyKey } = req.body || {};
    const result = await executeUnappliedRefund({
      bookingId: req.params.id, actorId: req.user._id, reason, expectedRefundAmount, idempotencyKey
    });
    return res.status(result.alreadyExecuted ? 200 : 201).json({
      success: true,
      alreadyExecuted: result.alreadyExecuted,
      booking: bookingView(result.booking),
      refunds: result.refunds
    });
  } catch (error) {
    return sendError(res, error, 'Lỗi khi hoàn tiền');
  }
};

export const resolveBookingRefund = async (req, res) => {
  try {
    const { status, note } = req.body || {};
    const result = await resolveRefund({
      bookingId: req.params.id, recordId: req.params.recordId, actorId: req.user._id, status, note
    });
    return res.json({
      success: true,
      alreadyResolved: result.alreadyResolved,
      booking: bookingView(result.booking),
      refund: result.refund
    });
  } catch (error) {
    return sendError(res, error, 'Lỗi khi xác nhận hoàn tiền');
  }
};
