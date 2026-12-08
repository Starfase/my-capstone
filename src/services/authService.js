// src/services/authService.js
//
// Build 7 — authentication use cases.
//
// The service sits between the HTTP routes and the repository. It receives
// the repository as an argument (dependency injection), so it never imports
// a concrete repository and can be tested with any object that has the same
// methods.

import { DomainError, ErrorCode } from "../domain/errors.js";
import { newId } from "../domain/ids.js";
import { hashPassword, verifyPassword } from "../lib/password.js";
import { signToken } from "../lib/token.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ALLOWED_ROLES = ["attendee", "organizer", "staff"];

/**
 * Reject anything that is not a plain object before its fields are read.
 *
 * @param {unknown} value
 * @param {string} label
 * @throws {DomainError} VALIDATION
 */
function assertPlainObject(value, label) {
  const prototype =
    value !== null && typeof value === "object"
      ? Object.getPrototypeOf(value)
      : undefined;

  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    (prototype !== Object.prototype && prototype !== null)
  ) {
    throw new DomainError(`${label} must be an object`, ErrorCode.VALIDATION);
  }
}

/**
 * Build the authentication use cases over a repository.
 *
 * @param {{
 *   createUser: Function,
 *   getUserById: Function,
 *   getUserByEmail: Function,
 * }} repository
 */
export function createAuthService(repository) {
  return {
    /**
     * Create a new user account and return a signed token.
     *
     * @param {{ name: string, email: string, password: string, role?: string }} input
     * @returns {Promise<{ token: string }>}
     * @throws {DomainError} VALIDATION or EMAIL_TAKEN
     */
    async signup(input) {
      assertPlainObject(input, "signup");

      if (typeof input.name !== "string" || input.name.trim() === "") {
        throw new DomainError("name must be a non-blank string", ErrorCode.VALIDATION);
      }
      const name = input.name.trim();

      if (typeof input.email !== "string") {
        throw new DomainError("email must be a string", ErrorCode.VALIDATION);
      }
      const email = input.email.trim().toLowerCase();
      if (!EMAIL_RE.test(email)) {
        throw new DomainError("email must be valid", ErrorCode.VALIDATION);
      }

      if (typeof input.password !== "string" || input.password.length < 8) {
        throw new DomainError(
          "password must be at least 8 characters",
          ErrorCode.VALIDATION,
        );
      }

      const role = input.role === undefined ? "attendee" : input.role;
      if (typeof role !== "string" || !ALLOWED_ROLES.includes(role)) {
        throw new DomainError("invalid user role", ErrorCode.VALIDATION);
      }

      const passwordHash = hashPassword(input.password);
      const user = await repository.createUser({
        id: newId(),
        name,
        email,
        passwordHash,
        role,
      });

      return { token: signToken({ id: user.id }) };
    },

    /**
     * Verify credentials and return a signed token.
     *
     * @param {{ email: string, password: string }} input
     * @returns {Promise<{ token: string }>}
     * @throws {DomainError} VALIDATION or INVALID_CREDENTIALS
     */
    async login(input) {
      assertPlainObject(input, "login");

      if (typeof input.email !== "string") {
        throw new DomainError("email must be a string", ErrorCode.VALIDATION);
      }
      const email = input.email.trim().toLowerCase();
      if (!EMAIL_RE.test(email)) {
        throw new DomainError("email must be valid", ErrorCode.VALIDATION);
      }

      if (typeof input.password !== "string") {
        throw new DomainError("password must be a string", ErrorCode.VALIDATION);
      }

      const user = await repository.getUserByEmail(email);
      if (!user || typeof user.passwordHash !== "string") {
        throw new DomainError("invalid credentials", ErrorCode.INVALID_CREDENTIALS);
      }

      if (!verifyPassword(input.password, user.passwordHash)) {
        throw new DomainError("invalid credentials", ErrorCode.INVALID_CREDENTIALS);
      }

      return { token: signToken({ id: user.id }) };
    },

    /**
     * Return the public view of the current user.
     *
     * @param {string} userId
     * @returns {Promise<{ id: string, name: string | null, email: string | null, role: string, created: string } | null>}
     */
    async getCurrentUser(userId) {
      const user = await repository.getUserById(userId);
      if (!user) {
        return null;
      }

      return {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        created: user.created,
      };
    },
  };
}
