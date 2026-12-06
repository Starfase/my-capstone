// test/api.test.js
// Build 4 Step 8 — API tests that call the real routes over real HTTP.
//
// Every test gets a fresh in-memory store, a fresh mock gateway and brand new
// services behind a real node:http server bound to port 0, so the operating
// system picks a free port. Nothing is stubbed at the HTTP layer: each
// assertion below travels through the router, JSON body parsing, the route
// module, the service, the domain rules and the memory repository.
//
// The five lines of wiring repeat src/server.js on purpose. That file calls
// server.listen(PORT, ...) as soon as it is imported, so a test must not import
// it; building the same app here keeps each test independent and on a free
// port. A new booking service per server also gives each test its own
// in-flight Set, which is what the duplicate-payment guard relies on.
//
// The repository is chosen by the API_REPOSITORY environment variable. It is
// absent (and therefore memory) for an ordinary `npm test`; setting it to
// "sqlite" runs this exact same suite against a fresh in-memory SQLite
// database per test, which is how both implementations are held to the same
// HTTP contract.
//
// afterEach closes every server (after closeAllConnections), so `node --test`
// exits instead of waiting on idle keep-alive sockets.

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

import { Router } from "../src/http/router.js";
import { createApp } from "../src/http/app.js";
import { createMemoryRepository } from "../src/repositories/memory.js";
import { createSqliteRepository } from "../src/repositories/sqlite.js";
import { openDatabase } from "../src/db/connection.js";
import { createMockPaymentGateway } from "../src/lib/mockPaymentGateway.js";
import { createEventService } from "../src/services/eventService.js";
import { createBookingService } from "../src/services/bookingService.js";

// ---------------------------------------------------------------------------
// Shared sample data
// ---------------------------------------------------------------------------

const EVENT = Object.freeze({
  title: "Lagos Jazz Night",
  city: "Lagos",
  venue: "Eko Hotel",
  date: "2026-12-20",
});

const TIER = Object.freeze({
  name: "Regular",
  priceCents: 500000,
  capacity: 50,
});

// ---------------------------------------------------------------------------
// Test server
// ---------------------------------------------------------------------------

/**
 * Close a server and any keep-alive sockets it still holds.
 *
 * @param {import("node:http").Server} server
 * @returns {Promise<void>}
 */
async function stopServer(server) {
  if (typeof server.closeAllConnections === "function") {
    server.closeAllConnections();
  }
  await new Promise((resolve) => server.close(resolve));
}

// ---------------------------------------------------------------------------
// Which repository to test
// ---------------------------------------------------------------------------

// Memory is the default, so no setup is needed. Only the exact word "sqlite"
// switches the suite; an empty or misspelled value deliberately stays on the
// default rather than failing in a confusing way.
const REPOSITORY_KIND =
  process.env.API_REPOSITORY === "sqlite" ? "sqlite" : "memory";

// One line, printed once, so the run itself says which implementation it
// exercised. Otherwise a green suite would not prove the switch was on.
console.log(`[api.test] repository under test: ${REPOSITORY_KIND}`);

/**
 * Build the repository the tests will use.
 *
 * ":memory:" is SQLite's throwaway database: openDatabase creates a brand
 * new, empty one on every call, with the schema already applied, so each test
 * starts from nothing exactly as a fresh createMemoryRepository() does. The
 * connection is handed back with the repository because whoever opened it is
 * the one who has to close it.
 *
 * @returns {{ repository: object, db: import("node:sqlite").DatabaseSync | null }}
 */
function createTestRepository() {
  if (REPOSITORY_KIND === "sqlite") {
    const db = openDatabase(":memory:");
    return { repository: createSqliteRepository(db), db };
  }

  return { repository: createMemoryRepository(), db: null };
}

/**
 * Build the real app (repository + services + routes) and listen on port 0.
 *
 * @returns {Promise<{ baseUrl: string, port: number, stop: () => Promise<void> }>}
 */
