import Booking from '../models/Booking.js';
import vnpayService from '../services/vnpayService.js';
import { registerVnpayOrder, processVnpayCallback, ipnErrorResponse } from '../services/vnpayCallbackService.js';
import BookingPaymentRecord from '../models/BookingPaymentRecord.js';
import { computePaymentAllocation, getBalanceBlockReason, planBalancePayment } from '../services/payment/bookingLedger.js';
import { getOrderPurpose, purposeQuery } from '../services/payment/orderPurpose.js';
import { isMockPaymentEnabled, buildMockPaymentUrl } from '../services/mockPayment.js';

const BALANCE_ERRORS = {
  needs_review: { status: 409, message: 'Đơn này đang chờ nhân viên xử lý. Vui lòng không thanh toán thêm, chúng tôi sẽ liên hệ với bạn.' },
  not_payable: { status: 400, message: 'Đơn này chưa ở trạng thái có thể thanh toán phần còn lại.' },
  legacy_booking: { status: 409, message: 'Đơn này được tạo trước khi có sổ thu chi nên chưa hỗ trợ thanh toán phần còn lại trực tuyến. Vui lòng thanh toán khi nhận xe.' },
  nothing_due: { status: 400, message: 'Đơn này không còn khoản nào cần thanh toán.' }
};

// Khách trả phần còn lại (tiền thuê còn thiếu + tiền thế chấp còn thiếu) cho đơn đã xác nhận.
// Số tiền do server tính từ sổ thu chi; không sửa số liệu của đơn cho tới khi giao dịch được chốt.
const createBalancePaymentUrl = async (req, res, booking) => {
  const { amount, bankCode } = req.body;
  const reject = (code) => res.status(BALANCE_ERRORS[code].status).json({ success: false, message: BALANCE_ERRORS[code].message });

  const blocked = getBalanceBlockReason(booking);
  if (blocked) return reject(blocked);

  const records = await BookingPaymentRecord.find({ booking: booking._id }).lean();
  const plan = planBalancePayment(booking, records);
  if (!plan.ok) return reject(plan.code);
  if (amount !== undefined && amount !== null && Number(amount) !== plan.amount) {
    return res.status(400).json({ success: false, message: 'Số tiền thanh toán không khớp với phần còn lại của đơn' });
  }

  const bookingId = booking._id.toString();
  const orderId = `${bookingId}_${Date.now()}`;
  const orderInfo = `Thanh toan phan con lai ${bookingId}`;
  const paymentUrl = isMockPaymentEnabled()
    ? buildMockPaymentUrl({ clientUrl: process.env.CLIENT_URL, bookingId, orderId, amount: plan.amount })
    : vnpayService.createPaymentUrl(req, orderId, plan.amount, orderInfo, bankCode);
  await registerVnpayOrder({ booking, orderId, amount: plan.amount, allocation: plan.allocation, purpose: 'balance' });

  return res.json({ success: true, paymentUrl, orderId, amount: plan.amount, allocation: plan.allocation });
};

