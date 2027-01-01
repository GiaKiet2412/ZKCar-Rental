import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Booking from '../../models/Booking.js';
import CouponReservation from '../../models/CouponReservation.js';
import Discount from '../../models/Discount.js';
import Vehicle from '../../models/Vehicle.js';
import { enforceServerQuote } from '../../middleware/enforceServerQuote.js';
import { createBooking } from '../bookingController.js';

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const HOUR = 60 * 60 * 1000;

const makeRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
};

test('createBooking keeps the coupon discount within the booking total (MongoDB Replica Set)', { skip: !uri }, async (t) => {
  const databaseName = new URL(uri).pathname.replace(/^\/+/, '');
  if (!/test/i.test(databaseName)) throw new Error('Replica Set test URI must target a dedicated test database.');
  await mongoose.connect(uri);
  await Promise.all([Booking.init(), Discount.init(), CouponReservation.init(), Vehicle.init()]);

  const vehicleId = new mongoose.Types.ObjectId();
  // Insert trực tiếp: quote chỉ đọc pricePerHour.
  await Vehicle.collection.insertOne({ _id: vehicleId, pricePerHour: 100000 });
  const discountIds = [];
  t.after(async () => {
    try {
      const ids = (await Booking.find({ vehicle: vehicleId }).select('_id')).map((b) => b._id);
      await CouponReservation.deleteMany({ booking: { $in: ids } });
      await Booking.deleteMany({ _id: { $in: ids } });
      await Discount.deleteMany({ _id: { $in: discountIds } });
      await Vehicle.deleteOne({ _id: vehicleId });
    } finally {
      await mongoose.disconnect();
    }
  });

  let n = 0;
  const makeCoupon = async (fields) => {
    const discount = await Discount.create({
      code: `E2-${vehicleId}-${++n}`, quantity: 5,
      validFrom: new Date(Date.now() - HOUR), validTo: new Date(Date.now() + HOUR), ...fields
    });
    discountIds.push(discount._id);
    return discount;
  };

  // Đi qua đúng chuỗi của route: server tính lại giá rồi mới tạo đơn. Có cả bảo hiểm, VAT và phí giao xe.
  const book = async (discountCode) => {
    const pickup = Date.now() + 30 * 24 * HOUR;
    const req = {
      body: {
        vehicleId: vehicleId.toString(),
        pickupDate: new Date(pickup).toISOString(), returnDate: new Date(pickup + 24 * HOUR).toISOString(),
        pickupType: 'delivery', deliveryLocation: 'Quận 1', selfReturn: false, insurancePlan: 'premium',
        discountCode, guestInfo: { name: 'Test', email: 'e2@example.com', phone: '0900000000' }
      }
    };
    const res = makeRes();
    await enforceServerQuote(req, res, () => createBooking(req, res));
    assert.equal(res.statusCode, 201, JSON.stringify(res.body));
    const { originalAmount, insuranceFee, deliveryFee, VAT } = res.body.booking;
    const stored = await Booking.findById(res.body.booking._id);
    return { res, stored, rent: originalAmount, total: originalAmount + insuranceFee + deliveryFee + VAT };
  };

  const plain = await book();
  const { rent, total } = plain;

  await t.test('booking without a coupon is unchanged', () => {
    assert.ok(total > rent);
    assert.equal(plain.stored.discountAmount, 0);
    assert.equal(plain.stored.finalAmount, total);
    assert.equal(plain.res.body.discountApplied, null);
  });

  const cases = [
    ['normal fixed amount', { discountType: 'amount', discountValue: 100000 }, 100000],
    // Chính sách hiện tại: mã cố định được trừ vào cả phí, không chỉ tiền thuê.
    ['fixed amount above rent but below total', { discountType: 'amount', discountValue: rent + 1000 }, rent + 1000],
    ['fixed amount equal to total', { discountType: 'amount', discountValue: total }, total],
    ['fixed amount above total', { discountType: 'amount', discountValue: total + 1 }, total],
    ['normal percent of rent', { discountType: 'percent', discountValue: 10 }, Math.round(rent * 0.1)],
    ['percent limited by maxDiscountAmount', { discountType: 'percent', discountValue: 50, maxDiscountAmount: 30000 }, 30000],
    ['percent 100 stays based on rent', { discountType: 'percent', discountValue: 100 }, rent],
    ['percent above 100 without a max', { discountType: 'percent', discountValue: 1000 }, total],
    ['maxDiscountAmount above total', { discountType: 'percent', discountValue: 1000, maxDiscountAmount: total * 5 }, total],
    ['negative fixed amount', { discountType: 'amount', discountValue: -50000 }, 0],
    ['negative percent', { discountType: 'percent', discountValue: -10 }, 0]
  ];

  for (const [name, fields, expected] of cases) {
    await t.test(name, async () => {
      const coupon = await makeCoupon(fields);
      const { res, stored } = await book(coupon.code);
      assert.equal(stored.discountAmount, expected);
      assert.equal(stored.finalAmount, total - expected);
      assert.ok(stored.finalAmount >= 0);
      assert.equal(res.body.discountApplied.amount, expected);
      assert.equal((await Discount.findById(coupon._id)).quantity, 4);
    });
  }
});
