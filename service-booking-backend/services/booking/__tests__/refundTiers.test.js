import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_REFUND_TIERS, MAX_REFUND_TIERS, validateRefundTiers } from '../refundTiers.js';

const tier = (minHoursBefore, refundPercent) => ({ minHoursBefore, refundPercent });

test('the default is 100% from 24 hours and 80% below, and is itself valid', () => {
  const result = validateRefundTiers(DEFAULT_REFUND_TIERS);
  assert.deepEqual(result.tiers, [tier(24, 100), tier(0, 80)]);
});

test('valid tiers are sorted and stripped of unknown fields', () => {
  const result = validateRefundTiers([{ ...tier(0, 0), extra: 1 }, tier(48, 100), tier(5, 50)]);
  assert.deepEqual(result.tiers, [tier(48, 100), tier(5, 50), tier(0, 0)]);
});

test('invalid tiers are rejected', () => {
  const bad = [
    undefined, null, {}, [], [null], [tier(24, 100)],
    [tier(-1, 50), tier(0, 0)], [tier(1.5, 50), tier(0, 0)], [tier('24', 50), tier(0, 0)],
    [tier(0, -1)], [tier(0, 101)], [tier(0, 50.5)], [tier(0, '80')], [tier(0, NaN)],
    [tier(0, 80), tier(24, 100), tier(24, 90)],
    Array.from({ length: MAX_REFUND_TIERS + 1 }, (_, index) => tier(index, 50))
  ];
  for (const input of bad) assert.equal(validateRefundTiers(input).ok, false, JSON.stringify(input));
});
