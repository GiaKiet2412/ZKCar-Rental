/**
 * Booking quote calculator (server-side).
 *
 * PRICING_VERSION "legacy-hourly-tier-v1" reproduces EXACTLY the rules the
 * frontend (VehicleDetail.jsx) has been using so far, so that moving the
 * calculation to the server does not change any price a customer sees.
 * Business rules are intentionally isolated here so they can be replaced in a
 * later phase without touching controllers or the UI.
 */

export const PRICING_VERSION = 'legacy-hourly-tier-v1';

export const QUOTE_ERROR_CODES = Object.freeze({
  INVALID_PRICE: 'QUOTE_INVALID_PRICE',
  INVALID_TIME: 'QUOTE_INVALID_TIME',
  INVALID_INSURANCE_PLAN: 'QUOTE_INVALID_INSURANCE_PLAN',
});

export class QuoteError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'QuoteError';
    this.code = code;
  }
}

export const INSURANCE_RATES = Object.freeze({
  basic: 0.012,
  standard: 0.013,
  premium: 0.014,
});

export const DELIVERY_FEE_PER_TRIP = 150000;
export const VAT_RATE = 0.1;
export const HOLD_FEE = 500000;
export const DEPOSIT_AMOUNT = 3000000;

const HOUR_MS = 1000 * 60 * 60;

const roundTo = (num, step) => Math.round(num / step) * step;

/** Whole-rental discount tier by total hours (legacy rule). */
export function calcDiscountRate(hours) {
  if (hours <= 4) return 0;
  if (hours <= 8) return 0.3;
  if (hours <= 12) return 0.4667;
  return 0.6667;
}

function toTimestamp(value, label) {
  const ts = value instanceof Date ? value.getTime() : new Date(value).getTime();
  if (!Number.isFinite(ts)) {
    throw new QuoteError(QUOTE_ERROR_CODES.INVALID_TIME, `${label} không hợp lệ`);
  }
  return ts;
}

export function calculateBookingQuote({
  pricePerHour,
  pickupDate,
  returnDate,
  insurancePlan = 'premium',
  pickupOption = 'self',
  selfReturn = false,
  hasDeliveryLocation = false,
}) {
  if (typeof pricePerHour !== 'number' || !Number.isFinite(pricePerHour) || pricePerHour <= 0) {
    throw new QuoteError(QUOTE_ERROR_CODES.INVALID_PRICE, 'Giá thuê xe không hợp lệ');
  }
  if (!Object.prototype.hasOwnProperty.call(INSURANCE_RATES, insurancePlan)) {
    throw new QuoteError(QUOTE_ERROR_CODES.INVALID_INSURANCE_PLAN, 'Gói bảo hiểm không hợp lệ');
  }

  const pickupTs = toTimestamp(pickupDate, 'Thời gian nhận xe');
  const returnTs = toTimestamp(returnDate, 'Thời gian trả xe');
  if (returnTs <= pickupTs) {
    throw new QuoteError(QUOTE_ERROR_CODES.INVALID_TIME, 'Thời gian trả xe phải sau thời gian nhận xe');
  }

  const totalHours = Math.max(Math.round((returnTs - pickupTs) / HOUR_MS), 0);
  if (totalHours < 1) {
    throw new QuoteError(QUOTE_ERROR_CODES.INVALID_TIME, 'Thời gian thuê tối thiểu là 1 giờ');
  }

  const discountRate = calcDiscountRate(totalHours);
  const baseFee = pricePerHour * totalHours;
  const rentFee = roundTo(baseFee * (1 - discountRate), 500);
  const insuranceFee = Math.round(rentFee * INSURANCE_RATES[insurancePlan]);
  const vat = Math.round(rentFee * VAT_RATE);

  let deliveryFee = 0;
  if (pickupOption === 'delivery' && hasDeliveryLocation) {
    deliveryFee = selfReturn ? DELIVERY_FEE_PER_TRIP : DELIVERY_FEE_PER_TRIP * 2;
  }

  const subtotal = rentFee + insuranceFee + vat + deliveryFee;

  return {
    pricingVersion: PRICING_VERSION,
    totalHours,
    discountRate,
    rentFee,
    insurancePlan,
    insuranceFee,
    deliveryFee,
    vat,
    subtotal,
    holdFee: HOLD_FEE,
    depositAmount: DEPOSIT_AMOUNT,
  };
}
