import crypto from 'crypto';

// Pure helpers for the guest booking lookup (tracking code + booking detail).
// Kept free of database/email dependencies so they can be unit tested.

export const MAX_VERIFY_ATTEMPTS = 5;

export const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const validateEmail = (email) => {
  if (typeof email !== 'string') return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
};

export const validatePhone = (phone) => {
  if (typeof phone !== 'string') return false;
  return /^0\d{9}$/.test(phone.replace(/\s+/g, ''));
};

export const normalizeInput = (input) => {
  if (typeof input !== 'string') return '';
  return input.trim().toLowerCase().replace(/\s+/g, '');
};

export const createTrackingKey = (email, phone) => {
  const normalizedEmail = normalizeInput(email);
  const normalizedPhone = normalizeInput(phone);

  if (normalizedEmail && normalizedPhone) {
    return `both:${normalizedEmail}:${normalizedPhone}`;
  } else if (normalizedEmail) {
    return `email:${normalizedEmail}`;
  } else if (normalizedPhone) {
    return `phone:${normalizedPhone}`;
  }
  return '';
};

// Email is matched case-insensitively but literally: user input is escaped so characters such as
// ".*" can never act as a wildcard. Empty or non-string inputs add no condition.
export const buildSearchQuery = (email, phone) => {
  const orConditions = [];

  const normalizedEmail = normalizeInput(email);
  if (normalizedEmail) {
    const exactEmail = new RegExp(`^${escapeRegExp(normalizedEmail)}$`, 'i');
    orConditions.push(
      { 'customerInfo.email': { $regex: exactEmail } },
      { 'guestInfo.email': { $regex: exactEmail } }
    );
  }

  const normalizedPhone = normalizeInput(phone);
  if (normalizedPhone) {
    orConditions.push(
      { 'customerInfo.phone': normalizedPhone },
      { 'guestInfo.phone': normalizedPhone }
    );
  }

  return orConditions.length > 0 ? { $or: orConditions } : {};
};

export const codesMatch = (expected, provided) => {
  if (typeof expected !== 'string' || typeof provided !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(provided.trim().toUpperCase());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// Decides the outcome of a verification attempt and counts wrong guesses on storedData.
// status: missing | expired | locked | invalid | ok
export const checkTrackingCode = (storedData, providedCode, now = new Date()) => {
  if (!storedData) return { status: 'missing' };
  if (storedData.expiresAt < now) return { status: 'expired' };
  if ((storedData.attempts || 0) >= MAX_VERIFY_ATTEMPTS) return { status: 'locked' };

  if (codesMatch(storedData.code, providedCode)) {
    storedData.attempts = 0;
    return { status: 'ok' };
  }

  storedData.attempts = (storedData.attempts || 0) + 1;
  const attemptsLeft = Math.max(MAX_VERIFY_ATTEMPTS - storedData.attempts, 0);
  return { status: attemptsLeft === 0 ? 'locked' : 'invalid', attemptsLeft };
};
