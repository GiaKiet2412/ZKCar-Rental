import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decideBookingAccess,
  generateAccessToken,
  hashAccessToken,
  tokenMatches,
} from '../bookingAccess.js';

const guestBooking = { _id: 'b1', user: null };
const ownedBooking = { _id: 'b2', user: 'u1' };

test('generated tokens are long, random and only their hash is comparable', () => {
  const a = generateAccessToken();
  const b = generateAccessToken();
  assert.equal(a.length, 48);
  assert.notEqual(a, b);
  assert.equal(hashAccessToken(a).length, 64);
  assert.equal(tokenMatches(a, hashAccessToken(a)), true);
  assert.equal(tokenMatches(b, hashAccessToken(a)), false);
});

test('tokenMatches rejects missing, non-string, oversized tokens and bad hashes', () => {
  const hash = hashAccessToken('secret');
  assert.equal(tokenMatches(undefined, hash), false);
  assert.equal(tokenMatches('', hash), false);
  assert.equal(tokenMatches({ $ne: '' }, hash), false);
  assert.equal(tokenMatches('x'.repeat(500), hash), false);
  assert.equal(tokenMatches('secret', undefined), false);
  assert.equal(tokenMatches('secret', 'short'), false);
});

test('unknown booking -> 404', () => {
  const d = decideBookingAccess({ booking: null });
  assert.equal(d.allowed, false);
  assert.equal(d.status, 404);
});

test('admin may access any booking', () => {
  assert.equal(decideBookingAccess({ booking: ownedBooking, user: { _id: 'a', role: 'admin' } }).allowed, true);
  assert.equal(decideBookingAccess({ booking: guestBooking, user: { _id: 'a', role: 'admin' } }).allowed, true);
});

test('an owned booking is only readable by its owner', () => {
  assert.equal(decideBookingAccess({ booking: ownedBooking, user: { _id: 'u1', role: 'user' } }).allowed, true);
  const other = decideBookingAccess({ booking: ownedBooking, user: { _id: 'u2', role: 'user' } });
  assert.equal(other.allowed, false);
  assert.equal(other.status, 403);
  const anonymous = decideBookingAccess({ booking: ownedBooking });
  assert.equal(anonymous.allowed, false);
  assert.equal(anonymous.status, 403);
});

test('a guest booking requires the secret token, even for logged-in users', () => {
  const token = generateAccessToken();
  const storedHash = hashAccessToken(token);
  assert.equal(decideBookingAccess({ booking: guestBooking, token, storedHash }).allowed, true);
  assert.equal(
    decideBookingAccess({ booking: guestBooking, user: { _id: 'u1', role: 'user' }, token, storedHash }).allowed,
    true
  );
  assert.equal(decideBookingAccess({ booking: guestBooking, storedHash }).allowed, false);
  assert.equal(decideBookingAccess({ booking: guestBooking, user: { _id: 'u1', role: 'user' }, storedHash }).allowed, false);
  assert.equal(decideBookingAccess({ booking: guestBooking, token: 'wrong', storedHash }).status, 403);
});

test('legacy guest bookings without a stored hash are not reachable by id', () => {
  const d = decideBookingAccess({ booking: guestBooking, token: 'anything', storedHash: undefined });
  assert.equal(d.allowed, false);
  assert.equal(d.status, 403);
});
