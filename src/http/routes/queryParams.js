// src/http/routes/queryParams.js
//
// Build 4 Step 6, Checkpoint B — turn a query string into domain-shaped
// search criteria for GET /api/events.
//
// A query string arrives as text. The domain (src/domain/eventSearch.js)
// expects real values: maxPriceCents is a number, onlyAvailable is a boolean,
// dates and sortBy are strings. This module does that conversion and nothing
// else.
//
// The rule is: convert, do not re-validate.
//   - a type the domain cannot express (text -> number, text -> boolean) is
//     converted here, because there is nowhere else to do it;
//   - a value the domain already checks is passed straight through, so the
//     date and sort rules stay written in exactly one place.
//
// Errors are DomainError with ErrorCode.VALIDATION, the same code every other
// validation failure in this API uses. src/http/app.js turns that into
// 400 {"error":{"code":"VALIDATION","message":"..."}}.
//
// This module is pure: it takes a URLSearchParams, returns a new object and
// touches no request, response, file or service.

import { DomainError, ErrorCode } from "../../domain/errors.js";

// The only parameters this endpoint understands. A key outside this list is
// refused rather than ignored, so a typo like "maxpriceCents" fails loudly
// instead of silently returning every event.
const ALLOWED_KEYS = Object.freeze([
  "q",
  "city",
  "from",
  "to",
  "maxPriceCents",
  "onlyAvailable",
  "sortBy",
]);

/**
 * Refuse any key this endpoint does not know.
 *
 * @param {URLSearchParams} searchParams
 * @throws {DomainError} VALIDATION
 */
function assertOnlyAllowedKeys(searchParams) {
  for (const key of searchParams.keys()) {
    if (!ALLOWED_KEYS.includes(key)) {
      throw new DomainError(
        `unknown query parameter: ${key}`,
        ErrorCode.VALIDATION,
      );
    }
  }
}

/**
 * Refuse a key that was given more than once.
 *
 * URLSearchParams keeps every copy, and picking one of them would silently
 * throw away a value the caller sent, so the ambiguity is refused instead.
 *
 * @param {URLSearchParams} searchParams
 * @throws {DomainError} VALIDATION
 */
function assertNoRepeatedKeys(searchParams) {
  for (const key of ALLOWED_KEYS) {
    if (searchParams.getAll(key).length > 1) {
      throw new DomainError(
        `${key} may only be given once`,
        ErrorCode.VALIDATION,
      );
    }
  }
}

/**
 * Read a free-text filter, or undefined when it is absent or blank.
 *
 * A blank value (for example q=) means "no text filter", so it is treated as
 * if it was not sent. That keeps a cleared search box from being an error.
 *
 * @param {URLSearchParams} searchParams
 * @param {"q" | "city"} key
 * @returns {string | undefined} trimmed text, or undefined
 */
function readTextFilter(searchParams, key) {
  const raw = searchParams.get(key);
  if (raw === null) {
    return undefined;
  }

  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Convert maxPriceCents text into a safe whole number.
 *
 * Only digits are accepted, so "500.5", "-1", "abc", "1e3", "+5", "5 " and ""
 * are all refused in one test. Number.isSafeInteger then refuses a value too
 * large to stay exact, such as a 20-digit string.
 *
 * @param {string} raw
 * @returns {number} the price in whole kobo/cents
 * @throws {DomainError} VALIDATION
 */
function parseMaxPriceCents(raw) {
  if (!/^\d+$/.test(raw)) {
    throw new DomainError(
      "maxPriceCents must be a whole number",
      ErrorCode.VALIDATION,
    );
  }

  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new DomainError(
      "maxPriceCents must be a whole number",
      ErrorCode.VALIDATION,
    );
  }

  return value;
}

/**
 * Convert onlyAvailable text into a real boolean.
 *
 * Exactly "true" or "false" is accepted. No truthiness: "yes", "1", "" and
 * "TRUE" are refused, because a filter that quietly means the opposite of
 * what was written is worse than an error.
 *
 * @param {string} raw
 * @returns {boolean}
 * @throws {DomainError} VALIDATION
 */
function parseOnlyAvailable(raw) {
  if (raw === "true") {
    return true;
  }
  if (raw === "false") {
    return false;
  }

  throw new DomainError(
    "onlyAvailable must be true or false",
    ErrorCode.VALIDATION,
  );
}

/**
 * Convert a query string into search criteria and a sort option.
 *
 * Returned criteria only hold keys that were actually supplied, because
 * src/domain/eventSearch.js treats "missing" and "undefined" the same way but
 * an empty object is easier to read in a debugger.
 *
 * sortBy is returned undefined when it was not given, on purpose: the event
 * service already defaults it to "date", and the domain already rejects an
 * unknown option. This module does not repeat either rule.
 *
 * from and to are passed through as trimmed text, even when they are empty,
 * because a bad date is reported by the domain with its own message.
 *
 * @param {URLSearchParams} searchParams
 * @returns {{ criteria: object, sortBy: string | undefined }}
 * @throws {DomainError} VALIDATION for an unknown key, a repeated key, a
 *   non-numeric price or an onlyAvailable value that is not true/false
 */
export function parseEventSearchQuery(searchParams) {
  assertOnlyAllowedKeys(searchParams);
  assertNoRepeatedKeys(searchParams);

  const criteria = {};

  const q = readTextFilter(searchParams, "q");
  if (q !== undefined) {
    criteria.q = q;
  }

  const city = readTextFilter(searchParams, "city");
  if (city !== undefined) {
    criteria.city = city;
  }

  // Trimmed but never judged here: the domain owns the date rules.
  if (searchParams.has("from")) {
    criteria.from = (searchParams.get("from") ?? "").trim();
  }
  if (searchParams.has("to")) {
    criteria.to = (searchParams.get("to") ?? "").trim();
  }

  if (searchParams.has("maxPriceCents")) {
    criteria.maxPriceCents = parseMaxPriceCents(
      searchParams.get("maxPriceCents") ?? "",
    );
  }

  if (searchParams.has("onlyAvailable")) {
    criteria.onlyAvailable = parseOnlyAvailable(
      searchParams.get("onlyAvailable") ?? "",
    );
  }

  const sortBy = searchParams.has("sortBy")
    ? (searchParams.get("sortBy") ?? "")
    : undefined;

  return { criteria, sortBy };
}
