export const PRICING_ERROR_CODES = Object.freeze({
  INVALID_DURATION: 'INVALID_DURATION',
  INVALID_TIMESTAMP: 'INVALID_TIMESTAMP',
  INVALID_BASE_PRICE: 'INVALID_BASE_PRICE',
  INVALID_BILLING_INCREMENT: 'INVALID_BILLING_INCREMENT',
  AMOUNT_OVERFLOW: 'AMOUNT_OVERFLOW',
  INVALID_MONEY_INPUT: 'INVALID_MONEY_INPUT',
  INVALID_PRICING_INPUT: 'INVALID_PRICING_INPUT',
  INVALID_DENOMINATOR: 'INVALID_DENOMINATOR',
  INVALID_TIER_CONFIGURATION: 'INVALID_TIER_CONFIGURATION',
  INVALID_DISCOUNT_RATE: 'INVALID_DISCOUNT_RATE',
});

/** A domain-level pricing error; deliberately has no HTTP concerns. */
export class PricingDomainError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = 'PricingDomainError';
    this.code = code;
  }
}
