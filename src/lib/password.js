// src/lib/password.js
// Build 7 — password hashing and verification using node:crypto scrypt.
//
// No outside packages. Each password gets its own random salt, and the salt
// and the scrypt cost parameters are stored alongside the hash so the format
// is self-describing.
//
// Verification accepts ONLY the parameters used by hashPassword. Any stored
// hash that requests different cost parameters is rejected before scrypt runs,
// so an attacker cannot force expensive hashing through a crafted hash string.

import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

// Fixed scrypt cost parameters. These are the only values verification accepts.
const SCRYPT_N = 16384; // CPU/memory cost (must be a power of two)
const SCRYPT_R = 8;     // block size
const SCRYPT_P = 1;     // parallelism
const KEY_LENGTH = 64;  // bytes of derived key
const SALT_LENGTH = 16; // bytes of random salt

const ALGORITHM = "scrypt";

// Canonical decimal spellings of the accepted parameters.
const N_TEXT = String(SCRYPT_N);
const R_TEXT = String(SCRYPT_R);
const P_TEXT = String(SCRYPT_P);

/**
 * Hash a password for storage.
 *
 * @param {string} password - plaintext password (must be a non-empty string)
 * @returns {string} a self-describing stored hash: "scrypt$N$r$p$salt$hash"
 * @throws {Error} if password is not a non-empty string
 */
export function hashPassword(password) {
  if (typeof password !== "string" || password === "") {
    throw new Error("password must be a non-empty string");
  }

  const salt = randomBytes(SALT_LENGTH);
  const derived = scryptSync(password, salt, KEY_LENGTH, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });

  return [
    ALGORITHM,
    N_TEXT,
    R_TEXT,
    P_TEXT,
    salt.toString("hex"),
    derived.toString("hex"),
  ].join("$");
}

/**
 * Verify a password against a stored hash.
 *
 * Returns false for any malformed input or mismatch. Never throws for bad
 * input, and uses a constant-time comparison only on equal-length buffers.
 *
 * Only the fixed parameters (N=16384, r=8, p=1, 16-byte salt, 64-byte key)
 * are accepted. Any other values are rejected before scryptSync runs.
 *
 * @param {string} password
 * @param {string} storedHash
 * @returns {boolean}
 */
export function verifyPassword(password, storedHash) {
  if (typeof password !== "string" || typeof storedHash !== "string") {
    return false;
  }
  if (password === "" || storedHash === "") {
    return false;
  }

  const parts = storedHash.split("$");
  if (parts.length !== 6) {
    return false;
  }

  const [algorithm, nText, rText, pText, saltHex, hashHex] = parts;

  // Algorithm and exact canonical parameter spellings.
  if (algorithm !== ALGORITHM) {
    return false;
  }
  if (nText !== N_TEXT || rText !== R_TEXT || pText !== P_TEXT) {
    return false;
  }

  // Canonical numeric parse (no leading zeros, no decimals, no signs).
  if (!/^\d+$/.test(nText) || !/^\d+$/.test(rText) || !/^\d+$/.test(pText)) {
    return false;
  }
  const n = Number(nText);
  const r = Number(rText);
  const p = Number(pText);
  if (n !== SCRYPT_N || r !== SCRYPT_R || p !== SCRYPT_P) {
    return false;
  }

  // Hex must be canonical case-insensitive hex with the exact expected
  // length. Buffer.from silently truncates invalid hex, so check explicitly.
  if (!/^[0-9a-fA-F]+$/.test(saltHex) || !/^[0-9a-fA-F]+$/.test(hashHex)) {
    return false;
  }
  if (saltHex.length !== SALT_LENGTH * 2 || hashHex.length !== KEY_LENGTH * 2) {
    return false;
  }

  let salt;
  let storedDerived;
  try {
    salt = Buffer.from(saltHex, "hex");
    storedDerived = Buffer.from(hashHex, "hex");
  } catch {
    return false;
  }

  // Guard against Buffer.from silently accepting odd-length or bad hex.
  if (salt.toString("hex").toLowerCase() !== saltHex.toLowerCase()) {
    return false;
  }
  if (storedDerived.toString("hex").toLowerCase() !== hashHex.toLowerCase()) {
    return false;
  }
  if (salt.length !== SALT_LENGTH || storedDerived.length !== KEY_LENGTH) {
    return false;
  }

  let derived;
  try {
    derived = scryptSync(password, salt, KEY_LENGTH, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
    });
  } catch {
    return false;
  }

  // timingSafeEqual requires equal-length buffers; lengths are verified above.
  return timingSafeEqual(derived, storedDerived);
}