import { PRICING_ERROR_CODES, PricingDomainError } from './errors.js';
import { calculateBlockPrice } from './basePriceCalculator.js';
import { calculateBillableBlocks, calculatePlannedDurationMinutes } from './durationCalculator.js';
import { calculateMarginalDiscount } from './tierDiscountCalculator.js';
import { toSafeIntegerNumber } from './moneyCalculator.js';
import { allocateBlockRange } from './blockRangeAllocator.js';
import { PRICING_CALCULATION_MODES, validatePricingPolicy } from './policyValidator.js';

/**
 * Calculate a policy quote. CUMULATIVE discountProgressBlocks is the number of
 * actual billable blocks already consumed earlier in the same Booking.
 * Minimum-billing uplift contributes to the chargeable subtotal only: uplift
 * blocks are not allocated to discount tiers and do not advance progression.
 *
 * Output block-count semantics:
 * - actualBillableBlocks: blocks derived from elapsed rental duration.
 * - chargeableBlocks: max(actualBillableBlocks, configured minBillableBlocks);
 *   this count drives subtotalVnd, including any minimum-billing uplift.
 * - progressBlockCount: current actualBillableBlocks; only this count advances
 *   CUMULATIVE progression within the same Booking.
 * - discountedBlockCount: actual billable blocks allocated across discount
 *   tiers. It can include blocks in a 0% tier, so it does not mean the number
 *   of blocks that necessarily produce a positive discount amount. Minimum-
 *   billing uplift blocks are excluded from this allocation.
 *
 * The caller supplies progression state; this stateless core never reads
 * Booking history. A full-Booking recalculation must therefore use offset 0.
 */
