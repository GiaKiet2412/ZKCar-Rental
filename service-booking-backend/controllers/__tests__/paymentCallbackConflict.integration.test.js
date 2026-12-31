import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Booking from '../../models/Booking.js';
import BookingPaymentRecord from '../../models/BookingPaymentRecord.js';
import CouponReservation from '../../models/CouponReservation.js';
import ProviderPaymentEvent from '../../models/ProviderPaymentEvent.js';
import RefundPolicy from '../../models/RefundPolicy.js';
import Vehicle from '../../models/Vehicle.js';
import '../../models/User.js';
import { processVnpayCallback, registerVnpayOrder } from '../../services/vnpayCallbackService.js';

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const DAY = 24 * 60 * 60 * 1000;

test('two success callbacks for one order with different transaction numbers (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const url = new URL(uri);
  if (!/test/i.test(url.pathname)) throw new Error('Replica Set test URI must target a dedicated test database.');
  url.pathname = `${url.pathname}_conflict`;
  await mongoose.connect(url.toString());
  await mongoose.connection.dropDatabase();
  const models = [Booking, BookingPaymentRecord, CouponReservation, ProviderPaymentEvent, RefundPolicy, Vehicle];
  await Promise.all(models.map((model) => model.init()));
  t.after(async () => {
    try {
      await mongoose.connection.dropDatabase();
    } finally {
      await mongoose.disconnect();
    }
  });

  // Giữ cả hai callback ngay trước lần ghi bằng chứng, để cả hai đã qua bước kiểm tra trên dữ liệu cũ.
  const raceAtEvidenceWrite = async (run) => {
    const original = ProviderPaymentEvent.updateOne;
    let waiting = 0;
    let release;
    const both = new Promise((resolve) => { release = resolve; });
    ProviderPaymentEvent.updateOne = function updateOne(filter, update, options) {
      if (update.$set?.status !== 'received') return original.call(this, filter, update, options);
      waiting += 1;
      if (waiting === 2) release();
      return both.then(() => original.call(this, filter, update, options));
    };
    try {
      const results = await run();
      assert.equal(waiting, 2);
      return results;
    } finally {
      ProviderPaymentEvent.updateOne = original;
    }
  };

  let n = 0;
  const register = async (booking, rental, deposit, purpose) => registerVnpayOrder({
    booking: await Booking.findById(booking._id), orderId: `${booking._id}_${++n}`, amount: rental + deposit,
    allocation: { rental, deposit }, purpose
  });
  const callbackOf = (event, transactionNo, bankCode = 'NCB', payDate = '20261201070000') => ({
    bookingId: String(event.booking), orderId: event.orderId, amount: event.amount, responseCode: '00',
    transactionNo, bankCode, payDate
  });

  for (const purpose of ['checkout', 'balance']) {
    await t.test(`${purpose}: only the stored transaction settles`, async () => {
      for (let round = 0; round < 5; round += 1) {
        const booking = await Booking.create({
          vehicle: new mongoose.Types.ObjectId(), user: new mongoose.Types.ObjectId(),
          pickupDate: new Date(Date.now() + 10 * DAY), returnDate: new Date(Date.now() + 11 * DAY),
          originalAmount: 2000000, finalAmount: 2000000, depositAmount: 3000000
        });
        let event = await register(booking, 500000, 0);
        if (purpose === 'balance') {
          await processVnpayCallback(callbackOf(event, `FIRST-${n}`));
          event = await register(booking, 1500000, 3000000, 'balance');
        }
        const sent = [
          callbackOf(event, `A-${n}`, 'NCB', '20261201070000'),
          callbackOf(event, `B-${n}`, 'VCB', '20261202080000')
        ];
        const results = await raceAtEvidenceWrite(() => Promise.allSettled(sent.map((data) => processVnpayCallback(data))));

        const stored = await ProviderPaymentEvent.findById(event._id).lean();
        const winner = sent.findIndex((data) => data.transactionNo === stored.transactionNo);
        assert.notEqual(winner, -1);
        assert.equal(results[winner].status, 'fulfilled', String(results[winner].reason));
        assert.equal(results[winner].value.outcome, 'settled');
        assert.equal(results[1 - winner].status, 'rejected');
        assert.match(results[1 - winner].reason.message, /conflicting transaction numbers/);

        assert.equal(stored.status, 'settled');
        assert.equal(stored.bankCode, sent[winner].bankCode);
        assert.equal(stored.providerPaidAt.toISOString(), ['2026-12-01T00:00:00.000Z', '2026-12-02T01:00:00.000Z'][winner]);
        assert.equal(stored.recoveryAttempts, undefined);

        const rows = await BookingPaymentRecord.find({ providerEvent: event._id }).lean();
        assert.equal(rows.length, purpose === 'balance' ? 2 : 1);
        assert.equal(rows.reduce((sum, row) => sum + row.amount, 0), event.amount);
        const after = await Booking.findById(booking._id).lean();
        assert.equal(after.paidAmount, purpose === 'balance' ? 5000000 : 500000);
        if (purpose === 'checkout') assert.equal(after.vnpayTransactionNo, stored.transactionNo);

        // Gửi lại: mã đúng vẫn idempotent, mã kia vẫn bị từ chối.
        assert.equal((await processVnpayCallback(sent[winner])).outcome, 'already_settled');
        await assert.rejects(processVnpayCallback(sent[1 - winner]), /conflicting transaction numbers/);
        assert.equal(await BookingPaymentRecord.countDocuments({ providerEvent: event._id }), rows.length);
      }
    });
  }
});
