import crypto from 'crypto';

// Pure helpers for booking access control (no database), so they can be unit tested.

export const ACCESS_TOKEN_HEADER = 'x-booking-token';

export const generateAccessToken = () => crypto.randomBytes(24).toString('hex');

export const hashAccessToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

export const tokenMatches = (token, storedHash) => {
  if (typeof token !== 'string' || token.length === 0 || token.length > 200) return false;
  if (typeof storedHash !== 'string' || storedHash.length !== 64) return false;
  const provided = Buffer.from(hashAccessToken(token), 'hex');
  const expected = Buffer.from(storedHash, 'hex');
  return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
};

// Who may read or pay a booking:
// - admin: always
// - booking owned by an account: that account only
// - guest booking (no owner): only the holder of the secret access token issued at creation
// Legacy guest bookings (no stored hash) are not reachable by id; they remain available through
// the email/OTP tracking flow.
export const decideBookingAccess = ({ booking, user, token, storedHash }) => {
  if (!booking) {
    return { allowed: false, status: 404, message: 'Không tìm thấy booking' };
  }
  if (user?.role === 'admin') {
    return { allowed: true };
  }
  if (booking.user) {
    if (user && String(user._id) === String(booking.user)) {
      return { allowed: true };
    }
    return {
      allowed: false,
      status: 403,
      message: 'Vui lòng đăng nhập bằng tài khoản đã đặt xe để xem đơn này.',
    };
  }
  if (tokenMatches(token, storedHash)) {
    return { allowed: true };
  }
  return {
    allowed: false,
    status: 403,
    message: 'Bạn không có quyền truy cập đơn này. Vui lòng dùng mục Tra cứu đơn bằng email để xem đơn của bạn.',
  };
};
