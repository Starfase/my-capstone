// src/lib/token.js
// Build 7 — HS256 token signing and verification using node:crypto.
//
// No outside packages. Tokens are JWT-style:
//   base64url(header).base64url(payload).base64url(signature)
//
// The signing secret comes from AUTH_TOKEN_SECRET in src/config.js and tokens
// expire after TOKEN_EXPIRY_SECONDS (24 hours).

import { createHmac, timingSafeEqual } from "node:crypto";
import { AUTH_TOKEN_SECRET, TOKEN_EXPIRY_SECONDS } from "../config.js";

const ALGORITHM = "HS256";
const TOKEN_TYPE = "JWT";

// Strict Base64URL character set (no padding).
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Validate that a string is canonical Base64URL.
 * @param {string} value
 * @returns {boolean}
 */
function isCanonicalBase64Url(value) {
  if (typeof value !== "string" || value === "") {
    return false;
  }
  if (!BASE64URL_RE.test(value)) {
    return false;
  }
  // Reject noncanonical encodings by re-encoding the decoded bytes.
  let decoded;
  try {
    decoded = Buffer.from(value, "base64url");
  } catch {
    return false;
  }
  return decoded.toString("base64url") === value;
}

/**
 * Decode a canonical Base64URL string to a Buffer, or null on failure.
 * @param {string} value
 * @returns {Buffer|null}
 */
function fromCanonicalBase64Url(value) {
  if (!isCanonicalBase64Url(value)) {
    return null;
  }
  return Buffer.from(value, "base64url");
}

function toBase64Url(value) {
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
  return buffer.toString("base64url");
}

/**
 * Sign an HS256 token for a user.
 *
 * @param {{ id: string }} user
 * @returns {string} the signed token
 * @throws {Error} if the user has no valid id or the secret is missing
 */
export function signToken(user) {
  if (!user || typeof user !== "object" || Array.isArray(user)) {
    throw new Error("user must be an object");
  }
  if (typeof user.id !== "string" || user.id.trim() === "") {
    throw new Error("user must have a non-empty id");
  }
  if (typeof AUTH_TOKEN_SECRET !== "string" || AUTH_TOKEN_SECRET === "") {
    throw new Error("AUTH_TOKEN_SECRET is not configured");
  }

  const now = Math.floor(Date.now() / 1000);

  const header = { alg: ALGORITHM, typ: TOKEN_TYPE };
  const payload = {
    sub: user.id,
    iat: now,
    exp: now + TOKEN_EXPIRY_SECONDS,
  };

  const encodedHeader = toBase64Url(JSON.stringify(header));
  const encodedPayload = toBase64Url(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  const signature = createHmac("sha256", AUTH_TOKEN_SECRET)
    .update(signingInput, "utf8")
    .digest();

  return `${signingInput}.${toBase64Url(signature)}`;
}

/**
 * Verify an HS256 token.
 *
 * Verification order:
 *   1. Validate token structure and canonical Base64URL segments.
 *   2. Decode and validate the header; require alg === HS256.
 *   3. Compute the expected HMAC-SHA256 signature and compare in constant time.
 *   4. Only after a successful signature match, decode and validate payload claims.
 *
 * Returns the decoded payload on success, or null on any failure. Never
 * throws for malformed input.
 *
 * @param {string} token
 * @returns {{ sub: string, iat: number, exp: number } | null}
 */
export function verifyToken(token) {
  if (typeof token !== "string" || token === "") {
    return null;
  }
  if (typeof AUTH_TOKEN_SECRET !== "string" || AUTH_TOKEN_SECRET === "") {
    return null;
  }

  const parts = token.split(".");
  if (parts.length !== 3) {
    return null;
  }
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  if (
    !isCanonicalBase64Url(encodedHeader) ||
    !isCanonicalBase64Url(encodedPayload) ||
    !isCanonicalBase64Url(encodedSignature)
  ) {
    return null;
  }

  // Decode and validate the header. Never trust its alg for choosing an
  // algorithm; we only accept the literal value HS256 and always verify
  // with HMAC-SHA256.
  const headerBuffer = fromCanonicalBase64Url(encodedHeader);
  if (!headerBuffer) {
    return null;
  }
  let header;
  try {
    header = JSON.parse(headerBuffer.toString("utf8"));
  } catch {
    return null;
  }
  if (!header || typeof header !== "object" || Array.isArray(header)) {
    return null;
  }
  if (header.alg !== ALGORITHM) {
    return null;
  }
  if (header.typ !== undefined && header.typ !== TOKEN_TYPE) {
    return null;
  }

  // Signature verification (fixed algorithm) before any payload claim checks.
  const signatureBuffer = fromCanonicalBase64Url(encodedSignature);
  if (!signatureBuffer) {
    return null;
  }

  const expectedSignature = createHmac("sha256", AUTH_TOKEN_SECRET)
    .update(`${encodedHeader}.${encodedPayload}`, "utf8")
    .digest();

  if (signatureBuffer.length !== expectedSignature.length) {
    return null;
  }
  if (!timingSafeEqual(signatureBuffer, expectedSignature)) {
    return null;
  }

  // Only now decode and validate payload claims.
  const payloadBuffer = fromCanonicalBase64Url(encodedPayload);
  if (!payloadBuffer) {
    return null;
  }
  let payload;
  try {
    payload = JSON.parse(payloadBuffer.toString("utf8"));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }

  if (typeof payload.sub !== "string" || payload.sub.trim() === "") {
    return null;
  }
  if (
    typeof payload.iat !== "number" ||
    !Number.isSafeInteger(payload.iat) ||
    payload.iat < 0
  ) {
    return null;
  }
  if (
    typeof payload.exp !== "number" ||
    !Number.isSafeInteger(payload.exp) ||
    payload.exp < 0
  ) {
    return null;
  }
  if (payload.exp <= payload.iat) {
    return null;
  }

  const now = Math.floor(Date.now() / 1000);
  if (payload.iat > now) {
    return null;
  }
  if (payload.exp <= now) {
    return null;
  }

  return {
    sub: payload.sub,
    iat: payload.iat,
    exp: payload.exp,
  };
}