export function calculatePricingPolicy(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new PricingDomainError(PRICING_ERROR_CODES.INVALID_PRICING_INPUT, 'Pricing calculation input must be an object.');
  }

  const { policy: rawPolicy, pickupTimestamp, returnTimestamp, pricePerHourVnd } = input;
  const policy = validatePricingPolicy(rawPolicy);
  const elapsedMilliseconds = getElapsedMilliseconds(pickupTimestamp, returnTimestamp);

  const { minElapsedDurationMinutes, minBillableBlocks, maxElapsedDurationMinutes, maxDiscountAmountVnd } = policy.constraints;
  if (minElapsedDurationMinutes !== undefined && elapsedMilliseconds < BigInt(minElapsedDurationMinutes) * 60_000n) {
    throw new PricingDomainError(PRICING_ERROR_CODES.INVALID_DURATION, 'Elapsed duration is below the configured minimum.');
  }
  if (maxElapsedDurationMinutes !== undefined && elapsedMilliseconds > BigInt(maxElapsedDurationMinutes) * 60_000n) {
    throw new PricingDomainError(PRICING_ERROR_CODES.INVALID_DURATION, 'Elapsed duration exceeds the configured maximum.');
  }

  const plannedDurationMinutes = calculatePlannedDurationMinutes(pickupTimestamp, returnTimestamp);
  const actualBillableBlocks = calculateBillableBlocks(plannedDurationMinutes, policy.billingIncrementMinutes);
  const chargeableBlocks = Math.max(actualBillableBlocks, minBillableBlocks ?? 0);
  const blockPriceVnd = calculateBlockPrice(pricePerHourVnd);

  const suppliedProgress = input.discountProgressBlocks;
  if (suppliedProgress !== undefined && (!Number.isSafeInteger(suppliedProgress) || suppliedProgress < 0)) {
    throw new PricingDomainError(PRICING_ERROR_CODES.INVALID_PRICING_INPUT, 'discountProgressBlocks must be a non-negative safe integer.');
  }
  if (policy.calculationMode === PRICING_CALCULATION_MODES.PER_BOOKING && (suppliedProgress ?? 0) !== 0) {
    throw new PricingDomainError(PRICING_ERROR_CODES.INVALID_PRICING_INPUT, 'PER_BOOKING calculations cannot use a cumulative block offset.');
  }
  if (policy.calculationMode === PRICING_CALCULATION_MODES.CUMULATIVE && suppliedProgress === undefined) {
    throw new PricingDomainError(PRICING_ERROR_CODES.INVALID_PRICING_INPUT, 'CUMULATIVE calculations require discountProgressBlocks.');
  }

  const discountProgressBlocks = policy.calculationMode === PRICING_CALCULATION_MODES.CUMULATIVE ? suppliedProgress : 0;
  const startBlock = discountProgressBlocks + 1;
  if (!Number.isSafeInteger(startBlock)
      || (actualBillableBlocks > 0 && !Number.isSafeInteger(startBlock + actualBillableBlocks - 1))) {
    throw new PricingDomainError(PRICING_ERROR_CODES.AMOUNT_OVERFLOW, 'Cumulative block range exceeds the safe integer range.');
  }

  // Rental charge includes minimum uplift; discount eligibility does not.
  const subtotal = BigInt(chargeableBlocks) * BigInt(blockPriceVnd);
  const allocations = allocateBlockRange(startBlock, actualBillableBlocks, policy.tiers);
  let discount = 0n;
  let discountEligibleSubtotal = 0n;
  const tierBreakdown = [];

  for (const allocation of allocations) {
    const tierResult = calculateMarginalDiscount({
      billableBlocks: allocation.blockCount,
      blockPriceVnd,
      tiers: [{
        startBlock: 1,
        endBlock: null,
        discountRateNumerator: allocation.discountRateNumerator,
        discountRateDenominator: allocation.discountRateDenominator,
      }],
    });
    const tierSubtotal = BigInt(tierResult.subtotalVnd);
    const tierDiscount = BigInt(tierResult.discountAmountVnd);
    discountEligibleSubtotal += tierSubtotal;
    discount += tierDiscount;
    tierBreakdown.push({
      startBlock: allocation.startBlock,
      endBlock: allocation.endBlock,
      blockCount: allocation.blockCount,
      discountRateNumerator: allocation.discountRateNumerator,
      discountRateDenominator: allocation.discountRateDenominator,
      subtotalVnd: tierResult.subtotalVnd,
      calculatedDiscountVnd: tierResult.discountAmountVnd,
      discountAmountVnd: tierResult.discountAmountVnd,
      amountAfterDiscountVnd: tierResult.finalAmountVnd,
    });
  }

  const uncappedDiscount = discount;
  if (maxDiscountAmountVnd !== undefined && discount > BigInt(maxDiscountAmountVnd)) {
    discount = BigInt(maxDiscountAmountVnd);
    let remainingDiscount = discount;
    for (const tier of tierBreakdown) {
      const applied = BigInt(tier.calculatedDiscountVnd) < remainingDiscount
        ? BigInt(tier.calculatedDiscountVnd)
        : remainingDiscount;
      tier.discountAmountVnd = toSafeIntegerNumber(applied);
      tier.amountAfterDiscountVnd = tier.subtotalVnd - tier.discountAmountVnd;
      remainingDiscount -= applied;
    }
  }

  const finalAmount = subtotal - discount;
  return {
    policyType: policy.policyType,
    calculationMode: policy.calculationMode,
    billingIncrementMinutes: policy.billingIncrementMinutes,
    elapsedMilliseconds: elapsedMilliseconds.toString(),
    plannedDurationMinutes,
    actualBillableBlocks,
    minimumBillableBlocksApplied: chargeableBlocks > actualBillableBlocks,
    minimumBillableUpliftBlocks: chargeableBlocks - actualBillableBlocks,
    chargeableBlocks,
    discountProgressBlocks,
    allocatedStartBlock: startBlock,
    allocatedEndBlock: startBlock + actualBillableBlocks - 1,
    progressBlockCount: actualBillableBlocks,
    discountedBlockCount: allocations.reduce((sum, allocation) => sum + allocation.blockCount, 0),
    pricePerHourVnd,
    blockPriceVnd,
    subtotalVnd: toSafeIntegerNumber(subtotal),
    discountEligibleSubtotalVnd: toSafeIntegerNumber(discountEligibleSubtotal),
    minimumBillableUpliftSubtotalVnd: toSafeIntegerNumber(BigInt(chargeableBlocks - actualBillableBlocks) * BigInt(blockPriceVnd)),
    calculatedDiscountBeforeCapVnd: toSafeIntegerNumber(uncappedDiscount),
    discountCapApplied: discount !== uncappedDiscount,
    discountAmountVnd: toSafeIntegerNumber(discount),
    finalAmountVnd: toSafeIntegerNumber(finalAmount),
    tiers: tierBreakdown,
  };
}

function getElapsedMilliseconds(pickupTimestamp, returnTimestamp) {
  const pickup = toTimestamp(pickupTimestamp, 'Pickup');
  const returned = toTimestamp(returnTimestamp, 'Return');
  const elapsed = BigInt(returned) - BigInt(pickup);
  if (elapsed <= 0n) {
    throw new PricingDomainError(PRICING_ERROR_CODES.INVALID_DURATION, 'Return timestamp must be later than pickup timestamp.');
  }
  return elapsed;
}

function toTimestamp(value, label) {
  const milliseconds = value instanceof Date ? value.getTime() : value;
  if (typeof milliseconds !== 'number' || !Number.isSafeInteger(milliseconds)
      || Number.isNaN(new Date(milliseconds).getTime())) {
    throw new PricingDomainError(PRICING_ERROR_CODES.INVALID_TIMESTAMP, label + ' timestamp must be a valid Date or safe integer epoch milliseconds.');
  }
  return milliseconds;
}
