import { PRICING_ERROR_CODES, PricingDomainError } from './errors.js';
import { toMoneyBigInt, toSafeIntegerNumber } from './moneyCalculator.js';

/**
 * Validate and normalize marginal discount tiers.
 * Tiers must form a contiguous partition starting at block 1. A null endBlock
 * denotes an unbounded final tier. Input order is not significant.
 */
export function normalizeDiscountTiers(tiers) {
  if (!Array.isArray(tiers) || tiers.length === 0) {
    throw tierConfigurationError('At least one discount tier is required.');
  }

  // Array.from visits sparse slots as undefined, so holes are rejected rather
  // than silently skipped by Array.prototype.map().
  const normalized = Array.from(tiers, (tier, index) => {
    if (!tier || typeof tier !== 'object' || Array.isArray(tier)) {
      throw tierConfigurationError(`Tier at index ${index} must be an object.`);
    }

    const { startBlock, endBlock, discountRateNumerator, discountRateDenominator } = tier;

    if (!Number.isSafeInteger(startBlock) || startBlock <= 0) {
      throw tierConfigurationError(`Tier at index ${index} has an invalid startBlock.`);
    }
    if (endBlock !== null && (!Number.isSafeInteger(endBlock) || endBlock < startBlock)) {
      throw tierConfigurationError(`Tier at index ${index} has an invalid endBlock.`);
    }
    if (!Number.isSafeInteger(discountRateNumerator) || discountRateNumerator < 0) {
      throw new PricingDomainError(PRICING_ERROR_CODES.INVALID_DISCOUNT_RATE, `Tier at index ${index} has an invalid discount numerator.`);
    }
    if (!Number.isSafeInteger(discountRateDenominator) || discountRateDenominator <= 0) {
      throw new PricingDomainError(PRICING_ERROR_CODES.INVALID_DENOMINATOR, `Tier at index ${index} must have a positive discount denominator.`);
    }
    if (BigInt(discountRateNumerator) > BigInt(discountRateDenominator)) {
      throw new PricingDomainError(PRICING_ERROR_CODES.INVALID_DISCOUNT_RATE, `Tier at index ${index} discount rate must be between 0% and 100%.`);
    }

    return {
      startBlock,
      endBlock,
      discountRateNumerator,
      discountRateDenominator,
    };
  }).sort((a, b) => a.startBlock - b.startBlock);

  if (normalized[0].startBlock !== 1) {
    throw tierConfigurationError('Discount tiers must start at block 1; block coverage cannot have a leading gap.');
  }

  for (let index = 0; index < normalized.length; index += 1) {
    const current = normalized[index];
    const next = normalized[index + 1];

    if (current.endBlock === null && next) {
      throw tierConfigurationError('An unbounded tier must be the final tier.');
    }
    if (next && current.endBlock + 1 !== next.startBlock) {
      const issue = current.endBlock >= next.startBlock ? 'overlap' : 'gap';
      throw tierConfigurationError(`Discount tiers contain an ${issue} between blocks ${current.endBlock} and ${next.startBlock}.`);
    }
    if (!next && current.endBlock !== null) {
      throw tierConfigurationError('The final discount tier must be unbounded so every positive block count is covered.');
    }
  }

  return normalized;
}

/** Allocate a positive number of billable blocks across contiguous tiers. */
export function allocateBlocksToTiers(billableBlocks, tiers) {
  if (!Number.isSafeInteger(billableBlocks) || billableBlocks <= 0) {
    throw new PricingDomainError(PRICING_ERROR_CODES.INVALID_DURATION, 'Billable blocks must be a positive safe integer.');
  }

  const normalizedTiers = normalizeDiscountTiers(tiers);
  const totalBlocks = BigInt(billableBlocks);

  return normalizedTiers.map((tier) => {
    const start = BigInt(tier.startBlock);
    const configuredEnd = tier.endBlock === null ? totalBlocks : BigInt(tier.endBlock);
    const appliedEnd = configuredEnd < totalBlocks ? configuredEnd : totalBlocks;
    const blockCount = appliedEnd >= start ? appliedEnd - start + 1n : 0n;

    return {
      ...tier,
      blockCount: toSafeIntegerNumber(blockCount, { label: 'Tier block count' }),
    };
  });
}

/**
 * Calculate a marginal discount. Each tier's aggregate subtotal is discounted
 * independently, with one exact rational Half-Up rounding operation per tier.
 */
export function calculateMarginalDiscount(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new PricingDomainError(
      PRICING_ERROR_CODES.INVALID_PRICING_INPUT,
      'Pricing input must be an object containing billableBlocks, blockPriceVnd and tiers.',
    );
  }

  const { billableBlocks, blockPriceVnd, tiers } = input;
  const blockPrice = toMoneyBigInt(blockPriceVnd, {
    code: PRICING_ERROR_CODES.INVALID_BASE_PRICE,
    label: 'Block price',
  });
  const allocations = allocateBlocksToTiers(billableBlocks, tiers);

  let totalSubtotal = 0n;
  let totalDiscount = 0n;
  const tierBreakdown = [];

  for (const tier of allocations) {
    if (tier.blockCount === 0) continue;

    const blockCount = BigInt(tier.blockCount);
    const subtotal = blockCount * blockPrice;
    const numerator = BigInt(tier.discountRateNumerator);
    const denominator = BigInt(tier.discountRateDenominator);

    // Half-Up on the aggregate tier discount, never once per block.
    const discount = (2n * subtotal * numerator + denominator)
      / (2n * denominator);
    const netAmount = subtotal - discount;

    if (discount < 0n || discount > subtotal || netAmount < 0n) {
      throw tierConfigurationError('Calculated tier discount violates monetary bounds.');
    }

    totalSubtotal += subtotal;
    totalDiscount += discount;
    tierBreakdown.push({
      startBlock: tier.startBlock,
      endBlock: tier.endBlock === null ? null : Math.min(tier.endBlock, billableBlocks),
      blockCount: tier.blockCount,
      discountRateNumerator: tier.discountRateNumerator,
      discountRateDenominator: tier.discountRateDenominator,
      subtotalVnd: toSafeIntegerNumber(subtotal),
      discountAmountVnd: toSafeIntegerNumber(discount),
      amountAfterDiscountVnd: toSafeIntegerNumber(netAmount),
    });
  }

  const finalAmount = totalSubtotal - totalDiscount;
  if (totalDiscount > totalSubtotal || finalAmount < 0n) {
    throw tierConfigurationError('Total discount cannot exceed the subtotal.');
  }

  return {
    billableBlocks,
    blockPriceVnd: toSafeIntegerNumber(blockPrice),
    subtotalVnd: toSafeIntegerNumber(totalSubtotal),
    discountAmountVnd: toSafeIntegerNumber(totalDiscount),
    finalAmountVnd: toSafeIntegerNumber(finalAmount),
    tiers: tierBreakdown,
  };
}

function tierConfigurationError(message) {
  return new PricingDomainError(PRICING_ERROR_CODES.INVALID_TIER_CONFIGURATION, message);
}
