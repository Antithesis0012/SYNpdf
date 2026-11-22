'use strict';
const { HttpError } = require('./errors');

// Deliberately simple: something@something.tld, no spaces. Real verification
// would be a confirmation email, which is out of scope.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function requireString(body, field) {
  const v = body?.[field];
  if (typeof v !== 'string') throw new HttpError(400, 'VALIDATION_ERROR', `"${field}" is required and must be a string`);
  return v;
}

/** Lower-case and trim, so "Alice@X.com " and "alice@x.com" are one account. */
function normalizeEmail(raw) {
  const email = raw.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid email address');
  return email;
}

function validatePassword(password) {
  if (password.length < 8) throw new HttpError(400, 'VALIDATION_ERROR', 'Password must be at least 8 characters');
  // bcrypt only looks at the first 72 bytes; refuse longer ones instead of silently truncating.
  if (Buffer.byteLength(password, 'utf8') > 72) throw new HttpError(400, 'VALIDATION_ERROR', 'Password must be at most 72 bytes');
  return password;
}

function validateRegister(body) {
  const email = normalizeEmail(requireString(body, 'email'));
  const password = validatePassword(requireString(body, 'password'));
  const name = requireString(body, 'name').trim();
  if (name.length < 1 || name.length > 100) throw new HttpError(400, 'VALIDATION_ERROR', 'Name must be 1-100 characters');
  return { email, password, name };
}

function validateLogin(body) {
  const email = requireString(body, 'email').trim().toLowerCase();
  const password = requireString(body, 'password');
  if (!email || !password) throw new HttpError(400, 'VALIDATION_ERROR', 'Email and password are required');
  return { email, password };
}

module.exports = { validateRegister, validateLogin, normalizeEmail };
