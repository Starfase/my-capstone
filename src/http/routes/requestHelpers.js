// src/http/routes/requestHelpers.js
//
// Helpers shared by the HTTP route modules.
//
// An HttpError describes a problem the HTTP layer detects itself, before any
// domain rule runs (for example a missing x-user-id header). It carries the
// response status and the client-safe code, so the central error mapping in
// src/http/app.js can answer with the same JSON shape as every other error.
//
// It is deliberately not part of src/domain/: authentication headers are an
// HTTP concern, not a business rule.
//
// The two functions below are the request-level guards the route modules use.
// They read the request, never business data, and they never decide anything
// a service already decides.

export class HttpError extends Error {
  /**
   * @param {number} statusCode - HTTP status to send
   * @param {string} code - client-safe machine-readable code
   * @param {string} message - client-safe message
   */
  constructor(statusCode, code, message) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * Read the caller's identity from the temporary x-user-id header.
 *
 * Until Build 7 replaces this header with real sign-in, the caller says who
 * they are by sending it. Node lowercases incoming header names, so the key
 * is always "x-user-id".
 *
 * The Build 4 value must be a single identifier with no comma in it. Node
 * joins repeated headers of the same name into one string separated by
 * commas, so a comma means the header arrived more than once; that is refused
 * instead of being turned into one strange id.
 *
 * This runs at the top of a booking route handler. The JSON body has already
 * been parsed by src/http/app.js at that point, so a malformed body is
 * answered with 400 BAD_REQUEST before this guard is reached. That order is
 * intentional: this helper checks the header, it does not reorder parsing.
 *
 * @param {import("node:http").IncomingMessage} req
 * @returns {string} the trimmed user id
 * @throws {HttpError} 401 UNAUTHENTICATED when the header is missing or blank
 * @throws {HttpError} 400 BAD_REQUEST when the header contains a comma
 */
export function readUserId(req) {
  const raw = req.headers["x-user-id"];

  if (typeof raw !== "string" || raw.trim() === "") {
    throw new HttpError(
      401,
      "UNAUTHENTICATED",
      "x-user-id header is required",
    );
  }

  if (raw.includes(",")) {
    throw new HttpError(
      400,
      "BAD_REQUEST",
      "x-user-id header must not contain a comma",
    );
  }

  return raw.trim();
}

/**
 * Take one service out of the services object that createApp was given.
 *
 * A missing service means the server was wired incorrectly, not that the
 * client did anything wrong. So this throws a plain Error: the central error
 * mapping in src/http/app.js answers it with a generic 500 INTERNAL_ERROR and
 * the message below is never sent to the client.
 *
 * It is called inside a handler, not at registration time, because the
 * existing tests build an app with createApp(router) and no services at all.
 * Those apps must still register their routes; they only fail if a route that
 * needs a service is actually used.
 *
 * @param {{ [name: string]: unknown }} services
 * @param {string} name - for example "eventService"
 * @returns {object} the wired service
 * @throws {Error} when that service is not wired
 */
export function requireService(services, name) {
  const service = services ? services[name] : undefined;

  if (!service) {
    throw new Error(`service "${name}" is not wired`);
  }

  return service;
}
