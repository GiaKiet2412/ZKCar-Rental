import mongoose from 'mongoose';
import Booking from '../models/Booking.js';
import User from '../models/User.js';
import { releaseCouponForBooking } from '../services/couponReservationService.js';
import { BookingUnderReviewError, sendUnderReview } from '../middleware/blockWhenUnderReview.js';
import {
  CancellationRuleError, getStatusChangeBlockReason, getReceivedPaymentBlockReason
} from '../services/booking/cancellationRules.js';
import {
  CONFIRMATION_FIELDS, LifecycleError, isAllowedTransition, isAllowedCorrection
} from '../services/booking/lifecycle.js';
import { assertPaymentsCollected, CollectionGateError } from '../services/payment/handoverGate.js';
import { findConflictingPaidBooking } from '../services/booking/vehicleAvailability.js';
import { buildLifecycleReport } from '../services/booking/lifecycleReport.js';

const TRANSACTION = { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' };

// Mọi kiểm tra đọc trong cùng transaction với lần ghi: nếu callback, thu tiền hay một Admin khác ghi cùng lúc,
// một bên bị write conflict, chạy lại và thấy dữ liệu mới.
const inTransaction = async (work) => {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(() => work(session), TRANSACTION);
  } finally {
    await session.endSession();
  }
};

const loadForChange = async (id, session) => {
  const booking = await Booking.findById(id).session(session);
  if (!booking) throw new LifecycleError(404, 'not_found', 'Không tìm thấy booking');
  if (booking.needsReview) throw new BookingUnderReviewError();
  return booking;
};

// Giao xe / đang thuê: đơn phải đã thanh toán và thu đủ (đơn trước khi có sổ chỉ kiểm tra được paymentStatus).
const assertFullyPaid = async (booking, session) => {
  if (booking.paymentStatus !== 'paid') {
    throw new LifecycleError(409, 'payment_required', 'Đơn chưa thanh toán tiền thuê nên không thể bàn giao hoặc nhận lại xe.');
  }
  await assertPaymentsCollected(booking, { session });
};

const sendError = (res, error, fallback) => {
  if (error instanceof BookingUnderReviewError) return sendUnderReview(res);
  if (error instanceof CollectionGateError) {
    return res.status(error.status).json({ success: false, code: error.code, message: error.message, outstanding: error.outstanding });
  }
  if (error instanceof LifecycleError || error instanceof CancellationRuleError) {
    return res.status(error.status).json({ success: false, code: error.code, message: error.message });
  }
  console.error(fallback, error);
  return res.status(500).json({ success: false, message: fallback });
};

const respond = async (res, id, message) => {
  const booking = await Booking.findById(id).populate('vehicle').populate('user');
  return res.json({ success: true, message, booking });
};

const changeStatus = ({ id, status, actorId, body }) => inTransaction(async (session) => {
  const booking = await loadForChange(id, session);
  const from = booking.status;

  if (status === 'cancelled' || from === 'cancelled') {
    const cancelling = from !== 'cancelled';
    const blocked = getStatusChangeBlockReason(booking, status)
      || (cancelling ? await getReceivedPaymentBlockReason(booking._id, session) : null);
    if (blocked) throw new CancellationRuleError(blocked);
  } else {
    if (!isAllowedTransition(from, status)) {
      throw new LifecycleError(409, 'invalid_transition', `Không thể chuyển đơn từ "${from}" sang "${status}".`);
    }
    const confirmation = CONFIRMATION_FIELDS[status];
    if (confirmation) {
      if (body?.[confirmation] !== true) {
        throw new LifecycleError(400, 'confirmation_required',
          'Cần Admin xác nhận bàn giao hoặc nhận lại xe. Nếu đang mở trang cũ, hãy tải lại trang.');
      }
      await assertFullyPaid(booking, session);
      if (status === 'ongoing') {
        booking.handedOverAt = new Date();
        booking.handedOverBy = actorId;
      } else {
        booking.returnedAt = new Date();
        booking.returnedBy = actorId;
      }
    }
  }

  booking.status = status;
  await booking.save({ session });
  if (status === 'cancelled') await releaseCouponForBooking({ bookingId: booking._id, session });
  // Chỉ tới đây khi đơn thực sự vừa chuyển sang completed, nên không cộng lặp.
  if (status === 'completed' && booking.user) {
    await User.updateOne({ _id: booking.user }, { $inc: { completedBookings: 1 } }, { session });
  }
});

