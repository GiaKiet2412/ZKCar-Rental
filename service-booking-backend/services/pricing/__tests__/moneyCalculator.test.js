import test from 'node:test';
import assert from 'node:assert/strict';
import { roundHalfUpInteger, toMoneyBigInt, toSafeIntegerNumber } from '../moneyCalculator.js';
import { PRICING_ERROR_CODES } from '../errors.js';

test('roundHalfUpInteger rounds exact halves upward using integer arithmetic', () => {
  assert.equal(roundHalfUpInteger(1, 2), 1);
  assert.equal(roundHalfUpInteger(3, 2), 2);
  assert.equal(roundHalfUpInteger(5, 2), 3);
  assert.equal(roundHalfUpInteger(4, 2), 2);
  assert.equal(roundHalfUpInteger(1n, 2n), 1);
  assert.throws(() => roundHalfUpInteger(10n ** 30n, 2n), (error) => error.code === PRICING_ERROR_CODES.AMOUNT_OVERFLOW);
});

test('rejects invalid denominator and negative/non-integer inputs', () => {
  assert.throws(() => roundHalfUpInteger(1, 0), (error) => error.code === PRICING_ERROR_CODES.INVALID_DENOMINATOR);
  assert.throws(() => roundHalfUpInteger(1, -2), (error) => error.code === PRICING_ERROR_CODES.INVALID_MONEY_INPUT);
  assert.throws(() => roundHalfUpInteger(-1, 2), (error) => error.code === PRICING_ERROR_CODES.INVALID_MONEY_INPUT);
  assert.throws(() => roundHalfUpInteger(1.5, 2), (error) => error.code === PRICING_ERROR_CODES.INVALID_MONEY_INPUT);
});

test('validates VND amounts before BigInt conversion', () => {
  assert.equal(toMoneyBigInt(123), 123n);
  for (const value of [-1, 1.2, '123', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => toMoneyBigInt(value), (error) => error.code === PRICING_ERROR_CODES.INVALID_MONEY_INPUT);
  }
});

test('safe conversion rejects BigInt values outside Number safe range', () => {
  assert.equal(toSafeIntegerNumber(BigInt(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER);
  assert.throws(() => toSafeIntegerNumber(BigInt(Number.MAX_SAFE_INTEGER) + 1n), (error) => error.code === PRICING_ERROR_CODES.AMOUNT_OVERFLOW);
});
