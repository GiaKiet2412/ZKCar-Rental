import express from 'express';
import {
  createBooking,
  getBookingById,
  getAllBookings,
  getBookingStatistics,
  updateBookingStatus,
  cancelBooking,
  completeBooking,
  myBooking
} from '../controllers/bookingController.js';
import { getBookingPaymentSummary, collectBookingPayment, getBalanceDue, getAdminRefunds } from '../controllers/bookingPaymentController.js';
import { getRefundPreview } from '../controllers/refundPreviewController.js';
import {
  executeBookingRefund, executeUnappliedBookingRefund, getUnappliedRefund, resolveBookingRefund
} from '../controllers/refundExecutionController.js';
import { getRefundPolicy, updateRefundPolicy } from '../controllers/refundPolicyController.js';
import { correctBookingStatus, getLifecycleReport } from '../controllers/bookingLifecycleController.js';
import { protect, checkRole, optionalAuth } from '../middleware/authMiddleware.js';
import { requireCollectedPayments } from '../middleware/requireCollectedPayments.js';
import { blockWhenUnderReview } from '../middleware/blockWhenUnderReview.js';
import { enforceServerQuote } from '../middleware/enforceServerQuote.js';
import { issueBookingAccessToken, requireBookingAccess } from '../middleware/bookingAccess.js';
import { customerBookingView } from '../middleware/customerBookingView.js';
import { listStuckPayments, recoverPayment } from '../controllers/paymentRecoveryController.js';
import { closeBookingReconciliation, getReconciliation, listReconciliations } from '../controllers/reconciliationController.js';

const router = express.Router();

// Admin routes - PHẢI ĐẶT TRƯỚC các route có :id
router.get('/admin/all', protect, checkRole('admin'), getAllBookings);
router.get('/admin/statistics', protect, checkRole('admin'), getBookingStatistics);
router.get('/admin/refunds', protect, checkRole('admin'), getAdminRefunds);
router.get('/admin/refund-policy', protect, checkRole('admin'), getRefundPolicy);
router.put('/admin/refund-policy', protect, checkRole('admin'), updateRefundPolicy);
router.get('/admin/reconciliation', protect, checkRole('admin'), listReconciliations);
router.get('/admin/payment-recovery', protect, checkRole('admin'), listStuckPayments);
router.get('/admin/lifecycle-report', protect, checkRole('admin'), getLifecycleReport);
router.post('/:id/status-correction', protect, checkRole('admin'), correctBookingStatus);
router.patch('/:id/status', protect, checkRole('admin'), blockWhenUnderReview, requireCollectedPayments(), updateBookingStatus);
router.patch('/:id/complete', protect, checkRole('admin'), blockWhenUnderReview, requireCollectedPayments({ always: true }), completeBooking);
router.get('/:id/reconciliation', protect, checkRole('admin'), getReconciliation);
router.post('/:id/reconciliation/close', protect, checkRole('admin'), closeBookingReconciliation);
router.post('/:id/payment-events/:eventId/recover', protect, checkRole('admin'), recoverPayment);
router.get('/:id/payment-summary', protect, checkRole('admin'), getBookingPaymentSummary);
router.post('/:id/collect-payment', protect, checkRole('admin'), collectBookingPayment);
router.post('/:id/refund', protect, checkRole('admin'), executeBookingRefund);
router.get('/:id/unapplied-refund', protect, checkRole('admin'), getUnappliedRefund);
router.post('/:id/unapplied-refund', protect, checkRole('admin'), executeUnappliedBookingRefund);
router.patch('/:id/refunds/:recordId', protect, checkRole('admin'), resolveBookingRefund);

// User routes - CHO PHÉP GUEST TẠO BOOKING
// Route trả đơn cho khách đi qua customerBookingView để không lộ dữ liệu nội bộ.
router.get('/my-bookings', protect, customerBookingView(), myBooking);
router.post('/', optionalAuth, enforceServerQuote, issueBookingAccessToken, createBooking);
router.get('/:id/balance-due', optionalAuth, requireBookingAccess((req) => req.params.id), getBalanceDue);
router.get('/:id/refund-preview', optionalAuth, requireBookingAccess((req) => req.params.id), getRefundPreview);
router.get('/:id', optionalAuth, requireBookingAccess((req) => req.params.id), customerBookingView({ adminSeesAll: true }), getBookingById);
router.patch('/:id/cancel', protect, blockWhenUnderReview, customerBookingView({ adminSeesAll: true }), cancelBooking);

export default router;
