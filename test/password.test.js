// test/password.test.js
// Build 7 — password hashing and verification.

import assert from "node:assert";
import { test } from "node:test";
import { hashPassword, verifyPassword } from "../src/lib/password.js";

test("correct password verifies successfully", () => {
  const stored = hashPassword("correct horse battery staple");
  assert.strictEqual(verifyPassword("correct horse battery staple", stored), true);
});

test("wrong password fails", () => {
  const stored = hashPassword("correct horse battery staple");
  assert.strictEqual(verifyPassword("wrong password", stored), false);
});

test("hashing the same password twice produces different hashes, and both verify", () => {
  const a = hashPassword("same password");
  const b = hashPassword("same password");
  assert.notStrictEqual(a, b);
  assert.strictEqual(verifyPassword("same password", a), true);
  assert.strictEqual(verifyPassword("same password", b), true);
});

test("hashPassword rejects empty strings and non-string values", () => {
  assert.throws(() => hashPassword(""), Error);
  assert.throws(() => hashPassword(123), Error);
  assert.throws(() => hashPassword(null), Error);
  assert.throws(() => hashPassword(undefined), Error);
});

test("verifyPassword returns false for empty and non-string inputs", () => {
  const stored = hashPassword("password123");
  assert.strictEqual(verifyPassword("", stored), false);
  assert.strictEqual(verifyPassword("password123", ""), false);
  assert.strictEqual(verifyPassword(123, stored), false);
  assert.strictEqual(verifyPassword("password123", 123), false);
  assert.strictEqual(verifyPassword(null, null), false);
});

test("verifyPassword returns false for malformed stored hashes", () => {
  assert.strictEqual(verifyPassword("password123", "not-a-hash"), false);
  assert.strictEqual(verifyPassword("password123", "scrypt$1$2$3$abcd$efgh"), false);
  assert.strictEqual(verifyPassword("password123", "scrypt$16384$8$1$zzzz$aaaa"), false);
  assert.strictEqual(verifyPassword("password123", "scrypt$16384$8$1$"), false);
  assert.strictEqual(verifyPassword("password123", "scrypt$$$$$$"), false);
});

test("verifyPassword rejects unsupported scrypt parameters", () => {
  const stored = hashPassword("password123");
  const tampered = stored.replace(/^scrypt\$16384\$/, "scrypt$262144$");
  assert.strictEqual(verifyPassword("password123", tampered), false);
});

test("verifyPassword rejects non-canonical parameter spellings", () => {
  const stored = hashPassword("password123");
  const tampered = stored.replace(/^scrypt\$16384\$/, "scrypt$016384$");
  assert.strictEqual(verifyPassword("password123", tampered), false);
});

test("verifyPassword rejects invalid hex", () => {
  const stored = hashPassword("password123");
  const parts = stored.split("$");
  // Corrupt the salt hex with an odd length / non-hex character.
  const badSalt = parts[4].slice(0, -1) + "g";
  const tampered = [...parts.slice(0, 4), badSalt, parts[5]].join("$");
  assert.strictEqual(verifyPassword("password123", tampered), false);
});

test("verifyPassword rejects incorrect salt and hash lengths", () => {
  const stored = hashPassword("password123");
  const parts = stored.split("$");
  const shortSalt = parts[4].slice(0, -2);
  const shortHash = parts[5].slice(0, -2);
  assert.strictEqual(verifyPassword("password123", [...parts.slice(0, 4), shortSalt, parts[5]].join("$")), false);
  assert.strictEqual(verifyPassword("password123", [...parts.slice(0, 4), parts[4], shortHash].join("$")), false);
});

test("verifyPassword does not throw on malformed input", () => {
  assert.doesNotThrow(() => verifyPassword("password123", "scrypt$16384$8$1$"));
  assert.doesNotThrow(() => verifyPassword("password123", "scrypt$$$$$$"));
  assert.doesNotThrow(() => verifyPassword("password123", null));
});