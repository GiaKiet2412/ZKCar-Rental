import BookingPaymentRecord from '../models/BookingPaymentRecord.js';
import { hasUnrecordedPayment } from '../services/payment/bookingLedger.js';

// Lọc mọi đơn đặt xe trước khi trả cho khách: bỏ ghi chú và danh tính nội bộ của Admin, bỏ thông tin tài khoản
// thừa, và không báo "đã hoàn tiền" khi mới hoàn một phần. Dữ liệu trong DB không đổi.
const INTERNAL_FIELDS = ['statusCorrections', 'handedOverBy', 'returnedBy', 'reviewReason', 'reviewResolutions'];
const CUSTOMER_CANCELLATION_FIELDS = ['cause', 'at', 'feePercent', 'rentalContractAmount', 'policyFee', 'cancellationFee', 'refundTotal'];
const CUSTOMER_USER_FIELDS = ['_id', 'name', 'email', 'phone'];

const pick = (source, fields) => Object.fromEntries(fields.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]));

export const summarizeRefunds = (records) => {
  const total = (type, status) => records.filter((record) => record.type === type && record.status === status)
    .reduce((sum, record) => sum + record.amount, 0);
  const refunded = total('refund', 'completed');
  const pending = total('refund', 'pending');
  let status = 'none';
  if (refunded > 0) status = refunded >= total('payment', 'completed') ? 'full' : 'partial';
  else if (pending > 0) status = 'pending';
  return { status, refundedAmount: refunded, pendingAmount: pending };
};

const toCustomerBooking = (booking, records) => {
  const view = { ...booking };
  for (const field of INTERNAL_FIELDS) delete view[field];
  if (view.cancellation) view.cancellation = pick(view.cancellation, CUSTOMER_CANCELLATION_FIELDS);
  // user đã populate là object có các trường hồ sơ; chưa populate thì chỉ là id.
  if (view.user?.email !== undefined) view.user = pick(view.user, CUSTOMER_USER_FIELDS);
  const refundSummary = summarizeRefunds(records);
  // Đơn trả tiền trước khi có sổ: khoản gốc không có trong sổ nên không bao giờ báo "đã hoàn toàn bộ".
  if (refundSummary.status === 'full' && hasUnrecordedPayment(booking)) refundSummary.status = 'partial';
  if (refundSummary.status !== 'none') {
    view.refundSummary = refundSummary;
    if (refundSummary.status !== 'full' && view.paymentStatus === 'refunded') view.paymentStatus = 'paid';
  }
  return view;
};

export const toCustomerBookings = async (bookings) => {
  // toJSON rồi parse: đưa document, ObjectId và Date về đúng dạng sẽ gửi đi.
  const plain = JSON.parse(JSON.stringify(bookings));
  const records = await BookingPaymentRecord.find({ booking: { $in: plain.map((booking) => booking._id) } })
    .select('booking type status amount').lean();
  return plain.map((booking) => toCustomerBooking(booking, records.filter((record) => String(record.booking) === booking._id)));
};

const filterBody = async (body) => {
  if (Array.isArray(body)) return toCustomerBookings(body);
  if (body?.booking) return { ...body, booking: (await toCustomerBookings([body.booking]))[0] };
  if (body?.bookings) return { ...body, bookings: await toCustomerBookings(body.bookings) };
  return body;
};

export const customerBookingView = ({ adminSeesAll = false } = {}) => (req, res, next) => {
  if (adminSeesAll && req.user?.role === 'admin') return next();
  const send = res.json.bind(res);
  res.json = (body) => {
    res.json = send;
    filterBody(body).then(send).catch((error) => {
      // Lọc lỗi thì không gửi dữ liệu gốc.
      console.error('Error filtering customer booking response:', error);
      res.status(500);
      send({ success: false, message: 'Lỗi khi lấy thông tin đặt xe' });
    });
    return res;
  };
  return next();
};
