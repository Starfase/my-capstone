// src/http/app.js
// Build 3 Step 3 HTTP application.
//
// Responsibilities:
//  - delegate JSON API requests to the router
//  - return a uniform JSON error shape
//  - return JSON 400 only when a route expects a JSON body and parsing fails
//  - return JSON 404 for unmatched /api paths on every method
//  - serve static files from public/ safely
//
// This module must never expose stack traces or internal filesystem paths
// to clients. Business rules do not live here; they belong in the domain
// layer.

import { createReadStream, lstatSync, statSync } from "node:fs";
import path from "node:path";
import { Router, parseBodyAsJson } from "./router.js";
import { EVENT_UPLOADS_DIR } from "../config.js";
import { DomainError } from "../domain/errors.js";
import { HttpError } from "./routes/requestHelpers.js";
import { registerEventRoutes } from "./routes/events.js";
import { registerBookingRoutes } from "./routes/bookings.js";
import { registerAuthRoutes } from "./routes/auth.js";

/**
 * Purposeful, client-safe error codes for the HTTP layer.
 * These are not domain error codes from src/domain/errors.js.
 */
const HTTP_ERROR_CODES = Object.freeze({
  NOT_FOUND: "NOT_FOUND",
  BAD_REQUEST: "BAD_REQUEST",
});

/**
 * Map a domain error code to the HTTP status it should produce.
 *
 * Only codes listed here reach the client with their own status. A domain
 * code that is missing from this table is treated as an unexpected server
 * error, so adding a new code can never accidentally leak a wrong status.
 */
const DOMAIN_ERROR_STATUS = Object.freeze({
  VALIDATION: 400,
  NOT_FOUND: 404,
  SOLD_OUT: 409,
  INVALID_STATE: 409,
  INVALID_TRANSITION: 409,
  PAYMENT_DECLINED: 402,
  FORBIDDEN: 403,
  INVALID_CREDENTIALS: 401,
  EMAIL_TAKEN: 409,
});

const PUBLIC_DIR = path.join(process.cwd(), "public");
const INDEX_NAME = "index.html";

// Uploaded event images are kept OUTSIDE public/, in EVENT_UPLOADS_DIR, and
// are served from this one URL prefix only. The prefix is matched against the
// raw request path, before any percent-decoding: a filename this app writes
// never contains "%", so an encoded separator (%2f), backslash (%5c) or null
// byte (%00) can never be turned into a real character before the check below.
const EVENT_IMAGE_PREFIX = "/uploads/events/";

// What a generated filename looks like: letters, digits, "-" and "_", then
// one known image extension. Anything else — an empty name, a dot, an encoded
// character, a separator, a control character — fails this test, so the path
// can never point anywhere except one file directly in the uploads folder.
const EVENT_IMAGE_NAME_PATTERN = /^[A-Za-z0-9_-]+\.(jpg|jpeg|png|webp)$/;

// Only these three image types are served, each with its exact Content-Type.
const EVENT_IMAGE_CONTENT_TYPES = Object.freeze({
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
});

/**
 * Build a JSON error response in the required shape.
 *
 * @param {number} statusCode
 * @param {string} code
 * @param {string} message
 * @returns {Promise<void>}
 */
function writeJsonError(res, statusCode, code, message) {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify({ error: { code, message } }));
}

/**
 * Translate an error thrown while handling an API request into the standard
 * JSON error shape.
 *
 * Domain errors keep their code, status and message because both were written
 * for this project. HTTP errors carry their own status and code. Anything
 * else is an unexpected bug: it answers a generic 500 and its message, stack
 * and internal details are never sent to the client.
 *
 * @param {import("node:http").ServerResponse} res
 * @param {unknown} error
 */
function writeMappedError(res, error) {
  if (error instanceof DomainError) {
    const statusCode = DOMAIN_ERROR_STATUS[error.code];
    if (statusCode !== undefined) {
      writeJsonError(res, statusCode, error.code, error.message);
      return;
    }
  }

  if (error instanceof HttpError) {
    writeJsonError(res, error.statusCode, error.code, error.message);
    return;
  }

  writeJsonError(res, 500, "INTERNAL_ERROR", "internal server error");
}

/**
 * Build a JSON success response.
 *
 * @param {object} payload
 * @param {import("node:http").ServerResponse} res
 * @returns {Promise<void>}
 */
function writeJson(res, payload) {
  res.statusCode = res.statusCode || 200;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(payload));
}

