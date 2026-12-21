import Booking from '../../models/Booking.js';
import Vehicle from '../../models/Vehicle.js';

// Khoảng đệm trước/sau mỗi chuyến, dùng chung cho kiểm tra lúc tạo đơn và lúc chốt thanh toán.
export const BUFFER_HOURS = 1;
const HOUR_MS = 60 * 60 * 1000;

// Điều kiện tìm đơn ĐÃ THANH TOÁN của cùng một xe có khung giờ chạm vào [pickup - đệm, return + đệm].
// Hai khoảng thời gian giao nhau khi: đơn kia bắt đầu trước khi khoảng này kết thúc VÀ kết thúc sau khi khoảng này bắt đầu.
export const buildConflictQuery = ({ vehicleId, pickupDate, returnDate, excludeBookingId }) => {
  const from = new Date(new Date(pickupDate).getTime() - BUFFER_HOURS * HOUR_MS);
  const to = new Date(new Date(returnDate).getTime() + BUFFER_HOURS * HOUR_MS);
  const query = {
    vehicle: vehicleId,
    status: { $in: ['pending', 'confirmed', 'ongoing'] },
    paymentStatus: 'paid',
    pickupDate: { $lte: to },
    returnDate: { $gte: from }
  };
  if (excludeBookingId) query._id = { $ne: excludeBookingId };
  return query;
};

// Hai giao dịch chốt thanh toán cho hai đơn khác nhau của cùng một xe không đụng nhau ở đâu cả, nên cả hai đều
// có thể thấy "xe còn trống". Ghi vào cùng một document xe buộc MongoDB cho chạy lần lượt: giao dịch đến sau bị
// write conflict, được withTransaction chạy lại và lúc đó thấy đơn vừa được xác nhận.
const lockVehicleForSettlement = (vehicleId, session) => Vehicle.updateOne(
  { _id: vehicleId },
  { $inc: { settlementLockVersion: 1 } },
  { session, timestamps: false }
);

export const findConflictingPaidBooking = async ({ session, ...args }) => {
  if (!session) return Booking.findOne(buildConflictQuery(args));
  await lockVehicleForSettlement(args.vehicleId, session);
  return Booking.findOne(buildConflictQuery(args)).session(session);
};
