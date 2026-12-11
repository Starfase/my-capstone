// public/js/session.js
//
// Build 7, Frontend Step 1 — the browser's authentication session.
//
// The real API in src/http/ authenticates a request with
// "Authorization: Bearer <token>". The browser receives that token from
// POST /api/auth/login (or /api/auth/signup) and has to keep it somewhere until
// the tab is closed. This module is that somewhere.
//
// Why sessionStorage:
//   - The existing mock frontend already persists to sessionStorage
//     (public/js/api.js), so this matches the behaviour the pages were built
//     around: a reload keeps you signed in, closing the tab does not.
//   - sessionStorage belongs to one tab, so two tabs can be signed in as
//     different users without overwriting each other.
//
// Why a separate key:
//   public/js/api.js stores its Build 6 mock data under
//   "event-ticketing-build6-v1". This module writes only
//   "event-ticketing-auth-v1". Signing in or out therefore can never overwrite
//   mock data, and clearSession() can never delete mock data (or anything else
//   another part of the site saved).
//
// What this module does NOT do:
//   - no network requests (that is public/js/api.js's job),
//   - no DOM changes (that is the page modules' job),
//   - no imports at all.
// It is a small key-value wrapper with validation, so that exactly one file
// knows where the token lives and what a valid session looks like.

const STORAGE_KEY = "event-ticketing-auth-v1";

// The three roles the backend knows (see src/services/authService.js and
// src/http/guards.js). A saved user whose role is something else cannot be one
// of ours, so the session is treated as invalid rather than trusted.
const ROLES = new Set(["attendee", "organizer", "staff"]);

/**
 * Safely reach sessionStorage.
 *
 * It can be missing (Node, a blocked-cookies browser, some privacy modes) and
 * even touching it can throw, so this never throws. It is called inside the
 * exported functions, never at module-import time, which keeps this file
 * importable anywhere.
 *
 * @returns {Storage|null}
 */
function getSessionStorage() {
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      return window.sessionStorage;
    }
    if (typeof globalThis !== "undefined" && globalThis.sessionStorage) {
      return globalThis.sessionStorage;
    }
  } catch (error) {
    return null;
  }
  return null;
}

/**
 * True for a value created by {} or JSON.parse and not by a class.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isPlainObject(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

/**
 * True for a string that holds something other than spaces.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function hasText(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Check that a value looks like a user returned by the API.
 *
 * The login and signup responses return
 * { id, name, email, role, created }; name and email can be null for accounts
 * created without them, so only the two fields this module relies on are
 * required: a non-empty id and one of the known roles.
 *
 * @param {unknown} user
 * @returns {boolean}
 */
function isValidUser(user) {
  if (!isPlainObject(user)) {
    return false;
  }
  if (!hasText(user.id)) {
    return false;
  }
  return typeof user.role === "string" && ROLES.has(user.role);
}

/**
 * Check that a value looks like a session this module saved.
 *
 * A token is sent in an HTTP header, so it must be text with no spaces in it:
 * a value with whitespace would produce an invalid Authorization header.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidSession(value) {
  if (!isPlainObject(value)) {
    return false;
  }
  if (!hasText(value.token) || /\s/.test(value.token)) {
    return false;
  }
  return isValidUser(value.user);
}

/**
 * Read and validate the saved session, clearing it if it is unusable.
 *
 * Every reason a stored session can be wrong comes out the same way — as
 * "signed out" — so a damaged entry can never break a page load:
 *   - no storage, no saved entry          -> null
 *   - storage refuses to be read          -> null
 *   - the text is not JSON                -> cleared, null
 *   - the JSON is not a valid session     -> cleared, null
 *
 * @returns {{ token: string, user: object } | null}
 */
function readSession() {
  const storage = getSessionStorage();
  if (storage === null) {
    return null;
  }

  let raw;
  try {
    raw = storage.getItem(STORAGE_KEY);
  } catch (error) {
    // Reading can throw in a locked-down browser; treat it as signed out.
    return null;
  }
  if (raw === null) {
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    // Not JSON at all, so it cannot be one of our sessions.
    clearSession();
    return null;
  }

  if (!isValidSession(parsed)) {
    // JSON, but the wrong shape or an empty token: also not a session.
    clearSession();
    return null;
  }

  return { token: parsed.token, user: parsed.user };
}

/**
 * Return the saved authentication token.
 *
 * @returns {string|null} the token, or null when there is no valid session.
 */
export function getToken() {
  const session = readSession();
  return session === null ? null : session.token;
}

/**
 * Return the saved user (the object the API returned at login).
 *
 * @returns {object|null} the user, or null when there is no valid session.
 */
export function getUser() {
  const session = readSession();
  return session === null ? null : session.user;
}

/**
 * Save a signed-in session.
 *
 * Both values are checked before anything is written, so a half-written or
 * empty session can never be stored. Storage access happens here, inside the
 * function, so importing this module never touches the browser.
 *
 * @param {{ token?: unknown, user?: unknown }} [session]
 * @returns {void}
 * @throws {TypeError} when the token or user is not usable.
 * @throws {Error} when sessionStorage is not available.
 */
export function saveSession({ token, user } = {}) {
  if (!hasText(token) || /\s/.test(token)) {
    throw new TypeError("saveSession needs a non-empty token with no spaces");
  }
  if (!isValidUser(user)) {
    throw new TypeError(
      "saveSession needs a user object with a non-empty id and a known role",
    );
  }

  const storage = getSessionStorage();
  if (storage === null) {
    // A session that cannot be saved must not look saved: the caller shows the
    // user a message instead of a page that forgets them on reload.
    throw new Error("sessionStorage is not available, so the session cannot be saved");
  }

  // One JSON value under one key: either both parts are saved or neither is.
  storage.setItem(STORAGE_KEY, JSON.stringify({ token, user }));
}

/**
 * Replace the saved user while keeping the saved token.
 *
 * Useful after an organizer or attendee account changes its name: the token
 * still authenticates the same account, so it does not need to be re-issued.
 *
 * @param {unknown} user
 * @returns {void}
 * @throws {Error} when there is no session to update.
 * @throws {TypeError} when the user is not usable.
 */
export function updateSessionUser(user) {
  const session = readSession();
  if (session === null) {
    throw new Error("there is no saved session to update");
  }

  // Reuse saveSession, so the user is validated and written the same way in
  // both paths. The existing token is passed through unchanged.
  saveSession({ token: session.token, user });
}

/**
 * Remove the saved authentication session.
 *
 * Only this module's key is removed. The Build 6 mock data and any other
 * sessionStorage entry are left exactly as they were.
 *
 * @returns {void}
 */
export function clearSession() {
  const storage = getSessionStorage();
  if (storage === null) {
    return;
  }

  try {
    storage.removeItem(STORAGE_KEY);
  } catch (error) {
    // Nothing useful to do: the page is signing out either way.
  }
}

/**
 * Say whether a non-empty token is saved.
 *
 * This reads through readSession(), so a corrupt entry is cleared rather than
 * reported as a session.
 *
 * @returns {boolean}
 */
export function hasSession() {
  return getToken() !== null;
}
