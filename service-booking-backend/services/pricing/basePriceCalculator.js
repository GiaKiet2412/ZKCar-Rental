import { PRICING_ERROR_CODES, PricingDomainError } from './errors.js';
import { toMoneyBigInt, toSafeIntegerNumber } from './moneyCalculator.js';

/** Convert hourly VND price to one block using Fixed Integer Half-Up. */
export function calculateBlockPrice(pricePerHourVnd) {
  const hourlyPrice = toMoneyBigInt(pricePerHourVnd, {
    code: PRICING_ERROR_CODES.INVALID_BASE_PRICE,
    label: 'Hourly base price',
  });

  const blockPrice = (hourlyPrice + 1n) / 2n;
  return toSafeIntegerNumber(blockPrice, {
    code: PRICING_ERROR_CODES.AMOUNT_OVERFLOW,
    label: 'Block price',
  });
}
