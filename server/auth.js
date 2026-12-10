/**
 * Password hashing and session tokens.
 *
 * Passwords are never stored. We store scrypt(password, salt): scrypt is a
 * deliberately slow, memory-hard key-derivation function, so a stolen database
 * cannot be brute-forced cheaply. Each user has a random 16-byte salt so equal
 * passwords produce different hashes.
 */
import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt);
const KEY_LEN = 32;

export async function hashPassword(password, saltHex = crypto.randomBytes(16).toString('hex')) {
  const key = await scrypt(password, Buffer.from(saltHex, 'hex'), KEY_LEN);
  return { passHash: key.toString('hex'), salt: saltHex };
}

export async function verifyPassword(password, passHash, saltHex) {
  const key = await scrypt(password, Buffer.from(saltHex, 'hex'), KEY_LEN);
  const expected = Buffer.from(passHash, 'hex');
  // constant-time comparison: does not leak how many bytes matched
  return expected.length === key.length && crypto.timingSafeEqual(key, expected);
}

/** 256-bit random session token, sent to the client after login. */
export function newToken() {
  return crypto.randomBytes(32).toString('base64url');
}