async function startApi() {
  // One repository, shared by both services, exactly like src/server.js.
  const { repository, db } = createTestRepository();
  const services = {
    eventService: createEventService(repository),
    bookingService: createBookingService(repository, createMockPaymentGateway()),
  };

  const server = createServer(createApp(new Router(), services));

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, resolve);
  });

  const { port } = server.address();

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    stop: async () => {
      // Stop serving first: a request still in flight must never be handed a
      // closed database. Only then is the connection (if there is one)
      // closed, so no test leaves a database handle open behind it.
      await stopServer(server);
      if (db !== null) {
        db.close();
      }
    },
  };
}

let api = null;

beforeEach(async () => {
  api = await startApi();
});

afterEach(async () => {
  if (api !== null) {
    await api.stop();
    api = null;
  }
});

// ---------------------------------------------------------------------------
// Request helpers
// ---------------------------------------------------------------------------

/**
 * Send one request and parse the JSON answer.
 *
 * A string `body` is sent exactly as written, which is how the malformed-JSON
 * test reaches the parser. An object `body` is serialised and gets the JSON
 * content type.
 *
 * @param {{ baseUrl: string }} targetApi
 * @param {string} method
 * @param {string} path
 * @param {{ body?: unknown, headers?: object }} [options]
 * @returns {Promise<{ status: number, body: any }>}
 */
async function sendRequest(targetApi, method, path, options = {}) {
  const { body, headers = {} } = options;
  const requestHeaders = { ...headers };
  let payload;

  if (body !== undefined) {
    requestHeaders["content-type"] = "application/json";
    payload = typeof body === "string" ? body : JSON.stringify(body);
  }

  const response = await fetch(targetApi.baseUrl + path, {
    method,
    headers: requestHeaders,
    body: payload,
  });

  const text = await response.text();
  return { status: response.status, body: text === "" ? null : JSON.parse(text) };
}

function apiGet(targetApi, path) {
  return sendRequest(targetApi, "GET", path);
}

function apiPost(targetApi, path, options = {}) {
  return sendRequest(targetApi, "POST", path, options);
}

// ---------------------------------------------------------------------------
// Assertion helpers
// ---------------------------------------------------------------------------

/**
 * Assert that a success body has exactly one top-level key.
 *
 * @param {object} body
 * @param {string} key
 */
function assertEnvelope(body, key) {
  assert.deepEqual(Object.keys(body), [key]);
}

/**
 * Assert the one agreed error shape: { error: { code, message } }.
 *
 * @param {{ status: number, body: any }} response
 * @param {number} status
 * @param {string} code
 */
function assertError(response, status, code) {
  assert.equal(response.status, status, `expected HTTP ${status}`);
  assert.deepEqual(Object.keys(response.body), ["error"]);
  assert.deepEqual(Object.keys(response.body.error).sort(), ["code", "message"]);
  assert.equal(response.body.error.code, code);
  assert.equal(typeof response.body.error.message, "string");
  assert.ok(response.body.error.message.length > 0);
}

// ---------------------------------------------------------------------------
// Seed helpers
// ---------------------------------------------------------------------------

async function createEvent(targetApi, overrides = {}) {
  const response = await apiPost(targetApi, "/api/events", {
    body: { ...EVENT, ...overrides },
  });
  assert.equal(response.status, 201, "seed event should be created");
  return response.body.event;
}

async function addTier(targetApi, eventId, overrides = {}) {
  const response = await apiPost(targetApi, `/api/events/${eventId}/tiers`, {
    body: { ...TIER, ...overrides },
  });
  assert.equal(response.status, 201, "seed tier should be added");
  return response.body.tier;
}

async function publishEvent(targetApi, eventId) {
  const response = await apiPost(targetApi, `/api/events/${eventId}/publish`);
  assert.equal(response.status, 200, "seed event should be published");
  return response.body.event;
}

/**
 * Create, add one tier, and publish in one step.
 *
 * @returns {Promise<string>} the published event id
 */
async function seedPublishedEvent(targetApi, { event = EVENT, tier = TIER } = {}) {
  const created = await createEvent(targetApi, event);
  await addTier(targetApi, created.id, tier);
  await publishEvent(targetApi, created.id);
  return created.id;
}

