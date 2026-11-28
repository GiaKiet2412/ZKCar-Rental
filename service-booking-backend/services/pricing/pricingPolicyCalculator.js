import { PRICING_ERROR_CODES, PricingDomainError } from './errors.js';
import { calculateBlockPrice } from './basePriceCalculator.js';
import { calculateBillableBlocks, calculatePlannedDurationMinutes } from './durationCalculator.js';
import { calculateMarginalDiscount } from './tierDiscountCalculator.js';
import { toMoneyBigInt, toSafeIntegerNumber } from './moneyCalculator.js';
import { allocateBlockRange } from './blockRangeAllocator.js';
import { PRICING_CALCULATION_MODES, validatePricingPolicy } from './policyValidator.js';

/**
 * Calculate a policy quote. For CUMULATIVE mode the caller supplies
 * discountProgressBlocks, the number of global blocks already consumed before
 * this calculation; the core does not query bookings or persistence.
 *
 * Minimum billable blocks increase the current calculation's chargeable block
 * count. The returned progressBlockCount reports that chargeable count; callers
 * own the meaning and persistence of cumulative progress.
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
  if (!Number.isSafeInteger(startBlock) || !Number.isSafeInteger(startBlock + chargeableBlocks - 1)) {
    throw new PricingDomainError(PRICING_ERROR_CODES.AMOUNT_OVERFLOW, 'Cumulative block range exceeds the safe integer range.');
  }

  const allocations = allocateBlockRange(startBlock, chargeableBlocks, policy.tiers);
  let subtotal = 0n;
  let discount = 0n;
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
    subtotal += tierSubtotal;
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
    chargeableBlocks,
    discountProgressBlocks,
    allocatedStartBlock: startBlock,
    allocatedEndBlock: startBlock + chargeableBlocks - 1,
    progressBlockCount: chargeableBlocks,
    pricePerHourVnd,
    blockPriceVnd,
    subtotalVnd: toSafeIntegerNumber(subtotal),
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
