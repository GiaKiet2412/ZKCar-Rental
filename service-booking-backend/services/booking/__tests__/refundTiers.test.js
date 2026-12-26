import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_REFUND_POLICY, MAX_REFUND_TIERS, validateRefundPolicy } from '../refundTiers.js';
import { buildRefundPreview } from '../refundPolicy.js';

const HOUR = 60 * 60 * 1000;
const tier = (minHoursBefore, feePercent) => ({ minHoursBefore, feePercent });
const now = new Date('2026-12-01T00:00:00Z');
const at = (ms) => new Date(now.getTime() + ms);
const run = ({ pickupIn = 100 * HOUR, paidAgo = 48 * HOUR, cause = 'customer', policy = DEFAULT_REFUND_POLICY } = {}) => buildRefundPreview({
  booking: { status: 'confirmed', paymentStatus: 'paid', ledgerVersion: 1, finalAmount: 1000000, pickupDate: at(pickupIn), paidAt: at(-paidAgo) },
  records: [{ _id: 'a', component: 'rental', type: 'payment', status: 'completed', method: 'vnpay', amount: 1000000 }],
  now, cause, policy
});
const fee = (args) => { const result = run(args); return result.ok ? result.preview.cancellationFee : result.code; };

test('default policy: free in the first hour or 24h ahead, 20% inside 24h, no-show 100%, fault 0%', () => {
  assert.equal(fee({ pickupIn: 24 * HOUR }), 0);
  assert.equal(fee({ pickupIn: 24 * HOUR - 1 }), 200000);
  assert.equal(fee({ pickupIn: HOUR, paidAgo: HOUR }), 0);
  assert.equal(fee({ pickupIn: HOUR, paidAgo: HOUR + 1 }), 200000);
  assert.equal(fee({ pickupIn: -1, paidAgo: 1 }), 'pickup_time_passed');
  assert.equal(fee({ cause: 'no_show', pickupIn: -HOUR + 1 }), 'no_show_too_early');
  // No-show không được hưởng 1 giờ miễn phí.
  assert.equal(fee({ cause: 'no_show', pickupIn: -HOUR, paidAgo: 1 }), 1000000);
  for (const cause of ['owner', 'system']) assert.equal(fee({ cause, pickupIn: -HOUR }), 0);
});

test('every configured value changes the result', () => {
  const { policy } = validateRefundPolicy({
    graceHours: 0, tiers: [tier(0, 40), tier(72, 10)], noShowAfterHours: 2, noShowFeePercent: 60, faultFeePercent: 5
  });
  assert.equal(fee({ policy, paidAgo: 1 }), 100000);
  assert.equal(fee({ policy, pickupIn: 71 * HOUR }), 400000);
  assert.equal(fee({ policy, cause: 'no_show', pickupIn: -2 * HOUR + 1 }), 'no_show_too_early');
  assert.equal(fee({ policy, cause: 'no_show', pickupIn: -2 * HOUR }), 600000);
  assert.equal(fee({ policy, cause: 'owner' }), 50000);
});

test('tiers are sorted, unknown fields dropped, D2a refund percentages converted', () => {
  const { policy } = validateRefundPolicy({ tiers: [{ ...tier(0, 100), extra: 1 }, { minHoursBefore: 48, refundPercent: 90 }] });
  assert.deepEqual(policy, { ...DEFAULT_REFUND_POLICY, tiers: [tier(48, 10), tier(0, 100)] });
});

test('invalid policies are rejected', () => {
  const tiers = [undefined, null, {}, [], [null], [tier(24, 0)],
    [tier(-1, 50), tier(0, 0)], [tier(1.5, 50), tier(0, 0)], [tier('24', 50), tier(0, 0)],
    [tier(0, -1)], [tier(0, 101)], [tier(0, 50.5)], [tier(0, '80')], [tier(0, NaN)],
    [tier(0, 80), tier(24, 0), tier(24, 10)],
    Array.from({ length: MAX_REFUND_TIERS + 1 }, (_, index) => tier(index, 50))];
  for (const input of tiers) assert.equal(validateRefundPolicy({ tiers: input }).ok, false, JSON.stringify(input));
  for (const extra of [{ graceHours: -1 }, { graceHours: 1.5 }, { noShowAfterHours: '1' }, { noShowFeePercent: 101 }, { faultFeePercent: -1 }]) {
    assert.equal(validateRefundPolicy({ tiers: [tier(0, 0)], ...extra }).ok, false, JSON.stringify(extra));
  }
});

test('the fee is charged on the contract amount and never beyond what was collected', () => {
  const view = (collected, args = {}) => {
    const { preview } = buildRefundPreview({
      booking: { status: 'confirmed', paymentStatus: 'paid', ledgerVersion: 1, finalAmount: 2000000, pickupDate: at(HOUR), paidAt: at(-48 * HOUR) },
      records: [{ _id: 'a', component: 'rental', type: 'payment', status: 'completed', method: 'vnpay', amount: collected }],
      now, policy: DEFAULT_REFUND_POLICY, ...args
    });
    return [preview.policyFee, preview.cancellationFee, preview.refundAmount];
  };
  assert.deepEqual(view(2000000), [400000, 400000, 1600000]);
  assert.deepEqual(view(500000), [400000, 400000, 100000]);
  assert.deepEqual(view(300000), [400000, 300000, 0]);
  assert.deepEqual(view(500000, { cause: 'owner' }), [0, 0, 500000]);
});

test('a handed-over booking is never treated as a cancellation', () => {
  for (const cause of ['customer', 'owner', 'system', 'no_show']) {
    const result = buildRefundPreview({
      booking: { status: 'confirmed', handedOverAt: now, paymentStatus: 'paid', ledgerVersion: 1, finalAmount: 1, pickupDate: now },
      records: [], now, cause, policy: DEFAULT_REFUND_POLICY
    });
    assert.equal(result.code, 'booking_not_cancellable', cause);
  }
});