async function book(targetApi, eventId, options = {}) {
  const { quantity = 2, tierName = "Regular", userId = "attendee-1" } = options;

  const response = await apiPost(targetApi, "/api/bookings", {
    body: { eventId, tierName, quantity },
    headers: { "x-user-id": userId },
  });
  assert.equal(response.status, 201, "seed booking should be created");
  return response.body.booking;
}

async function payBooking(targetApi, reference, options = {}) {
  const { cardToken = "tok_success", userId = "attendee-1" } = options;

  const response = await apiPost(targetApi, `/api/bookings/${reference}/pay`, {
    body: { cardToken },
    headers: { "x-user-id": userId },
  });
  assert.equal(response.status, 200, "seed payment should succeed");
  return response.body.booking;
}

async function cancelBooking(targetApi, reference, options = {}) {
  const { userId = "attendee-1" } = options;

  const response = await apiPost(targetApi, `/api/bookings/${reference}/cancel`, {
    headers: { "x-user-id": userId },
  });
  assert.equal(response.status, 200, "seed cancellation should succeed");
  return response.body.booking;
}

/**
 * Read one event's seatsLeft from the public list.
 *
 * @returns {Promise<number>}
 */
async function seatsLeft(targetApi, eventId) {
  const response = await apiGet(targetApi, "/api/events");
  assert.equal(response.status, 200);

  const summary = response.body.events.find((event) => event.id === eventId);
  assert.ok(summary, "the event should be in the public list");
  return summary.seatsLeft;
}

// ---------------------------------------------------------------------------
// The test server itself
// ---------------------------------------------------------------------------

describe("test server", () => {
  it("listens on a dynamically assigned free port", () => {
    assert.equal(typeof api.port, "number");
    assert.ok(api.port > 0, "the operating system should assign a real port");
  });
});

// ---------------------------------------------------------------------------
// S02 — POST /api/events
// ---------------------------------------------------------------------------

describe("POST /api/events", () => {
  it("creates a draft event and answers 201 with an { event } envelope", async () => {
    const response = await apiPost(api, "/api/events", { body: EVENT });

    assert.equal(response.status, 201);
    assertEnvelope(response.body, "event");

    const event = response.body.event;
    assert.deepEqual(Object.keys(event).sort(), [
      "city",
      "date",
      "id",
      "published",
      "tiers",
      "title",
      "venue",
    ]);
    assert.equal(event.title, "Lagos Jazz Night");
    assert.equal(event.city, "Lagos");
    assert.equal(event.venue, "Eko Hotel");
    assert.equal(event.date, "2026-12-20");
    assert.equal(event.published, false);
    assert.deepEqual(event.tiers, []);
    assert.equal(typeof event.id, "string");
    assert.ok(event.id.length > 0);
  });

  it("rejects a blank title with 400 VALIDATION and creates nothing", async () => {
    const response = await apiPost(api, "/api/events", {
      body: { ...EVENT, title: "   " },
    });

    assertError(response, 400, "VALIDATION");

    const list = await apiGet(api, "/api/events");
    assert.equal(list.status, 200);
    assert.deepEqual(list.body, { events: [] });
  });

  it("rejects a blank venue with 400 VALIDATION", async () => {
    const response = await apiPost(api, "/api/events", {
      body: { ...EVENT, venue: "" },
    });

    assertError(response, 400, "VALIDATION");
  });

  it("rejects a malformed JSON body with 400 BAD_REQUEST", async () => {
    const response = await apiPost(api, "/api/events", {
      body: "this is not json",
    });

    assertError(response, 400, "BAD_REQUEST");
  });
});

// ---------------------------------------------------------------------------
// S03 — POST /api/events/:id/tiers
// ---------------------------------------------------------------------------

