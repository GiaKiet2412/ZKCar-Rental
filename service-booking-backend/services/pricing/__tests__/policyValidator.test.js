import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePricingPolicy, PRICING_POLICY_TYPES, PRICING_CALCULATION_MODES } from '../policyValidator.js';
import { PRICING_ERROR_CODES } from '../errors.js';

const tiers = [
  { startBlock: 1, endBlock: 8, discountRateNumerator: 0, discountRateDenominator: 1 },
  { startBlock: 9, endBlock: 16, discountRateNumerator: 1, discountRateDenominator: 10 },
  { startBlock: 17, endBlock: 24, discountRateNumerator: 1, discountRateDenominator: 5 },
  { startBlock: 25, endBlock: null, discountRateNumerator: 3, discountRateDenominator: 10 },
];
const valid = () => ({ policyType: PRICING_POLICY_TYPES.MARGINAL_DISCOUNT, calculationMode: PRICING_CALCULATION_MODES.PER_BOOKING, billingIncrementMinutes: 30, tiers });

function code(fn, expected) {
  assert.throws(fn, error => error.code === expected);
}

test('accepts configurable Option A fixture without treating it as a production policy', () => {
  const policy = validatePricingPolicy(valid());
  assert.deepEqual(policy.tiers.map(tier => [tier.startBlock, tier.endBlock]), [[1,8],[9,16],[17,24],[25,null]]);
  assert.equal(policy.billingIncrementMinutes, 30);
});

test('rejects non-object and missing/unsupported required fields', () => {
  code(() => validatePricingPolicy(null), PRICING_ERROR_CODES.INVALID_POLICY_CONFIGURATION);
  code(() => validatePricingPolicy({ ...valid(), policyType: 'DYNAMIC' }), PRICING_ERROR_CODES.UNSUPPORTED_POLICY_TYPE);
  code(() => validatePricingPolicy({ ...valid(), calculationMode: 'RETROACTIVE' }), PRICING_ERROR_CODES.UNSUPPORTED_CALCULATION_MODE);
  code(() => validatePricingPolicy({ ...valid(), billingIncrementMinutes: 0 }), PRICING_ERROR_CODES.INVALID_BILLING_INCREMENT);
  code(() => validatePricingPolicy({ ...valid(), billingIncrementMinutes: 60 }), PRICING_ERROR_CODES.INVALID_BILLING_INCREMENT);
  code(() => validatePricingPolicy({ ...valid(), tiers: undefined }), PRICING_ERROR_CODES.INVALID_TIER_CONFIGURATION);
});

test('rejects invalid numeric constraints and contradictory duration bounds', () => {
  for (const constraints of [
    { minElapsedDurationMinutes: 0 },
    { minElapsedDurationMinutes: 1.5 },
    { minBillableBlocks: -1 },
    { maxElapsedDurationMinutes: 0 },
    { maxDiscountAmountVnd: -1 },
    { maxDiscountAmountVnd: 1.2 },
    { minElapsedDurationMinutes: 120, maxElapsedDurationMinutes: 60 },
    [],
  ]) {
    code(() => validatePricingPolicy({ ...valid(), constraints }), PRICING_ERROR_CODES.INVALID_POLICY_CONFIGURATION);
  }
});

test('rejects tier overlap, gap, ordering collision and invalid rates', () => {
  code(() => validatePricingPolicy({ ...valid(), tiers: [
    { ...tiers[0], endBlock: 9 }, { ...tiers[1] },
    { ...tiers[2] }, { ...tiers[3] },
  ] }), PRICING_ERROR_CODES.INVALID_TIER_CONFIGURATION);
  code(() => validatePricingPolicy({ ...valid(), tiers: [
    { ...tiers[0], endBlock: 7 }, { ...tiers[1] },
    { ...tiers[2] }, { ...tiers[3] },
  ] }), PRICING_ERROR_CODES.INVALID_TIER_CONFIGURATION);
  code(() => validatePricingPolicy({ ...valid(), tiers: [
    { ...tiers[0], discountRateNumerator: 2, discountRateDenominator: 1 },
    ...tiers.slice(1),
  ] }), PRICING_ERROR_CODES.INVALID_DISCOUNT_RATE);
});

test('rejects unknown policy, tier and constraint fields instead of silently ignoring them', () => {
  code(() => validatePricingPolicy({ ...valid(), billingIncrementMinute: 30 }), PRICING_ERROR_CODES.INVALID_POLICY_CONFIGURATION);
  code(() => validatePricingPolicy({ ...valid(), constraints: { minBillableBlock: 3 } }), PRICING_ERROR_CODES.INVALID_POLICY_CONFIGURATION);
  code(() => validatePricingPolicy({ ...valid(), tiers: [{ ...tiers[0], discountRatePercent: 10 }, ...tiers.slice(1)] }), PRICING_ERROR_CODES.INVALID_POLICY_CONFIGURATION);
});
