import test from 'node:test';
import assert from 'node:assert/strict';
import { calculatePricingPolicy } from '../pricingPolicyCalculator.js';
import { PRICING_ERROR_CODES } from '../errors.js';

const tiers = [
  { startBlock: 1, endBlock: 8, discountRateNumerator: 0, discountRateDenominator: 1 },
  { startBlock: 9, endBlock: 16, discountRateNumerator: 1, discountRateDenominator: 10 },
  { startBlock: 17, endBlock: 24, discountRateNumerator: 1, discountRateDenominator: 5 },
  { startBlock: 25, endBlock: null, discountRateNumerator: 3, discountRateDenominator: 10 },
];
const policy = (mode='PER_BOOKING', constraints={}) => ({
  policyType:'MARGINAL_DISCOUNT', calculationMode:mode, billingIncrementMinutes:30, tiers, constraints,
});
const input = (durationMs, extra={}) => ({
  policy:policy(), pickupTimestamp:0, returnTimestamp:durationMs, pricePerHourVnd:100_000, ...extra,
});

test('calculates PER_BOOKING marginal discount with configurable Option A fixture', () => {
  const result=calculatePricingPolicy(input(4*60*60*1000));
  assert.equal(result.actualBillableBlocks,8);
  assert.equal(result.chargeableBlocks,8);
  assert.equal(result.subtotalVnd,400_000);
  assert.equal(result.discountAmountVnd,0);
  assert.equal(result.finalAmountVnd,400_000);
  assert.equal(result.allocatedStartBlock,1);
  assert.equal(result.allocatedEndBlock,8);
});

test('calculates offset-aware CUMULATIVE allocation and requires explicit progress', () => {
  const cumulative=policy('CUMULATIVE');
  assert.throws(()=>calculatePricingPolicy({...input(60*60*1000),policy:cumulative}), error=>error.code===PRICING_ERROR_CODES.INVALID_PRICING_INPUT);
  const result=calculatePricingPolicy({...input(60*60*1000),policy:cumulative,discountProgressBlocks:8});
  assert.equal(result.allocatedStartBlock,9);
  assert.equal(result.allocatedEndBlock,10);
  assert.equal(result.discountProgressBlocks,8);
  assert.equal(result.progressBlockCount,2);
  assert.equal(result.discountAmountVnd,10_000);
});

test('rejects cumulative offsets for PER_BOOKING mode', () => {
  assert.throws(()=>calculatePricingPolicy(input(60*60*1000,{discountProgressBlocks:2})), error=>error.code===PRICING_ERROR_CODES.INVALID_PRICING_INPUT);
});

test('rounds partial billing increments upward and exact increments correctly', () => {
  assert.equal(calculatePricingPolicy(input(30*60*1000)).actualBillableBlocks,1);
  assert.equal(calculatePricingPolicy(input(30*60*1000+1)).actualBillableBlocks,2);
  assert.equal(calculatePricingPolicy(input(60*60*1000)).actualBillableBlocks,2);
});

test('minimum elapsed duration compares exact milliseconds before minute rounding', () => {
  const minPolicy=policy('PER_BOOKING',{minElapsedDurationMinutes:240});
  assert.throws(()=>calculatePricingPolicy({...input(240*60*1000-1),policy:minPolicy}), error=>error.code===PRICING_ERROR_CODES.INVALID_DURATION);
  assert.equal(calculatePricingPolicy({...input(240*60*1000),policy:minPolicy}).plannedDurationMinutes,240);
  assert.equal(calculatePricingPolicy({...input(240*60*1000+1),policy:minPolicy}).plannedDurationMinutes,241);
});

test('minimum billable blocks uplift chargeable blocks without changing elapsed duration', () => {
  const result=calculatePricingPolicy({...input(10*60*1000),policy:policy('PER_BOOKING',{minBillableBlocks:3})});
  assert.equal(result.actualBillableBlocks,1);
  assert.equal(result.chargeableBlocks,3);
  assert.equal(result.minimumBillableBlocksApplied,true);
  assert.equal(result.plannedDurationMinutes,10);
});

test('maximum duration compares exact elapsed milliseconds', () => {
  const maxPolicy=policy('PER_BOOKING',{maxElapsedDurationMinutes:60});
  assert.equal(calculatePricingPolicy({...input(60*60*1000),policy:maxPolicy}).actualBillableBlocks,2);
  assert.throws(()=>calculatePricingPolicy({...input(60*60*1000+1),policy:maxPolicy}), error=>error.code===PRICING_ERROR_CODES.INVALID_DURATION);
});

test('applies absolute VND maximum discount cap in global block order', () => {
  const cappedPolicy=policy('PER_BOOKING',{maxDiscountAmountVnd:15_000});
  const result=calculatePricingPolicy({...input(5*60*60*1000),policy:cappedPolicy});
  assert.equal(result.calculatedDiscountBeforeCapVnd,20_000);
  assert.equal(result.discountAmountVnd,15_000);
  assert.equal(result.discountCapApplied,true);
  assert.equal(result.finalAmountVnd,result.subtotalVnd-15_000);
  assert.equal(result.tiers.reduce((n,t)=>n+t.discountAmountVnd,0),15_000);
});

test('supports zero discount and a zero discount cap', () => {
  const zeroTiers=tiers.map(t=>({...t,discountRateNumerator:0}));
  const noDiscount=calculatePricingPolicy({...input(10*60*1000),policy:{...policy(),tiers:zeroTiers}});
  assert.equal(noDiscount.discountAmountVnd,0);
  const capped=calculatePricingPolicy({...input(5*60*60*1000),policy:policy('PER_BOOKING',{maxDiscountAmountVnd:0})});
  assert.equal(capped.discountAmountVnd,0);
});

test('result is JSON serializable and preserves elapsed BigInt precision as decimal text', () => {
  const result=calculatePricingPolicy(input(60*60*1000));
  const serialized=JSON.stringify(result);
  assert.equal(typeof JSON.parse(serialized).elapsedMilliseconds,'string');
  assert.equal(JSON.parse(serialized).finalAmountVnd,result.finalAmountVnd);
});

test('rejects unsafe price and invalid timestamps', () => {
  assert.throws(()=>calculatePricingPolicy({...input(60*60*1000),pricePerHourVnd:Number.MAX_SAFE_INTEGER+1}), error=>error.code===PRICING_ERROR_CODES.INVALID_BASE_PRICE);
  assert.throws(()=>calculatePricingPolicy({...input(60*60*1000),pickupTimestamp:'1970-01-01'}), error=>error.code===PRICING_ERROR_CODES.INVALID_TIMESTAMP);
});