describe("POST /api/events/:id/tiers", () => {
  it("adds a tier and answers 201 with a { tier } envelope", async () => {
    const event = await createEvent(api);

    const response = await apiPost(api, `/api/events/${event.id}/tiers`, {
      body: TIER,
    });

    assert.equal(response.status, 201);
    assertEnvelope(response.body, "tier");

    const tier = response.body.tier;
    assert.deepEqual(Object.keys(tier).sort(), [
      "capacity",
      "id",
      "name",
      "priceCents",
      "sold",
    ]);
    assert.equal(tier.name, "Regular");
    assert.equal(tier.priceCents, 500000);
    assert.equal(tier.capacity, 50);
    assert.equal(tier.sold, 0);
  });

  it("rejects a duplicate tier name with 400 VALIDATION", async () => {
    const event = await createEvent(api);
    await addTier(api, event.id);

    const response = await apiPost(api, `/api/events/${event.id}/tiers`, {
      body: TIER,
    });

    assertError(response, 400, "VALIDATION");
  });

  it("rejects a fractional price with 400 VALIDATION", async () => {
    const event = await createEvent(api);

    const response = await apiPost(api, `/api/events/${event.id}/tiers`, {
      body: { name: "VIP", priceCents: 10.5, capacity: 5 },
    });

    assertError(response, 400, "VALIDATION");
  });

  it("returns 404 NOT_FOUND for an unknown event", async () => {
    const response = await apiPost(api, "/api/events/does-not-exist/tiers", {
      body: TIER,
    });

    assertError(response, 404, "NOT_FOUND");
  });
});

// ---------------------------------------------------------------------------
// S04 — publish and unpublish
// ---------------------------------------------------------------------------

describe("POST /api/events/:id/publish and /unpublish", () => {
  it("publishes an event that has a tier", async () => {
    const event = await createEvent(api);
    await addTier(api, event.id);

    const response = await apiPost(api, `/api/events/${event.id}/publish`);

    assert.equal(response.status, 200);
    assertEnvelope(response.body, "event");
    assert.equal(response.body.event.id, event.id);
    assert.equal(response.body.event.published, true);
    assert.equal(response.body.event.tiers.length, 1);
  });

  it("refuses to publish an event with no tiers (409 INVALID_STATE)", async () => {
    const event = await createEvent(api);

    const response = await apiPost(api, `/api/events/${event.id}/publish`);
    assertError(response, 409, "INVALID_STATE");

    // The refused publish must leave the event out of the public list.
    const list = await apiGet(api, "/api/events");
    assert.deepEqual(list.body, { events: [] });
  });

  it("returns 404 NOT_FOUND when publishing an unknown event", async () => {
    const response = await apiPost(api, "/api/events/does-not-exist/publish");

    assertError(response, 404, "NOT_FOUND");
  });

  it("unpublishes a published event and removes it from the public list", async () => {
    const eventId = await seedPublishedEvent(api);

    const response = await apiPost(api, `/api/events/${eventId}/unpublish`);

    assert.equal(response.status, 200);
    assertEnvelope(response.body, "event");
    assert.equal(response.body.event.id, eventId);
    assert.equal(response.body.event.published, false);
    assert.equal(response.body.event.tiers.length, 1);

    const list = await apiGet(api, "/api/events");
    assert.deepEqual(list.body, { events: [] });
  });

  it("returns 404 NOT_FOUND when unpublishing an unknown event", async () => {
    const response = await apiPost(api, "/api/events/does-not-exist/unpublish");

    assertError(response, 404, "NOT_FOUND");
  });
});

// ---------------------------------------------------------------------------
// S05 — GET /api/events
// ---------------------------------------------------------------------------

