import test from 'node:test';
import assert from 'node:assert/strict';
import { allocateBlockRange } from '../blockRangeAllocator.js';
import { PRICING_ERROR_CODES } from '../errors.js';

const tiers = [
  { startBlock: 1, endBlock: 8, discountRateNumerator: 0, discountRateDenominator: 1 },
  { startBlock: 9, endBlock: 16, discountRateNumerator: 1, discountRateDenominator: 10 },
  { startBlock: 17, endBlock: 24, discountRateNumerator: 1, discountRateDenominator: 5 },
  { startBlock: 25, endBlock: null, discountRateNumerator: 3, discountRateDenominator: 10 },
];

test('allocates from block one and within a single tier', () => {
  assert.deepEqual(allocateBlockRange(1, 3, tiers).map(x => x.blockCount), [3]);
  assert.deepEqual(allocateBlockRange(10, 2, tiers).map(x => [x.startBlock, x.endBlock, x.blockCount]), [[10,11,2]]);
});

test('allocates across two and multiple tiers without gaps or duplicates', () => {
  const two = allocateBlockRange(7, 4, tiers);
  assert.deepEqual(two.map(x => [x.startBlock,x.endBlock,x.blockCount]), [[7,8,2],[9,10,2]]);
  const many = allocateBlockRange(7, 20, tiers);
  assert.deepEqual(many.map(x => x.blockCount), [2,8,8,2]);
  assert.equal(many.reduce((n,x) => n+x.blockCount,0), 20);
  const blocks = many.flatMap(x => Array.from({length:x.blockCount},(_,i)=>x.startBlock+i));
  assert.equal(new Set(blocks).size, 20);
  assert.deepEqual(blocks, Array.from({length:20},(_,i)=>i+7));
});

test('tests one block before, at and after each configured boundary', () => {
  for (const [before, at, after] of [[7,8,9],[15,16,17],[23,24,25]]) {
    assert.equal(allocateBlockRange(before,1,tiers)[0].endBlock,before);
    assert.equal(allocateBlockRange(at,1,tiers)[0].startBlock,at);
    assert.equal(allocateBlockRange(after,1,tiers)[0].startBlock,after);
  }
});

test('handles exact tier boundary and open-ended final tier', () => {
  assert.deepEqual(allocateBlockRange(1,8,tiers).map(x=>x.blockCount),[8]);
  assert.deepEqual(allocateBlockRange(9,8,tiers).map(x=>x.blockCount),[8]);
  assert.deepEqual(allocateBlockRange(17,8,tiers).map(x=>x.blockCount),[8]);
  assert.deepEqual(allocateBlockRange(25,100,tiers).map(x=>x.blockCount),[100]);
});

test('rejects invalid ranges and unsafe cumulative offsets', () => {
  for (const [start,count] of [[0,1],[-1,1],[1,0],[1,1.5],[Number.MAX_SAFE_INTEGER,2]]) {
    assert.throws(()=>allocateBlockRange(start,count,tiers), error =>
      [PRICING_ERROR_CODES.INVALID_PRICING_INPUT,PRICING_ERROR_CODES.AMOUNT_OVERFLOW].includes(error.code));
  }
});