/**
 * Ensure a path is safely inside the public directory.
 *
 * @param {string} requestedPath
 * @returns {string} absolute path inside PUBLIC_DIR
 * @throws {Error} if the path escapes public/
 */
function resolveSafePublicPath(requestedPath) {
  // Join first: path.join normalises the *combined* path, so a ".." segment
  // climbs relative to public/ instead of being clamped at "/" beforehand.
  // That is what makes the containment check below reachable and load-bearing.
  const joined = path.join(PUBLIC_DIR, requestedPath);
  const resolved = path.resolve(joined);
  const publicRoot = path.resolve(PUBLIC_DIR);

  // Compare with path.relative instead of string prefixes: it understands
  // the platform's separator ("\\" on Windows) and returns a path that
  // starts with ".." only when the target is genuinely outside public/.
  const relative = path.relative(publicRoot, resolved);
  const escapesPublicDir =
    relative === ".." ||
    relative.startsWith(".." + path.sep) ||
    path.isAbsolute(relative);

  if (escapesPublicDir) {
    throw new Error("path escapes the public directory");
  }

  return resolved;
}

/**
 * Service a static file from public/.
 *
 * Directory requests like "/" or "/some/" map to index.html when present.
 * Requests for paths that do not map to a real file get a 404 page that
 * uses the same JSON shape as the REST API 404.
 *
 * Path traversal is rejected before any filesystem access.
 *
 * @param {string} requestedPath
 * @param {import("node:http").ServerResponse} res
 * @returns {Promise<void>}
 */
async function serveStatic(requestedPath, res) {
  let filePath;

  try {
    filePath = resolveSafePublicPath(requestedPath);
  } catch (error) {
    writeJsonError(res, 404, HTTP_ERROR_CODES.NOT_FOUND, "not found");
    return;
  }

  let stats;
  try {
    stats = statSync(filePath);
  } catch (error) {
    writeJsonError(res, 404, HTTP_ERROR_CODES.NOT_FOUND, "not found");
    return;
  }

  // Directory -> try index.html inside it.
  if (stats.isDirectory()) {
    const indexPath = path.join(filePath, INDEX_NAME);
    let indexStats;
    try {
      indexStats = statSync(indexPath);
    } catch (error) {
      writeJsonError(res, 404, HTTP_ERROR_CODES.NOT_FOUND, "not found");
      return;
    }

    if (!indexStats.isFile()) {
      writeJsonError(res, 404, HTTP_ERROR_CODES.NOT_FOUND, "not found");
      return;
    }

    filePath = indexPath;
  }

  const contentType = guessContentType(filePath);
  res.statusCode = 200;
  res.setHeader("Content-Type", contentType);

  const stream = createReadStream(filePath);
  stream.on("error", () => {
    // The file can vanish or become unreadable between statSync and the read.
    // If nothing has been written yet we can still answer with the standard
    // JSON error shape; otherwise the body is already truncated, so the only
    // safe move is to tear the response down rather than pretend it is whole.
    if (!res.headersSent) {
      writeJsonError(res, 500, "INTERNAL_ERROR", "internal server error");
    } else {
      res.destroy();
    }
  });
  stream.pipe(res);
}

/**
 * Serve one uploaded event image from EVENT_UPLOADS_DIR.
 *
 * The URL must be "/uploads/events/<name>", where <name> is one generated
 * filename with a .jpg, .jpeg, .png or .webp extension. The name is checked
 * against an allowlist pattern, resolved inside EVENT_UPLOADS_DIR, and the
 * resolved path is then proven to stay inside that folder. Only a regular
 * file is served; a folder is never listed and a missing file is a normal 404.
 *
 * The bytes are streamed with createReadStream, so a large image is never held
 * in memory as one buffer.
 *
 * @param {string} requestPath raw request path, without the query string
 * @param {import("node:http").ServerResponse} res
 * @returns {Promise<void>}
 */
