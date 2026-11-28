import { PRICING_ERROR_CODES, PricingDomainError } from './errors.js';
import { normalizeDiscountTiers } from './tierDiscountCalculator.js';

/**
 * Allocate [startBlock, startBlock + blockCount - 1] across configured tiers.
 * startBlock is a one-based global block number (e.g. cumulative offset + 1).
 */
export function allocateBlockRange(startBlock, blockCount, tiers) {
  if (!Number.isSafeInteger(startBlock) || startBlock <= 0) {
    throw allocationError('startBlock must be a positive safe integer.');
  }
  if (!Number.isSafeInteger(blockCount) || blockCount <= 0) {
    throw allocationError('blockCount must be a positive safe integer.');
  }

  const normalized = normalizeDiscountTiers(tiers);
  const rangeStart = BigInt(startBlock);
  const rangeEnd = rangeStart + BigInt(blockCount) - 1n;
  if (rangeEnd > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new PricingDomainError(PRICING_ERROR_CODES.AMOUNT_OVERFLOW, 'Allocated block range exceeds the safe integer range.');
  }

  const allocations = [];
  let nextBlock = rangeStart;

  for (const tier of normalized) {
    const tierStart = BigInt(tier.startBlock);
    const tierEnd = tier.endBlock === null ? rangeEnd : BigInt(tier.endBlock);
    const segmentStart = nextBlock > tierStart ? nextBlock : tierStart;
    const segmentEnd = rangeEnd < tierEnd ? rangeEnd : tierEnd;
    if (segmentStart <= segmentEnd) {
      const segmentCount = segmentEnd - segmentStart + 1n;
      allocations.push({
        startBlock: Number(segmentStart),
        endBlock: Number(segmentEnd),
        blockCount: Number(segmentCount),
        discountRateNumerator: tier.discountRateNumerator,
        discountRateDenominator: tier.discountRateDenominator,
      });
      nextBlock = segmentEnd + 1n;
    }
    if (nextBlock > rangeEnd) break;
  }

  const allocated = allocations.reduce((sum, item) => sum + BigInt(item.blockCount), 0n);
  if (allocated !== BigInt(blockCount) || nextBlock !== rangeEnd + 1n) {
    throw new PricingDomainError(PRICING_ERROR_CODES.INVALID_TIER_CONFIGURATION, 'Configured tiers do not cover the requested block range exactly.');
  }
  return allocations;
}

function allocationError(message) {
  return new PricingDomainError(PRICING_ERROR_CODES.INVALID_PRICING_INPUT, message);
}
