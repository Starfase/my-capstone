// test/token.test.js
// Build 7 — HS256 token signing and verification.

import assert from "node:assert";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { Buffer } from "node:buffer";

process.env.AUTH_TOKEN_SECRET = "test-secret-for-token-tests";

const { TOKEN_EXPIRY_SECONDS } = await import("../src/config.js");
const { signToken, verifyToken } = await import("../src/lib/token.js");

const SECRET = process.env.AUTH_TOKEN_SECRET;

function toBase64Url(buffer) {
  return buffer.toString("base64url");
}

function signCustom(payload) {
  const header = toBase64Url(
    Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" }), "utf8"),
  );
  const body = toBase64Url(Buffer.from(JSON.stringify(payload), "utf8"));
  const signature = createHmac("sha256", SECRET)
    .update(`${header}.${body}`, "utf8")
    .digest();
  return `${header}.${body}.${toBase64Url(signature)}`;
}

test("successful token signing and verification", () => {
  const token = signToken({ id: "user-123" });
  const verified = verifyToken(token);
  assert.ok(verified);
});

test("returned subject matches the user ID", () => {
  const token = signToken({ id: "user-abc" });
  const verified = verifyToken(token);
  assert.strictEqual(verified.sub, "user-abc");
});

test("iat and exp are valid and exp === iat + TOKEN_EXPIRY_SECONDS", () => {
  const token = signToken({ id: "user-123" });
  const verified = verifyToken(token);
  assert.ok(Number.isSafeInteger(verified.iat));
  assert.ok(Number.isSafeInteger(verified.exp));
  assert.ok(verified.iat >= 0);
  assert.ok(verified.exp >= 0);
  assert.strictEqual(verified.exp, verified.iat + TOKEN_EXPIRY_SECONDS);
});

test("tampered payload is rejected", () => {
  const original = signToken({ id: "user-123" });
  const parts = original.split(".");
  const payload = JSON.parse(
    Buffer.from(parts[1], "base64url").toString("utf8"),
  );
  payload.sub = "attacker";
  const tamperedPayload = toBase64Url(
    Buffer.from(JSON.stringify(payload), "utf8"),
  );
  const tamperedToken = `${parts[0]}.${tamperedPayload}.${parts[2]}`;
  assert.strictEqual(verifyToken(tamperedToken), null);
});

test("tampered signature is rejected", () => {
  const original = signToken({ id: "user-123" });
  const parts = original.split(".");
  const signature = Buffer.from(parts[2], "base64url");
  signature[0] = signature[0] ^ 0xff;
  const tamperedToken = `${parts[0]}.${parts[1]}.${toBase64Url(signature)}`;
  assert.strictEqual(verifyToken(tamperedToken), null);
});

test("expired token is rejected", () => {
  const now = Math.floor(Date.now() / 1000);
  const token = signCustom({
    sub: "user-123",
    iat: now - 100,
    exp: now - 10,
  });
  assert.strictEqual(verifyToken(token), null);
});

test("future iat is rejected", () => {
  const now = Math.floor(Date.now() / 1000);
  const token = signCustom({
    sub: "user-123",
    iat: now + 100,
    exp: now + 100 + TOKEN_EXPIRY_SECONDS,
  });
  assert.strictEqual(verifyToken(token), null);
});

test("non-integer, negative, and unsafe timestamps are rejected", () => {
  const now = Math.floor(Date.now() / 1000);
  const cases = [
    { sub: "u", iat: 1.5, exp: now + 10 },
    { sub: "u", iat: -1, exp: now + 10 },
    { sub: "u", iat: now, exp: now + 1.5 },
    { sub: "u", iat: now, exp: -5 },
    { sub: "u", iat: Number.MAX_SAFE_INTEGER + 1, exp: now + 10 },
    { sub: "u", iat: 0, exp: Number.MAX_SAFE_INTEGER + 1 },
  ];
  for (const payload of cases) {
    const token = signCustom(payload);
    assert.strictEqual(verifyToken(token), null);
  }
});

