import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateBookingQuote,
  resolveBookingQuote,
  calcDiscountRate,
  QuoteError,
  QUOTE_ERROR_CODES,
  PRICING_VERSION,
} from '../bookingQuoteCalculator.js';

const HOUR = 60 * 60 * 1000;
const start = Date.UTC(2026, 11, 10, 3, 0, 0);
const quote = (hours, extra = {}) =>
  calculateBookingQuote({
    pricePerHour: 100000,
    pickupDate: new Date(start),
    returnDate: new Date(start + hours * HOUR),
    ...extra,
  });

test('discount tier boundaries match the legacy frontend rule', () => {
  assert.equal(calcDiscountRate(4), 0);
  assert.equal(calcDiscountRate(5), 0.3);
  assert.equal(calcDiscountRate(8), 0.3);
  assert.equal(calcDiscountRate(9), 0.4667);
  assert.equal(calcDiscountRate(12), 0.4667);
  assert.equal(calcDiscountRate(13), 0.6667);
});

test('rent fee matches legacy values for 100,000 VND/hour', () => {
  assert.equal(quote(4).rentFee, 400000);
  assert.equal(quote(5).rentFee, 350000);
  assert.equal(quote(8).rentFee, 560000);
  assert.equal(quote(9).rentFee, 480000);
  assert.equal(quote(12).rentFee, 640000);
  assert.equal(quote(13).rentFee, 433500);
  assert.equal(quote(24).rentFee, 800000);
});

test('insurance, VAT and subtotal follow the legacy formulas', () => {
  const q = quote(8, { insurancePlan: 'premium' });
  assert.equal(q.insuranceFee, 7840);
  assert.equal(q.vat, 56000);
  assert.equal(q.deliveryFee, 0);
  assert.equal(q.subtotal, 560000 + 7840 + 56000);
  assert.equal(q.pricingVersion, PRICING_VERSION);
  assert.equal(quote(8, { insurancePlan: 'basic' }).insuranceFee, 6720);
  assert.equal(quote(8, { insurancePlan: 'standard' }).insuranceFee, 7280);
});

test('delivery fee rules', () => {
  const base = { pickupOption: 'delivery', hasDeliveryLocation: true };
  assert.equal(quote(8, base).deliveryFee, 300000);
  assert.equal(quote(8, { ...base, selfReturn: true }).deliveryFee, 150000);
  assert.equal(quote(8, { ...base, hasDeliveryLocation: false }).deliveryFee, 0);
  assert.equal(quote(8, { pickupOption: 'self', hasDeliveryLocation: true }).deliveryFee, 0);
});

test('hours are rounded to the nearest whole hour like the frontend', () => {
  assert.equal(quote(8.4).totalHours, 8);
  assert.equal(quote(8.6).totalHours, 9);
});

test('fixed hold fee and deposit are returned', () => {
  const q = quote(4);
  assert.equal(q.holdFee, 500000);
  assert.equal(q.depositAmount, 3000000);
});

test('rejects invalid input with stable error codes', () => {
  assert.throws(() => quote(4, { pricePerHour: 0 }), (e) => e.code === QUOTE_ERROR_CODES.INVALID_PRICE);
  assert.throws(() => quote(4, { pricePerHour: '100000' }), (e) => e.code === QUOTE_ERROR_CODES.INVALID_PRICE);
  assert.throws(() => quote(4, { insurancePlan: 'gold' }), (e) => e.code === QUOTE_ERROR_CODES.INVALID_INSURANCE_PLAN);
  assert.throws(() => quote(4, { insurancePlan: 'constructor' }), (e) => e.code === QUOTE_ERROR_CODES.INVALID_INSURANCE_PLAN);
  assert.throws(() => quote(0), (e) => e.code === QUOTE_ERROR_CODES.INVALID_TIME);
  assert.throws(() => quote(-2), (e) => e.code === QUOTE_ERROR_CODES.INVALID_TIME);
  assert.throws(() => quote(0.4), (e) => e.code === QUOTE_ERROR_CODES.INVALID_TIME);
  assert.throws(
    () => calculateBookingQuote({ pricePerHour: 1, pickupDate: 'abc', returnDate: new Date() }),
    (e) => e.code === QUOTE_ERROR_CODES.INVALID_TIME
  );
  assert.throws(() => quote(0), (e) => e instanceof QuoteError);
});

const resolveBase = (hours, extra = {}) => ({
  pricePerHour: 100000,
  pickupDate: new Date(start),
  returnDate: new Date(start + hours * HOUR),
  pickupOption: 'self',
  hasDeliveryLocation: false,
  ...extra,
});

test('resolveBookingQuote picks the plan matching the client fee but uses server amounts', () => {
  for (const [plan, fee] of [['basic', 6720], ['standard', 7280], ['premium', 7840]]) {
    const q = resolveBookingQuote(resolveBase(8, { clientInsuranceFee: fee }));
    assert.equal(q.insurancePlan, plan);
    assert.equal(q.insuranceFee, fee);
    assert.equal(q.rentFee, 560000);
  }
});

test('resolveBookingQuote rejects a tampered insurance fee', () => {
  assert.throws(
    () => resolveBookingQuote(resolveBase(8, { clientInsuranceFee: 0 })),
    (e) => e.code === QUOTE_ERROR_CODES.UNRESOLVED_OPTIONS
  );
  assert.throws(
    () => resolveBookingQuote(resolveBase(8)),
    (e) => e.code === QUOTE_ERROR_CODES.UNRESOLVED_OPTIONS
  );
});

test('resolveBookingQuote infers one-way or round-trip delivery from the client fee', () => {
  const delivery = { pickupOption: 'delivery', hasDeliveryLocation: true, clientInsuranceFee: 7840 };
  assert.equal(resolveBookingQuote(resolveBase(8, { ...delivery, clientDeliveryFee: 150000 })).deliveryFee, 150000);
  assert.equal(resolveBookingQuote(resolveBase(8, { ...delivery, clientDeliveryFee: 300000 })).deliveryFee, 300000);
  assert.throws(
    () => resolveBookingQuote(resolveBase(8, { ...delivery, clientDeliveryFee: 0 })),
    (e) => e.code === QUOTE_ERROR_CODES.UNRESOLVED_OPTIONS
  );
});

test('resolveBookingQuote prefers explicit options and ignores client fees for them', () => {
  const q = resolveBookingQuote(
    resolveBase(8, {
      pickupOption: 'delivery',
      hasDeliveryLocation: true,
      insurancePlan: 'basic',
      selfReturn: true,
      clientInsuranceFee: 1,
      clientDeliveryFee: 1,
    })
  );
  assert.equal(q.insurancePlan, 'basic');
  assert.equal(q.deliveryFee, 150000);
});

test('resolveBookingQuote ignores the delivery fee when the customer picks up the car', () => {
  const q = resolveBookingQuote(resolveBase(8, { clientInsuranceFee: 7840, clientDeliveryFee: 999 }));
  assert.equal(q.deliveryFee, 0);
});
