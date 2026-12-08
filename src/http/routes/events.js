// src/http/routes/events.js
//
// Build 4 Step 6, Checkpoint C — the event routes.
//
// Five routes, each one a thin adapter:
//   read the request -> call one eventService method -> choose a status code.
//
// No business rule lives here. Blank titles, prices, capacities, publishing
// rules, search, filtering and sorting all stay in src/domain/ and
// src/services/eventService.js. This file must not decide any of them a
// second time.
//
// Request bodies are copied field by field on purpose. A client must not be
// able to choose an id, publish itself, or otherwise write a field it does
// not own: anything outside the listed fields is simply never read.
//
// Every success body is an object with one named key, mirroring the error
// shape {"error": {...}} used by src/http/app.js.

import { requireService } from "./requestHelpers.js";
import { parseEventSearchQuery } from "./queryParams.js";
import { requireRole, requireUser } from "../guards.js";

/**
 * Register a route whose request must carry a JSON body.
 *
 * `expectsJsonBody` is read by src/http/app.js BEFORE the handler runs: when
 * it is true the body is parsed, and a malformed or empty body becomes
 * 400 BAD_REQUEST without the handler ever being called. When it is false the
 * body is not read at all.
 *
 * The flag is set by looking the route up again, which is safe because a
 * pattern only matches itself: ":id" compiles to "([^/]+)", so the literal
 * path "/api/events/:id/tiers" still matches that route.
 *
 * src/http/app.js has the same few lines for its own built-in routes. The
 * copy here keeps this module self-contained, so adding the event routes does
 * not require editing that file.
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
 * Register the five event routes on a router.
 *
 * The services object is the one createApp receives from src/server.js. It is
 * looked up lazily inside each handler with requireService, because the
 * existing tests build an app with no services at all and those apps must
 * still register their routes.
 *
 * @param {import("../router.js").Router} router
 * @param {{ eventService?: object, repository?: object }} services
 */
export function registerEventRoutes(router, services) {
  const getEventService = () => requireService(services, "eventService");
  const getRepository = () => requireService(services, "repository");

  // -------------------------------------------------------------------------
  // POST /api/events — create a draft event. S02.
  // -------------------------------------------------------------------------
  addJsonRoute(
    router,
    "POST",
    "/api/events",
    async (req, params, requestInfo) => {
      const repository = getRepository();
      const authUser = await requireUser(req, repository);
      requireRole(authUser, ["organizer"]);

      const eventService = getEventService();
      const body = requestInfo.body ?? {};

      // Only the four fields a draft event is made of. title, city, venue and
      // date are validated downstream; id, published and tiers are not
      // readable from here, so a client cannot set them. organizerId comes
      // from the authenticated organizer, never from the request body.
      const event = await eventService.createEvent(
        {
          title: body.title,
          city: body.city,
          venue: body.venue,
          date: body.date,
        },
        authUser.id,
      );

      return { statusCode: 201, body: { event } };
    },
  );

  // -------------------------------------------------------------------------
  // POST /api/events/:id/tiers — add a ticket tier. S03.
  // -------------------------------------------------------------------------
  addJsonRoute(
    router,
    "POST",
    "/api/events/:id/tiers",
    async (req, params, requestInfo) => {
      const repository = getRepository();
      const authUser = await requireUser(req, repository);
      requireRole(authUser, ["organizer"]);

      const eventService = getEventService();
      const body = requestInfo.body ?? {};

      // The unknown-event check, the price and capacity rules and the
      // duplicate-name rule all belong to the domain, reached through the
      // service. tier.id and tier.sold are created there, never accepted here.
      //
      // authUser.id is passed so the service can decide ownership: whether
      // this organizer may change this event is not a route decision.
      const tier = await eventService.addTier(
        params.id,
        {
          name: body.name,
          priceCents: body.priceCents,
          capacity: body.capacity,
        },
        authUser.id,
      );

      return { statusCode: 201, body: { tier } };
    },
  );

  // -------------------------------------------------------------------------
  // POST /api/events/:id/publish — make it public. S04.
  // -------------------------------------------------------------------------
  router.add("POST", "/api/events/:id/publish", async (req, params) => {
    const repository = getRepository();
    const authUser = await requireUser(req, repository);
    requireRole(authUser, ["organizer"]);

    const eventService = getEventService();

    // Publishing an event with no tiers is refused by the domain with
    // INVALID_STATE; there is no body, so nothing is parsed for this route.
    // The service also checks that authUser.id owns the event.
    const event = await eventService.publishEvent(params.id, authUser.id);

    return { statusCode: 200, body: { event } };
  });

  // -------------------------------------------------------------------------
  // POST /api/events/:id/unpublish — hide it again. S04.
  // -------------------------------------------------------------------------
  router.add("POST", "/api/events/:id/unpublish", async (req, params) => {
    const repository = getRepository();
    const authUser = await requireUser(req, repository);
    requireRole(authUser, ["organizer"]);

    const eventService = getEventService();

    const event = await eventService.unpublishEvent(params.id, authUser.id);

    return { statusCode: 200, body: { event } };
  });

  // -------------------------------------------------------------------------
  // GET /api/events — public search, filter and sort. S05.
  // -------------------------------------------------------------------------
  router.add("GET", "/api/events", async (req, params, requestInfo) => {
    const eventService = getEventService();

    // The query string is text; this turns it into domain-shaped values
    // (maxPriceCents as a number, onlyAvailable as a boolean) and refuses
    // unknown or repeated parameters. Dates and sortBy are left to the domain
    // and the service, which already validate and default them.
    //
    // requestInfo.query is supplied by src/http/app.js (Checkpoint E).
    const { criteria, sortBy } = parseEventSearchQuery(requestInfo.query);

    // The service always asks the repository for published events only, so a
    // draft can never appear here.
    const events = await eventService.searchEvents(criteria, sortBy);

    return { statusCode: 200, body: { events } };
  });
}
