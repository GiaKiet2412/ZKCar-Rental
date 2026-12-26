import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRefundPreview } from '../refundPolicy.js';
import { validateRefundPolicy } from '../refundTiers.js';

const HOUR = 60 * 60 * 1000;
const TIERS = [{ minHoursBefore: 24, refundPercent: 100 }, { minHoursBefore: 0, refundPercent: 80 }];
const now = new Date('2026-12-01T00:00:00Z');
const row = (id, amount, extra = {}) => ({
  _id: id, component: 'rental', type: 'payment', status: 'completed', method: 'vnpay', amount, occurredAt: now, ...extra
});
const refund = (parentRecord, amount, extra = {}) => row(`r-${parentRecord}-${amount}`, amount, { type: 'refund', parentRecord, ...extra });
const run = (records, hoursToPickup = 1, cause = 'customer') => buildRefundPreview({
  booking: { status: 'confirmed', paymentStatus: 'paid', ledgerVersion: 1, finalAmount: 1000000, pickupDate: new Date(now.getTime() + hoursToPickup * HOUR) },
  records, now, cause, policy: validateRefundPolicy({ tiers: TIERS }).policy
});
const money = ({ preview }) => [preview.refundAmount, preview.cancellationFee];
const total = ({ preview }) => preview.allocations.reduce((sum, item) => sum + item.refundAmount, 0);

test('the percentage applies to everything collected, minus refunds already made or pending', () => {
  for (const status of ['pending', 'completed']) {
    // 80% của 1.000.000 = 800.000; đã giữ 500.000 nên chỉ còn 300.000 (không phải 80% của 500.000).
    const result = run([row('a', 1000000), refund('a', 500000, { status })]);
    assert.deepEqual(money(result), [300000, 200000]);
    assert.equal(total(result), 300000);
  }
  assert.deepEqual(money(run([row('a', 1000000), refund('a', 500000)], 48)), [500000, 0]);
});

test('nothing more is due once earlier refunds reach the policy amount', () => {
  for (const amount of [800000, 900000]) {
    const result = run([row('a', 1000000), refund('a', amount)]);
    assert.deepEqual(money(result), [0, 1000000 - amount]);
    assert.deepEqual(result.preview.allocations, []);
  }
});

test('failed and cancelled refunds, and deposit refunds, are not deducted', () => {
  const result = run([
    row('a', 1000000), row('d', 3000000, { component: 'deposit' }),
    refund('a', 400000, { status: 'failed' }), refund('a', 400000, { status: 'cancelled' }),
    refund('d', 3000000, { component: 'deposit' })
  ]);
  assert.deepEqual(money(result), [800000, 200000]);
});

test('allocations add up to the refund and stay within each payment', () => {
  const payments = [
    row('old', 333333, { occurredAt: new Date(now.getTime() - 2 * HOUR) }),
    row('mid', 500001, { occurredAt: new Date(now.getTime() - HOUR) }),
    row('new', 700000)
  ];
  for (const earlier of [0, 1, 250000, 700000]) {
    for (const hours of [1, 48]) {
      const result = run(earlier ? [...payments, refund('new', earlier)] : payments, hours);
      assert.equal(total(result), result.preview.refundAmount);
      for (const item of result.preview.allocations) {
        const taken = item.recordId === 'new' ? earlier : 0;
        assert.ok(item.refundAmount > 0 && item.refundAmount <= item.paidAmount - taken);
      }
    }
  }
});

test('an inconsistent ledger is rejected', () => {
  const base = [row('a', 500000), row('b', 500000), row('d', 3000000, { component: 'deposit' })];
  const bad = {
    'refund above its payment, hidden by the total': refund('a', 600000),
    'refund without a matching payment': refund('missing', 100000),
    'rental refund pointing at a deposit payment': refund('d', 100000),
    'deposit refund pointing at a rental payment': refund('a', 100000, { component: 'deposit' }),
    'negative refund': refund('a', -100000),
    'fractional refund': refund('a', 100.5),
    'invalid payment amount': row('c', -1)
  };
  for (const [name, extra] of Object.entries(bad)) {
    assert.equal(run([...base, extra]).code, 'ledger_inconsistent', name);
  }
  assert.equal(run([...base, refund('a', 300000), refund('a', 300000, { status: 'pending' })]).code, 'ledger_inconsistent');
});
