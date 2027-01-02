import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import mongoose from 'mongoose';
import Discount from '../../models/Discount.js';
import discountRoutes from '../../routes/discountRoutes.js';
import { getAvailableDiscounts, validateDiscount } from '../discountController.js';

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;
const HOUR = 60 * 60 * 1000;

const call = async (handler, req) => {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  await handler(req, res);
  return res;
};

test('public discount APIs exclude coupons with invalid values', { skip: !uri }, async (t) => {
  const databaseName = new URL(uri).pathname.replace(/^\/+/, '');
  if (!/test/i.test(databaseName)) throw new Error('Replica Set test URI must target a dedicated test database.');
  await mongoose.connect(uri);
  await Discount.init();

  // Đi qua router thật để kiểm tra cả optionalAuth với khách vãng lai.
  const app = express();
  app.use(express.json());
  app.use('/api/discounts', discountRoutes);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/discounts`;

  const prefix = `E2PUB-${new mongoose.Types.ObjectId()}`.toUpperCase();
  t.after(async () => {
    server.close();
    try {
      await Discount.deleteMany({ code: { $regex: `^${prefix}` } });
    } finally {
      await mongoose.disconnect();
    }
  });

  // Ghi thẳng vào collection để giả lập dữ liệu cũ, bỏ qua validation của Admin.
  const insert = async (name, fields) => {
    const code = `${prefix}-${name}`.toUpperCase();
    await Discount.collection.insertOne({
      code, quantity: 5, isActive: true, minOrderAmount: 0,
      validFrom: new Date(Date.now() - HOUR), validTo: new Date(Date.now() + HOUR), ...fields
    });
    return code;
  };

  const invalid = [];
  for (const [name, fields] of [
    ['negative-value', { discountType: 'amount', discountValue: -1000 }],
    ['percent-over-100', { discountType: 'percent', discountValue: 101 }],
    ['negative-max', { discountType: 'percent', discountValue: 10, maxDiscountAmount: -1 }],
    ['text-max', { discountType: 'percent', discountValue: 10, maxDiscountAmount: 'abc' }]
  ]) invalid.push([name, await insert(name, fields)]);

  // Số mong đợi trên đơn 800.000đ theo cách tính hiện tại của /validate (chưa giới hạn theo tổng tiền).
  const valid = [
    [await insert('percent', { discountType: 'percent', discountValue: 10 }), 80000],
    [await insert('capped', { discountType: 'percent', discountValue: 50, maxDiscountAmount: 30000 }), 30000],
    [await insert('fixed', { discountType: 'amount', discountValue: 900000 }), 900000],
    [await insert('full', { discountType: 'percent', discountValue: 100 }), 800000]
  ];

  const pickup = Date.now() + 30 * 24 * HOUR;
  const payload = (code) => ({
    code, totalAmount: 800000,
    pickupDate: new Date(pickup).toISOString(), returnDate: new Date(pickup + 24 * HOUR).toISOString()
  });

  for (const [who, user] of [['guest', undefined], ['signed-in user', { _id: new mongoose.Types.ObjectId() }]]) {
    await t.test(`available lists only valid coupons for a ${who}`, async () => {
      const res = await call(getAvailableDiscounts, { user });
      assert.equal(res.statusCode, 200);
      const codes = res.body.map((d) => d.code);
      for (const [code] of valid) assert.ok(codes.includes(code), code);
      for (const [, code] of invalid) assert.ok(!codes.includes(code), code);
    });

    for (const [name, code] of invalid) {
      await t.test(`validate rejects ${name} for a ${who}`, async () => {
        const res = await call(validateDiscount, { user, body: payload(code) });
        assert.equal(res.statusCode, 400);
        assert.deepEqual(res.body, { valid: false, message: 'Mã giảm giá có cấu hình không hợp lệ' });
      });
    }

    await t.test(`validate keeps the current result for valid coupons for a ${who}`, async () => {
      for (const [code, expected] of valid) {
        const res = await call(validateDiscount, { user, body: payload(code) });
        assert.equal(res.statusCode, 200, JSON.stringify(res.body));
        assert.equal(res.body.valid, true);
        assert.equal(res.body.discount.code, code);
        assert.equal(res.body.discount.discountAmount, expected);
        assert.deepEqual(Object.keys(res.body.discount),
          ['_id', 'code', 'description', 'discountType', 'discountValue', 'discountAmount']);
      }
    });
  }

  await t.test('routes behave the same over HTTP for a guest', async () => {
    const listed = await (await fetch(`${base}/available`)).json();
    assert.ok(listed.some((d) => d.code === valid[0][0]));
    assert.ok(!listed.some((d) => invalid.some(([, code]) => code === d.code)));

    const post = (code) => fetch(`${base}/validate`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload(code))
    });
    assert.equal((await post(valid[0][0])).status, 200);
    assert.equal((await post(invalid[0][1])).status, 400);
  });
});
