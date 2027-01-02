import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Booking from '../../../models/Booking.js';
import BookingPaymentRecord from '../../../models/BookingPaymentRecord.js';
import CouponReservation from '../../../models/CouponReservation.js';
import ProviderPaymentEvent from '../../../models/ProviderPaymentEvent.js';
import Vehicle from '../../../models/Vehicle.js';
import { processVnpayCallback, registerVnpayOrder } from '../../vnpayCallbackService.js';

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const HOUR = 60 * 60 * 1000;
const ROUNDS = 10;

test('two overlapping bookings paid at the same moment (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const databaseName = new URL(uri).pathname.replace(/^\/+/, '');
  if (!/test/i.test(databaseName)) throw new Error('Replica Set test URI must target a dedicated test database.');
  await mongoose.connect(uri);
  await Promise.all([
    Booking.init(), BookingPaymentRecord.init(), CouponReservation.init(), ProviderPaymentEvent.init(), Vehicle.init()
  ]);
  const ids = { vehicles: [], bookings: [] };
  t.after(async () => {
    try {
      await BookingPaymentRecord.deleteMany({ booking: { $in: ids.bookings } });
      await ProviderPaymentEvent.deleteMany({ booking: { $in: ids.bookings } });
      await Booking.deleteMany({ _id: { $in: ids.bookings } });
      await Vehicle.deleteMany({ _id: { $in: ids.vehicles } });
    } finally {
      await mongoose.disconnect();
    }
  });

  const start = Date.now() + 60 * 24 * HOUR;
  for (let round = 0; round < ROUNDS; round += 1) {
    const vehicle = await Vehicle.create({
      name: 'Race test car', brand: 'Test', pricePerHour: 100000, location: 'Test',
      seats: 4, transmission: 'Số tự động', fuelType: 'Xăng'
    });
    ids.vehicles.push(vehicle._id);

    const orders = [];
    for (const offset of [0, 10]) {
      const booking = await Booking.create({
        vehicle: vehicle._id,
        pickupDate: new Date(start + offset * HOUR), returnDate: new Date(start + (offset + 24) * HOUR),
        originalAmount: 2000000, finalAmount: 2000000
      });
      ids.bookings.push(booking._id);
      const orderId = `${booking._id}_HOLD`;
      await registerVnpayOrder({ booking, orderId, amount: booking.holdFee });
      orders.push({
        bookingId: booking._id.toString(), orderId, amount: booking.holdFee, responseCode: '00',
        transactionNo: `TX-${booking._id}`, bankCode: 'TEST', payDate: '20261201070000'
      });
    }

    const results = await Promise.all(orders.map((order) => processVnpayCallback(order)));
    assert.deepEqual(results.map((r) => r.outcome).sort(), ['reconciliation_required', 'settled'], `round ${round}`);

    const after = await Booking.find({ vehicle: vehicle._id }).lean();
    assert.equal(after.filter((b) => b.status === 'confirmed' && b.paymentStatus === 'paid').length, 1);
    const flagged = after.find((b) => b.needsReview);
    assert.equal(flagged.reviewReason, 'vehicle_not_available');
    // Tiền của khách đến sau vẫn phải được ghi sổ để đối soát/hoàn tiền.
    assert.ok(await BookingPaymentRecord.countDocuments({ booking: flagged._id }) > 0);
  }
});
