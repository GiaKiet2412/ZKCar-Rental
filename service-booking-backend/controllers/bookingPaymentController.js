import mongoose from 'mongoose';
import Booking from '../models/Booking.js';
import BookingPaymentRecord from '../models/BookingPaymentRecord.js';
import { getBookingFinancialSummary, getBalanceBlockReason, planBalancePayment } from '../services/payment/bookingLedger.js';
import { findUnappliedEventIds } from '../services/booking/unappliedMoney.js';
import { collectBalanceAtPickup, CollectionError } from '../services/payment/pickupCollection.js';

const moneyView = (booking) => ({
  status: booking.status,
  paymentStatus: booking.paymentStatus,
  paymentType: booking.paymentType,
  paidAmount: booking.paidAmount,
  remainingAmount: booking.remainingAmount
});

// Admin: sổ thu chi và số liệu từng khoản (tiền thuê, tiền thế chấp) của một đơn.
export const getBookingPaymentSummary = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Mã đơn không hợp lệ' });
    const booking = await Booking.findById(req.params.id);
    if (!booking) return res.status(404).json({ success: false, message: 'Không tìm thấy đơn đặt xe' });

    const summary = await getBookingFinancialSummary(booking);
    const records = await BookingPaymentRecord.find({ booking: booking._id })
      .sort({ createdAt: 1 })
      .populate('recordedBy', 'name')
      .populate('parentRecord', 'amount method occurredAt status')
      .populate('resolvedBy', 'name')
      .select('component type amount method status occurredAt reason recordedBy parentRecord resolvedBy resolvedAt resolutionNote createdAt')
      .lean();
    return res.json({ success: true, ...summary, records });
  } catch (error) {
    console.error('Error getting booking payment summary:', error);
    return res.status(500).json({ success: false, message: 'Lỗi khi lấy sổ thu chi của đơn' });
  }
};

// Khách: số tiền còn phải trả (tiền thuê còn thiếu + thế chấp) và có thể trả ngay qua cổng thanh toán hay không.
// Chỉ trả về khi chủ đơn / khách có mã truy cập (route có requireBookingAccess).
export const getBalanceDue = async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id);
    if (!booking) return res.status(404).json({ success: false, message: 'Không tìm thấy đơn đặt xe' });

    const blocked = getBalanceBlockReason(booking);
    if (blocked) return res.json({ success: true, payable: false, reason: blocked });

    const records = await BookingPaymentRecord.find({ booking: booking._id }).lean();
    const plan = planBalancePayment(booking, records, await findUnappliedEventIds(booking._id));
    if (!plan.ok) return res.json({ success: true, payable: false, reason: plan.code });
    return res.json({ success: true, payable: true, amount: plan.amount, allocation: plan.allocation });
  } catch (error) {
    console.error('Error getting balance due:', error);
    return res.status(500).json({ success: false, message: 'Lỗi khi lấy số tiền còn phải trả' });
  }
};

// Admin: ghi nhận khách trả nốt phần còn thiếu (tiền thuê + thế chấp) khi nhận xe.
export const collectBookingPayment = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Mã đơn không hợp lệ' });
    const { method, idempotencyKey, expectedAmount, note } = req.body || {};
    const result = await collectBalanceAtPickup({
      bookingId: req.params.id, actorId: req.user._id, method, idempotencyKey, expectedAmount, note
    });
    return res.status(result.alreadyRecorded ? 200 : 201).json({
      success: true,
      alreadyRecorded: result.alreadyRecorded,
      booking: moneyView(result.booking),
      summary: result.summary
    });
  } catch (error) {
    if (error instanceof CollectionError) {
      return res.status(error.status).json({ success: false, code: error.code, message: error.message });
    }
    console.error('Error collecting booking payment:', error);
    return res.status(500).json({ success: false, message: 'Lỗi khi ghi nhận thu tiền' });
  }
};


// Admin: danh sách lệnh hoàn trên toàn hệ thống, hỗ trợ lọc trạng thái và phân trang.
export const getAdminRefunds = async (req, res) => {
  try {
    const allowedStatuses = ['pending', 'completed', 'failed', 'cancelled'];
    const status = req.query.status;
    const filter = { type: 'refund' };
    if (status && status !== 'all') {
      if (!allowedStatuses.includes(status)) {
        return res.status(400).json({ success: false, message: 'Trạng thái hoàn tiền không hợp lệ' });
      }
      filter.status = status;
    }
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
    const [refunds, total] = await Promise.all([
      BookingPaymentRecord.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate({
          path: 'booking',
          select: 'status paymentStatus customerInfo guestInfo user pickupDate returnDate vehicle cancellation needsReview reviewReason',
          populate: [
            { path: 'vehicle', select: 'name' },
            { path: 'user', select: 'name email phone' }
          ]
        })
        .populate('parentRecord', 'amount method occurredAt')
        .populate('recordedBy', 'name')
        .populate('resolvedBy', 'name')
        .lean(),
      BookingPaymentRecord.countDocuments(filter)
    ]);
    return res.json({
      success: true, refunds, total, currentPage: page,
      totalPages: Math.ceil(total / limit), limit
    });
  } catch (error) {
    console.error('Error listing admin refunds:', error);
    return res.status(500).json({ success: false, message: 'Lỗi khi tải danh sách hoàn tiền' });
  }
};
