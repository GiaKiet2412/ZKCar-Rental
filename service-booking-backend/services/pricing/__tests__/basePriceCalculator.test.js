import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateBlockPrice } from '../basePriceCalculator.js';
import { PRICING_ERROR_CODES } from '../errors.js';

test('calculates Fixed Integer Half-Up block prices', () => {
  const cases = [
    [100_000, 50_000], [100_001, 50_001], [100_002, 50_001],
    [100_003, 50_002], [0, 0], [1, 1], [Number.MAX_SAFE_INTEGER, 4_503_599_627_370_496],
  ];
  for (const [hourlyPrice, expectedBlockPrice] of cases) {
    assert.equal(calculateBlockPrice(hourlyPrice), expectedBlockPrice);
  }
});

test('rejects negative, decimal, non-number and unsafe hourly prices', () => {
  for (const value of [-1, 1.25, '1000', Number.MAX_SAFE_INTEGER + 1, Number.NaN, Infinity, null]) {
    assert.throws(() => calculateBlockPrice(value), (error) => error.code === PRICING_ERROR_CODES.INVALID_BASE_PRICE);
  }
});
