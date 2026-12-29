import Booking from '../../models/Booking.js';
import BookingPaymentRecord from '../../models/BookingPaymentRecord.js';
import ProviderPaymentEvent from '../../models/ProviderPaymentEvent.js';
import { assessReconciliation } from './reconciliationAssessment.js';
import { buildConflictQuery } from './vehicleAvailability.js';

// Chỉ đọc. Không dùng findConflictingPaidBooking vì hàm đó ghi khóa lên document xe khi có session.
const findConflicts = async (booking, session) => {
  const holdsVehicle = ['confirmed', 'ongoing'].includes(booking.status)
    || (booking.status === 'pending' && booking.paymentStatus === 'paid');
  if (!holdsVehicle) return [];
  const query = buildConflictQuery({
    vehicleId: booking.vehicle, pickupDate: booking.pickupDate, returnDate: booking.returnDate, excludeBookingId: booking._id
  });
  const others = await Booking.find(query).select('_id').session(session).lean();
  return others.map((other) => other._id);
};

// bookings: document thô (lean, chưa populate). Trong một transaction nên các truy vấn chạy lần lượt.
export const loadReconciliations = async (bookings, session) => {
  const ids = bookings.map((booking) => booking._id);
  const events = await ProviderPaymentEvent.find({ booking: { $in: ids } }).sort({ createdAt: 1, _id: 1 }).session(session).lean();
  const records = await BookingPaymentRecord.find({ booking: { $in: ids } }).sort({ createdAt: 1, _id: 1 }).session(session).lean();
  const results = [];
  for (const booking of bookings) {
    const own = (row) => String(row.booking) === String(booking._id);
    const data = { booking, events: events.filter(own), records: records.filter(own) };
    results.push({ ...data, assessment: assessReconciliation({ ...data, conflicts: await findConflicts(booking, session) }) });
  }
  return results;
};
