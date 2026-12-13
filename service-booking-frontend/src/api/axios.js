import axios from 'axios';

const API = axios.create({
  baseURL: process.env.REACT_APP_API_URL || 'http://localhost:5000',
});

// Mã truy cập đơn của khách vãng lai: server trả về một lần khi tạo booking, lưu theo từng booking.
const BOOKING_TOKEN_PREFIX = 'bookingToken:';

const readBody = (req) => {
  try {
    return typeof req.data === 'string' ? JSON.parse(req.data) : req.data;
  } catch (e) {
    return null;
  }
};

const extractBookingId = (req) => {
  const url = req.url || '';
  const match = url.match(/api\/(?:bookings|payment)\/([0-9a-fA-F]{24})/);
  if (match) return match[1];
  if (url.includes('create-payment-url')) {
    return readBody(req)?.bookingId || null;
  }
  if (url.includes('payment/mock/complete')) {
    // Mã giao dịch có dạng <bookingId>_<timestamp>
    const orderId = readBody(req)?.orderId;
    return typeof orderId === 'string' ? orderId.split('_')[0] : null;
  }
  return null;
};

API.interceptors.request.use((req) => {
  const adminInfo = JSON.parse(localStorage.getItem('adminInfo'));
  const userInfo = JSON.parse(localStorage.getItem('userInfo'));

  // Ưu tiên token của admin khi đang ở trang admin
  const isAdminRoute = window.location.pathname.includes('/admin');
  const token = isAdminRoute ? adminInfo?.token : userInfo?.token;

  if (token) {
    req.headers.Authorization = `Bearer ${token}`;
  }

  // Gửi kèm mã truy cập đơn (nếu có) cho các request đọc/thanh toán một booking
  try {
    const bookingId = extractBookingId(req);
    const bookingToken = bookingId ? localStorage.getItem(`${BOOKING_TOKEN_PREFIX}${bookingId}`) : null;
    if (bookingToken) {
      req.headers['x-booking-token'] = bookingToken;
    }
  } catch (e) {
    // localStorage không khả dụng: bỏ qua
  }

  return req;
});

// Lưu mã truy cập khi server trả về sau khi khách vãng lai tạo booking
API.interceptors.response.use((res) => {
  try {
    const { accessToken, booking } = res.data || {};
    if (accessToken && booking?._id) {
      localStorage.setItem(`${BOOKING_TOKEN_PREFIX}${booking._id}`, accessToken);
    }
  } catch (e) {
    // localStorage không khả dụng: bỏ qua
  }
  return res;
});

export default API;
