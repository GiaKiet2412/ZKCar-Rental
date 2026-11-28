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

test('rejects negative, fractional, unsafe and overflowing progression offsets', () => {
  const cumulativePolicy = policy('CUMULATIVE');
  for (const offset of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => calculatePricingPolicy({ ...input(30 * 60 * 1000, { policy: cumulativePolicy }), discountProgressBlocks: offset }),
      error => error.code === PRICING_ERROR_CODES.INVALID_PRICING_INPUT,
    );
  }
  assert.throws(
    () => calculatePricingPolicy({
      ...input(30 * 60 * 1000, { policy: cumulativePolicy }),
      discountProgressBlocks: Number.MAX_SAFE_INTEGER,
    }),
    error => error.code === PRICING_ERROR_CODES.AMOUNT_OVERFLOW,
  );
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
  const cappedPolicy=policy('PER_BOOKING',{maxDiscountAmountVnd:5_000});
  const result=calculatePricingPolicy({...input(5*60*60*1000),policy:cappedPolicy});
  assert.equal(result.calculatedDiscountBeforeCapVnd,10_000);
  assert.equal(result.discountAmountVnd,5_000);
  assert.equal(result.discountCapApplied,true);
  assert.equal(result.finalAmountVnd,result.subtotalVnd-5_000);
  assert.equal(result.tiers.reduce((n,t)=>n+t.discountAmountVnd,0),5_000);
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


test('minimum billing uplift is charged but excluded from discount allocation and progression', () => {
  const cumulativePolicy = policy('CUMULATIVE', { minBillableBlocks: 3 });
  const result = calculatePricingPolicy({
    ...input(10 * 60 * 1000, { policy: cumulativePolicy }),
    discountProgressBlocks: 0,
  });
  assert.equal(result.actualBillableBlocks, 1);
  assert.equal(result.chargeableBlocks, 3);
  assert.equal(result.progressBlockCount, 1);
  assert.equal(result.discountedBlockCount, 1);
  assert.equal(result.minimumBillableUpliftBlocks, 2);
  assert.equal(result.minimumBillableUpliftSubtotalVnd, 100_000);
  assert.equal(result.allocatedStartBlock, 1);
  assert.equal(result.allocatedEndBlock, 1);
  assert.equal(result.subtotalVnd, 150_000);
  assert.equal(result.discountEligibleSubtotalVnd, 50_000);
  assert.equal(result.finalAmountVnd, result.subtotalVnd - result.discountAmountVnd);
  assert.equal(result.tiers.reduce((sum, tier) => sum + tier.blockCount, 0), result.discountedBlockCount);
  assert.equal(result.tiers.reduce((sum, tier) => sum + tier.subtotalVnd, 0) + result.minimumBillableUpliftSubtotalVnd, result.subtotalVnd);
  assert.equal(result.tiers.reduce((sum, tier) => sum + tier.amountAfterDiscountVnd, 0) + result.minimumBillableUpliftSubtotalVnd, result.finalAmountVnd);
});

test('minimum billing uplift is not discounted or counted as progression in a positive discount tier', () => {
  const upliftPolicy = policy('CUMULATIVE', { minBillableBlocks: 12 });
  const result = calculatePricingPolicy({
    ...input(5 * 60 * 60 * 1000, { policy: upliftPolicy }),
    discountProgressBlocks: 0,
  });

  // Ten actual blocks reach the positive 10% tier (blocks 9-10); two uplift
  // blocks are charged but must not be allocated into that tier.
  assert.equal(result.actualBillableBlocks, 10);
  assert.equal(result.chargeableBlocks, 12);
  assert.equal(result.progressBlockCount, 10);
  assert.equal(result.discountedBlockCount, 10);
  assert.equal(result.minimumBillableUpliftBlocks, 2);
  assert.equal(result.allocatedStartBlock, 1);
  assert.equal(result.allocatedEndBlock, 10);

  assert.equal(result.subtotalVnd, 600_000);
  assert.equal(result.discountEligibleSubtotalVnd, 100_000);
  assert.equal(result.minimumBillableUpliftSubtotalVnd, 100_000);
  assert.equal(result.discountAmountVnd, 10_000);
  assert.equal(result.finalAmountVnd, 590_000);

  assert.deepEqual(
    result.tiers.map(tier => [tier.startBlock, tier.endBlock, tier.blockCount, tier.discountAmountVnd]),
    [[1, 8, 8, 0], [9, 10, 2, 10_000]],
  );
  assert.equal(
    result.tiers.reduce((sum, tier) => sum + tier.subtotalVnd, 0)
      + result.minimumBillableUpliftSubtotalVnd,
    result.subtotalVnd,
  );
  assert.equal(
    result.tiers.reduce((sum, tier) => sum + tier.amountAfterDiscountVnd, 0)
      + result.minimumBillableUpliftSubtotalVnd,
    result.finalAmountVnd,
  );
  assert.equal(result.finalAmountVnd, result.subtotalVnd - result.discountAmountVnd);
});

test('CUMULATIVE progression across incremental calculations advances only by actual blocks', () => {
  const cumulativePolicy = policy('CUMULATIVE', { minBillableBlocks: 3 });
  const first = calculatePricingPolicy({ ...input(10 * 60 * 1000, { policy: cumulativePolicy }), discountProgressBlocks: 0 });
  const second = calculatePricingPolicy({ ...input(60 * 60 * 1000, { policy: cumulativePolicy }), discountProgressBlocks: first.progressBlockCount });
  const third = calculatePricingPolicy({
    ...input(2 * 60 * 60 * 1000, { policy: cumulativePolicy }),
    discountProgressBlocks: first.progressBlockCount + second.progressBlockCount,
  });
  assert.deepEqual([first.actualBillableBlocks, first.chargeableBlocks, first.progressBlockCount], [1, 3, 1]);
  assert.deepEqual([first.allocatedStartBlock, first.allocatedEndBlock], [1, 1]);
  assert.deepEqual([second.actualBillableBlocks, second.chargeableBlocks, second.progressBlockCount], [2, 3, 2]);
  assert.deepEqual([second.allocatedStartBlock, second.allocatedEndBlock], [2, 3]);
  assert.deepEqual([third.actualBillableBlocks, third.chargeableBlocks, third.progressBlockCount], [4, 4, 4]);
  assert.deepEqual([third.allocatedStartBlock, third.allocatedEndBlock], [4, 7]);
});

test('full Booking recalculation and a new Booking both start progression at zero', () => {
  const cumulativePolicy = policy('CUMULATIVE', { minBillableBlocks: 3 });
  const fullBooking = calculatePricingPolicy({
    ...input(2 * 60 * 60 * 1000, { policy: cumulativePolicy }),
    discountProgressBlocks: 0,
  });
  const newBooking = calculatePricingPolicy({
    ...input(60 * 60 * 1000, { policy: cumulativePolicy }),
    discountProgressBlocks: 0,
  });
  assert.equal(fullBooking.actualBillableBlocks, 4);
  assert.equal(fullBooking.progressBlockCount, 4);
  assert.deepEqual([fullBooking.allocatedStartBlock, fullBooking.allocatedEndBlock], [1, 4]);
  assert.equal(newBooking.discountProgressBlocks, 0);
  assert.deepEqual([newBooking.allocatedStartBlock, newBooking.allocatedEndBlock], [1, 2]);
});

test('CUMULATIVE allocation respects tier boundaries after a non-zero actual offset', () => {
  const cumulativePolicy = policy('CUMULATIVE');
  const result = calculatePricingPolicy({
    ...input(60 * 60 * 1000, { policy: cumulativePolicy }),
    discountProgressBlocks: 7,
  });
  assert.equal(result.progressBlockCount, 2);
  assert.deepEqual([result.allocatedStartBlock, result.allocatedEndBlock], [8, 9]);
  assert.deepEqual(result.tiers.map(tier => [tier.startBlock, tier.endBlock, tier.blockCount]), [[8, 8, 1], [9, 9, 1]]);
});

test('maximum discount cap preserves tier and aggregate monetary invariants across cap positions', () => {
  const positiveTiers = [
    { startBlock: 1, endBlock: 8, discountRateNumerator: 1, discountRateDenominator: 10 },
    { startBlock: 9, endBlock: 16, discountRateNumerator: 1, discountRateDenominator: 5 },
    { startBlock: 17, endBlock: 24, discountRateNumerator: 3, discountRateDenominator: 10 },
    { startBlock: 25, endBlock: null, discountRateNumerator: 2, discountRateDenominator: 5 },
  ];
  const cases = [
    { cap: undefined, expected: 60_000, applied: false },
    { cap: 0, expected: 0, applied: true },
    { cap: 20_000, expected: 20_000, applied: true },
    { cap: 40_000, expected: 40_000, applied: true },
    { cap: 50_000, expected: 50_000, applied: true },
    { cap: 100_000, expected: 60_000, applied: false },
  ];
  for (const item of cases) {
    const configuredPolicy = {
      ...policy(),
      tiers: positiveTiers,
      ...(item.cap === undefined ? {} : { constraints: { maxDiscountAmountVnd: item.cap } }),
    };
    const result = calculatePricingPolicy(input(5 * 60 * 60 * 1000, { policy: configuredPolicy }));
    assert.equal(result.calculatedDiscountBeforeCapVnd, 60_000);
    assert.equal(result.discountAmountVnd, item.expected);
    assert.equal(result.discountCapApplied, item.applied);
    assert.equal(result.subtotalVnd, 500_000);
    assert.equal(result.finalAmountVnd, result.subtotalVnd - item.expected);
    assert.ok(result.discountAmountVnd <= result.calculatedDiscountBeforeCapVnd);
    assert.ok(result.discountAmountVnd <= result.subtotalVnd);
    assert.ok(result.finalAmountVnd >= 0);
    assert.equal(result.tiers.reduce((sum, tier) => sum + tier.discountAmountVnd, 0), item.expected);
    assert.equal(result.tiers.reduce((sum, tier) => sum + tier.subtotalVnd, 0), result.subtotalVnd);
    assert.equal(result.tiers.reduce((sum, tier) => sum + tier.amountAfterDiscountVnd, 0), result.finalAmountVnd);
    for (const tier of result.tiers) assert.ok(tier.discountAmountVnd <= tier.calculatedDiscountVnd);
  }
});

test('cap is allocated in global tier order and can cut through the next tier', () => {
  const positiveTiers = [
    { startBlock: 1, endBlock: 8, discountRateNumerator: 1, discountRateDenominator: 10 },
    { startBlock: 9, endBlock: 16, discountRateNumerator: 1, discountRateDenominator: 5 },
    { startBlock: 17, endBlock: 24, discountRateNumerator: 3, discountRateDenominator: 10 },
    { startBlock: 25, endBlock: null, discountRateNumerator: 2, discountRateDenominator: 5 },
  ];
  const result = calculatePricingPolicy(input(5 * 60 * 60 * 1000, {
    policy: { ...policy(), tiers: positiveTiers, constraints: { maxDiscountAmountVnd: 50_000 } },
  }));
  assert.deepEqual(result.tiers.map(tier => tier.discountAmountVnd), [40_000, 10_000]);
  assert.deepEqual(result.tiers.map(tier => tier.calculatedDiscountVnd), [40_000, 20_000]);
});
