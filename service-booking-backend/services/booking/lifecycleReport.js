import Booking from '../../models/Booking.js';
import User from '../../models/User.js';

// Báo cáo CHỈ ĐỌC về đơn có dấu hiệu bị tự động chuyển trạng thái. Đây là dấu hiệu, không phải bằng chứng:
// updatedAt bị ghi đè bởi mọi thay đổi sau đó, nên Admin phải đối chiếu thực tế trước khi sửa từng đơn.
export const REPORT_LIMIT = 500;
const MINUTE = 60 * 1000;

const getFlags = (booking, now) => {
  const flags = [];
  if (booking.status === 'ongoing') {
    flags.push('ongoing_without_handover_record');
    if (booking.returnDate < now) flags.push('return_overdue');
    if (booking.updatedAt >= booking.pickupDate && booking.updatedAt <= booking.returnDate) flags.push('changed_during_rental_window');
  } else {
    flags.push('completed_without_return_record');
    if (!booking.handedOverAt) flags.push('completed_without_handover_record');
    if (booking.updatedAt > booking.returnDate) flags.push('changed_after_return_time');
  }
  return flags;
};

export const buildLifecycleReport = async ({ now = new Date() } = {}) => {
  // Đơn đã được Admin xác nhận theo quy trình mới có handedOverAt / returnedAt nên không nằm trong danh sách.
  const query = {
    $or: [
      { status: 'ongoing', handedOverAt: null },
      { status: 'completed', returnedAt: null }
    ]
  };
  const [total, bookings, counted, users] = await Promise.all([
    Booking.countDocuments(query),
    Booking.find(query)
      .select('status paymentStatus pickupDate returnDate updatedAt handedOverAt user customerInfo.name vehicle')
      .sort({ updatedAt: -1 }).limit(REPORT_LIMIT).lean(),
    Booking.aggregate([{ $match: { status: 'completed', user: { $ne: null } } }, { $group: { _id: '$user', count: { $sum: 1 } } }]),
    User.find().select('completedBookings').lean()
  ]);

  const actual = new Map(counted.map((row) => [String(row._id), row.count]));
  return {
    generatedAt: now,
    total,
    truncated: total > bookings.length,
    bookings: bookings.map((booking) => ({
      ...booking,
      code: String(booking._id).slice(-8).toUpperCase(),
      // Số phút giữa giờ trả dự kiến và lần thay đổi cuối (âm: thay đổi trước giờ trả).
      minutesFromReturnToLastChange: Math.round((booking.updatedAt - booking.returnDate) / MINUTE),
      flags: getFlags(booking, now)
    })),
    completedCounterMismatches: users
      .map((user) => ({ user: user._id, stored: user.completedBookings || 0, actual: actual.get(String(user._id)) || 0 }))
      .filter((row) => row.stored !== row.actual)
  };
};