export const updateBookingStatus = async (req, res) => {
  try {
    const { status } = req.body;
    if (!['pending', 'confirmed', 'ongoing', 'completed', 'cancelled'].includes(status)) {
      return res.status(400).json({ message: 'Trạng thái không hợp lệ' });
    }
    await changeStatus({ id: req.params.id, status, actorId: req.user?._id, body: req.body });
    return await respond(res, req.params.id, 'Cập nhật trạng thái thành công');
  } catch (error) {
    return sendError(res, error, 'Lỗi khi cập nhật trạng thái');
  }
};

// Admin xác nhận đã nhận lại xe.
export const completeBooking = async (req, res) => {
  try {
    await changeStatus({ id: req.params.id, status: 'completed', actorId: req.user?._id, body: req.body });
    return await respond(res, req.params.id, 'Hoàn thành chuyến đi');
  } catch (error) {
    return sendError(res, error, 'Lỗi khi hoàn thành booking');
  }
};

// Sửa trạng thái bị ghi nhầm, từng đơn một. Không đụng tới tiền, coupon hay sổ thu chi.
export const correctBookingStatus = async (req, res) => {
  try {
    const { status } = req.body || {};
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    if (reason.length < 5 || reason.length > 500) {
      throw new LifecycleError(400, 'reason_required', 'Cần nhập lý do sửa trạng thái (5 đến 500 ký tự).');
    }

    await inTransaction(async (session) => {
      const booking = await loadForChange(req.params.id, session);
      const from = booking.status;
      if (!isAllowedCorrection(from, status)) {
        throw new LifecycleError(409, 'invalid_correction', `Không thể sửa đơn từ "${from}" về "${status}".`);
      }
      if (status === 'ongoing') await assertFullyPaid(booking, session);
      // Đơn completed không giữ lịch; mở lại khi chuyến chưa kết thúc thì phải chắc không trùng đơn khác.
      if (from === 'completed' && booking.paymentStatus === 'paid' && booking.returnDate > new Date()) {
        const conflict = await findConflictingPaidBooking({
          vehicleId: booking.vehicle, pickupDate: booking.pickupDate, returnDate: booking.returnDate,
          excludeBookingId: booking._id, session
        });
        if (conflict) throw new LifecycleError(409, 'vehicle_conflict', 'Xe đã có đơn khác trong khung giờ này.');
      }

      booking.statusCorrections.push({
        from, to: status, reason, by: req.user._id, at: new Date(),
        previous: {
          handedOverAt: booking.handedOverAt, handedOverBy: booking.handedOverBy,
          returnedAt: booking.returnedAt, returnedBy: booking.returnedBy
        }
      });
      booking.returnedAt = undefined;
      booking.returnedBy = undefined;
      if (status === 'confirmed') {
        booking.handedOverAt = undefined;
        booking.handedOverBy = undefined;
      }
      booking.status = status;
      await booking.save({ session });

      if (from === 'completed' && booking.user) {
        // Tính lại từ dữ liệu thật của riêng khách này, không trừ mù.
        const completed = await Booking.countDocuments({ user: booking.user, status: 'completed' }).session(session);
        await User.updateOne({ _id: booking.user }, { $set: { completedBookings: completed } }, { session });
      }
    });
    return await respond(res, req.params.id, 'Đã sửa trạng thái');
  } catch (error) {
    return sendError(res, error, 'Lỗi khi sửa trạng thái');
  }
};

export const getLifecycleReport = async (req, res) => {
  try {
    return res.json({ success: true, report: await buildLifecycleReport() });
  } catch (error) {
    return sendError(res, error, 'Lỗi khi lập báo cáo trạng thái đơn');
  }
};
