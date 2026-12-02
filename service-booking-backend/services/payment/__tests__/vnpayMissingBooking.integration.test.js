import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Booking from '../../../models/Booking.js';
import ProviderPaymentEvent from '../../../models/ProviderPaymentEvent.js';
import { processVnpayCallback, BookingNotFoundError, ipnErrorResponse } from '../../vnpayCallbackService.js';

test('ipnErrorResponse maps only a missing booking to IPN code 01', () => {
  assert.deepEqual(ipnErrorResponse(new BookingNotFoundError()), {
    status: 404, body: { RspCode: '01', Message: 'Order not found' }
  });
  // Every other failure keeps the generic 99 response (the controller falls through when null).
  assert.equal(ipnErrorResponse(new Error('VNPay order does not match its persisted payment record')), null);
  assert.equal(ipnErrorResponse(new Error('Booking not found')), null);
  assert.equal(ipnErrorResponse(undefined), null);
});

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;

test('processVnpayCallback rejects with BookingNotFoundError for an unknown booking (MongoDB)', { skip: !uri }, async (t) => {
  const databaseName = new URL(uri).pathname.replace(/^\/+/, '');
  if (!/test/i.test(databaseName)) throw new Error('Replica Set test URI must target a dedicated test database.');
  await mongoose.connect(uri);
  await Promise.all([Booking.init(), ProviderPaymentEvent.init()]);
  t.after(async () => { await mongoose.disconnect(); });

  for (const responseCode of ['00', '24']) {
    await t.test(`responseCode ${responseCode}`, async () => {
      const missingId = new mongoose.Types.ObjectId().toString();
      const orderId = `${missingId}_MISSING`;
      await assert.rejects(
        processVnpayCallback({
          bookingId: missingId, orderId, amount: 50000, responseCode,
          transactionNo: responseCode === '00' ? 'MISSING-TX' : '', bankCode: 'TEST'
        }),
        (error) => {
          assert.ok(error instanceof BookingNotFoundError);
          assert.equal(error.code, 'BOOKING_NOT_FOUND');
          assert.equal(ipnErrorResponse(error).body.RspCode, '01');
          return true;
        }
      );
      assert.equal(await ProviderPaymentEvent.countDocuments({ orderId }), 0);
    });
  }
});
