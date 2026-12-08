// src/http/guards.js
//
// Build 7 — authentication guards for the HTTP layer.
//
// Guards are small, reusable checks that routes call before doing work.
// They throw HttpError values, which src/http/app.js already maps to the
// agreed status codes and JSON error shape.

import { HttpError } from "./routes/requestHelpers.js";
import { verifyToken } from "../lib/token.js";

const BEARER_RE = /^Bearer\s+(\S+)\s*$/i;

/**
 * Authenticate a request from its Authorization header.
 *
 * The header must contain exactly one Bearer token. The scheme is accepted
 * case-insensitively, but missing, malformed, comma-separated or extra-token
 * values are rejected as UNAUTHENTICATED. The token is then verified and the
 * user is resolved from the repository, so identity and role come from the
 * database rather than from anything the client sent.
 *
 * @param {import("node:http").IncomingMessage} req
 * @param {{ getUserById: (id: string) => Promise<any> }} repository
 * @returns {Promise<{ id: string, role: string, user: any }>}
 * @throws {HttpError} UNAUTHENTICATED
 */
export async function requireUser(req, repository) {
  const rawHeader = req?.headers?.authorization;
  const header = typeof rawHeader === "string" ? rawHeader.trim() : "";

  const match = header.match(BEARER_RE);
  if (!match) {
    throw new HttpError(401, "UNAUTHENTICATED", "missing or invalid authorization header");
  }

  const token = match[1];
  if (token.includes(",")) {
    throw new HttpError(401, "UNAUTHENTICATED", "missing or invalid authorization header");
  }

  const payload = verifyToken(token);
  if (!payload) {
    throw new HttpError(401, "UNAUTHENTICATED", "missing or invalid authorization token");
  }

  const user = await repository.getUserById(payload.sub);
  if (!user) {
    throw new HttpError(401, "UNAUTHENTICATED", "user not found");
  }

  return {
    id: user.id,
    role: user.role,
    user,
  };
}

/**
 * Require the authenticated user to have one of the listed roles.
 *
 * Roles are checked against an explicit allow-list. Staff, like every other
 * role, receives no privileges unless a route names it here.
 *
 * @param {{ role?: string } | null | undefined} user
 * @param {string[]} allowedRoles
 * @throws {HttpError} FORBIDDEN
 */
export function requireRole(user, allowedRoles) {
  if (!Array.isArray(allowedRoles) || !allowedRoles.includes(user?.role)) {
    throw new HttpError(403, "FORBIDDEN", "forbidden");
  }
}