// Tạo URL thanh toán VNPay (hoặc URL cổng giả lập khi PAYMENT_PROVIDER=mock)
export const createPaymentUrl = async (req, res) => {
  try {
    const { bookingId, amount, bankCode, paymentType } = req.body;
    if (!bookingId) {
      return res.status(400).json({ success: false, message: 'Thiếu thông tin bookingId' });
    }

    const booking = await Booking.findById(bookingId);
    if (!booking) return res.status(404).json({ success: false, message: 'Không tìm thấy booking' });
    if (paymentType === 'balance') return await createBalancePaymentUrl(req, res, booking);
    if (booking.paymentStatus === 'paid' || booking.status !== 'pending') {
      return res.status(400).json({ success: false, message: 'Booking không còn khả năng thanh toán' });
    }
    // Đơn đã nhận tiền nhưng không xác nhận được (ví dụ xe trùng lịch): không cho tạo thêm lệnh thanh toán,
    // tránh khách trả thêm tiền cho một đơn đang chờ admin xử lý/hoàn tiền.
    if (booking.needsReview) {
      return res.status(409).json({
        success: false,
        message: 'Đơn này đang chờ nhân viên xử lý (đã nhận thanh toán nhưng chưa thể xác nhận). Vui lòng không thanh toán lại, chúng tôi sẽ liên hệ với bạn.'
      });
    }

    // The payable amount comes from the stored booking, never from the client.
    const normalizedPaymentType = paymentType === 'full' ? 'full' : 'hold';
    const numericAmount = normalizedPaymentType === 'full'
      ? booking.finalAmount + booking.depositAmount
      : booking.holdFee;
    if (!Number.isSafeInteger(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Số tiền thanh toán không hợp lệ' });
    }
    if (amount !== undefined && amount !== null && Number(amount) !== numericAmount) {
      return res.status(400).json({ success: false, message: 'Số tiền thanh toán không khớp với đơn đặt xe' });
    }
    const orderId = `${bookingId}_${Date.now()}`;
    const orderInfo = `Thanh toan thue xe ${bookingId}`;
    const paymentUrl = isMockPaymentEnabled()
      ? buildMockPaymentUrl({ clientUrl: process.env.CLIENT_URL, bookingId, orderId, amount: numericAmount })
      : vnpayService.createPaymentUrl(req, orderId, numericAmount, orderInfo, bankCode);

    booking.paymentType = normalizedPaymentType;
    booking.paidAmount = numericAmount;
    booking.remainingAmount = normalizedPaymentType === 'full' ? 0 : booking.finalAmount + booking.depositAmount - booking.holdFee;
    booking.vnpayOrderId = orderId;
    await booking.save();
    await registerVnpayOrder({
      booking, orderId, amount: numericAmount,
      allocation: computePaymentAllocation(booking, normalizedPaymentType)
    });

    return res.json({ success: true, paymentUrl, orderId });
  } catch (error) {
    console.error('Error creating payment URL:', error);
    return res.status(500).json({ success: false, message: 'Lỗi khi tạo URL thanh toán', error: error.message });
  }
};

const verifyCallback = (vnpParams) => {
  const result = vnpayService.verifyReturnUrl(vnpParams);
  if (!result.isValid) return { error: 'invalid_signature' };
  const orderId = result.orderId;
  const separator = typeof orderId === 'string' ? orderId.indexOf('_') : -1;
  if (separator <= 0) return { error: 'invalid_order_id' };
  return { result, bookingId: orderId.slice(0, separator), orderId };
};

const processVerifiedCallback = async (verified) => processVnpayCallback({
  bookingId: verified.bookingId,
  orderId: verified.orderId,
  amount: verified.result.amount,
  responseCode: verified.result.responseCode,
  transactionNo: verified.result.transactionNo,
  bankCode: verified.result.bankCode,
  payDate: verified.result.payDate
});

// Xử lý callback từ VNPay (IPN - Instant Payment Notification)
export const vnpayIPN = async (req, res) => {
  try {
    const verified = verifyCallback(req.query);
    if (verified.error) {
      return res.status(400).json({ RspCode: '97', Message: 'Chu ky hoac ma don hang khong hop le' });
    }
    const result = await processVerifiedCallback(verified);
    return res.json({ RspCode: '00', Message: result.outcome === 'reconciliation_required' ? 'Payment recorded for reconciliation' : 'Confirm Success' });
  } catch (error) {
    // Missing booking keeps the original IPN contract (404 + RspCode 01); everything else stays 99.
    const mapped = ipnErrorResponse(error);
    if (mapped) return res.status(mapped.status).json(mapped.body);
    console.error('Error processing VNPay IPN:', error);
    return res.status(500).json({ RspCode: '99', Message: 'System error' });
  }
};

// Return and IPN share exactly the same verified callback processor.
export const vnpayReturn = async (req, res) => {
  try {
    const verified = verifyCallback(req.query);
    if (verified.error) {
      return res.redirect(`${process.env.CLIENT_URL}/payment/failed?message=Chu%20ky%20khong%20hop%20le`);
    }
    const result = await processVerifiedCallback(verified);
    const purpose = result.outcome === 'failed' ? 'checkout' : await getOrderPurpose(verified.orderId);
    if (result.outcome === 'reconciliation_required') {
      return res.redirect(`${process.env.CLIENT_URL}/payment/success?bookingId=${verified.bookingId}&reconciliation=required${purposeQuery(purpose)}`);
    }
    if (result.outcome === 'failed') {
      const message = vnpayService.getResponseMessage(verified.result.responseCode);
      return res.redirect(`${process.env.CLIENT_URL}/payment/failed?message=${encodeURIComponent(message)}&bookingId=${verified.bookingId}`);
    }
    return res.redirect(`${process.env.CLIENT_URL}/payment/success?bookingId=${verified.bookingId}&amount=${verified.result.amount}${purposeQuery(purpose)}`);
  } catch (error) {
    if (error?.code === 'BOOKING_NOT_FOUND') {
      return res.redirect(`${process.env.CLIENT_URL}/payment/failed?message=Khong%20tim%20thay%20booking`);
    }
    console.error('Error processing VNPay return:', error);
    return res.redirect(`${process.env.CLIENT_URL}/payment/failed?message=Loi%20he%20thong`);
  }
};

// Lấy thông tin thanh toán
export const getPaymentInfo = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const booking = await Booking.findById(bookingId)
      .select('paymentStatus paidAt vnpayTransactionNo vnpayBankCode finalAmount');
    if (!booking) return res.status(404).json({ message: 'Không tìm thấy booking' });
    return res.json({
      success: true,
      payment: {
        status: booking.paymentStatus, amount: booking.finalAmount,
        paidAt: booking.paidAt, transactionNo: booking.vnpayTransactionNo,
        bankCode: booking.vnpayBankCode
      }
    });
  } catch (error) {
    console.error('Error getting payment info:', error);
    return res.status(500).json({ success: false, message: 'Lỗi khi lấy thông tin thanh toán' });
  }
};

// Hoàn tiền (refund)
export const refundPayment = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const userId = req.user._id;
    const booking = await Booking.findById(bookingId);
    if (!booking) return res.status(404).json({ message: 'Không tìm thấy booking' });
    if (booking.paymentStatus !== 'paid') return res.status(400).json({ message: 'Booking chưa được thanh toán' });
    const refundData = vnpayService.createRefundRequest(
      booking.vnpayOrderId, booking.finalAmount, booking.vnpayTransactionNo, booking.paidAt, userId
    );
    booking.paymentStatus = 'refunded';
    booking.status = 'cancelled';
    await booking.save();
    return res.json({ success: true, message: 'Hoàn tiền thành công', refundData });
  } catch (error) {
    console.error('Error refunding payment:', error);
    return res.status(500).json({ success: false, message: 'Lỗi khi hoàn tiền' });
  }
};
