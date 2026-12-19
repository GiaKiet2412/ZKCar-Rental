import mongoose from 'mongoose';
import Booking from '../models/Booking.js';
import BookingPaymentRecord from '../models/BookingPaymentRecord.js';
import { getBookingFinancialSummary } from '../services/payment/bookingLedger.js';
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
      .select('component type amount method status occurredAt reason recordedBy parentRecord')
      .lean();
    return res.json({ success: true, ...summary, records });
  } catch (error) {
    console.error('Error getting booking payment summary:', error);
    return res.status(500).json({ success: false, message: 'Lỗi khi lấy sổ thu chi của đơn' });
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