async function serveEventImage(requestPath, res) {
  const name = requestPath.slice(EVENT_IMAGE_PREFIX.length);

  if (!EVENT_IMAGE_NAME_PATTERN.test(name)) {
    writeJsonError(res, 404, HTTP_ERROR_CODES.NOT_FOUND, "not found");
    return;
  }

  // Resolve against the uploads folder, then prove containment with
  // path.relative: it understands the platform separator and reports a path
  // outside the folder by starting with "..".
  const uploadsRoot = path.resolve(EVENT_UPLOADS_DIR);
  const filePath = path.resolve(uploadsRoot, name);
  const relative = path.relative(uploadsRoot, filePath);
  const escapesUploadsDir =
    relative === ".." ||
    relative.startsWith(".." + path.sep) ||
    path.isAbsolute(relative);

  if (escapesUploadsDir) {
    writeJsonError(res, 404, HTTP_ERROR_CODES.NOT_FOUND, "not found");
    return;
  }

  let stats;
  try {
    // lstatSync describes the entry itself, not what a link points to. When an
    // uploaded image is replaced by a symbolic link, this keeps the link
    // visible below instead of quietly following it to its target.
    stats = lstatSync(filePath);
  } catch (error) {
    writeJsonError(res, 404, HTTP_ERROR_CODES.NOT_FOUND, "not found");
    return;
  }

  // Only a regular file is served. A symbolic link is refused even when its
  // name passed the allowlist, because the link could point outside the
  // uploads folder. A directory is refused too, which also blocks
  // "/uploads/events/" itself.
  if (stats.isSymbolicLink() || !stats.isFile()) {
    writeJsonError(res, 404, HTTP_ERROR_CODES.NOT_FOUND, "not found");
    return;
  }

  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  const contentType = EVENT_IMAGE_CONTENT_TYPES[extension];

  if (contentType === undefined) {
    writeJsonError(res, 404, HTTP_ERROR_CODES.NOT_FOUND, "not found");
    return;
  }

  res.statusCode = 200;
  res.setHeader("Content-Type", contentType);
  // Stop a browser from guessing a different type from the bytes.
  res.setHeader("X-Content-Type-Options", "nosniff");

  const stream = createReadStream(filePath);
  stream.on("error", (error) => {
    // The file can vanish between statSync and the read. Before any header is
    // sent we can still answer with the standard JSON error shape; after that
    // the body is already partly written, so the only safe move is to tear the
    // response down instead of writing a second one.
    if (res.headersSent) {
      res.destroy();
      return;
    }

    if (error && error.code === "ENOENT") {
      writeJsonError(res, 404, HTTP_ERROR_CODES.NOT_FOUND, "not found");
      return;
    }

    writeJsonError(res, 500, "INTERNAL_ERROR", "internal server error");
  });
  stream.pipe(res);
}

/**
 * Choose a Content-Type based on the file extension.
 *
 * @param {string} filePath
 * @returns {string}
 */
function guessContentType(filePath) {
  const lower = filePath.toLowerCase();

  if (lower.endsWith(".html")) {
    return "text/html; charset=utf-8";
  }
  if (lower.endsWith(".css")) {
    return "text/css; charset=utf-8";
  }
  if (lower.endsWith(".js")) {
    return "application/javascript; charset=utf-8";
  }
  if (lower.endsWith(".json")) {
    return "application/json; charset=utf-8";
  }
  if (lower.endsWith(".png")) {
    return "image/png";
  }
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) {
    return "image/jpeg";
  }
  if (lower.endsWith(".webp")) {
    return "image/webp";
  }
  if (lower.endsWith(".svg")) {
    return "image/svg+xml; charset=utf-8";
  }
  if (lower.endsWith(".txt")) {
    return "text/plain; charset=utf-8";
  }

  return "application/octet-stream";
}

/**
 * Decide whether a request path should be treated as a JSON API request.
 *
 * Only paths under /api are treated as API paths. Everything else is
 * treated as a static file request. This keeps the two concerns clearly
 * separated.
 *
 * @param {string} requestPath
 * @returns {boolean}
 */
function isApiPath(requestPath) {
  return requestPath === "/api" || requestPath.startsWith("/api/");
}

/**
 * Route registration helper used by this app.
 *
 * @param {Router} router
 * @param {string} method
 * @param {string} pattern
 * @param {boolean} expectsJsonBody
 * @param {Function} handler
 */
function registerRoute(router, method, pattern, expectsJsonBody, handler) {
  router.add(method, pattern, handler);
  const match = router.findRoute(method, pattern);
  if (match) {
    match.route.expectsJsonBody = expectsJsonBody;
  }
}

/**
 * Build a node:http request handler from a router and the app's own routes.
 *
 * `services` holds the wired use cases (eventService, bookingService, ...).
 * It is passed straight to the route modules and never read by this file.
 * The default empty object keeps createApp(router) working, which the
 * existing tests rely on.
 *
 * @param {Router} router
 * @param {{ [name: string]: unknown }} [services]
 * @returns {import("node:http").RequestHandler}
 */
