import test from 'node:test';
import assert from 'node:assert/strict';
import { assessReconciliation, CONDITIONS } from '../reconciliationAssessment.js';

const booking = { _id: 'b', status: 'confirmed', paymentStatus: 'paid', ledgerVersion: 1, needsReview: true };
const event = (id, status, rental, deposit = 0) => ({ _id: id, status, amount: rental + deposit, allocation: { rental, deposit } });
const pay = (id, eventId, amount, component = 'rental') => ({
  _id: id, type: 'payment', component, amount, status: 'completed', method: 'vnpay', providerEvent: eventId
});
const refund = (id, parent, amount, status = 'completed', component = 'rental') => ({
  _id: id, type: 'refund', component, amount, status, method: 'vnpay', parentRecord: parent
});

// Đơn trả trùng đã hoàn xong khoản trùng: không còn gì vướng.
const events = [event('e1', 'settled', 500), event('e2', 'reconciliation_required', 500)];
const records = [pay('p1', 'e1', 500), pay('p2', 'e2', 500), refund('r1', 'p2', 500)];

const assess = (extra = {}) => assessReconciliation({ booking, events, records, ...extra });
const codes = (extra) => assess(extra).conditions.map((condition) => condition.code);

test('a refunded duplicate on a confirmed booking has no open condition', () => {
  const result = assess();
  assert.deepEqual(result.conditions, []);
  assert.equal(result.eligibleToClose, true);
  assert.deepEqual(result.money.rental.applied.collected, 500);
  assert.deepEqual(result.money.rental.unapplied, { collected: 500, refunded: 500, pendingRefund: 0, deducted: 0, remaining: 0 });
});

test('a booking that is not flagged is never eligible to close', () => {
  assert.equal(assess({ booking: { ...booking, needsReview: false } }).eligibleToClose, false);
});

test('received, initiated and failed orders all block', () => {
  const extra = [...events, event('e3', 'received', 500), event('e4', 'initiated', 500), event('e5', 'failed', 500)];
  assert.deepEqual(codes({ events: extra }), ['payment_processing', 'payment_unverified', 'payment_failed_unverified']);
});

test('only unverified orders are marked as needing admin verification', () => {
  const extra = [...events, event('e3', 'received', 500), event('e4', 'initiated', 500), event('e5', 'failed', 500)];
  assert.deepEqual(assess({ events: extra }).conditions.map((c) => [c.code, Boolean(c.requiresAdminVerification)]),
    [['payment_processing', false], ['payment_unverified', true], ['payment_failed_unverified', true]]);
});

test('a pending refund is neither done nor ignored', () => {
  const rows = [records[0], records[1], refund('r1', 'p2', 500, 'pending')];
  assert.deepEqual(codes({ records: rows }), ['refund_pending', 'unapplied_rental_unrefunded']);
});

test('a failed refund leaves the unapplied money open', () => {
  assert.deepEqual(codes({ records: [records[0], records[1], refund('r1', 'p2', 500, 'failed')] }), ['unapplied_rental_unrefunded']);
});

test('a flag without any reconciliation event is unexplained', () => {
  const result = assess({ booking: { ...booking, reviewReason: 'booking_not_payable' }, events: [events[0]], records: [records[0]] });
  assert.deepEqual(result.conditions.map((c) => c.code), ['no_reconciliation_event']);
  assert.deepEqual(result.conditions[0].details, { reviewReason: 'booking_not_payable', eventStatuses: ['settled'] });
});

test('missing rows and wrong allocation are reported separately', () => {
  assert.deepEqual(codes({ records: [records[0]] }), ['ledger_missing']);
  assert.deepEqual(codes({ records: [pay('p1', 'e1', 400), records[1], records[2]] }), ['ledger_allocation_mismatch']);
  const swapped = [event('e1', 'settled', 0, 500), events[1]];
  assert.ok(codes({ events: swapped }).includes('ledger_allocation_mismatch'));
});

test('broken links and over refunds are reported', () => {
  assert.ok(codes({ records: [...records, refund('r2', 'nope', 100)] }).includes('ledger_broken_link'));
  assert.ok(codes({ records: [...records, refund('r2', 'p1', 100, 'completed', 'deposit')] }).includes('ledger_broken_link'));
  assert.ok(codes({ records: [...records, pay('p3', 'unknown', 100)] }).includes('ledger_broken_link'));
  assert.ok(codes({ records: [...records, refund('r2', 'p2', 1)] }).includes('ledger_over_refund'));
});

test('an unapplied deposit is a blocker left to D4', () => {
  const result = assess({
    events: [events[0], event('e2', 'reconciliation_required', 500, 3000)],
    records: [...records, pay('p3', 'e2', 3000, 'deposit')]
  });
  assert.deepEqual(result.conditions.map((c) => [c.code, c.deferredTo]), [['deposit_unresolved', 'D4']]);
  assert.deepEqual(result.conditions[0].details, { unapplied: 3000, heldAfterBookingEnded: 0 });
});

test('an applied deposit blocks only once the booking has ended', () => {
  const withDeposit = [event('e1', 'settled', 500, 3000), events[1]];
  const rows = [...records, pay('p0', 'e1', 3000, 'deposit')];
  assert.deepEqual(codes({ events: withDeposit, records: rows }), []);
  assert.deepEqual(codes({ events: withDeposit, records: rows, booking: { ...booking, status: 'completed' } }), ['deposit_unresolved']);
});

test('a cancelled booking must have its agreed refund completed', () => {
  const cancelled = { ...booking, status: 'cancelled', cancellation: { cause: 'customer', refundTotal: 400 } };
  assert.deepEqual(codes({ booking: cancelled }), ['policy_refund_incomplete']);
  assert.deepEqual(codes({ booking: cancelled, records: [...records, refund('r2', 'p1', 400)] }), []);
  assert.deepEqual(codes({ booking: cancelled, records: [...records, refund('r2', 'p1', 500)] }), ['ledger_over_refund']);
  assert.deepEqual(codes({ booking: { ...booking, status: 'cancelled' } }), ['cancelled_payment_unresolved']);
});

test('a booking paid before the ledger is not inferred from partial rows', () => {
  const legacy = { ...booking, ledgerVersion: undefined };
  assert.deepEqual(codes({ booking: legacy, events: [events[1]], records: [records[1], records[2]] }), ['legacy_unverifiable']);
});

test('pending booking, payment status mismatch and vehicle conflict', () => {
  const unapplied = { events: [events[1]], records: [records[1], records[2]] };
  assert.deepEqual(codes({ ...unapplied, booking: { _id: 'b', status: 'pending', paymentStatus: 'refunded', needsReview: true } }),
    ['booking_still_pending']);
  assert.deepEqual(codes({ booking: { ...booking, paymentStatus: 'refunded' } }), ['payment_status_mismatch']);
  assert.deepEqual(codes({ conflicts: ['other'] }), ['vehicle_conflict']);
});

test('every condition code is stable and has a message', () => {
  assert.equal(Object.keys(CONDITIONS).length, 17);
  for (const message of Object.values(CONDITIONS)) assert.ok(message.length > 0);
});
