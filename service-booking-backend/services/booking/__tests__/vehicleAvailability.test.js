import test from 'node:test';
import assert from 'node:assert/strict';
import { BUFFER_HOURS, buildConflictQuery } from '../vehicleAvailability.js';

const HOUR = 60 * 60 * 1000;
const pickup = new Date('2026-12-20T08:00:00Z');
const returnDate = new Date('2026-12-21T08:00:00Z');

test('conflict query only looks at paid, active bookings of the same vehicle', () => {
  const query = buildConflictQuery({ vehicleId: 'v1', pickupDate: pickup, returnDate });
  assert.equal(query.vehicle, 'v1');
  assert.equal(query.paymentStatus, 'paid');
  assert.deepEqual(query.status, { $in: ['pending', 'confirmed', 'ongoing'] });
  assert.equal(query._id, undefined);
});

test('conflict window is extended by the buffer on both sides', () => {
  const query = buildConflictQuery({ vehicleId: 'v1', pickupDate: pickup, returnDate });
  assert.equal(BUFFER_HOURS, 1);
  assert.equal(query.returnDate.$gte.getTime(), pickup.getTime() - HOUR);
  assert.equal(query.pickupDate.$lte.getTime(), returnDate.getTime() + HOUR);
});

test('the booking being settled is excluded from its own conflict check', () => {
  const query = buildConflictQuery({ vehicleId: 'v1', pickupDate: pickup, returnDate, excludeBookingId: 'b1' });
  assert.deepEqual(query._id, { $ne: 'b1' });
});

test('string dates are accepted', () => {
  const query = buildConflictQuery({ vehicleId: 'v1', pickupDate: pickup.toISOString(), returnDate: returnDate.toISOString() });
  assert.equal(query.returnDate.$gte.getTime(), pickup.getTime() - HOUR);
});
