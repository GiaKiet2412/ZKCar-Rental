import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allocateBlocksToTiers,
  calculateMarginalDiscount,
  normalizeDiscountTiers,
} from '../tierDiscountCalculator.js';
import { PRICING_ERROR_CODES } from '../errors.js';

const fixtureTiers = [
  { startBlock: 1, endBlock: 2, discountRateNumerator: 0, discountRateDenominator: 100 },
  { startBlock: 3, endBlock: 4, discountRateNumerator: 30, discountRateDenominator: 100 },
  { startBlock: 5, endBlock: null, discountRateNumerator: 4667, discountRateDenominator: 10_000 },
];

function assertCode(fn, code) {
  assert.throws(fn, (error) => error.code === code);
}

test('allocates all blocks exactly once across tier boundaries', () => {
  const allocation = allocateBlocksToTiers(6, fixtureTiers);
  assert.deepEqual(allocation.map((tier) => tier.blockCount), [2, 2, 2]);
  assert.equal(allocation.reduce((sum, tier) => sum + tier.blockCount, 0), 6);
});

test('supports duration entirely within one tier and exact tier boundary', () => {
  assert.deepEqual(allocateBlocksToTiers(2, fixtureTiers).map((tier) => tier.blockCount), [2, 0, 0]);
  assert.deepEqual(allocateBlocksToTiers(4, fixtureTiers).map((tier) => tier.blockCount), [2, 2, 0]);
});

test('calculates marginal discount without retroactive discounting', () => {
  const result = calculateMarginalDiscount({ billableBlocks: 4, blockPriceVnd: 100, tiers: fixtureTiers });
  assert.equal(result.subtotalVnd, 400);
  assert.equal(result.discountAmountVnd, 60);
  assert.equal(result.finalAmountVnd, 340);
  assert.deepEqual(result.tiers.map((tier) => tier.discountAmountVnd), [0, 60]);
});

test('supports no discount and full discount tiers', () => {
  const noDiscount = [{ startBlock: 1, endBlock: null, discountRateNumerator: 0, discountRateDenominator: 1 }];
  const fullDiscount = [{ startBlock: 1, endBlock: null, discountRateNumerator: 1, discountRateDenominator: 1 }];
  assert.equal(calculateMarginalDiscount({ billableBlocks: 3, blockPriceVnd: 99, tiers: noDiscount }).discountAmountVnd, 0);
  const full = calculateMarginalDiscount({ billableBlocks: 3, blockPriceVnd: 99, tiers: fullDiscount });
  assert.equal(full.discountAmountVnd, 297);
  assert.equal(full.finalAmountVnd, 0);
});

test('supports equal and increasing tier rates, including rational 46.67%', () => {
  const equalRates = [
    { startBlock: 1, endBlock: 2, discountRateNumerator: 1, discountRateDenominator: 3 },
    { startBlock: 3, endBlock: null, discountRateNumerator: 1, discountRateDenominator: 3 },
  ];
  const equalResult = calculateMarginalDiscount({ billableBlocks: 4, blockPriceVnd: 100, tiers: equalRates });
  assert.equal(equalResult.discountAmountVnd, 134);

  const increasingResult = calculateMarginalDiscount({ billableBlocks: 6, blockPriceVnd: 100, tiers: fixtureTiers });
  assert.equal(increasingResult.tiers[2].discountRateNumerator, 4667);
  assert.equal(increasingResult.tiers[2].discountRateDenominator, 10_000);
  assert.equal(increasingResult.discountAmountVnd, 153);
});

test('rounds once per tier aggregate using exact rational Half-Up', () => {
  const tiers = [
    { startBlock: 1, endBlock: 1, discountRateNumerator: 1, discountRateDenominator: 2 },
    { startBlock: 2, endBlock: null, discountRateNumerator: 1, discountRateDenominator: 2 },
  ];
  const result = calculateMarginalDiscount({ billableBlocks: 2, blockPriceVnd: 1, tiers });
  // Each tier subtotal is 1 VND; each aggregate discount is exactly 0.5 VND => 1 VND.
  assert.equal(result.discountAmountVnd, 2);
  assert.deepEqual(result.tiers.map((tier) => tier.discountAmountVnd), [1, 1]);
});

test('tier order does not affect normalized allocation or price', () => {
  const reversed = [...fixtureTiers].reverse();
  assert.deepEqual(normalizeDiscountTiers(reversed), normalizeDiscountTiers(fixtureTiers));
  assert.deepEqual(
    calculateMarginalDiscount({ billableBlocks: 6, blockPriceVnd: 101, tiers: reversed }),
    calculateMarginalDiscount({ billableBlocks: 6, blockPriceVnd: 101, tiers: fixtureTiers }),
  );
});

