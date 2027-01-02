import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Discount from '../../models/Discount.js';
import { createDiscount, updateDiscount } from '../discountController.js';

// Requires a MongoDB Replica Set: MONGODB_REPLICA_SET_TEST_URI.
const uri = process.env.MONGODB_REPLICA_SET_TEST_URI;

const call = async (handler, req) => {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  await handler(req, res);
  return res;
};

test('Admin create/update reject invalid coupon values', { skip: !uri }, async (t) => {
  const databaseName = new URL(uri).pathname.replace(/^\/+/, '');
  if (!/test/i.test(databaseName)) throw new Error('Replica Set test URI must target a dedicated test database.');
  await mongoose.connect(uri);
  await Discount.init();

  const prefix = `E2ADM-${new mongoose.Types.ObjectId()}`.toUpperCase();
  t.after(async () => {
    try {
      await Discount.deleteMany({ code: { $regex: `^${prefix}` } });
    } finally {
      await mongoose.disconnect();
    }
  });

  let n = 0;
  const body = (fields) => ({
    code: `${prefix}-${++n}`, discountType: 'percent', discountValue: 10, quantity: 5,
    validFrom: '2026-01-01', validTo: '2030-01-01', ...fields
  });

  const invalid = [
    ['negative amount', { discountType: 'amount', discountValue: -1 }],
    ['negative percent', { discountValue: -1 }],
    ['percent above 100', { discountValue: 101 }],
    ['negative maxDiscountAmount', { maxDiscountAmount: -1 }],
    ['non-numeric discountValue', { discountValue: 'abc' }],
    ['empty discountValue', { discountValue: '' }],
    ['non-numeric maxDiscountAmount', { maxDiscountAmount: 'abc' }],
    ['unknown discountType', { discountType: 'other' }]
  ];

  for (const [name, fields] of invalid) {
    await t.test(`create and update reject ${name}`, async () => {
      const bad = body(fields);
      const created = await call(createDiscount, { body: bad });
      assert.equal(created.statusCode, 400, JSON.stringify(created.body));
      assert.equal(await Discount.countDocuments({ code: bad.code }), 0);

      const existing = await Discount.create(body({ maxDiscountAmount: 1000 }));
      const updated = await call(updateDiscount, { params: { id: existing.id }, body: fields });
      assert.equal(updated.statusCode, 400, JSON.stringify(updated.body));
      assert.deepEqual((await Discount.findById(existing.id)).toObject(), existing.toObject());
    });
  }

  await t.test('boundary values are accepted on create and update', async () => {
    for (const fields of [
      { discountValue: 0 }, { discountValue: 100 }, { discountValue: '25' },
      { maxDiscountAmount: 0 }, { discountType: 'amount', discountValue: 500000 }
    ]) {
      const created = await call(createDiscount, { body: body(fields) });
      assert.equal(created.statusCode, 201, JSON.stringify(created.body));
      const updated = await call(updateDiscount, { params: { id: String(created.body.discount._id) }, body: fields });
      assert.equal(updated.statusCode, 200, JSON.stringify(updated.body));
    }
  });

  await t.test('partial update is checked against the merged coupon', async () => {
    const fixed = await Discount.create(body({ discountType: 'amount', discountValue: 50000 }));
    const res = await call(updateDiscount, { params: { id: fixed.id }, body: { discountType: 'percent' } });
    assert.equal(res.statusCode, 400);
    assert.equal((await Discount.findById(fixed.id)).discountType, 'amount');
  });

  await t.test('update operators cannot bypass the check', async () => {
    const coupon = await Discount.create(body({}));
    await call(updateDiscount, { params: { id: coupon.id }, body: { $inc: { discountValue: -100 } } });
    assert.equal((await Discount.findById(coupon.id)).discountValue, 10);
  });

  await t.test('invalid legacy coupon can be repaired', async () => {
    const coupon = await Discount.create(body({ discountValue: 500 }));
    const res = await call(updateDiscount, { params: { id: coupon.id }, body: { discountValue: 50 } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.discount.discountValue, 50);
  });

  await t.test('unknown id still returns 404', async () => {
    const res = await call(updateDiscount, { params: { id: String(new mongoose.Types.ObjectId()) }, body: {} });
    assert.equal(res.statusCode, 404);
  });
});
