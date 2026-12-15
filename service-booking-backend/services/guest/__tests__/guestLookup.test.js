import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_VERIFY_ATTEMPTS,
  buildSearchQuery,
  checkTrackingCode,
  codesMatch,
  createTrackingKey,
  escapeRegExp,
  normalizeInput,
  validateEmail,
  validatePhone,
} from '../guestLookup.js';

const emailRegex = (query) => query.$and[0].$or[0]['customerInfo.email'].$regex;

test('wildcard characters in the email can no longer match other customers', () => {
  const query = buildSearchQuery('.*', undefined);
  assert.equal(emailRegex(query).test('victim@example.com'), false);
  assert.equal(emailRegex(query).test('.*'), true);

  const partial = buildSearchQuery('.*@example.com', undefined);
  assert.equal(emailRegex(partial).test('victim@example.com'), false);
});

test('a legitimate email still matches exactly, case-insensitively', () => {
  const query = buildSearchQuery('John.Doe+rent@Example.com', undefined);
  const regex = emailRegex(query);
  assert.equal(regex.test('john.doe+rent@example.com'), true);
  assert.equal(regex.test('JOHN.DOE+RENT@EXAMPLE.COM'), true);
  assert.equal(regex.test('xjohn.doe+rent@example.com'), false);
  assert.equal(regex.test('john.doe+rent@example.com.evil.io'), false);
  assert.equal(regex.test('john.doerent@example.com'), false);
});

test('empty, blank or non-string email never produces a match-all query', () => {
  assert.deepEqual(buildSearchQuery('', ''), {});
  assert.deepEqual(buildSearchQuery('   ', '   '), {});
  assert.deepEqual(buildSearchQuery(undefined, undefined), {});
  assert.deepEqual(buildSearchQuery(['a@b.co'], { $ne: '' }), {});
  assert.deepEqual(buildSearchQuery({ $ne: '' }, 123), {});
});

test('a phone number alone never produces a query (email is required)', () => {
  assert.deepEqual(buildSearchQuery(undefined, '0901 234 567'), {});
  assert.deepEqual(buildSearchQuery('', '0901234567'), {});
  assert.deepEqual(buildSearchQuery('   ', '0901234567'), {});
});

test('email only: matches bookings by email on customer or guest info', () => {
  const query = buildSearchQuery('a@b.co', undefined);
  assert.equal(query.$and.length, 1);
  assert.equal(query.$and[0].$or.length, 2);
  assert.equal(query.$or, undefined);
});

test('email and phone must BOTH match (no $or across the two)', () => {
  const query = buildSearchQuery('a@b.co', '0901 234 567');
  assert.equal(query.$or, undefined);
  assert.equal(query.$and.length, 2);
  assert.ok(query.$and[0].$or[0]['customerInfo.email']);
  assert.deepEqual(query.$and[1], {
    $or: [{ 'customerInfo.phone': '0901234567' }, { 'guestInfo.phone': '0901234567' }],
  });
});

test("another person's phone with my own email cannot widen the lookup", () => {
  const query = buildSearchQuery('attacker@evil.io', '0987654321');
  // mỗi điều kiện nằm trong $and nên đơn của nạn nhân (chỉ khớp số điện thoại) không thể thỏa cả hai
  assert.equal(query.$and.length, 2);
  assert.equal(emailRegex(query).test('victim@example.com'), false);
  assert.equal(emailRegex(query).test('attacker@evil.io'), true);
});

test('validators reject non-string input instead of throwing', () => {
  assert.equal(validateEmail(['a@b.co']), false);
  assert.equal(validateEmail({ $ne: '' }), false);
  assert.equal(validateEmail('a@b.co'), true);
  assert.equal(validatePhone(901234567), false);
  assert.equal(validatePhone('0901234567'), true);
  assert.equal(validatePhone('0901 234 567'), true);
  assert.equal(normalizeInput({ a: 1 }), '');
  assert.equal(createTrackingKey({ $ne: '' }, undefined), '');
  assert.equal(createTrackingKey(' A@B.co ', '0901 234 567'), 'both:a@b.co:0901234567');
});

test('escapeRegExp escapes every regex metacharacter', () => {
  const nasty = '.*+?^${}()|[]\\';
  assert.equal(new RegExp(`^${escapeRegExp(nasty)}$`).test(nasty), true);
});

const fresh = (overrides = {}) => ({
  code: 'ABCD1234',
  expiresAt: new Date(Date.now() + 60_000),
  attempts: 0,
  ...overrides,
});

test('correct code is accepted case-insensitively and resets the attempt counter', () => {
  const stored = fresh({ attempts: 3 });
  assert.equal(checkTrackingCode(stored, 'abcd1234').status, 'ok');
  assert.equal(stored.attempts, 0);
});

test('missing and expired codes are reported', () => {
  assert.equal(checkTrackingCode(undefined, 'X').status, 'missing');
  assert.equal(checkTrackingCode(fresh({ expiresAt: new Date(Date.now() - 1) }), 'ABCD1234').status, 'expired');
});

test('wrong guesses are counted and the code locks after the maximum attempts', () => {
  const stored = fresh();
  for (let i = 1; i < MAX_VERIFY_ATTEMPTS; i += 1) {
    const result = checkTrackingCode(stored, 'WRONG000');
    assert.equal(result.status, 'invalid');
    assert.equal(result.attemptsLeft, MAX_VERIFY_ATTEMPTS - i);
  }
  assert.equal(checkTrackingCode(stored, 'WRONG000').status, 'locked');
  // once locked, even the right code is refused
  assert.equal(checkTrackingCode(stored, 'ABCD1234').status, 'locked');
});

test('non-string codes count as a failed attempt instead of throwing', () => {
  const stored = fresh();
  assert.equal(checkTrackingCode(stored, { $ne: '' }).status, 'invalid');
  assert.equal(stored.attempts, 1);
  assert.equal(codesMatch('ABCD1234', undefined), false);
  assert.equal(codesMatch('ABCD1234', 'ABCD123'), false);
});
