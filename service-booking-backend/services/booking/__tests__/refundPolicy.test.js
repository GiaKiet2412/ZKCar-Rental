import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRefundPreview } from '../refundPolicy.js';

const HOUR = 60 * 60 * 1000;
// Tỷ lệ chỉ dùng cho test; hệ thống không có tỷ lệ mặc định.
const TIERS = [{ minHoursBefore: 24, refundPercent: 100 }, { minHoursBefore: 0, refundPercent: 80 }];
const now = new Date('2026-12-01T00:00:00Z');
const after = (ms) => new Date(now.getTime() + ms);
const booking = (extra = {}) => ({
  status: 'confirmed', paymentStatus: 'paid', ledgerVersion: 1, pickupDate: after(48 * HOUR), ...extra
});
const row = (id, amount, extra = {}) => ({
  _id: id, component: 'rental', type: 'payment', status: 'completed', method: 'vnpay', amount, occurredAt: after(-HOUR), ...extra
});
const run = (args) => buildRefundPreview({ booking: booking(), records: [row('a', 500000)], now, tiers: TIERS, ...args });
const amounts = (result) => result.preview.allocations.map((item) => [item.recordId, item.refundAmount]);

test('100% from 24 hours before pickup, 80% inside 24 hours', () => {
  const at = (ms) => run({ booking: booking({ pickupDate: after(ms) }) }).preview;
  assert.equal(at(24 * HOUR).refundAmount, 500000);
  const late = at(24 * HOUR - 1);
  assert.deepEqual([late.refundPercent, late.refundAmount, late.cancellationFee], [80, 400000, 100000]);
  assert.equal(at(1).refundAmount, 400000);
});

test('owner or system fault refunds 100% before pickup, whatever the customer tiers say', () => {
  for (const cause of ['owner', 'system']) {
    const result = run({ cause, booking: booking({ pickupDate: after(1) }), tiers: [{ minHoursBefore: 0, refundPercent: 0 }] });
    assert.deepEqual([result.preview.refundAmount, result.preview.cancellationFee], [500000, 0]);
  }
});

test('every cause is rejected at and after the pickup time', () => {
  for (const cause of ['customer', 'owner', 'system']) {
    assert.equal(run({ cause, booking: booking({ pickupDate: after(1) }) }).ok, true, cause);
    for (const ms of [0, -1, -48 * HOUR]) {
      assert.equal(run({ cause, booking: booking({ pickupDate: after(ms) }) }).code, 'pickup_time_passed', `${cause} ${ms}`);
    }
    for (const status of ['ongoing', 'completed']) {
      assert.equal(run({ cause, booking: booking({ status }) }).code, 'booking_not_cancellable', `${cause} ${status}`);
    }
  }
});

test('configured tiers decide the customer percentage at each boundary', () => {
  const tiers = [
    { minHoursBefore: 72, refundPercent: 90 },
    { minHoursBefore: 12, refundPercent: 50 },
    { minHoursBefore: 0, refundPercent: 0 }
  ];
  const at = (ms) => {
    const { preview } = run({ tiers, booking: booking({ pickupDate: after(ms) }) });
    return [preview.refundPercent, preview.minHoursBefore, preview.refundAmount];
  };
  assert.deepEqual(at(72 * HOUR), [90, 72, 450000]);
  assert.deepEqual(at(72 * HOUR - 1), [50, 12, 250000]);
  assert.deepEqual(at(12 * HOUR), [50, 12, 250000]);
  assert.deepEqual(at(12 * HOUR - 1), [0, 0, 0]);
});

test('several payments are refunded newest first; deposit, pending and failed rows are ignored', () => {
  const records = [
    row('hold', 500000, { occurredAt: after(-3 * HOUR) }),
    row('balance', 1500000, { method: 'cash' }),
    row('deposit', 3000000, { component: 'deposit' }),
    row('pending', 700000, { status: 'pending' }),
    row('failed', 700000, { status: 'failed' }),
    row('cancelled', 700000, { status: 'cancelled' })
  ];
  const full = run({ records });
  assert.equal(full.preview.rentalCollected, 2000000);
  assert.deepEqual(amounts(full), [['balance', 1500000], ['hold', 500000]]);
  // 80% = 1.600.000: khoản mới nhất hoàn hết trước, phí nằm ở khoản cũ nhất.
  const late = run({ records, booking: booking({ pickupDate: after(HOUR) }) });
  assert.deepEqual(amounts(late), [['balance', 1500000], ['hold', 100000]]);
  assert.equal(late.preview.cancellationFee, 400000);
});

test('existing pending or completed refunds are not counted twice', () => {
  const records = [
    row('a', 500000, { occurredAt: after(-3 * HOUR) }),
    row('b', 1000000),
    row('r1', 1000000, { type: 'refund', status: 'pending', parentRecord: 'b' }),
    row('r2', 100000, { type: 'refund', parentRecord: 'a' }),
    row('r3', 400000, { type: 'refund', status: 'failed', parentRecord: 'a' })
  ];
  const result = run({ records });
  assert.equal(result.preview.rentalRefunded, 1100000);
  assert.deepEqual(amounts(result), [['a', 400000]]);
  assert.equal(run({ records: [row('a', 1), row('r', 1, { type: 'refund', parentRecord: 'a' })] }).code, 'nothing_to_refund');
});

test('amounts are whole VND', () => {
  const result = run({ records: [row('a', 500001)], booking: booking({ pickupDate: after(HOUR) }) });
  assert.deepEqual([result.preview.refundAmount, result.preview.cancellationFee], [400001, 100000]);
});

test('bookings that cannot be previewed', () => {
  const code = (args) => run(args).code;
  assert.equal(code({ booking: booking({ needsReview: true }), cause: 'system' }), 'needs_review');
  assert.equal(code({ booking: booking({ status: 'cancelled' }) }), 'booking_already_cancelled');
  assert.equal(code({ booking: booking({ status: 'ongoing' }) }), 'booking_not_cancellable');
  assert.equal(code({ booking: booking({ status: 'completed' }) }), 'booking_not_cancellable');
  assert.equal(code({ hasReceivedPayment: true }), 'payment_processing');
  assert.equal(code({ booking: booking({ paymentStatus: 'pending' }) }), 'not_paid');
  assert.equal(code({ booking: booking({ paymentStatus: 'refunded' }) }), 'not_paid');
  assert.equal(code({ booking: booking({ ledgerVersion: undefined }) }), 'legacy_booking');
  assert.equal(code({ booking: booking({ pickupDate: now }) }), 'pickup_time_passed');
  assert.equal(code({ cause: 'other' }), 'invalid_cause');
});

test('without a configured policy only lessor or system fault can be previewed', () => {
  assert.equal(run({ tiers: [] }).code, 'policy_not_configured');
  assert.equal(buildRefundPreview({ booking: booking(), records: [row('a', 500000)], now }).code, 'policy_not_configured');
  for (const cause of ['owner', 'system']) {
    assert.equal(run({ cause, tiers: [] }).preview.refundAmount, 500000);
  }
});
