import { PRICING_ERROR_CODES, PricingDomainError } from './errors.js';

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

/** Validate an integer VND amount before it enters monetary arithmetic. */
export function toMoneyBigInt(value, { code = PRICING_ERROR_CODES.INVALID_MONEY_INPUT, label = 'Amount' } = {}) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new PricingDomainError(code, `${label} must be a non-negative safe integer VND amount.`);
  }

  return BigInt(value);
}

/** Convert an integer result to Number only when it is exactly representable. */
export function toSafeIntegerNumber(value, { code = PRICING_ERROR_CODES.AMOUNT_OVERFLOW, label = 'Amount' } = {}) {
  if (typeof value !== 'bigint' || value < MIN_SAFE_BIGINT || value > MAX_SAFE_BIGINT) {
    throw new PricingDomainError(code, `${label} exceeds the JavaScript safe integer range.`);
  }

  return Number(value);
}

/**
 * Round a non-negative integer ratio to the nearest integer, with exact halves
 * rounded upward. Inputs may be safe integer Numbers or BigInts.
 */
export function roundHalfUpInteger(numerator, denominator) {
  const numeratorBigInt = toNonNegativeIntegerBigInt(numerator, 'Numerator');
  const denominatorBigInt = toNonNegativeIntegerBigInt(denominator, 'Denominator');

  if (denominatorBigInt === 0n) {
    throw new PricingDomainError(PRICING_ERROR_CODES.INVALID_DENOMINATOR, 'Denominator must be greater than zero.');
  }

  const rounded = (2n * numeratorBigInt + denominatorBigInt) / (2n * denominatorBigInt);
  return toSafeIntegerNumber(rounded);
}

function toNonNegativeIntegerBigInt(value, label) {
  if (typeof value === 'bigint') {
    if (value < 0n) {
      throw new PricingDomainError(PRICING_ERROR_CODES.INVALID_MONEY_INPUT, `${label} must be a non-negative integer.`);
    }
    return value;
  }

  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new PricingDomainError(PRICING_ERROR_CODES.INVALID_MONEY_INPUT, `${label} must be a non-negative safe integer.`);
  }

  return BigInt(value);
}
