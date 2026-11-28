import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateBillableBlocks,
  calculatePlannedDurationMinutes,
  DEFAULT_BILLING_INCREMENT_MINUTES,
} from '../durationCalculator.js';
import { PRICING_ERROR_CODES } from '../errors.js';

function assertDomainError(fn, code) {
  assert.throws(fn, (error) => error.code === code);
}

test('planned duration rounds any partial minute upward', () => {
  const cases = [
    [1, 1], [59_999, 1], [60_000, 1], [60_001, 2],
    [29 * 60_000 + 59_000, 30], [30 * 60_000, 30],
    [30 * 60_000 + 1, 31], [60 * 60_000 + 1, 61],
  ];

  for (const [elapsedMs, expectedMinutes] of cases) {
    assert.equal(calculatePlannedDurationMinutes(0, elapsedMs), expectedMinutes);
  }
});

test('planned duration accepts Date instants', () => {
  assert.equal(calculatePlannedDurationMinutes(new Date(0), new Date(60_001)), 2);
});

test('equal or reversed timestamps are rejected', () => {
  assertDomainError(() => calculatePlannedDurationMinutes(100, 100), PRICING_ERROR_CODES.INVALID_DURATION);
  assertDomainError(() => calculatePlannedDurationMinutes(101, 100), PRICING_ERROR_CODES.INVALID_DURATION);
});

test('invalid timestamps are rejected', () => {
  assertDomainError(() => calculatePlannedDurationMinutes('1970-01-01T00:00:00Z', 1), PRICING_ERROR_CODES.INVALID_TIMESTAMP);
  assertDomainError(() => calculatePlannedDurationMinutes(new Date(Number.NaN), 1), PRICING_ERROR_CODES.INVALID_TIMESTAMP);
  assertDomainError(() => calculatePlannedDurationMinutes(Number.NaN, 1), PRICING_ERROR_CODES.INVALID_TIMESTAMP);
});

test('billing blocks use ceiling division with default 30-minute increment', () => {
  assert.equal(DEFAULT_BILLING_INCREMENT_MINUTES, 30);
  const cases = [[1, 1], [29, 1], [30, 1], [31, 2], [60, 2], [61, 3]];
  for (const [minutes, expectedBlocks] of cases) {
    assert.equal(calculateBillableBlocks(minutes), expectedBlocks);
  }
});

test('invalid durations and billing increments are rejected', () => {
  for (const duration of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assertDomainError(() => calculateBillableBlocks(duration), PRICING_ERROR_CODES.INVALID_DURATION);
  }
  for (const increment of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assertDomainError(() => calculateBillableBlocks(30, increment), PRICING_ERROR_CODES.INVALID_BILLING_INCREMENT);
  }
});
