import { PRICING_ERROR_CODES, PricingDomainError } from './errors.js';
import { toSafeIntegerNumber } from './moneyCalculator.js';

export const DEFAULT_BILLING_INCREMENT_MINUTES = 30;
const MILLISECONDS_PER_MINUTE = 60_000n;

/**
 * Calculate whole planned minutes from two UTC instants.
 * Timestamps are Date instances or epoch-millisecond safe integers; parsing
 * datetime strings belongs to the API boundary, not this domain module.
 */
export function calculatePlannedDurationMinutes(pickupTimestamp, returnTimestamp) {
  const pickupMs = toTimestampMilliseconds(pickupTimestamp, 'Pickup');
  const returnMs = toTimestampMilliseconds(returnTimestamp, 'Return');
  const elapsedMs = BigInt(returnMs) - BigInt(pickupMs);

  if (elapsedMs <= 0n) {
    throw new PricingDomainError(PRICING_ERROR_CODES.INVALID_DURATION, 'Return timestamp must be later than pickup timestamp.');
  }

  const plannedMinutes = (elapsedMs + MILLISECONDS_PER_MINUTE - 1n) / MILLISECONDS_PER_MINUTE;
  return toSafeIntegerNumber(plannedMinutes, { code: PRICING_ERROR_CODES.INVALID_DURATION, label: 'Planned duration' });
}

/** Calculate the number of billable blocks using ceiling division. */
export function calculateBillableBlocks(
  plannedDurationMinutes,
  billingIncrementMinutes = DEFAULT_BILLING_INCREMENT_MINUTES,
) {
  if (typeof plannedDurationMinutes !== 'number' || !Number.isSafeInteger(plannedDurationMinutes) || plannedDurationMinutes <= 0) {
    throw new PricingDomainError(PRICING_ERROR_CODES.INVALID_DURATION, 'Planned duration must be a positive safe integer number of minutes.');
  }

  if (typeof billingIncrementMinutes !== 'number' || !Number.isSafeInteger(billingIncrementMinutes) || billingIncrementMinutes <= 0) {
    throw new PricingDomainError(PRICING_ERROR_CODES.INVALID_BILLING_INCREMENT, 'Billing increment must be a positive safe integer number of minutes.');
  }

  const duration = BigInt(plannedDurationMinutes);
  const increment = BigInt(billingIncrementMinutes);
  const blocks = (duration + increment - 1n) / increment;
  return toSafeIntegerNumber(blocks, { code: PRICING_ERROR_CODES.AMOUNT_OVERFLOW, label: 'Billable blocks' });
}

function toTimestampMilliseconds(value, label) {
  let milliseconds;

  if (value instanceof Date) {
    milliseconds = value.getTime();
  } else if (typeof value === 'number' && Number.isSafeInteger(value)) {
    milliseconds = value;
  } else {
    throw new PricingDomainError(PRICING_ERROR_CODES.INVALID_TIMESTAMP, `${label} timestamp must be a valid Date or safe integer epoch milliseconds.`);
  }

  if (!Number.isSafeInteger(milliseconds) || Number.isNaN(new Date(milliseconds).getTime())) {
    throw new PricingDomainError(PRICING_ERROR_CODES.INVALID_TIMESTAMP, `${label} timestamp is invalid or outside the supported Date range.`);
  }

  return milliseconds;
}