describe("GET /api/events", () => {
  it("returns only published events, as summaries", async () => {
    const publishedId = await seedPublishedEvent(api);
    await createEvent(api, {
      title: "Draft Only",
      city: "Abuja",
      venue: "Draft Hall",
    });

    const response = await apiGet(api, "/api/events");

    assert.equal(response.status, 200);
    assertEnvelope(response.body, "events");
    assert.equal(response.body.events.length, 1);

    const summary = response.body.events[0];
    assert.deepEqual(Object.keys(summary).sort(), [
      "cheapestPriceCents",
      "city",
      "date",
      "id",
      "seatsLeft",
      "title",
      "venue",
    ]);
    assert.equal(summary.id, publishedId);
    assert.equal(summary.title, "Lagos Jazz Night");
    assert.equal(summary.cheapestPriceCents, 500000);
    assert.equal(summary.seatsLeft, 50);
  });

  it("filters by city, ignoring case", async () => {
    await seedPublishedEvent(api);
    await seedPublishedEvent(api, {
      event: { ...EVENT, title: "Abuja Expo", city: "Abuja", venue: "Abuja Hall" },
    });

    const response = await apiGet(api, "/api/events?city=lagos");

    assert.equal(response.status, 200);
    assert.equal(response.body.events.length, 1);
    assert.equal(response.body.events[0].city, "Lagos");
  });

  it("searches title and venue text with q", async () => {
    const eventId = await seedPublishedEvent(api);

    const byTitle = await apiGet(api, "/api/events?q=jazz");
    assert.equal(byTitle.body.events.length, 1);
    assert.equal(byTitle.body.events[0].id, eventId);

    const byVenue = await apiGet(api, "/api/events?q=eko");
    assert.equal(byVenue.body.events.length, 1);
    assert.equal(byVenue.body.events[0].id, eventId);

    const noMatch = await apiGet(api, "/api/events?q=nowhere");
    assert.deepEqual(noMatch.body, { events: [] });
  });

  it("filters by maxPriceCents and onlyAvailable", async () => {
    const cheapId = await seedPublishedEvent(api, {
      tier: { name: "Regular", priceCents: 100000, capacity: 2 },
    });
    const expensiveId = await seedPublishedEvent(api, {
      event: { ...EVENT, title: "Grand Gala", venue: "Grand Hall" },
    });

    const affordable = await apiGet(api, "/api/events?maxPriceCents=100000");
    assert.equal(affordable.body.events.length, 1);
    assert.equal(affordable.body.events[0].id, cheapId);

    // Sell the cheap tier out, then ask for events that still have seats.
    await book(api, cheapId, { quantity: 2 });

    const available = await apiGet(api, "/api/events?onlyAvailable=true");
    assert.equal(available.status, 200);
    assert.equal(available.body.events.length, 1);
    assert.equal(available.body.events[0].id, expensiveId);
  });

  it("sorts by price with the cheapest first", async () => {
    await seedPublishedEvent(api, {
      event: { ...EVENT, title: "Expensive" },
    });
    await seedPublishedEvent(api, {
      event: { ...EVENT, title: "Cheap" },
      tier: { ...TIER, priceCents: 100000 },
    });

    const response = await apiGet(api, "/api/events?sortBy=price");

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.events.map((event) => event.title),
      ["Cheap", "Expensive"],
    );
  });

  it("sorts by date when sortBy is omitted", async () => {
    await seedPublishedEvent(api, {
      event: { ...EVENT, title: "Later", date: "2026-12-20" },
    });
    await seedPublishedEvent(api, {
      event: { ...EVENT, title: "Sooner", date: "2026-11-15" },
    });

    const response = await apiGet(api, "/api/events");

    assert.deepEqual(
      response.body.events.map((event) => event.title),
      ["Sooner", "Later"],
    );
  });

  it("rejects an unknown sort option with 400 VALIDATION", async () => {
    const response = await apiGet(api, "/api/events?sortBy=cheapest");

    assertError(response, 400, "VALIDATION");
  });

  it("rejects an unknown query parameter with 400 VALIDATION", async () => {
    const response = await apiGet(api, "/api/events?maxpriceCents=100000");

    assertError(response, 400, "VALIDATION");
  });

  it("rejects a repeated query parameter with 400 VALIDATION", async () => {
    const response = await apiGet(api, "/api/events?city=Lagos&city=Abuja");

    assertError(response, 400, "VALIDATION");
  });
});

// ---------------------------------------------------------------------------
// S06 — POST /api/bookings
// ---------------------------------------------------------------------------

