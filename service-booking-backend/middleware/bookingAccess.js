import mongoose from 'mongoose';
import Booking from '../models/Booking.js';
import BookingAccess from '../models/BookingAccess.js';
import {
  ACCESS_TOKEN_HEADER,
  decideBookingAccess,
  generateAccessToken,
  hashAccessToken,
} from '../services/booking/bookingAccess.js';

// Guards routes that read or pay a single booking by id. Must run after optionalAuth.
// getBookingId extracts the id from the request (params or body).
export const requireBookingAccess = (getBookingId) => async (req, res, next) => {
  try {
    const bookingId = getBookingId(req);
    if (!mongoose.isValidObjectId(bookingId)) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy booking' });
    }

    const booking = await Booking.findById(bookingId).select('user').lean();

    let storedHash;
    if (booking && !booking.user) {
      const access = await BookingAccess.findOne({ booking: bookingId }).select('tokenHash').lean();
      storedHash = access?.tokenHash;
    }

    const decision = decideBookingAccess({
      booking,
      user: req.user,
      token: req.get(ACCESS_TOKEN_HEADER),
      storedHash,
    });

    if (!decision.allowed) {
      return res.status(decision.status).json({ success: false, message: decision.message });
    }
    return next();
  } catch (error) {
    console.error('requireBookingAccess error:', error);
    return res.status(500).json({ success: false, message: 'Lỗi khi kiểm tra quyền truy cập' });
  }
};

// Runs before createBooking. When a guest (not logged in) creates a booking successfully, a secret
// access token is generated, only its hash is stored, and the token is added to the response once.
export const issueBookingAccessToken = (req, res, next) => {
  const originalJson = res.json.bind(res);
  res.json = async (body) => {
    try {
      if (!req.user && res.statusCode === 201 && body?.success && body?.booking?._id) {
        const token = generateAccessToken();
        await BookingAccess.create({ booking: body.booking._id, tokenHash: hashAccessToken(token) });
        body = { ...body, accessToken: token };
      }
    } catch (error) {
      console.error('issueBookingAccessToken error:', error);
    }
    return originalJson(body);
  };
  next();
};
