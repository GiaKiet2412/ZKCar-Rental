import { PRICING_ERROR_CODES, PricingDomainError } from './errors.js';
import { normalizeDiscountTiers } from './tierDiscountCalculator.js';
import { DEFAULT_BILLING_INCREMENT_MINUTES } from './durationCalculator.js';

export const PRICING_POLICY_TYPES = Object.freeze({
  MARGINAL_DISCOUNT: 'MARGINAL_DISCOUNT',
});
export const PRICING_CALCULATION_MODES = Object.freeze({
  PER_BOOKING: 'PER_BOOKING',
  CUMULATIVE: 'CUMULATIVE',
});

/**
 * Validate a generic marginal-discount policy. Discount rates and tier ranges
 * are policy data; no production rates or boundaries are supplied here.
 *
 * maxDiscountAmountVnd is an absolute VND ceiling on the aggregate discount
 * for this calculation (not a persistent or cross-calculation cap).
 */
export function validatePricingPolicy(policy) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    throw policyError('Pricing policy must be an object.');
  }
  assertAllowedKeys(policy, ['policyType', 'calculationMode', 'billingIncrementMinutes', 'tiers', 'constraints'], 'policy');

  const { policyType, calculationMode, billingIncrementMinutes, tiers } = policy;
  if (policyType !== PRICING_POLICY_TYPES.MARGINAL_DISCOUNT) {
    throw new PricingDomainError(PRICING_ERROR_CODES.UNSUPPORTED_POLICY_TYPE, 'Only MARGINAL_DISCOUNT policies are supported.');
  }
  if (!Object.values(PRICING_CALCULATION_MODES).includes(calculationMode)) {
    throw new PricingDomainError(PRICING_ERROR_CODES.UNSUPPORTED_CALCULATION_MODE, 'Calculation mode must be PER_BOOKING or CUMULATIVE.');
  }
  if (billingIncrementMinutes !== DEFAULT_BILLING_INCREMENT_MINUTES) {
    throw new PricingDomainError(PRICING_ERROR_CODES.INVALID_BILLING_INCREMENT, `billingIncrementMinutes must be ${DEFAULT_BILLING_INCREMENT_MINUTES} for this pricing engine version.`);
  }

  if (Array.isArray(tiers)) {
    tiers.forEach((tier, index) => {
      if (tier && typeof tier === 'object' && !Array.isArray(tier)) {
        assertAllowedKeys(tier, ['startBlock', 'endBlock', 'discountRateNumerator', 'discountRateDenominator'], `tiers[${index}]`);
      }
    });
  }
  const normalizedTiers = normalizeDiscountTiers(tiers);
  const constraints = policy.constraints === undefined ? {} : policy.constraints;
  if (!constraints || typeof constraints !== 'object' || Array.isArray(constraints)) {
    throw policyError('constraints must be an object when provided.');
  }
  assertAllowedKeys(constraints, ['minElapsedDurationMinutes', 'minBillableBlocks', 'maxElapsedDurationMinutes', 'maxDiscountAmountVnd'], 'constraints');

  const {
    minElapsedDurationMinutes,
    minBillableBlocks,
    maxElapsedDurationMinutes,
    maxDiscountAmountVnd,
  } = constraints;

  if (minElapsedDurationMinutes !== undefined && (!Number.isSafeInteger(minElapsedDurationMinutes) || minElapsedDurationMinutes <= 0)) {
    throw policyError('minElapsedDurationMinutes must be a positive safe integer.');
  }
  if (minBillableBlocks !== undefined && (!Number.isSafeInteger(minBillableBlocks) || minBillableBlocks <= 0)) {
    throw policyError('minBillableBlocks must be a positive safe integer.');
  }
  if (maxElapsedDurationMinutes !== undefined && (!Number.isSafeInteger(maxElapsedDurationMinutes) || maxElapsedDurationMinutes <= 0)) {
    throw policyError('maxElapsedDurationMinutes must be a positive safe integer.');
  }
  if (maxDiscountAmountVnd !== undefined && (!Number.isSafeInteger(maxDiscountAmountVnd) || maxDiscountAmountVnd < 0)) {
    throw policyError('maxDiscountAmountVnd must be a non-negative safe integer VND amount.');
  }
  if (minElapsedDurationMinutes !== undefined && maxElapsedDurationMinutes !== undefined
      && minElapsedDurationMinutes > maxElapsedDurationMinutes) {
    throw policyError('Minimum elapsed duration cannot exceed maximum elapsed duration.');
  }

  return {
    policyType,
    calculationMode,
    billingIncrementMinutes,
    tiers: normalizedTiers,
    constraints: { ...constraints },
  };
}

function assertAllowedKeys(value, allowedKeys, label) {
  for (const key of Object.keys(value)) {
    if (!allowedKeys.includes(key)) {
      throw policyError(`Unsupported ${label} field: ${key}.`);
    }
  }
}

function policyError(message) {
  return new PricingDomainError(PRICING_ERROR_CODES.INVALID_POLICY_CONFIGURATION, message);
}