describe("POST /api/bookings", () => {
  it("creates a pending booking and computes the amount", async () => {
    const eventId = await seedPublishedEvent(api);

    const response = await apiPost(api, "/api/bookings", {
      body: { eventId, tierName: "Regular", quantity: 2 },
      headers: { "x-user-id": "attendee-1" },
    });

    assert.equal(response.status, 201);
    assertEnvelope(response.body, "booking");

    const booking = response.body.booking;
    assert.deepEqual(Object.keys(booking).sort(), [
      "amountCents",
      "created",
      "eventId",
      "id",
      "quantity",
      "reference",
      "status",
      "tierId",
      "tierName",
      "userId",
    ]);
    assert.equal(booking.eventId, eventId);
    assert.equal(booking.tierName, "Regular");
    assert.equal(booking.quantity, 2);
    assert.equal(booking.amountCents, 1000000);
    assert.equal(booking.status, "pending");
    assert.equal(booking.userId, "attendee-1");
    assert.equal(booking.reference.length, 8);

    // The seats are held while the booking is pending.
    assert.equal(await seatsLeft(api, eventId), 48);
  });

  it("requires the x-user-id header (401 UNAUTHENTICATED)", async () => {
    const eventId = await seedPublishedEvent(api);

    const response = await apiPost(api, "/api/bookings", {
      body: { eventId, tierName: "Regular", quantity: 1 },
    });

    assertError(response, 401, "UNAUTHENTICATED");

    // No seats were taken by the rejected request.
    assert.equal(await seatsLeft(api, eventId), 50);
  });

  it("rejects an x-user-id containing a comma (400 BAD_REQUEST)", async () => {
    const eventId = await seedPublishedEvent(api);

    const response = await apiPost(api, "/api/bookings", {
      body: { eventId, tierName: "Regular", quantity: 1 },
      headers: { "x-user-id": "attendee-1, attendee-2" },
    });

    assertError(response, 400, "BAD_REQUEST");
  });

  it("rejects a quantity that is not a whole number from 1 to 10 (400 VALIDATION)", async () => {
    const eventId = await seedPublishedEvent(api);

    for (const quantity of [0, 11, 1.5]) {
      const response = await apiPost(api, "/api/bookings", {
        body: { eventId, tierName: "Regular", quantity },
        headers: { "x-user-id": "attendee-1" },
      });

      assertError(response, 400, "VALIDATION");
    }

    assert.equal(await seatsLeft(api, eventId), 50);
  });

  it("returns 404 NOT_FOUND for an unknown tier", async () => {
    const eventId = await seedPublishedEvent(api);

    const response = await apiPost(api, "/api/bookings", {
      body: { eventId, tierName: "Gold", quantity: 1 },
      headers: { "x-user-id": "attendee-1" },
    });

    assertError(response, 404, "NOT_FOUND");
  });

  it("returns 404 NOT_FOUND for an unknown event", async () => {
    const response = await apiPost(api, "/api/bookings", {
      body: { eventId: "does-not-exist", tierName: "Regular", quantity: 1 },
      headers: { "x-user-id": "attendee-1" },
    });

    assertError(response, 404, "NOT_FOUND");
  });

  it("refuses to oversell (409 SOLD_OUT) and leaves seats unchanged", async () => {
    const eventId = await seedPublishedEvent(api, {
      tier: { name: "Regular", priceCents: 500000, capacity: 2 },
    });
    await book(api, eventId, { quantity: 2 });

    const response = await apiPost(api, "/api/bookings", {
      body: { eventId, tierName: "Regular", quantity: 1 },
      headers: { "x-user-id": "attendee-2" },
    });

    assertError(response, 409, "SOLD_OUT");
    assert.equal(await seatsLeft(api, eventId), 0);
  });
});

// ---------------------------------------------------------------------------
// S07 — POST /api/bookings/:reference/pay
// ---------------------------------------------------------------------------

