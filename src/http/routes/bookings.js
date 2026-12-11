// src/http/routes/bookings.js
//
// Build 4 Step 6, Checkpoint D — the booking routes.
//
// Five routes, each one a thin adapter:
//   read the caller + the request -> call one bookingService method -> pick a
//   status code.
//
// Nothing else happens here. Seat availability, quantity limits, pricing,
// booking status moves, ownership ("only the person who made it may pay or
// cancel"), one-operation-at-a-time and card declines all stay in
// src/domain/ and src/services/bookingService.js. This file must not decide
// any of them a second time.
//
// Two rules shape everything below:
//
//   1. WHO is asking comes from the Authorization: Bearer <token> header,
//      never from the body. requireUser() verifies that token and resolves
//      the caller from the repository. If a client could put userId in the
//      JSON body, it could pay or cancel somebody else's booking. So the body
//      allowlist below never includes userId — the key is simply not read.
//
//   2. Bodies are copied field by field. A client cannot set amountCents,
//      status, id or any other field it does not own, because those keys are
//      never looked at.
//
// Order of events for POST routes, as built by src/http/app.js:
//   route matched -> JSON body parsed (only when expectsJsonBody is true)
//   -> THIS handler runs -> requireUser() authenticates the caller ->
//   service call.
// So a malformed body is answered with 400 BAD_REQUEST before the handler and
// before authentication. Authentication does NOT run before parsing.
// A missing or invalid Authorization header on a route with
// expectsJsonBody=true is only reported after the body has been read and
// parsed successfully.
//
// Every success body is an object with one named key, mirroring the error
// shape {"error": {...}} used by src/http/app.js.

import { requireService } from "./requestHelpers.js";
import { requireUser } from "../guards.js";

/**
 * Register a route whose request must carry a JSON body.
 *
 * `expectsJsonBody` is read by src/http/app.js BEFORE the handler runs: when
 * it is true the body is parsed, and a malformed or empty body becomes
 * 400 BAD_REQUEST without the handler ever being called. When it is false the
 * body is not read at all.
 *
 * The flag is set by looking the route up again, which is safe because a
 * pattern only matches itself: ":reference" compiles to "([^/]+)", so the
 * literal path "/api/bookings/:reference/pay" still matches that route.
 *
 * src/http/app.js has the same few lines in its own registerRoute helper. The
 * copy here keeps this module self-contained, so adding the booking routes
 * does not require editing that file.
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
 * Register the five booking routes on a router.
 *
 * The services object is the one createApp receives from src/server.js. It is
 * looked up lazily inside each handler with requireService, because the
 * existing tests build an app with no services at all and those apps must
 * still register their routes.
 *
 * @param {import("../router.js").Router} router
 * @param {{ bookingService?: object }} services
 */
export function registerBookingRoutes(router, services) {
  const getBookingService = () => requireService(services, "bookingService");
  const getRepository = () => requireService(services, "repository");

  // -------------------------------------------------------------------------
  // POST /api/bookings — hold seats and create a pending booking. S06.
  // -------------------------------------------------------------------------
  addJsonRoute(
    router,
    "POST",
    "/api/bookings",
    async (req, params, requestInfo) => {
      // The caller identifies themselves with a Bearer token. The body is
      // already parsed at this point (see the note at the top of this file);
      // authentication is checked here, before any lookup or write.
      const repository = getRepository();
      const authUser = await requireUser(req, repository);
      const bookingService = getBookingService();
      const body = requestInfo.body ?? {};

      // eventId, tierName and quantity are validated downstream: quantity
      // must be a whole number from 1 to 10, the event and tier must exist,
      // and enough seats must be free. userId is taken from the header, never
      // from the body. amountCents and status are computed by the domain.
      const booking = await bookingService.createBooking({
        userId: authUser.id,
        eventId: body.eventId,
        tierName: body.tierName,
        quantity: body.quantity,
      });

      return { statusCode: 201, body: { booking } };
    },
  );

  // -------------------------------------------------------------------------
  // POST /api/bookings/:reference/pay — pay for a pending booking. S07.
  // -------------------------------------------------------------------------
  addJsonRoute(
    router,
    "POST",
    "/api/bookings/:reference/pay",
    async (req, params, requestInfo) => {
      const repository = getRepository();
      const authUser = await requireUser(req, repository);
      const bookingService = getBookingService();
      const body = requestInfo.body ?? {};

      // Only the card token is taken from the body. The amount charged comes
      // from the stored booking, so a client cannot pay less than the price.
      // The service checks existence, ownership, pending status and the
      // one-at-a-time rule, then the gateway decides success or decline.
      const booking = await bookingService.payBooking(params.reference, {
        userId: authUser.id,
        cardToken: body.cardToken,
      });

      return { statusCode: 200, body: { booking } };
    },
  );

  // -------------------------------------------------------------------------
  // POST /api/bookings/:reference/cancel — cancel a pending booking. S08.
  // -------------------------------------------------------------------------
  //
  // Registered with plain router.add, so expectsJsonBody stays false and the
  // request body is never read: cancelling needs only the reference and the
  // caller. An empty body or no body at all is therefore fine.
  router.add(
    "POST",
    "/api/bookings/:reference/cancel",
    async (req, params) => {
      const repository = getRepository();
      const authUser = await requireUser(req, repository);
      const bookingService = getBookingService();

      // The service checks existence, ownership and pending status, and the
      // repository is the only path that gives the seats back.
      const booking = await bookingService.cancelBooking(params.reference, {
        userId: authUser.id,
      });

      return { statusCode: 200, body: { booking } };
    },
  );

  // -------------------------------------------------------------------------
  // GET /api/bookings — the signed-in attendee's own bookings. S13.
  // -------------------------------------------------------------------------
  //
  // Registered BEFORE GET /api/bookings/:reference, following the event
  // routes: a fixed path comes before a path parameter, so the parameter can
  // never capture a word that is meant to be literal.
  //
  // There is no user field to read: the list is scoped by authUser.id, which
  // comes from the verified Bearer token. A query parameter or body field
  // naming another user is not read at all, so it cannot widen the result.
  router.add("GET", "/api/bookings", async (req) => {
    const repository = getRepository();
    const authUser = await requireUser(req, repository);
    const bookingService = getBookingService();

    // The service checks the id and the repository filters by it and adds the
    // event title. Nothing is filtered here, so there is one place where the
    // privacy rule lives.
    const bookings = await bookingService.listBookings(authUser.id);

    return { statusCode: 200, body: { bookings } };
  });

  // -------------------------------------------------------------------------
  // GET /api/bookings/:reference — one booking, only for its owner. S13.
  // -------------------------------------------------------------------------
  //
  // The service decides NOT_FOUND (no such reference) and FORBIDDEN (somebody
  // else's reference), in that order, and src/http/app.js already maps both
  // codes to 404 and 403. This handler must not re-check either one.
  router.add("GET", "/api/bookings/:reference", async (req, params) => {
    const repository = getRepository();
    const authUser = await requireUser(req, repository);
    const bookingService = getBookingService();

    const booking = await bookingService.getBookingForUser(params.reference, {
      userId: authUser.id,
    });

    return { statusCode: 200, body: { booking } };
  });
}
