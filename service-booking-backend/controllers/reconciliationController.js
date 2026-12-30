import mongoose from 'mongoose';
import Booking from '../models/Booking.js';
import User from '../models/User.js';
import Vehicle from '../models/Vehicle.js';
import { loadReconciliations } from '../services/booking/reconciliationQueries.js';
import { ClosureError, closeReconciliation, snapshotToken, toHistoryEntry } from '../services/booking/reconciliationClosure.js';

// Admin: xem đơn đang needsReview và lý do chưa thể đóng đối soát (chỉ đọc), và đóng đối soát.
// Đọc trong một snapshot để đơn, giao dịch và sổ cùng thuộc một thời điểm.
const readSnapshot = async (task) => {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => { result = await task(session); }, {
      readConcern: { level: 'snapshot' }, readPreference: 'primary'
    });
    return result;
  } finally {
    await session.endSession();
  }
};

const describeBookings = async (bookings, session) => {
  const users = await User.find({ _id: { $in: bookings.map((b) => b.user).filter(Boolean) } })
    .select('name email phone').session(session).lean();
  const vehicles = await Vehicle.find({ _id: { $in: bookings.map((b) => b.vehicle).filter(Boolean) } })
    .select('name').session(session).lean();
  const byId = (rows) => new Map(rows.map((row) => [String(row._id), row]));
  const userMap = byId(users);
  const vehicleMap = byId(vehicles);

  return (booking) => {
    const source = userMap.get(String(booking.user)) || booking.customerInfo || booking.guestInfo || {};
    return {
      _id: booking._id,
      status: booking.status,
      paymentStatus: booking.paymentStatus,
      needsReview: Boolean(booking.needsReview),
      reviewReason: booking.reviewReason ?? null,
      pickupDate: booking.pickupDate,
      returnDate: booking.returnDate,
      finalAmount: booking.finalAmount,
      depositAmount: booking.depositAmount,
      customer: { name: source.name ?? null, email: source.email ?? null, phone: source.phone ?? null },
      vehicle: { _id: booking.vehicle ?? null, name: vehicleMap.get(String(booking.vehicle))?.name ?? null },
      cancellation: booking.cancellation
        ? { cause: booking.cancellation.cause, refundTotal: booking.cancellation.refundTotal, at: booking.cancellation.at }
        : null,
      createdAt: booking.createdAt,
      updatedAt: booking.updatedAt
    };
  };
};

const EVENT_FIELDS = ['_id', 'orderId', 'amount', 'purpose', 'status', 'reconciliationReason', 'allocation',
  'transactionNo', 'bankCode', 'responseCode', 'providerPaidAt', 'createdAt', 'updatedAt'];
// Không trả idempotencyKey.
const RECORD_FIELDS = ['_id', 'component', 'type', 'amount', 'method', 'status', 'providerEvent', 'parentRecord',
  'occurredAt', 'createdAt', 'reason', 'recordedBy', 'resolvedBy', 'resolvedAt', 'resolutionNote'];
const only = (source, fields) => Object.fromEntries(fields.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]));

export const listReconciliations = async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
    const body = await readSnapshot(async (session) => {
      const filter = { needsReview: true };
      const total = await Booking.countDocuments(filter).session(session);
      const bookings = await Booking.find(filter).sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit).limit(limit).session(session).lean();
      const results = await loadReconciliations(bookings, session);
      const describe = await describeBookings(bookings, session);
      return {
        total,
        items: results.map(({ booking, assessment }) => ({
          booking: describe(booking),
          eligibleToClose: assessment.eligibleToClose,
          conditionCodes: assessment.conditions.map((condition) => condition.code),
          unapplied: {
            rental: assessment.money.rental.unapplied.remaining,
            deposit: assessment.money.deposit.unapplied.remaining
          }
        }))
      };
    });
    return res.json({ success: true, ...body, currentPage: page, totalPages: Math.ceil(body.total / limit), limit });
  } catch (error) {
    console.error('Error listing reconciliations:', error);
    return res.status(500).json({ success: false, message: 'Lỗi khi tải danh sách đơn cần đối soát' });
  }
};

export const getReconciliation = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Mã đơn không hợp lệ' });
    const body = await readSnapshot(async (session) => {
      const booking = await Booking.findById(req.params.id).select('+reviewResolutions').session(session).lean();
      if (!booking) return null;
      const [data] = await loadReconciliations([booking], session);
      const { events, records, assessment } = data;
      const describe = await describeBookings([booking], session);
      return {
        booking: describe(booking),
        events: events.map((event) => only(event, EVENT_FIELDS)),
        records: records.map((record) => only(record, RECORD_FIELDS)),
        assessment,
        // Gửi lại nguyên giá trị này khi đóng đối soát.
        snapshot: snapshotToken(data),
        history: (booking.reviewResolutions || []).map(toHistoryEntry)
      };
    });
    if (!body) return res.status(404).json({ success: false, message: 'Không tìm thấy đơn đặt xe' });
    return res.json({ success: true, ...body });
  } catch (error) {
    console.error('Error getting reconciliation:', error);
    return res.status(500).json({ success: false, message: 'Lỗi khi tải thông tin đối soát' });
  }
};

export const closeBookingReconciliation = async (req, res) => {
  try {
    const result = await closeReconciliation({ bookingId: req.params.id, actorId: req.user._id, body: req.body });
    return res.json({
      success: true,
      alreadyClosed: result.alreadyClosed,
      needsReview: result.needsReview,
      resolution: toHistoryEntry(result.resolution)
    });
  } catch (error) {
    if (error instanceof ClosureError) {
      return res.status(error.status).json({ success: false, code: error.code, message: error.message, ...error.details });
    }
    console.error('Error closing reconciliation:', error);
    return res.status(500).json({ success: false, message: 'Lỗi khi đóng đối soát' });
  }
};