describe("POST /api/bookings/:reference/pay", () => {
  it("pays a pending booking", async () => {
    const eventId = await seedPublishedEvent(api);
    const booking = await book(api, eventId, { quantity: 2 });

    const response = await apiPost(api, `/api/bookings/${booking.reference}/pay`, {
      body: { cardToken: "tok_success" },
      headers: { "x-user-id": "attendee-1" },
    });

    assert.equal(response.status, 200);
    assertEnvelope(response.body, "booking");
    assert.equal(response.body.booking.reference, booking.reference);
    assert.equal(response.body.booking.status, "paid");
    assert.equal(response.body.booking.amountCents, 1000000);
  });

  it("declines tok_declined, leaves the booking pending and allows a retry", async () => {
    const eventId = await seedPublishedEvent(api);
    const booking = await book(api, eventId);

    const declined = await apiPost(api, `/api/bookings/${booking.reference}/pay`, {
      body: { cardToken: "tok_declined" },
      headers: { "x-user-id": "attendee-1" },
    });
    assertError(declined, 402, "PAYMENT_DECLINED");

    // Build 4 has no GET-by-booking route, so the retry itself proves the
    // booking stayed pending: paying a paid or cancelled booking answers 409.
    const retry = await apiPost(api, `/api/bookings/${booking.reference}/pay`, {
      body: { cardToken: "tok_success" },
      headers: { "x-user-id": "attendee-1" },
    });

    assert.equal(retry.status, 200);
    assert.equal(retry.body.booking.reference, booking.reference);
    assert.equal(retry.body.booking.status, "paid");
  });

  it("rejects an unknown token with 400 VALIDATION and leaves the booking payable", async () => {
    const eventId = await seedPublishedEvent(api);
    const booking = await book(api, eventId);

    const rejected = await apiPost(api, `/api/bookings/${booking.reference}/pay`, {
      body: { cardToken: "tok_whatever" },
      headers: { "x-user-id": "attendee-1" },
    });
    assertError(rejected, 400, "VALIDATION");

    const retry = await apiPost(api, `/api/bookings/${booking.reference}/pay`, {
      body: { cardToken: "tok_success" },
      headers: { "x-user-id": "attendee-1" },
    });

    assert.equal(retry.status, 200);
    assert.equal(retry.body.booking.status, "paid");
  });

  it("forbids another attendee from paying (403 FORBIDDEN)", async () => {
    const eventId = await seedPublishedEvent(api);
    const booking = await book(api, eventId, { userId: "attendee-1" });

    const response = await apiPost(api, `/api/bookings/${booking.reference}/pay`, {
      body: { cardToken: "tok_success" },
      headers: { "x-user-id": "attendee-2" },
    });
    assertError(response, 403, "FORBIDDEN");

    // The refused payment changed nothing: the owner can still pay.
    const ownerPayment = await apiPost(api, `/api/bookings/${booking.reference}/pay`, {
      body: { cardToken: "tok_success" },
      headers: { "x-user-id": "attendee-1" },
    });
    assert.equal(ownerPayment.status, 200);
  });

  it("returns 404 NOT_FOUND for an unknown reference", async () => {
    const response = await apiPost(api, "/api/bookings/ZZZZZZZZ/pay", {
      body: { cardToken: "tok_success" },
      headers: { "x-user-id": "attendee-1" },
    });

    assertError(response, 404, "NOT_FOUND");
  });

  it("refuses to pay an already paid booking (409 INVALID_TRANSITION)", async () => {
    const eventId = await seedPublishedEvent(api);
    const booking = await book(api, eventId);
    await payBooking(api, booking.reference);

    const response = await apiPost(api, `/api/bookings/${booking.reference}/pay`, {
      body: { cardToken: "tok_success" },
      headers: { "x-user-id": "attendee-1" },
    });

    assertError(response, 409, "INVALID_TRANSITION");
  });

  it("refuses to pay a cancelled booking (409 INVALID_TRANSITION)", async () => {
    const eventId = await seedPublishedEvent(api);
    const booking = await book(api, eventId);
    await cancelBooking(api, booking.reference);

    const response = await apiPost(api, `/api/bookings/${booking.reference}/pay`, {
      body: { cardToken: "tok_success" },
      headers: { "x-user-id": "attendee-1" },
    });

    assertError(response, 409, "INVALID_TRANSITION");
  });
});