export function createApp(router, services = {}) {
  if (!(router instanceof Router)) {
    throw new Error("app requires a Router instance");
  }

  // The app's own route: a health check that needs no service and no body.
  registerRoute(router, "GET", "/health", false, (req, params) => {
    return { status: "ok" };
  });

  // The real feature routes are registered HERE, before the request handler
  // below is built, and no placeholder route is left behind for the same
  // method and pattern.
  //
  // Why that matters: Router.findRoute returns the FIRST route whose pattern
  // matches, so two routes with the same method and pattern are not an error
  // - the earlier one silently wins and the later one is dead code. Build 3
  // registered placeholder routes for POST /api/bookings and
  // GET /api/events/:id; those are gone now, so the real handlers below are
  // the only registrations for their paths and cannot be shadowed.
  //
  // Both modules read their service lazily inside the handler, so an app
  // created without services still registers every route and only fails if a
  // service-dependent route is actually called.
  registerEventRoutes(router, services);
  registerBookingRoutes(router, services);
  registerAuthRoutes(router, services);

  return async (req, res) => {
    const method = req.method || "GET";
    const rawPath = req.url || "/";
    const pathStr = rawPath.split("?")[0];

    try {
      // Uploaded event images live outside public/ and are served by their own
      // function, so the public/ traversal protection is not involved at all.
      if (pathStr.startsWith(EVENT_IMAGE_PREFIX)) {
        await serveEventImage(pathStr, res);
        return;
      }

      const hasRoute = router.findRoute(method, pathStr) !== null;

      if (hasRoute || isApiPath(pathStr)) {
        await handleApi(method, pathStr, req, res, router);
        return;
      }

      await serveStatic(pathStr, res);
    } catch (error) {
      // Any unexpected server-side error must never leak details.
      writeJsonError(res, 500, "INTERNAL_ERROR", "internal server error");
    }
  };
}

/**
 * Read the query text out of a request target.
 *
 * A request target looks like "/api/events?city=Lagos&sortBy=price". Only the
 * text after the FIRST "?" is the query; any later "?" is ordinary data. A
 * target with no "?" has an empty query.
 *
 * @param {string} rawUrl
 * @returns {string} the query text, without the "?"
 */
function readQueryString(rawUrl) {
  const index = rawUrl.indexOf("?");
  if (index === -1) {
    return "";
  }

  return rawUrl.slice(index + 1);
}

/**
 * Handle a JSON API request.
 *
 * @param {string} method
 * @param {string} path
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @param {Router} router
 * @returns {Promise<void>}
 */
async function handleApi(method, path, req, res, router) {
  const match = router.findRoute(method, path);

  if (!match) {
    writeJsonError(res, 404, HTTP_ERROR_CODES.NOT_FOUND, "not found");
    return;
  }

  const { route, params } = match;

  // The query string is parsed here, once, and handed to every route as a
  // URLSearchParams: it decodes %20 and "+" and keeps a repeated key, so the
  // route helper can refuse a repeated key instead of silently losing one.
  // Which keys are allowed is NOT decided here; that stays in
  // src/http/routes/queryParams.js.
  const query = new URLSearchParams(readQueryString(req.url || ""));

  // Body parsing still comes first, exactly as before: a malformed body on a
  // route that expects one is answered 400 BAD_REQUEST before the handler runs.
  let requestInfo = { body: undefined, query, method, path };
  if (route.expectsJsonBody) {
    try {
      requestInfo.body = await parseBodyAsJson(req);
    } catch (error) {
      if (
        error &&
        error.code === "PAYLOAD_TOO_LARGE" &&
        error.statusCode === 413
      ) {
        writeJsonError(
          res,
          413,
          "PAYLOAD_TOO_LARGE",
          "request body is too large",
        );
        return;
      }

      writeJsonError(
        res,
        400,
        HTTP_ERROR_CODES.BAD_REQUEST,
        "request body is not valid JSON",
      );
      return;
    }
  }

  let result;
  try {
    result = await route.handler(req, params, requestInfo);
  } catch (error) {
    writeMappedError(res, error);
    return;
  }

  if (result && typeof result === "object" && "statusCode" in result && "body" in result) {
    res.statusCode = result.statusCode;
    writeJson(res, result.body);
    return;
  }

  writeJson(res, result);
}