test("exp <= iat is rejected", () => {
  const now = Math.floor(Date.now() / 1000);
  const token = signCustom({ sub: "user-123", iat: now, exp: now });
  assert.strictEqual(verifyToken(token), null);
});

test("unsupported algorithms are rejected", () => {
  const now = Math.floor(Date.now() / 1000);
  for (const alg of ["none", "RS256", "HS384"]) {
    const header = toBase64Url(
      Buffer.from(JSON.stringify({ alg, typ: "JWT" }), "utf8"),
    );
    const body = toBase64Url(
      Buffer.from(
        JSON.stringify({ sub: "user-123", iat: now, exp: now + 100 }),
        "utf8",
      ),
    );
    // Sign with HS256 anyway; alg mismatch rejects before signature check.
    const signature = createHmac("sha256", SECRET)
      .update(`${header}.${body}`, "utf8")
      .digest();
    const token = `${header}.${body}.${toBase64Url(signature)}`;
    assert.strictEqual(verifyToken(token), null);
  }
});

test("noncanonical Base64URL segments are rejected", () => {
  // 'AB' decodes to a byte whose re-encoding is 'AA', so it is noncanonical.
  const token = `AB.AB.AB`;
  assert.strictEqual(verifyToken(token), null);
});

test("malformed tokens are rejected", () => {
  assert.strictEqual(verifyToken(""), null);
  assert.strictEqual(verifyToken("only.two"), null);
  assert.strictEqual(verifyToken("a.b.c.d"), null);
  assert.strictEqual(verifyToken("a..c"), null);
  assert.strictEqual(verifyToken("a.b."), null);
  // Invalid Base64URL character '='.
  assert.strictEqual(verifyToken("a.b.c="), null);
  // Invalid JSON in header (canonical base64url of '{bad').
  const badHeader = toBase64Url(Buffer.from("{bad", "utf8"));
  const body = toBase64Url(
    Buffer.from(JSON.stringify({ sub: "u", iat: 1, exp: 2 }), "utf8"),
  );
  assert.strictEqual(verifyToken(`${badHeader}.${body}.AAAA`), null);
});

test("missing required claims are rejected", () => {
  const now = Math.floor(Date.now() / 1000);
  for (const payload of [
    { iat: now, exp: now + 10 },
    { sub: "u", exp: now + 10 },
    { sub: "u", iat: now },
  ]) {
    const token = signCustom(payload);
    assert.strictEqual(verifyToken(token), null);
  }
});

test("invalid user inputs to signToken throw", () => {
  assert.throws(() => signToken(null), Error);
  assert.throws(() => signToken({}), Error);
  assert.throws(() => signToken({ id: "" }), Error);
  assert.throws(() => signToken({ id: 123 }), Error);
});

test("verifyToken returns null rather than throwing for malformed inputs", () => {
  assert.doesNotThrow(() => verifyToken(null));
  assert.doesNotThrow(() => verifyToken(123));
  assert.doesNotThrow(() => verifyToken("not-a-token"));
  assert.strictEqual(verifyToken(null), null);
  assert.strictEqual(verifyToken(123), null);
});

test("missing signing secret is handled in an isolated process", () => {
  // Create a valid token in this process first, then verify it cannot be
  // verified when the secret is missing.
  const validToken = signToken({ id: "user-for-missing-secret-test" });

  const code = `
    const m = await import('./src/lib/token.js');
    let signThrew = false;
    try { m.signToken({ id: 'u' }); } catch (e) { signThrew = true; }
    const verified = m.verifyToken(process.env.VALID_TOKEN);
    console.log(JSON.stringify({ signThrew, verified }));
  `;
  const output = execFileSync(
    process.execPath,
    ["--input-type=module", "-e", code],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        AUTH_TOKEN_SECRET: "",
        VALID_TOKEN: validToken,
      },
      encoding: "utf8",
    },
  );
  const result = JSON.parse(output.trim());
  assert.strictEqual(result.signThrew, true);
  assert.strictEqual(result.verified, null);
});