// ---------------------------------------------------------------------------
// S08 — POST /api/bookings/:reference/cancel
// ---------------------------------------------------------------------------

describe("POST /api/bookings/:reference/cancel", () => {
  it("cancels a pending booking and returns its seats", async () => {
    const eventId = await seedPublishedEvent(api);
    const booking = await book(api, eventId, { quantity: 2 });
    assert.equal(await seatsLeft(api, eventId), 48);

    const response = await apiPost(api, `/api/bookings/${booking.reference}/cancel`, {
      headers: { "x-user-id": "attendee-1" },
    });

    assert.equal(response.status, 200);
    assertEnvelope(response.body, "booking");
    assert.equal(response.body.booking.reference, booking.reference);
    assert.equal(response.body.booking.status, "cancelled");
    assert.equal(response.body.booking.quantity, 2);

    assert.equal(await seatsLeft(api, eventId), 50);
  });

  it("refuses to cancel a paid booking (409 INVALID_STATE)", async () => {
    const eventId = await seedPublishedEvent(api);
    const booking = await book(api, eventId);
    await payBooking(api, booking.reference);

    const response = await apiPost(api, `/api/bookings/${booking.reference}/cancel`, {
      headers: { "x-user-id": "attendee-1" },
    });

    assertError(response, 409, "INVALID_STATE");
  });

  it("forbids another attendee from cancelling (403 FORBIDDEN)", async () => {
    const eventId = await seedPublishedEvent(api);
    const booking = await book(api, eventId);
    assert.equal(await seatsLeft(api, eventId), 48);

    const response = await apiPost(api, `/api/bookings/${booking.reference}/cancel`, {
      headers: { "x-user-id": "attendee-2" },
    });
    assertError(response, 403, "FORBIDDEN");

    // The refused cancellation released nothing; the owner still gets them back.
    assert.equal(await seatsLeft(api, eventId), 48);
    await cancelBooking(api, booking.reference);
    assert.equal(await seatsLeft(api, eventId), 50);
  });

  it("requires the x-user-id header (401 UNAUTHENTICATED)", async () => {
    const eventId = await seedPublishedEvent(api);
    const booking = await book(api, eventId);

    const response = await apiPost(api, `/api/bookings/${booking.reference}/cancel`);

    assertError(response, 401, "UNAUTHENTICATED");
    assert.equal(await seatsLeft(api, eventId), 48);
  });

  it("returns 404 NOT_FOUND for an unknown reference", async () => {
    const response = await apiPost(api, "/api/bookings/ZZZZZZZZ/cancel", {
      headers: { "x-user-id": "attendee-1" },
    });

    assertError(response, 404, "NOT_FOUND");
  });
});

// ---------------------------------------------------------------------------
// Data safety — a failed operation never changes saved data
// ---------------------------------------------------------------------------

describe("data safety", () => {
  it("leaves existing events untouched when a new event is rejected", async () => {
    const eventId = await seedPublishedEvent(api);

    const rejected = await apiPost(api, "/api/events", {
      body: { ...EVENT, title: "" },
    });
    assertError(rejected, 400, "VALIDATION");

    const list = await apiGet(api, "/api/events");
    assert.equal(list.body.events.length, 1);
    assert.equal(list.body.events[0].id, eventId);
    assert.equal(list.body.events[0].seatsLeft, 50);
  });

  it("leaves seats untouched when a booking is rejected", async () => {
    const eventId = await seedPublishedEvent(api);

    const rejected = await apiPost(api, "/api/bookings", {
      body: { eventId, tierName: "Regular", quantity: 0 },
      headers: { "x-user-id": "attendee-1" },
    });
    assertError(rejected, 400, "VALIDATION");

    assert.equal(await seatsLeft(api, eventId), 50);
  });
});
