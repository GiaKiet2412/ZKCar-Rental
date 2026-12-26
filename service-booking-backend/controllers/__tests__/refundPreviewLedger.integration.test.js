import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Booking from '../../models/Booking.js';
import BookingPaymentRecord from '../../models/BookingPaymentRecord.js';
import ProviderPaymentEvent from '../../models/ProviderPaymentEvent.js';
import RefundPolicy from '../../models/RefundPolicy.js';
import { getRefundPreview } from '../refundPreviewController.js';

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const HOUR = 60 * 60 * 1000;

test('refund preview over ledgers with earlier refunds (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const url = new URL(uri);
  if (!/test/i.test(url.pathname)) throw new Error('Replica Set test URI must target a dedicated test database.');
  // Chính sách là tài liệu dùng chung, nên test này dùng database riêng.
  url.pathname = `${url.pathname}_refund_ledger`;
  await mongoose.connect(url.toString());
  await mongoose.connection.dropDatabase();
  await Promise.all([Booking.init(), BookingPaymentRecord.init(), ProviderPaymentEvent.init()]);
  await RefundPolicy.create({ tiers: [{ minHoursBefore: 24, refundPercent: 100 }, { minHoursBefore: 0, refundPercent: 80 }] });
  t.after(async () => {
    try {
      await mongoose.connection.dropDatabase();
    } finally {
      await mongoose.disconnect();
    }
  });

  const makeLedger = async (refunds) => {
    const booking = await Booking.create({
      vehicle: new mongoose.Types.ObjectId(),
      pickupDate: new Date(Date.now() + 2 * HOUR), returnDate: new Date(Date.now() + 26 * HOUR),
      originalAmount: 1000000, finalAmount: 1000000, status: 'confirmed', paymentStatus: 'paid', ledgerVersion: 1, paidAt: new Date(Date.now() - 48 * HOUR)
    });
    const base = { booking: booking._id, component: 'rental', method: 'cash' };
    const payment = await BookingPaymentRecord.create({ ...base, type: 'payment', amount: 1000000 });
    for (const [amount, status] of refunds) {
      await BookingPaymentRecord.create({ ...base, type: 'refund', amount, status, parentRecord: payment._id });
    }
    return booking;
  };
  const preview = async (booking) => {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    await getRefundPreview({ params: { id: String(booking._id) }, query: {} }, res);
    return res;
  };

  await t.test('earlier refunds are deducted from the policy amount', async () => {
    const { body } = await preview(await makeLedger([[200000, 'completed'], [300000, 'pending'], [100000, 'failed']]));
    assert.deepEqual(
      [body.preview.rentalRefunded, body.preview.refundAmount, body.preview.cancellationFee],
      [500000, 300000, 200000]
    );
    assert.deepEqual(body.preview.allocations.map((item) => item.refundAmount), [300000]);
  });

  await t.test('refunds above the original payment are rejected', async () => {
    const res = await preview(await makeLedger([[700000, 'completed'], [400000, 'pending']]));
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'ledger_inconsistent');
    assert.equal(res.body.preview, undefined);
  });
});
