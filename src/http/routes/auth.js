// src/http/routes/auth.js
//
// Build 7 Step 8 — authentication routes.
//
// Three routes, each one a thin adapter:
//   read the request -> call one authService method -> choose a status code.
//
// Validation, password hashing, token signing and user lookup all stay in
// src/services/authService.js and src/lib/. This file only moves HTTP data
// to and from those use cases.

import { HttpError, requireService } from "./requestHelpers.js";
import { requireUser } from "../guards.js";

/**
 * Register a route whose request must carry a JSON body.
 *
 * `expectsJsonBody` is read by src/http/app.js before the handler runs: when
 * it is true the body is parsed, and a malformed or empty body becomes
 * 400 BAD_REQUEST without the handler ever being called. When it is false the
 * body is not read at all.
 *
 * The flag is set by looking the route up again, which is safe because a
 * pattern only matches itself.
 *
 * @param {import("../router.js").Router} router
 * @param {string} method
 * @param {string} pattern
 * @param {Function} handler
 */
function addJsonRoute(router, method, pattern, handler) {
  router.add(method, pattern, handler);

  const match = router.findRoute(method, pattern);
  if (match) {
    match.route.expectsJsonBody = true;
  }
}

/**
 * Register the authentication routes on a router.
 *
 * The services object is the one createApp receives from src/server.js. It is
 * looked up lazily inside each handler with requireService, because the
 * existing tests build an app with no services at all and those apps must
 * still register their routes.
 *
 * @param {import("../router.js").Router} router
 * @param {{ authService?: object, repository?: object }} services
 */
export function registerAuthRoutes(router, services) {
  const getAuthService = () => requireService(services, "authService");
  const getRepository = () => requireService(services, "repository");

  // -------------------------------------------------------------------------
  // POST /api/auth/signup — create an account and return a token. S01.
  // -------------------------------------------------------------------------
  addJsonRoute(
    router,
    "POST",
    "/api/auth/signup",
    async (req, params, requestInfo) => {
      const authService = getAuthService();
      const body = requestInfo?.body ?? {};

      // Field validation, password hashing, duplicate-email handling and token
      // signing all belong to authService. The route only forwards the body.
      const { token } = await authService.signup(body);

      return { statusCode: 201, body: { token } };
    },
  );

  // -------------------------------------------------------------------------
  // POST /api/auth/login — verify credentials and return a token. S01.
  // -------------------------------------------------------------------------
  addJsonRoute(
    router,
    "POST",
    "/api/auth/login",
    async (req, params, requestInfo) => {
      const authService = getAuthService();
      const body = requestInfo?.body ?? {};

      const { token } = await authService.login(body);

      return { statusCode: 200, body: { token } };
    },
  );

  // -------------------------------------------------------------------------
  // GET /api/auth/me — return the authenticated user. S01.
  // -------------------------------------------------------------------------
  // Registered with plain router.add, so expectsJsonBody stays false and the
  // request body is never read.
  router.add("GET", "/api/auth/me", async (req) => {
    const authService = getAuthService();
    const repository = getRepository();

    // requireUser verifies the Bearer token and resolves identity and role
    // from the database. It throws UNAUTHENTICATED for any token problem.
    const authUser = await requireUser(req, repository);

    const user = await authService.getCurrentUser(authUser.id);
    if (!user) {
      throw new HttpError(401, "UNAUTHENTICATED", "user not found");
    }

    return { statusCode: 200, body: { user } };
  });
}