test('rejects missing tiers, gaps, overlaps, invalid ranges and unbounded non-final tier', () => {
  assertCode(() => normalizeDiscountTiers([]), PRICING_ERROR_CODES.INVALID_TIER_CONFIGURATION);
  assertCode(() => normalizeDiscountTiers([{ startBlock: 2, endBlock: null, discountRateNumerator: 0, discountRateDenominator: 1 }]), PRICING_ERROR_CODES.INVALID_TIER_CONFIGURATION);
  assertCode(() => normalizeDiscountTiers([
    { startBlock: 1, endBlock: 2, discountRateNumerator: 0, discountRateDenominator: 1 },
    { startBlock: 4, endBlock: null, discountRateNumerator: 0, discountRateDenominator: 1 },
  ]), PRICING_ERROR_CODES.INVALID_TIER_CONFIGURATION);
  assertCode(() => normalizeDiscountTiers([
    { startBlock: 1, endBlock: 3, discountRateNumerator: 0, discountRateDenominator: 1 },
    { startBlock: 3, endBlock: null, discountRateNumerator: 0, discountRateDenominator: 1 },
  ]), PRICING_ERROR_CODES.INVALID_TIER_CONFIGURATION);
  assertCode(() => normalizeDiscountTiers([
    { startBlock: 1, endBlock: null, discountRateNumerator: 0, discountRateDenominator: 1 },
    { startBlock: 2, endBlock: null, discountRateNumerator: 0, discountRateDenominator: 1 },
  ]), PRICING_ERROR_CODES.INVALID_TIER_CONFIGURATION);
  assertCode(() => normalizeDiscountTiers([
    { startBlock: 1, endBlock: 0, discountRateNumerator: 0, discountRateDenominator: 1 },
  ]), PRICING_ERROR_CODES.INVALID_TIER_CONFIGURATION);
});

test('rejects invalid discount rates and zero denominator', () => {
  for (const rate of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assertCode(() => normalizeDiscountTiers([
      { startBlock: 1, endBlock: null, discountRateNumerator: rate, discountRateDenominator: 1 },
    ]), PRICING_ERROR_CODES.INVALID_DISCOUNT_RATE);
  }
  assertCode(() => normalizeDiscountTiers([
    { startBlock: 1, endBlock: null, discountRateNumerator: 0, discountRateDenominator: 0 },
  ]), PRICING_ERROR_CODES.INVALID_DENOMINATOR);
  assertCode(() => normalizeDiscountTiers([
    { startBlock: 1, endBlock: null, discountRateNumerator: 2, discountRateDenominator: 1 },
  ]), PRICING_ERROR_CODES.INVALID_DISCOUNT_RATE);
});

test('rejects invalid block counts and monetary inputs', () => {
  assertCode(() => allocateBlocksToTiers(0, fixtureTiers), PRICING_ERROR_CODES.INVALID_DURATION);
  assertCode(() => calculateMarginalDiscount({ billableBlocks: 1, blockPriceVnd: -1, tiers: fixtureTiers }), PRICING_ERROR_CODES.INVALID_BASE_PRICE);
});

test('detects subtotal, tier amount and final amount overflow', () => {
  const unboundedNoDiscount = [{ startBlock: 1, endBlock: null, discountRateNumerator: 0, discountRateDenominator: 1 }];
  assertCode(
    () => calculateMarginalDiscount({ billableBlocks: 2, blockPriceVnd: Number.MAX_SAFE_INTEGER, tiers: unboundedNoDiscount }),
    PRICING_ERROR_CODES.AMOUNT_OVERFLOW,
  );
  assertCode(
    () => calculateMarginalDiscount({ billableBlocks: 2, blockPriceVnd: Number.MAX_SAFE_INTEGER, tiers: fixtureTiers }),
    PRICING_ERROR_CODES.AMOUNT_OVERFLOW,
  );
});

test('mathematical invariants hold across a deterministic input matrix', () => {
  const policies = [
    fixtureTiers,
    [
      { startBlock: 1, endBlock: 3, discountRateNumerator: 1, discountRateDenominator: 3 },
      { startBlock: 4, endBlock: null, discountRateNumerator: 2, discountRateDenominator: 3 },
    ],
  ];

  for (const tiers of policies) {
    for (const blockPriceVnd of [1, 2, 17, 100, 999]) {
      let previousAmount = -1;
      for (let blocks = 1; blocks <= 20; blocks += 1) {
        const result = calculateMarginalDiscount({ billableBlocks: blocks, blockPriceVnd, tiers });
        const allocatedBlocks = result.tiers.reduce((sum, tier) => sum + tier.blockCount, 0);
        const tierSubtotal = result.tiers.reduce((sum, tier) => sum + tier.subtotalVnd, 0);
        const tierDiscount = result.tiers.reduce((sum, tier) => sum + tier.discountAmountVnd, 0);

        assert.equal(allocatedBlocks, blocks);
        assert.equal(tierSubtotal, blocks * blockPriceVnd);
        assert.equal(result.subtotalVnd, tierSubtotal);
        assert.equal(result.discountAmountVnd, tierDiscount);
        assert.equal(result.finalAmountVnd, result.subtotalVnd - result.discountAmountVnd);
        assert.ok(result.discountAmountVnd >= 0);
        assert.ok(result.discountAmountVnd <= result.subtotalVnd);
        assert.ok(result.finalAmountVnd >= 0);
        assert.ok(result.finalAmountVnd >= previousAmount);
        previousAmount = result.finalAmountVnd;
      }
    }
  }
});
