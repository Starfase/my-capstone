// test/api.test.js
// Build 4 Step 8 — API tests that call the real routes over real HTTP.
// Build 7 — authentication, organizer authorization and Bearer-token bookings.
//
// Every test gets a fresh in-memory store, a fresh mock gateway and brand new
// services behind a real node:http server bound to port 0, so the operating
// system picks a free port. Nothing is stubbed at the HTTP layer: each
// assertion below travels through the router, JSON body parsing, the route
// module, the service, the domain rules and the repository.
//
// The wiring repeats src/server.js on purpose. That file calls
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

import { after, afterEach, beforeEach, describe, it } from "node:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHmac } from "node:crypto";

const TEST_SECRET = "test-secret-for-api-tests";
const previousSecret = process.env.AUTH_TOKEN_SECRET;
process.env.AUTH_TOKEN_SECRET = TEST_SECRET;

// ---------------------------------------------------------------------------
// Temporary uploads folder
// ---------------------------------------------------------------------------
//
// src/config.js places EVENT_UPLOADS_DIR next to DATABASE_PATH, so pointing
// DATABASE_PATH at a throwaway folder keeps every test image out of the
// project's real data/uploads/events folder. This must happen BEFORE the
// imports below, because config.js reads the environment when it is loaded.
//
// No test opens this DATABASE_PATH: the repository is either memory or
// SQLite ":memory:". The path is used only to place the uploads folder.
const TEMP_ROOT = mkdtempSync(path.join(tmpdir(), "capstone-api-images-"));
process.env.DATABASE_PATH = path.join(TEMP_ROOT, "test-events.db");

const { Router } = await import("../src/http/router.js");
const { createApp } = await import("../src/http/app.js");
const { createMemoryRepository } = await import("../src/repositories/memory.js");
const { createSqliteRepository } = await import("../src/repositories/sqlite.js");
const { openDatabase } = await import("../src/db/connection.js");
const { createMockPaymentGateway } = await import("../src/lib/mockPaymentGateway.js");
const { createEventService } = await import("../src/services/eventService.js");
const { createBookingService } = await import("../src/services/bookingService.js");
const { createAuthService } = await import("../src/services/authService.js");
const { EVENT_UPLOADS_DIR } = await import("../src/config.js");
// writeNewImageFile is the helper behind the upload route's exclusive file
// creation. One test calls it directly, because the route always generates a
// new unique name and so can never reach the "file already exists" case.
const { writeNewImageFile } = await import("../src/http/routes/events.js");

// src/server.js creates this folder at startup. These tests build the app
// themselves, so they create it here. It lives inside TEMP_ROOT only.
mkdirSync(EVENT_UPLOADS_DIR, { recursive: true });

// Remove the whole temporary folder when this file's tests are done. Nothing
// in data/ is touched, and no file outside the OS temp folder is created.
after(() => {
  rmSync(TEMP_ROOT, { recursive: true, force: true });
});
const { signToken, verifyToken } = await import("../src/lib/token.js");

if (previousSecret === undefined) {
  delete process.env.AUTH_TOKEN_SECRET;
} else {
  process.env.AUTH_TOKEN_SECRET = previousSecret;
}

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
 * Reusable identities are created directly through the repository and get
 * tokens from signToken. Only the authentication-specific tests use the real
 * HTTP signup and login routes, so the rest of the suite does not pay for
 * password hashing on every test.
 *
 * @returns {Promise<{
 *   baseUrl: string,
 *   port: number,
 *   users: Record<string, object>,
 *   tokens: Record<string, string>,
 *   repository: object,
 *   stop: () => Promise<void>
 * }>}
 */
async function startApi() {
  // One repository, shared by the auth, event and booking services, exactly
  // like src/server.js.
  const { repository, db } = createTestRepository();

  const organizer = await repository.createUser({
    id: "organizer-1",
    name: "Organizer",
    email: "organizer@example.com",
    passwordHash: null,
    role: "organizer",
  });
  // A second organizer, so ownership can be tested across two accounts that
  // both hold a valid organizer token.
  const organizer2 = await repository.createUser({
    id: "organizer-2",
    name: "Organizer Two",
    email: "organizer2@example.com",
    passwordHash: null,
    role: "organizer",
  });
  const attendee1 = await repository.createUser({
    id: "attendee-1",
    name: "Attendee One",
    email: "attendee1@example.com",
    passwordHash: null,
    role: "attendee",
  });
  const attendee2 = await repository.createUser({
    id: "attendee-2",
    name: "Attendee Two",
    email: "attendee2@example.com",
    passwordHash: null,
    role: "attendee",
  });
  const staff = await repository.createUser({
    id: "staff-1",
    name: "Staff",
    email: "staff@example.com",
    passwordHash: null,
    role: "staff",
  });

  const users = { organizer, organizer2, attendee1, attendee2, staff };
  const tokens = {
    organizer: signToken({ id: organizer.id }),
    organizer2: signToken({ id: organizer2.id }),
    attendee1: signToken({ id: attendee1.id }),
    attendee2: signToken({ id: attendee2.id }),
    staff: signToken({ id: staff.id }),
  };

  const services = {
    repository,
    authService: createAuthService(repository),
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
    users,
    tokens,
    repository,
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

function authHeaders(token) {
  return { authorization: `Bearer ${token}` };
}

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

function apiGet(targetApi, path, options = {}) {
  return sendRequest(targetApi, "GET", path, options);
}

function apiPost(targetApi, path, options = {}) {
  return sendRequest(targetApi, "POST", path, options);
}

// ---------------------------------------------------------------------------
// Token helpers
// ---------------------------------------------------------------------------

function signCustomToken(payload) {
  const header = Buffer.from(
    JSON.stringify({ alg: "HS256", typ: "JWT" }),
    "utf8",
  ).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const signature = createHmac("sha256", TEST_SECRET)
    .update(`${header}.${body}`, "utf8")
    .digest("base64url");
  return `${header}.${body}.${signature}`;
}

function expiredToken(userId) {
  const now = Math.floor(Date.now() / 1000);
  return signCustomToken({
    sub: userId,
    iat: now - 100,
    exp: now - 10,
  });
}

function tamperToken(token) {
  const parts = token.split(".");
  const last = parts[2].endsWith("A") ? "B" : "A";
  return `${parts[0]}.${parts[1]}.${parts[2].slice(0, -1)}${last}`;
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

async function createEvent(targetApi, token, overrides = {}) {
  const response = await apiPost(targetApi, "/api/events", {
    body: { ...EVENT, ...overrides },
    headers: authHeaders(token),
  });
  assert.equal(response.status, 201, "seed event should be created");
  return response.body.event;
}

async function addTier(targetApi, token, eventId, overrides = {}) {
  const response = await apiPost(targetApi, `/api/events/${eventId}/tiers`, {
    body: { ...TIER, ...overrides },
    headers: authHeaders(token),
  });
  assert.equal(response.status, 201, "seed tier should be added");
  return response.body.tier;
}

async function publishEvent(targetApi, token, eventId) {
  const response = await apiPost(targetApi, `/api/events/${eventId}/publish`, {
    headers: authHeaders(token),
  });
  assert.equal(response.status, 200, "seed event should be published");
  return response.body.event;
}

/**
 * Create, add one tier, and publish in one step.
 *
 * @returns {Promise<string>} the published event id
 */
async function seedPublishedEvent(
  targetApi,
  token,
  { event = EVENT, tier = TIER } = {},
) {
  const created = await createEvent(targetApi, token, event);
  await addTier(targetApi, token, created.id, tier);
  await publishEvent(targetApi, token, created.id);
  return created.id;
}

async function book(targetApi, token, eventId, options = {}) {
  const { quantity = 2, tierName = "Regular" } = options;

  const response = await apiPost(targetApi, "/api/bookings", {
    body: { eventId, tierName, quantity },
    headers: authHeaders(token),
  });
  assert.equal(response.status, 201, "seed booking should be created");
  return response.body.booking;
}

async function payBooking(targetApi, token, reference, options = {}) {
  const { cardToken = "tok_success" } = options;

  const response = await apiPost(targetApi, `/api/bookings/${reference}/pay`, {
    body: { cardToken },
    headers: authHeaders(token),
  });
  assert.equal(response.status, 200, "seed payment should succeed");
  return response.body.booking;
}

async function cancelBooking(targetApi, token, reference) {
  const response = await apiPost(
    targetApi,
    `/api/bookings/${reference}/cancel`,
    { headers: authHeaders(token) },
  );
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
// Build 7 — authentication over real HTTP
// ---------------------------------------------------------------------------

describe("authentication", () => {
  describe("POST /api/auth/signup", () => {
    it("creates an account, normalizes fields and returns a valid token", async () => {
      const response = await apiPost(api, "/api/auth/signup", {
        body: {
          name: "  Ada  ",
          email: "  ADA@Example.COM ",
          password: "password123",
        },
      });

      assert.equal(response.status, 201);
      assertEnvelope(response.body, "token");

      const payload = verifyToken(response.body.token);
      assert.ok(payload);
      assert.equal(typeof payload.sub, "string");

      const me = await apiGet(api, "/api/auth/me", {
        headers: authHeaders(response.body.token),
      });
      assert.equal(me.status, 200);
      assert.equal(me.body.user.id, payload.sub);
      assert.equal(me.body.user.name, "Ada");
      assert.equal(me.body.user.email, "ada@example.com");
      assert.equal(me.body.user.role, "attendee");
    });

    it("rejects a duplicate email with 409 EMAIL_TAKEN", async () => {
      const first = await apiPost(api, "/api/auth/signup", {
        body: {
          name: "Ada",
          email: "duplicate@example.com",
          password: "password123",
        },
      });
      assert.equal(first.status, 201);

      const response = await apiPost(api, "/api/auth/signup", {
        body: {
          name: "Another Ada",
          email: "DUPLICATE@EXAMPLE.COM",
          password: "password123",
        },
      });

      assertError(response, 409, "EMAIL_TAKEN");
    });

    it("rejects invalid signup input with 400 VALIDATION", async () => {
      const invalidBodies = [
        { email: "missing-name@example.com", password: "password123" },
        { name: "Short", email: "short@example.com", password: "short" },
        { name: "Bad Email", email: "not-an-email", password: "password123" },
        {
          name: "Bad Role",
          email: "bad-role@example.com",
          password: "password123",
          role: "admin",
        },
      ];

      for (const body of invalidBodies) {
        const response = await apiPost(api, "/api/auth/signup", { body });
        assertError(response, 400, "VALIDATION");
      }
    });
  });

  describe("POST /api/auth/login", () => {
    it("returns a valid token for correct normalized credentials", async () => {
      const signup = await apiPost(api, "/api/auth/signup", {
        body: {
          name: "Login User",
          email: "login@example.com",
          password: "password123",
        },
      });
      assert.equal(signup.status, 201);

      const response = await apiPost(api, "/api/auth/login", {
        body: {
          email: "  LOGIN@Example.COM ",
          password: "password123",
        },
      });

      assert.equal(response.status, 200);
      assertEnvelope(response.body, "token");
      const payload = verifyToken(response.body.token);
      assert.ok(payload);
      assert.equal(payload.sub, verifyToken(signup.body.token).sub);
    });

    it("uses INVALID_CREDENTIALS for a wrong password and an unknown email", async () => {
      await apiPost(api, "/api/auth/signup", {
        body: {
          name: "Login User",
          email: "login@example.com",
          password: "password123",
        },
      });

      const wrongPassword = await apiPost(api, "/api/auth/login", {
        body: { email: "login@example.com", password: "wrong-password" },
      });
      const unknownEmail = await apiPost(api, "/api/auth/login", {
        body: { email: "missing@example.com", password: "password123" },
      });

      assertError(wrongPassword, 401, "INVALID_CREDENTIALS");
      assertError(unknownEmail, 401, "INVALID_CREDENTIALS");
      assert.equal(
        unknownEmail.body.error.message,
        wrongPassword.body.error.message,
      );
    });

    it("rejects invalid login input with 400 VALIDATION", async () => {
      const invalidBodies = [
        {},
        { email: "not-an-email", password: "password123" },
        { email: "login@example.com" },
        { email: "login@example.com", password: 123 },
      ];

      for (const body of invalidBodies) {
        const response = await apiPost(api, "/api/auth/login", { body });
        assertError(response, 400, "VALIDATION");
      }
    });
  });

  describe("GET /api/auth/me", () => {
    it("returns only public user fields and never the password hash", async () => {
      const signup = await apiPost(api, "/api/auth/signup", {
        body: {
          name: "  Public User  ",
          email: "  PUBLIC@Example.COM ",
          password: "password123",
        },
      });
      assert.equal(signup.status, 201);

      const response = await apiGet(api, "/api/auth/me", {
        headers: authHeaders(signup.body.token),
      });

      assert.equal(response.status, 200);
      assertEnvelope(response.body, "user");
      assert.deepEqual(Object.keys(response.body.user).sort(), [
        "created",
        "email",
        "id",
        "name",
        "role",
      ]);
      assert.equal(response.body.user.name, "Public User");
      assert.equal(response.body.user.email, "public@example.com");
      assert.equal(response.body.user.role, "attendee");
      assert.equal("passwordHash" in response.body.user, false);
      assert.equal(
        JSON.stringify(response.body.user).includes("passwordHash"),
        false,
      );
    });

    it("rejects a missing Authorization header", async () => {
      const response = await apiGet(api, "/api/auth/me");
      assertError(response, 401, "UNAUTHENTICATED");
    });

    it("rejects a malformed Authorization header", async () => {
      const response = await apiGet(api, "/api/auth/me", {
        headers: { authorization: "Basic not-a-bearer-token" },
      });
      assertError(response, 401, "UNAUTHENTICATED");
    });

    it("rejects an invalid Bearer token", async () => {
      const token = tamperToken(api.tokens.attendee1);
      const response = await apiGet(api, "/api/auth/me", {
        headers: authHeaders(token),
      });
      assertError(response, 401, "UNAUTHENTICATED");
    });

    it("rejects an expired Bearer token", async () => {
      const token = expiredToken(api.users.attendee1.id);
      const response = await apiGet(api, "/api/auth/me", {
        headers: authHeaders(token),
      });
      assertError(response, 401, "UNAUTHENTICATED");
    });
  });
});

// ---------------------------------------------------------------------------
// Build 7 — organizer-only event authorization
// ---------------------------------------------------------------------------

describe("event authorization", () => {
  it("allows an organizer to create an event and records organizerId", async () => {
    const response = await apiPost(api, "/api/events", {
      body: EVENT,
      headers: authHeaders(api.tokens.organizer),
    });

    assert.equal(response.status, 201);
    assertEnvelope(response.body, "event");
    assert.equal(response.body.event.organizerId, api.users.organizer.id);
  });

  it("forbids attendees and staff from creating events", async () => {
    for (const token of [api.tokens.attendee1, api.tokens.staff]) {
      const response = await apiPost(api, "/api/events", {
        body: EVENT,
        headers: authHeaders(token),
      });
      assertError(response, 403, "FORBIDDEN");
    }
  });

  it("allows an organizer to add, publish and unpublish tiers and events", async () => {
    const event = await createEvent(api, api.tokens.organizer);
    const tier = await addTier(api, api.tokens.organizer, event.id);
    assert.equal(tier.name, "Regular");

    const published = await apiPost(
      api,
      `/api/events/${event.id}/publish`,
      { headers: authHeaders(api.tokens.organizer) },
    );
    assert.equal(published.status, 200);
    assert.equal(published.body.event.published, true);

    const unpublished = await apiPost(
      api,
      `/api/events/${event.id}/unpublish`,
      { headers: authHeaders(api.tokens.organizer) },
    );
    assert.equal(unpublished.status, 200);
    assert.equal(unpublished.body.event.published, false);
  });

  it("forbids attendees and staff from tier creation, publishing and unpublishing", async () => {
    const event = await createEvent(api, api.tokens.organizer);
    await addTier(api, api.tokens.organizer, event.id);

    for (const token of [api.tokens.attendee1, api.tokens.staff]) {
      const tier = await apiPost(api, `/api/events/${event.id}/tiers`, {
        body: { ...TIER, name: "Blocked" },
        headers: authHeaders(token),
      });
      assertError(tier, 403, "FORBIDDEN");

      const publish = await apiPost(api, `/api/events/${event.id}/publish`, {
        headers: authHeaders(token),
      });
      assertError(publish, 403, "FORBIDDEN");

      const unpublish = await apiPost(api, `/api/events/${event.id}/unpublish`, {
        headers: authHeaders(token),
      });
      assertError(unpublish, 403, "FORBIDDEN");
    }

    const stored = await api.repository.getEvent(event.id);
    assert.equal(stored.published, false);
    assert.equal(stored.tiers.length, 1);
  });
});

// ---------------------------------------------------------------------------
// Build 7 — event ownership across two organizers
// ---------------------------------------------------------------------------
//
// Stage 5 moved the ownership decision into src/services/eventService.js. These
// tests prove it over real HTTP: organizer 2 holds a valid organizer token, so
// the only reason for a refusal is that they do not own the event. Every
// refused attempt is followed by a read of the saved event, because a 403 must
// leave the data exactly as it was.

describe("event ownership", () => {
  it("forbids another organizer from adding a tier and leaves the draft untouched", async () => {
    const event = await createEvent(api, api.tokens.organizer);

    const foreignTier = await apiPost(api, `/api/events/${event.id}/tiers`, {
      body: { ...TIER, name: "Foreign" },
      headers: authHeaders(api.tokens.organizer2),
    });
    assertError(foreignTier, 403, "FORBIDDEN");

    // Nothing changed: still a draft, and the unauthorized tier was not saved.
    const afterRefusal = await api.repository.getEvent(event.id);
    assert.equal(afterRefusal.published, false);
    assert.equal(afterRefusal.tiers.length, 0);

    // The owner can still add a tier to their own event.
    const tier = await addTier(api, api.tokens.organizer, event.id);
    assert.equal(tier.name, "Regular");

    const afterOwner = await api.repository.getEvent(event.id);
    assert.equal(afterOwner.tiers.length, 1);
    assert.equal(afterOwner.published, false);
  });

  it("forbids another organizer from publishing and leaves the draft unpublished", async () => {
    const event = await createEvent(api, api.tokens.organizer);
    await addTier(api, api.tokens.organizer, event.id);

    const foreignPublish = await apiPost(
      api,
      `/api/events/${event.id}/publish`,
      { headers: authHeaders(api.tokens.organizer2) },
    );
    assertError(foreignPublish, 403, "FORBIDDEN");

    // Still a draft with its one tier, and still absent from the public list.
    const afterRefusal = await api.repository.getEvent(event.id);
    assert.equal(afterRefusal.published, false);
    assert.equal(afterRefusal.tiers.length, 1);

    const list = await apiGet(api, "/api/events");
    assert.deepEqual(list.body, { events: [] });

    // The owner can still publish their own event.
    const published = await publishEvent(api, api.tokens.organizer, event.id);
    assert.equal(published.published, true);
  });

  it("forbids another organizer from unpublishing and leaves the event published", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);

    const foreignUnpublish = await apiPost(
      api,
      `/api/events/${eventId}/unpublish`,
      { headers: authHeaders(api.tokens.organizer2) },
    );
    assertError(foreignUnpublish, 403, "FORBIDDEN");

    // Still published, with its existing tier, and still publicly visible.
    const afterRefusal = await api.repository.getEvent(eventId);
    assert.equal(afterRefusal.published, true);
    assert.equal(afterRefusal.tiers.length, 1);

    const list = await apiGet(api, "/api/events");
    assert.equal(list.body.events.length, 1);
    assert.equal(list.body.events[0].id, eventId);

    // The owner can still unpublish their own event.
    const unpublished = await apiPost(api, `/api/events/${eventId}/unpublish`, {
      headers: authHeaders(api.tokens.organizer),
    });
    assert.equal(unpublished.status, 200);
    assert.equal(unpublished.body.event.published, false);
  });
});

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Build 7 — reading one event and an organizer's own events
// ---------------------------------------------------------------------------
//
// Two read routes added for the connected frontend. GET /api/events/:id is
// public, so the event page works for a visitor who has not signed in; it must
// answer a draft exactly like an id that does not exist. GET /api/events/mine
// is the organizer dashboard's list, so it is authenticated and organizer-only.
//
// Every test builds its own users and events through the same helpers the rest
// of the suite uses, and each request travels over real HTTP.

describe("GET /api/events/:id", () => {
  it("returns a published event with all of its tiers without a token", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);

    // No headers at all: the public event page must work before sign-in.
    const response = await apiGet(api, `/api/events/${eventId}`);

    assert.equal(response.status, 200);
    assertEnvelope(response.body, "event");

    const event = response.body.event;
    assert.equal(event.id, eventId);
    assert.equal(event.published, true);
    assert.equal(event.tiers.length, 1);
    assert.equal(event.tiers[0].name, TIER.name);
    assert.equal(event.tiers[0].priceCents, TIER.priceCents);
    assert.equal(event.tiers[0].capacity, TIER.capacity);
    assert.equal(event.tiers[0].sold, 0);

    // "Complete event" means the same object the repository holds, tiers and
    // organizerId included: nothing was dropped on the way out.
    const stored = await api.repository.getEvent(eventId);
    assert.deepEqual(event, stored);
  });

  it("ignores a missing or invalid bearer token on the public read", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);

    const withoutToken = await apiGet(api, `/api/events/${eventId}`);
    const withBadToken = await apiGet(api, `/api/events/${eventId}`, {
      headers: authHeaders("not-a-real-token"),
    });

    // A bad token is not rejected here: this route never reads the header, so
    // it cannot turn a public page into a 401 by accident.
    assert.equal(withoutToken.status, 200);
    assert.equal(withBadToken.status, 200);
    assert.deepEqual(withBadToken.body, withoutToken.body);
  });

  it("answers 404 NOT_FOUND for a draft and hides its details", async () => {
    const draft = await createEvent(api, api.tokens.organizer, {
      title: "Secret Draft",
    });
    await addTier(api, api.tokens.organizer, draft.id);

    const response = await apiGet(api, `/api/events/${draft.id}`);

    assertError(response, 404, "NOT_FOUND");
    // The body must not leak the title, tiers or any other draft field.
    assert.equal(JSON.stringify(response.body).includes("Secret Draft"), false);
    assert.equal(response.body.event, undefined);
  });

  it("answers the same 404 shape for a nonexistent event", async () => {
    const draft = await createEvent(api, api.tokens.organizer, {
      title: "Another Draft",
    });

    const draftResponse = await apiGet(api, `/api/events/${draft.id}`);
    const missingResponse = await apiGet(api, "/api/events/no-such-event");

    assertError(missingResponse, 404, "NOT_FOUND");
    // Identical answers, so a caller cannot tell a draft from an unknown id.
    assert.deepEqual(missingResponse.body, draftResponse.body);
  });
});

describe("GET /api/events/mine", () => {
  it("returns only the signed-in organizer's events", async () => {
    const first = await createEvent(api, api.tokens.organizer, {
      title: "Organizer One First",
    });
    const second = await createEvent(api, api.tokens.organizer, {
      title: "Organizer One Second",
    });
    await createEvent(api, api.tokens.organizer2, {
      title: "Organizer Two Event",
    });

    const response = await apiGet(api, "/api/events/mine", {
      headers: authHeaders(api.tokens.organizer),
    });

    assert.equal(response.status, 200);
    assertEnvelope(response.body, "events");

    const ids = response.body.events.map((event) => event.id).sort();
    assert.deepEqual(ids, [first.id, second.id].sort());

    // Ownership comes from the token, so every row belongs to this organizer.
    for (const event of response.body.events) {
      assert.equal(event.organizerId, api.users.organizer.id);
    }
  });

  it("includes both published events and unpublished drafts", async () => {
    const publishedId = await seedPublishedEvent(api, api.tokens.organizer, {
      event: { ...EVENT, title: "Published Event" },
    });
    const draft = await createEvent(api, api.tokens.organizer, {
      title: "Unpublished Draft",
    });
    await addTier(api, api.tokens.organizer, draft.id);

    const response = await apiGet(api, "/api/events/mine", {
      headers: authHeaders(api.tokens.organizer),
    });
    assert.equal(response.status, 200);

    const byId = new Map(response.body.events.map((event) => [event.id, event]));
    assert.equal(byId.size, 2, "the dashboard should list both events");
    assert.equal(byId.get(publishedId).published, true);
    assert.equal(byId.get(draft.id).published, false);
    assert.equal(byId.get(draft.id).tiers.length, 1);
  });

  it("does not show one organizer's events to another organizer", async () => {
    const organizerOneEvent = await createEvent(api, api.tokens.organizer, {
      title: "Organizer One Private",
    });
    const organizerTwoEvent = await createEvent(api, api.tokens.organizer2, {
      title: "Organizer Two Private",
    });

    const response = await apiGet(api, "/api/events/mine", {
      headers: authHeaders(api.tokens.organizer2),
    });

    assert.equal(response.status, 200);
    const ids = response.body.events.map((event) => event.id);
    assert.deepEqual(ids, [organizerTwoEvent.id]);
    assert.equal(ids.includes(organizerOneEvent.id), false);
  });

  it("rejects a request with no token", async () => {
    const response = await apiGet(api, "/api/events/mine");
    assertError(response, 401, "UNAUTHENTICATED");
  });

  it("forbids an attendee", async () => {
    const response = await apiGet(api, "/api/events/mine", {
      headers: authHeaders(api.tokens.attendee1),
    });
    assertError(response, 403, "FORBIDDEN");
  });

  it("forbids staff, who get no organizer access implicitly", async () => {
    const response = await apiGet(api, "/api/events/mine", {
      headers: authHeaders(api.tokens.staff),
    });
    assertError(response, 403, "FORBIDDEN");
  });
});

// S02 — POST /api/events
// ---------------------------------------------------------------------------

describe("POST /api/events", () => {
  it("creates a draft event and answers 201 with an { event } envelope", async () => {
    const response = await apiPost(api, "/api/events", {
      body: EVENT,
      headers: authHeaders(api.tokens.organizer),
    });

    assert.equal(response.status, 201);
    assertEnvelope(response.body, "event");

    const event = response.body.event;
    assert.deepEqual(Object.keys(event).sort(), [
      "city",
      "date",
      "id",
      "imageAlt",
      "imagePath",
      "organizerId",
      "published",
      "tiers",
      "title",
      "venue",
    ]);
    assert.equal(event.imagePath, null);
    assert.equal(event.imageAlt, null);
    assert.equal(event.organizerId, api.users.organizer.id);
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
      headers: authHeaders(api.tokens.organizer),
    });

    assertError(response, 400, "VALIDATION");

    const list = await apiGet(api, "/api/events");
    assert.equal(list.status, 200);
    assert.deepEqual(list.body, { events: [] });
  });

  it("rejects a blank venue with 400 VALIDATION", async () => {
    const response = await apiPost(api, "/api/events", {
      body: { ...EVENT, venue: "" },
      headers: authHeaders(api.tokens.organizer),
    });

    assertError(response, 400, "VALIDATION");
  });

  it("rejects a malformed JSON body with 400 BAD_REQUEST", async () => {
    const response = await apiPost(api, "/api/events", {
      body: "this is not json",
      headers: authHeaders(api.tokens.organizer),
    });

    assertError(response, 400, "BAD_REQUEST");
  });
});

// ---------------------------------------------------------------------------
// S03 — POST /api/events/:id/tiers
// ---------------------------------------------------------------------------

describe("POST /api/events/:id/tiers", () => {
  it("adds a tier and answers 201 with a { tier } envelope", async () => {
    const event = await createEvent(api, api.tokens.organizer);

    const response = await apiPost(api, `/api/events/${event.id}/tiers`, {
      body: TIER,
      headers: authHeaders(api.tokens.organizer),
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
    const event = await createEvent(api, api.tokens.organizer);
    await addTier(api, api.tokens.organizer, event.id);

    const response = await apiPost(api, `/api/events/${event.id}/tiers`, {
      body: TIER,
      headers: authHeaders(api.tokens.organizer),
    });

    assertError(response, 400, "VALIDATION");
  });

  it("rejects a fractional price with 400 VALIDATION", async () => {
    const event = await createEvent(api, api.tokens.organizer);

    const response = await apiPost(api, `/api/events/${event.id}/tiers`, {
      body: { name: "VIP", priceCents: 10.5, capacity: 5 },
      headers: authHeaders(api.tokens.organizer),
    });

    assertError(response, 400, "VALIDATION");
  });

  it("returns 404 NOT_FOUND for an unknown event", async () => {
    const response = await apiPost(api, "/api/events/does-not-exist/tiers", {
      body: TIER,
      headers: authHeaders(api.tokens.organizer),
    });

    assertError(response, 404, "NOT_FOUND");
  });
});

// ---------------------------------------------------------------------------
// S04 — publish and unpublish
// ---------------------------------------------------------------------------

describe("POST /api/events/:id/publish and /unpublish", () => {
  it("publishes an event that has a tier", async () => {
    const event = await createEvent(api, api.tokens.organizer);
    await addTier(api, api.tokens.organizer, event.id);

    const response = await apiPost(api, `/api/events/${event.id}/publish`, {
      headers: authHeaders(api.tokens.organizer),
    });

    assert.equal(response.status, 200);
    assertEnvelope(response.body, "event");
    assert.equal(response.body.event.id, event.id);
    assert.equal(response.body.event.published, true);
    assert.equal(response.body.event.tiers.length, 1);
  });

  it("refuses to publish an event with no tiers (409 INVALID_STATE)", async () => {
    const event = await createEvent(api, api.tokens.organizer);

    const response = await apiPost(api, `/api/events/${event.id}/publish`, {
      headers: authHeaders(api.tokens.organizer),
    });
    assertError(response, 409, "INVALID_STATE");

    // The refused publish must leave the event out of the public list.
    const list = await apiGet(api, "/api/events");
    assert.deepEqual(list.body, { events: [] });
  });

  it("returns 404 NOT_FOUND when publishing an unknown event", async () => {
    const response = await apiPost(api, "/api/events/does-not-exist/publish", {
      headers: authHeaders(api.tokens.organizer),
    });

    assertError(response, 404, "NOT_FOUND");
  });

  it("unpublishes a published event and removes it from the public list", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);

    const response = await apiPost(api, `/api/events/${eventId}/unpublish`, {
      headers: authHeaders(api.tokens.organizer),
    });

    assert.equal(response.status, 200);
    assertEnvelope(response.body, "event");
    assert.equal(response.body.event.id, eventId);
    assert.equal(response.body.event.published, false);
    assert.equal(response.body.event.tiers.length, 1);

    const list = await apiGet(api, "/api/events");
    assert.deepEqual(list.body, { events: [] });
  });

  it("returns 404 NOT_FOUND when unpublishing an unknown event", async () => {
    const response = await apiPost(api, "/api/events/does-not-exist/unpublish", {
      headers: authHeaders(api.tokens.organizer),
    });

    assertError(response, 404, "NOT_FOUND");
  });
});

// ---------------------------------------------------------------------------
// S05 — GET /api/events
// ---------------------------------------------------------------------------

describe("GET /api/events", () => {
  it("returns only published events, as summaries", async () => {
    const publishedId = await seedPublishedEvent(api, api.tokens.organizer);
    await createEvent(api, api.tokens.organizer, {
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
      "imageAlt",
      "imagePath",
      "seatsLeft",
      "title",
      "venue",
    ]);
    assert.equal(summary.id, publishedId);
    assert.equal(summary.title, "Lagos Jazz Night");
    assert.equal(summary.cheapestPriceCents, 500000);
    assert.equal(summary.seatsLeft, 50);
    // No image was uploaded for this event, so both image fields are null.
    assert.equal(summary.imagePath, null);
    assert.equal(summary.imageAlt, null);
  });

  it("filters by city, ignoring case", async () => {
    await seedPublishedEvent(api, api.tokens.organizer);
    await seedPublishedEvent(api, api.tokens.organizer, {
      event: { ...EVENT, title: "Abuja Expo", city: "Abuja", venue: "Abuja Hall" },
    });

    const response = await apiGet(api, "/api/events?city=lagos");

    assert.equal(response.status, 200);
    assert.equal(response.body.events.length, 1);
    assert.equal(response.body.events[0].city, "Lagos");
  });

  it("searches title and venue text with q", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);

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
    const cheapId = await seedPublishedEvent(api, api.tokens.organizer, {
      tier: { name: "Regular", priceCents: 100000, capacity: 2 },
    });
    const expensiveId = await seedPublishedEvent(api, api.tokens.organizer, {
      event: { ...EVENT, title: "Grand Gala", venue: "Grand Hall" },
    });

    const affordable = await apiGet(api, "/api/events?maxPriceCents=100000");
    assert.equal(affordable.body.events.length, 1);
    assert.equal(affordable.body.events[0].id, cheapId);

    // Sell the cheap tier out, then ask for events that still have seats.
    await book(api, api.tokens.attendee1, cheapId, { quantity: 2 });

    const available = await apiGet(api, "/api/events?onlyAvailable=true");
    assert.equal(available.status, 200);
    assert.equal(available.body.events.length, 1);
    assert.equal(available.body.events[0].id, expensiveId);
  });

  it("sorts by price with the cheapest first", async () => {
    await seedPublishedEvent(api, api.tokens.organizer, {
      event: { ...EVENT, title: "Expensive" },
    });
    await seedPublishedEvent(api, api.tokens.organizer, {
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
    await seedPublishedEvent(api, api.tokens.organizer, {
      event: { ...EVENT, title: "Later", date: "2026-12-20" },
    });
    await seedPublishedEvent(api, api.tokens.organizer, {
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
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);

    const response = await apiPost(api, "/api/bookings", {
      body: { eventId, tierName: "Regular", quantity: 2 },
      headers: authHeaders(api.tokens.attendee1),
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
    assert.equal(booking.userId, api.users.attendee1.id);
    assert.equal(booking.reference.length, 8);

    // The seats are held while the booking is pending.
    assert.equal(await seatsLeft(api, eventId), 48);
  });

  it("requires an Authorization: Bearer token (401 UNAUTHENTICATED)", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);

    const response = await apiPost(api, "/api/bookings", {
      body: { eventId, tierName: "Regular", quantity: 1 },
    });

    assertError(response, 401, "UNAUTHENTICATED");

    // No seats were taken by the rejected request.
    assert.equal(await seatsLeft(api, eventId), 50);
  });

  it("rejects a malformed Authorization header (401 UNAUTHENTICATED)", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);

    const response = await apiPost(api, "/api/bookings", {
      body: { eventId, tierName: "Regular", quantity: 1 },
      headers: {
        authorization: `Bearer ${api.tokens.attendee1}, ${api.tokens.attendee1}`,
      },
    });

    assertError(response, 401, "UNAUTHENTICATED");
    assert.equal(await seatsLeft(api, eventId), 50);
  });

  it("rejects a quantity that is not a whole number from 1 to 10 (400 VALIDATION)", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);

    for (const quantity of [0, 11, 1.5]) {
      const response = await apiPost(api, "/api/bookings", {
        body: { eventId, tierName: "Regular", quantity },
        headers: authHeaders(api.tokens.attendee1),
      });

      assertError(response, 400, "VALIDATION");
    }

    assert.equal(await seatsLeft(api, eventId), 50);
  });

  it("returns 404 NOT_FOUND for an unknown tier", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);

    const response = await apiPost(api, "/api/bookings", {
      body: { eventId, tierName: "Gold", quantity: 1 },
      headers: authHeaders(api.tokens.attendee1),
    });

    assertError(response, 404, "NOT_FOUND");
  });

  it("returns 404 NOT_FOUND for an unknown event", async () => {
    const response = await apiPost(api, "/api/bookings", {
      body: { eventId: "does-not-exist", tierName: "Regular", quantity: 1 },
      headers: authHeaders(api.tokens.attendee1),
    });

    assertError(response, 404, "NOT_FOUND");
  });

  it("refuses to oversell (409 SOLD_OUT) and leaves seats unchanged", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer, {
      tier: { name: "Regular", priceCents: 500000, capacity: 2 },
    });
    await book(api, api.tokens.attendee1, eventId, { quantity: 2 });

    const response = await apiPost(api, "/api/bookings", {
      body: { eventId, tierName: "Regular", quantity: 1 },
      headers: authHeaders(api.tokens.attendee2),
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
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);
    const booking = await book(api, api.tokens.attendee1, eventId, {
      quantity: 2,
    });

    const response = await apiPost(
      api,
      `/api/bookings/${booking.reference}/pay`,
      {
        body: { cardToken: "tok_success" },
        headers: authHeaders(api.tokens.attendee1),
      },
    );

    assert.equal(response.status, 200);
    assertEnvelope(response.body, "booking");
    assert.equal(response.body.booking.reference, booking.reference);
    assert.equal(response.body.booking.status, "paid");
    assert.equal(response.body.booking.amountCents, 1000000);
  });

  it("declines tok_declined, leaves the booking pending and allows a retry", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);
    const booking = await book(api, api.tokens.attendee1, eventId);

    const declined = await apiPost(
      api,
      `/api/bookings/${booking.reference}/pay`,
      {
        body: { cardToken: "tok_declined" },
        headers: authHeaders(api.tokens.attendee1),
      },
    );
    assertError(declined, 402, "PAYMENT_DECLINED");

    // Build 4 has no GET-by-booking route, so the retry itself proves the
    // booking stayed pending: paying a paid or cancelled booking answers 409.
    const retry = await apiPost(
      api,
      `/api/bookings/${booking.reference}/pay`,
      {
        body: { cardToken: "tok_success" },
        headers: authHeaders(api.tokens.attendee1),
      },
    );

    assert.equal(retry.status, 200);
    assert.equal(retry.body.booking.reference, booking.reference);
    assert.equal(retry.body.booking.status, "paid");
  });

  it("rejects an unknown token with 400 VALIDATION and leaves the booking payable", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);
    const booking = await book(api, api.tokens.attendee1, eventId);

    const rejected = await apiPost(
      api,
      `/api/bookings/${booking.reference}/pay`,
      {
        body: { cardToken: "tok_whatever" },
        headers: authHeaders(api.tokens.attendee1),
      },
    );
    assertError(rejected, 400, "VALIDATION");

    const retry = await apiPost(
      api,
      `/api/bookings/${booking.reference}/pay`,
      {
        body: { cardToken: "tok_success" },
        headers: authHeaders(api.tokens.attendee1),
      },
    );

    assert.equal(retry.status, 200);
    assert.equal(retry.body.booking.status, "paid");
  });

  it("forbids another attendee from paying (403 FORBIDDEN)", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);
    const booking = await book(api, api.tokens.attendee1, eventId);

    const response = await apiPost(
      api,
      `/api/bookings/${booking.reference}/pay`,
      {
        body: { cardToken: "tok_success" },
        headers: authHeaders(api.tokens.attendee2),
      },
    );
    assertError(response, 403, "FORBIDDEN");

    // The refused payment changed nothing: the owner can still pay.
    const ownerPayment = await apiPost(
      api,
      `/api/bookings/${booking.reference}/pay`,
      {
        body: { cardToken: "tok_success" },
        headers: authHeaders(api.tokens.attendee1),
      },
    );
    assert.equal(ownerPayment.status, 200);
  });

  it("returns 404 NOT_FOUND for an unknown reference", async () => {
    const response = await apiPost(api, "/api/bookings/ZZZZZZZZ/pay", {
      body: { cardToken: "tok_success" },
      headers: authHeaders(api.tokens.attendee1),
    });

    assertError(response, 404, "NOT_FOUND");
  });

  it("refuses to pay an already paid booking (409 INVALID_TRANSITION)", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);
    const booking = await book(api, api.tokens.attendee1, eventId);
    await payBooking(api, api.tokens.attendee1, booking.reference);

    const response = await apiPost(
      api,
      `/api/bookings/${booking.reference}/pay`,
      {
        body: { cardToken: "tok_success" },
        headers: authHeaders(api.tokens.attendee1),
      },
    );

    assertError(response, 409, "INVALID_TRANSITION");
  });

  it("refuses to pay a cancelled booking (409 INVALID_TRANSITION)", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);
    const booking = await book(api, api.tokens.attendee1, eventId);
    await cancelBooking(api, api.tokens.attendee1, booking.reference);

    const response = await apiPost(
      api,
      `/api/bookings/${booking.reference}/pay`,
      {
        body: { cardToken: "tok_success" },
        headers: authHeaders(api.tokens.attendee1),
      },
    );

    assertError(response, 409, "INVALID_TRANSITION");
  });
});

// ---------------------------------------------------------------------------
// S08 — POST /api/bookings/:reference/cancel
// ---------------------------------------------------------------------------

describe("POST /api/bookings/:reference/cancel", () => {
  it("cancels a pending booking and returns its seats", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);
    const booking = await book(api, api.tokens.attendee1, eventId, {
      quantity: 2,
    });
    assert.equal(await seatsLeft(api, eventId), 48);

    const response = await apiPost(
      api,
      `/api/bookings/${booking.reference}/cancel`,
      { headers: authHeaders(api.tokens.attendee1) },
    );

    assert.equal(response.status, 200);
    assertEnvelope(response.body, "booking");
    assert.equal(response.body.booking.reference, booking.reference);
    assert.equal(response.body.booking.status, "cancelled");
    assert.equal(response.body.booking.quantity, 2);

    assert.equal(await seatsLeft(api, eventId), 50);
  });

  it("refuses to cancel a paid booking (409 INVALID_STATE)", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);
    const booking = await book(api, api.tokens.attendee1, eventId);
    await payBooking(api, api.tokens.attendee1, booking.reference);

    const response = await apiPost(
      api,
      `/api/bookings/${booking.reference}/cancel`,
      { headers: authHeaders(api.tokens.attendee1) },
    );

    assertError(response, 409, "INVALID_STATE");
  });

  it("forbids another attendee from cancelling (403 FORBIDDEN)", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);
    const booking = await book(api, api.tokens.attendee1, eventId);
    assert.equal(await seatsLeft(api, eventId), 48);

    const response = await apiPost(
      api,
      `/api/bookings/${booking.reference}/cancel`,
      { headers: authHeaders(api.tokens.attendee2) },
    );
    assertError(response, 403, "FORBIDDEN");

    // The refused cancellation released nothing; the owner still gets them back.
    assert.equal(await seatsLeft(api, eventId), 48);
    await cancelBooking(api, api.tokens.attendee1, booking.reference);
    assert.equal(await seatsLeft(api, eventId), 50);
  });

  it("requires an Authorization: Bearer token (401 UNAUTHENTICATED)", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);
    const booking = await book(api, api.tokens.attendee1, eventId);

    const response = await apiPost(
      api,
      `/api/bookings/${booking.reference}/cancel`,
    );

    assertError(response, 401, "UNAUTHENTICATED");
    assert.equal(await seatsLeft(api, eventId), 48);
  });

  it("returns 404 NOT_FOUND for an unknown reference", async () => {
    const response = await apiPost(api, "/api/bookings/ZZZZZZZZ/cancel", {
      headers: authHeaders(api.tokens.attendee1),
    });

    assertError(response, 404, "NOT_FOUND");
  });
});

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// S13 — GET /api/bookings
// ---------------------------------------------------------------------------
//
// The list is scoped by the verified token, never by anything the request can
// choose. These tests use two real attendee accounts and real bookings, so the
// ten-key write shape and the eleven-key read shape are both exercised through
// the router, the service and the repository.

describe("GET /api/bookings", () => {
  it("returns only the signed-in user's bookings", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);
    const mine = await book(api, api.tokens.attendee1, eventId, {
      quantity: 1,
    });
    await book(api, api.tokens.attendee2, eventId, { quantity: 2 });

    const response = await apiGet(api, "/api/bookings", {
      headers: authHeaders(api.tokens.attendee1),
    });

    assert.equal(response.status, 200);
    assertEnvelope(response.body, "bookings");
    assert.deepEqual(
      response.body.bookings.map((booking) => booking.reference),
      [mine.reference],
    );
  });

  it("returns the second user's own bookings only", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);
    await book(api, api.tokens.attendee1, eventId, { quantity: 1 });
    const theirs = await book(api, api.tokens.attendee2, eventId, {
      quantity: 2,
    });

    const response = await apiGet(api, "/api/bookings", {
      headers: authHeaders(api.tokens.attendee2),
    });

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.bookings.map((booking) => booking.reference),
      [theirs.reference],
    );
  });

  it("includes the event title on each booking", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer, {
      event: { ...EVENT, title: "Abuja Jazz Night" },
    });
    await book(api, api.tokens.attendee1, eventId, { quantity: 1 });

    const response = await apiGet(api, "/api/bookings", {
      headers: authHeaders(api.tokens.attendee1),
    });

    assert.equal(response.status, 200);
    const [booking] = response.body.bookings;
    assert.equal(booking.eventTitle, "Abuja Jazz Night");

    // The read response is the booking plus exactly one field.
    assert.deepEqual(Object.keys(booking).sort(), [
      "amountCents",
      "created",
      "eventId",
      "eventTitle",
      "id",
      "quantity",
      "reference",
      "status",
      "tierId",
      "tierName",
      "userId",
    ]);
  });

  it("preserves booking creation order", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);
    const first = await book(api, api.tokens.attendee1, eventId, {
      quantity: 1,
    });
    const second = await book(api, api.tokens.attendee1, eventId, {
      quantity: 2,
    });

    const response = await apiGet(api, "/api/bookings", {
      headers: authHeaders(api.tokens.attendee1),
    });

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.bookings.map((booking) => booking.reference),
      [first.reference, second.reference],
    );
  });

  it("returns an empty array for a user with no bookings", async () => {
    const response = await apiGet(api, "/api/bookings", {
      headers: authHeaders(api.tokens.attendee2),
    });

    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { bookings: [] });
  });

  it("requires an Authorization: Bearer token (401 UNAUTHENTICATED)", async () => {
    const response = await apiGet(api, "/api/bookings");
    assertError(response, 401, "UNAUTHENTICATED");
  });

  it("ignores another user's id in the query string", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);
    const theirs = await book(api, api.tokens.attendee2, eventId, {
      quantity: 1,
    });

    // attendee 1 asks for attendee 2's bookings by name. The route reads no
    // user id from the request, so this must stay attendee 1's (empty) list.
    const response = await apiGet(
      api,
      `/api/bookings?userId=${encodeURIComponent(api.users.attendee2.id)}`,
      { headers: authHeaders(api.tokens.attendee1) },
    );

    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { bookings: [] });
    assert.equal(JSON.stringify(response.body).includes(theirs.reference), false);
  });
});

// ---------------------------------------------------------------------------
// S13 — GET /api/bookings/:reference
// ---------------------------------------------------------------------------
//
// Existence first, ownership second: an unknown reference is NOT_FOUND, a
// reference that belongs to somebody else is FORBIDDEN. The refusal must not
// carry any part of the booking or its event.

describe("GET /api/bookings/:reference", () => {
  it("returns the booking and its event title to its owner", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer, {
      event: { ...EVENT, title: "Enugu Comedy Night" },
    });
    const booking = await book(api, api.tokens.attendee1, eventId, {
      quantity: 2,
    });

    const response = await apiGet(api, `/api/bookings/${booking.reference}`, {
      headers: authHeaders(api.tokens.attendee1),
    });

    assert.equal(response.status, 200);
    assertEnvelope(response.body, "booking");

    const read = response.body.booking;
    assert.equal(read.reference, booking.reference);
    assert.equal(read.userId, api.users.attendee1.id);
    assert.equal(read.quantity, 2);
    assert.equal(read.status, "pending");
    assert.equal(read.eventTitle, "Enugu Comedy Night");
  });

  it("returns 404 NOT_FOUND for a nonexistent reference", async () => {
    const response = await apiGet(api, "/api/bookings/NOSUCHREF", {
      headers: authHeaders(api.tokens.attendee1),
    });

    assertError(response, 404, "NOT_FOUND");
  });

  it("forbids another attendee and exposes no booking details", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer, {
      event: { ...EVENT, title: "Secret Jazz Night" },
    });
    const booking = await book(api, api.tokens.attendee1, eventId, {
      quantity: 1,
    });

    const response = await apiGet(api, `/api/bookings/${booking.reference}`, {
      headers: authHeaders(api.tokens.attendee2),
    });

    assertError(response, 403, "FORBIDDEN");

    // The refusal is the standard error envelope and nothing else: no booking,
    // no event title, no reference echoed back.
    const text = JSON.stringify(response.body);
    assert.equal(response.body.booking, undefined);
    assert.equal(text.includes("Secret Jazz Night"), false);
    assert.equal(text.includes(booking.reference), false);

    // The owner can still read it, so the refusal changed nothing.
    const owner = await apiGet(api, `/api/bookings/${booking.reference}`, {
      headers: authHeaders(api.tokens.attendee1),
    });
    assert.equal(owner.status, 200);
    assert.equal(owner.body.booking.eventTitle, "Secret Jazz Night");
  });

  it("requires an Authorization: Bearer token (401 UNAUTHENTICATED)", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);
    const booking = await book(api, api.tokens.attendee1, eventId);

    const response = await apiGet(api, `/api/bookings/${booking.reference}`);
    assertError(response, 401, "UNAUTHENTICATED");
  });
});

// ---------------------------------------------------------------------------
// Booking response shapes — writes stay at ten keys, reads add eventTitle
// ---------------------------------------------------------------------------

describe("booking response shapes", () => {
  it("keeps eventTitle out of the create, pay and cancel responses", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);

    const created = await book(api, api.tokens.attendee1, eventId, {
      quantity: 1,
    });
    assert.equal(Object.hasOwn(created, "eventTitle"), false);

    const paid = await payBooking(api, api.tokens.attendee1, created.reference);
    assert.equal(Object.hasOwn(paid, "eventTitle"), false);

    const second = await book(api, api.tokens.attendee1, eventId, {
      quantity: 1,
    });
    const cancelled = await cancelBooking(
      api,
      api.tokens.attendee1,
      second.reference,
    );
    assert.equal(Object.hasOwn(cancelled, "eventTitle"), false);

    // The same booking, read back through the new route, does have the title.
    const list = await apiGet(api, "/api/bookings", {
      headers: authHeaders(api.tokens.attendee1),
    });
    assert.ok(list.body.bookings.every((booking) =>
      Object.hasOwn(booking, "eventTitle"),
    ));
  });
});

// Data safety — a failed operation never changes saved data
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Build 7 — POST /api/events/:id/image
// ---------------------------------------------------------------------------
//
// The image endpoint takes JSON: { mimeType, imageBase64, imageAlt? }. It
// checks the caller, decides ownership, sniffs the bytes, writes one file and
// then stores the reference. Each test below belongs to one of those steps.
//
// Every uploaded file lands in EVENT_UPLOADS_DIR, which is inside a temporary
// folder (see the top of this file). A test that must prove "no file was
// created" compares the folder before and after the request, so files left by
// earlier tests in the same temporary folder cannot confuse the result.
// ---------------------------------------------------------------------------

// The route identifies an image by its first bytes only: a signature plus
// padding is enough. These are not real pictures; the tests check storage, not
// decoding, and the route itself never decodes image data.
const JPEG_BYTES = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(32, 0x11),
]);
const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(32, 0x22),
]);
const WEBP_BYTES = Buffer.concat([
  Buffer.from("RIFF", "latin1"),
  Buffer.alloc(4, 0),
  Buffer.from("WEBP", "latin1"),
  Buffer.alloc(32, 0x33),
]);
const GIF_BYTES = Buffer.from("GIF89a-not-an-accepted-type", "latin1");
const BMP_BYTES = Buffer.from("BM-not-an-accepted-type", "latin1");
const SVG_BYTES = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
  "utf8",
);

// The same limit the route enforces after decoding.
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

/**
 * Build one upload body. An omitted imageAlt is left out entirely, so the
 * server has to build its own fallback text.
 *
 * @param {Buffer} bytes
 * @param {string} mimeType
 * @param {string} [imageAlt]
 * @returns {{ mimeType: string, imageBase64: string, imageAlt?: string }}
 */
function imageBody(bytes, mimeType, imageAlt) {
  const body = { mimeType, imageBase64: bytes.toString("base64") };
  if (imageAlt !== undefined) {
    body.imageAlt = imageAlt;
  }
  return body;
}

/**
 * The file names currently in the temporary uploads folder.
 *
 * @returns {string[]}
 */
function listUploads() {
  return readdirSync(EVENT_UPLOADS_DIR);
}

/**
 * Remember the folder now, so a later call can report what was added.
 *
 * @returns {Set<string>}
 */
function uploadSnapshot() {
  return new Set(listUploads());
}

/**
 * The file names added since a snapshot was taken.
 *
 * @param {Set<string>} snapshot
 * @returns {string[]}
 */
function filesAddedSince(snapshot) {
  return listUploads().filter((name) => !snapshot.has(name));
}

/**
 * Turn a stored "/uploads/events/<name>" path into the real file path, and
 * prove the stored value has the expected shape on the way.
 *
 * @param {{ imagePath: string }} event
 * @returns {string}
 */
function uploadedFilePath(event) {
  const prefix = "/uploads/events/";
  assert.equal(typeof event.imagePath, "string");
  assert.ok(event.imagePath.startsWith(prefix), "imagePath should be a server path");
  return path.join(EVENT_UPLOADS_DIR, event.imagePath.slice(prefix.length));
}

/**
 * Send one image upload. A null token sends no Authorization header at all.
 *
 * @param {{ baseUrl: string }} targetApi
 * @param {string | null} token
 * @param {string} eventId
 * @param {{ mimeType: string, imageBase64: string, imageAlt?: string }} body
 * @returns {Promise<{ status: number, body: any }>}
 */
function uploadImage(targetApi, token, eventId, body) {
  return apiPost(targetApi, `/api/events/${eventId}/image`, {
    body,
    headers: token === null ? {} : authHeaders(token),
  });
}

describe("POST /api/events/:id/image", () => {
  describe("successful uploads", () => {
    it("stores a JPEG as a .jpg file and builds the default alt text", async () => {
      const event = await createEvent(api, api.tokens.organizer, {
        title: "Cover JPEG",
      });
      const before = uploadSnapshot();

      const response = await uploadImage(
        api,
        api.tokens.organizer,
        event.id,
        imageBody(JPEG_BYTES, "image/jpeg"),
      );

      assert.equal(response.status, 200);
      assertEnvelope(response.body, "event");

      const uploaded = response.body.event;
      assert.ok(uploaded.imagePath.endsWith(".jpg"), "a JPEG must become .jpg");
      assert.equal(uploaded.imageAlt, "Cover image for Cover JPEG");

      // Exactly one new file, and it holds the bytes that were sent.
      assert.deepEqual(filesAddedSince(before).length, 1);
      const filePath = uploadedFilePath(uploaded);
      assert.equal(existsSync(filePath), true);
      assert.deepEqual(readFileSync(filePath), JPEG_BYTES);

      // The save is real: the repository reports the same two values.
      const stored = await api.repository.getEvent(event.id);
      assert.equal(stored.imagePath, uploaded.imagePath);
      assert.equal(stored.imageAlt, "Cover image for Cover JPEG");
    });

    it("stores a PNG and a WebP with the extension of the real bytes", async () => {
      const pngEvent = await createEvent(api, api.tokens.organizer, {
        title: "Cover PNG",
      });
      const webpEvent = await createEvent(api, api.tokens.organizer, {
        title: "Cover WebP",
      });

      const png = await uploadImage(
        api,
        api.tokens.organizer,
        pngEvent.id,
        imageBody(PNG_BYTES, "image/png"),
      );
      assert.equal(png.status, 200);
      assert.ok(png.body.event.imagePath.endsWith(".png"));
      assert.deepEqual(
        readFileSync(uploadedFilePath(png.body.event)),
        PNG_BYTES,
      );

      const webp = await uploadImage(
        api,
        api.tokens.organizer,
        webpEvent.id,
        imageBody(WEBP_BYTES, "image/webp"),
      );
      assert.equal(webp.status, 200);
      assert.ok(webp.body.event.imagePath.endsWith(".webp"));
      assert.deepEqual(
        readFileSync(uploadedFilePath(webp.body.event)),
        WEBP_BYTES,
      );

      // The two events do not share a file.
      assert.notEqual(
        png.body.event.imagePath,
        webp.body.event.imagePath,
      );
    });

    it("keeps a supplied alt text, trimmed", async () => {
      const event = await createEvent(api, api.tokens.organizer, {
        title: "Cover Alt",
      });

      const response = await uploadImage(
        api,
        api.tokens.organizer,
        event.id,
        imageBody(PNG_BYTES, "image/png", "  A jazz trio on stage  "),
      );

      assert.equal(response.status, 200);
      assert.equal(response.body.event.imageAlt, "A jazz trio on stage");

      const stored = await api.repository.getEvent(event.id);
      assert.equal(stored.imageAlt, "A jazz trio on stage");
    });

    it("uses the event title when imageAlt is omitted, empty or only spaces", async () => {
      const event = await createEvent(api, api.tokens.organizer, {
        title: "Cover Defaults",
      });
      const expected = "Cover image for Cover Defaults";

      for (const alt of [undefined, "", "   "]) {
        const response = await uploadImage(
          api,
          api.tokens.organizer,
          event.id,
          imageBody(PNG_BYTES, "image/png", alt),
        );

        assert.equal(response.status, 200);
        assert.equal(response.body.event.imageAlt, expected);
      }

      const stored = await api.repository.getEvent(event.id);
      assert.equal(stored.imageAlt, expected);
    });

    it("replaces an image and removes the previous generated file", async () => {
      const event = await createEvent(api, api.tokens.organizer, {
        title: "Cover Replace",
      });

      const first = await uploadImage(
        api,
        api.tokens.organizer,
        event.id,
        imageBody(JPEG_BYTES, "image/jpeg"),
      );
      assert.equal(first.status, 200);
      const firstPath = uploadedFilePath(first.body.event);
      assert.equal(existsSync(firstPath), true);

      const second = await uploadImage(
        api,
        api.tokens.organizer,
        event.id,
        imageBody(WEBP_BYTES, "image/webp"),
      );
      assert.equal(second.status, 200);
      const secondPath = uploadedFilePath(second.body.event);

      // A new name, the old file gone, the new file present.
      assert.notEqual(second.body.event.imagePath, first.body.event.imagePath);
      assert.equal(existsSync(firstPath), false, "the old image should be gone");
      assert.equal(existsSync(secondPath), true);

      const stored = await api.repository.getEvent(event.id);
      assert.equal(stored.imagePath, second.body.event.imagePath);
    });
  });

  describe("authentication and ownership", () => {
    it("rejects a request with no token (401) and creates no file", async () => {
      const event = await createEvent(api, api.tokens.organizer);
      const before = uploadSnapshot();

      const response = await uploadImage(
        api,
        null,
        event.id,
        imageBody(JPEG_BYTES, "image/jpeg"),
      );

      assertError(response, 401, "UNAUTHENTICATED");
      assert.deepEqual(filesAddedSince(before), []);

      const stored = await api.repository.getEvent(event.id);
      assert.equal(stored.imagePath, null);
    });

    it("rejects an invalid token and a non-Bearer header (401)", async () => {
      const event = await createEvent(api, api.tokens.organizer);
      const before = uploadSnapshot();
      const body = imageBody(JPEG_BYTES, "image/jpeg");

      const tampered = await uploadImage(
        api,
        tamperToken(api.tokens.organizer),
        event.id,
        body,
      );
      assertError(tampered, 401, "UNAUTHENTICATED");

      const basic = await apiPost(api, `/api/events/${event.id}/image`, {
        body,
        headers: { authorization: "Basic not-a-bearer-token" },
      });
      assertError(basic, 401, "UNAUTHENTICATED");

      assert.deepEqual(filesAddedSince(before), []);
    });

    it("forbids an attendee and staff (403) and creates no file", async () => {
      const event = await createEvent(api, api.tokens.organizer);
      const before = uploadSnapshot();

      for (const token of [api.tokens.attendee1, api.tokens.staff]) {
        const response = await uploadImage(
          api,
          token,
          event.id,
          imageBody(JPEG_BYTES, "image/jpeg"),
        );
        assertError(response, 403, "FORBIDDEN");
      }

      assert.deepEqual(filesAddedSince(before), []);
      const stored = await api.repository.getEvent(event.id);
      assert.equal(stored.imagePath, null);
    });

    it("forbids another organizer (403) and leaves the event without an image", async () => {
      const event = await createEvent(api, api.tokens.organizer);
      const before = uploadSnapshot();

      const response = await uploadImage(
        api,
        api.tokens.organizer2,
        event.id,
        imageBody(JPEG_BYTES, "image/jpeg"),
      );

      assertError(response, 403, "FORBIDDEN");
      assert.deepEqual(filesAddedSince(before), []);

      const stored = await api.repository.getEvent(event.id);
      assert.equal(stored.imagePath, null);
      assert.equal(stored.imageAlt, null);
    });

    it("returns 404 for an unknown event and creates no file", async () => {
      const before = uploadSnapshot();

      const response = await uploadImage(
        api,
        api.tokens.organizer,
        "does-not-exist",
        imageBody(JPEG_BYTES, "image/jpeg"),
      );

      assertError(response, 404, "NOT_FOUND");
      assert.deepEqual(filesAddedSince(before), []);
    });
  });

  describe("image validation", () => {
    it("rejects GIF, SVG and BMP declared types with 400 and stores nothing", async () => {
      const event = await createEvent(api, api.tokens.organizer);
      const before = uploadSnapshot();

      const refused = [
        { bytes: GIF_BYTES, mimeType: "image/gif" },
        { bytes: SVG_BYTES, mimeType: "image/svg+xml" },
        { bytes: BMP_BYTES, mimeType: "image/bmp" },
      ];

      for (const { bytes, mimeType } of refused) {
        const response = await uploadImage(
          api,
          api.tokens.organizer,
          event.id,
          imageBody(bytes, mimeType),
        );
        assertError(response, 400, "VALIDATION");
      }

      assert.deepEqual(filesAddedSince(before), []);
      const stored = await api.repository.getEvent(event.id);
      assert.equal(stored.imagePath, null);
    });

    it("rejects bytes that do not match the declared type with 400", async () => {
      const event = await createEvent(api, api.tokens.organizer);
      const before = uploadSnapshot();

      // A PNG announced as a JPEG, and a GIF announced as a PNG.
      const pngAsJpeg = await uploadImage(
        api,
        api.tokens.organizer,
        event.id,
        imageBody(PNG_BYTES, "image/jpeg"),
      );
      assertError(pngAsJpeg, 400, "VALIDATION");

      const gifAsPng = await uploadImage(
        api,
        api.tokens.organizer,
        event.id,
        imageBody(GIF_BYTES, "image/png"),
      );
      assertError(gifAsPng, 400, "VALIDATION");

      assert.deepEqual(filesAddedSince(before), []);
    });

    it("rejects malformed, empty and data-URL base64 with 400", async () => {
      const event = await createEvent(api, api.tokens.organizer);
      const before = uploadSnapshot();

      const refused = [
        // Not base64 at all.
        { mimeType: "image/png", imageBase64: "this-is-not-base64!" },
        // Nothing to decode.
        { mimeType: "image/png", imageBase64: "" },
        // Valid letters, but not a whole number of 4-character groups.
        { mimeType: "image/png", imageBase64: "abc" },
        // A data URL prefix instead of raw base64.
        {
          mimeType: "image/png",
          imageBase64: `data:image/png;base64,${PNG_BYTES.toString("base64")}`,
        },
      ];

      for (const body of refused) {
        const response = await uploadImage(
          api,
          api.tokens.organizer,
          event.id,
          body,
        );
        assertError(response, 400, "VALIDATION");
      }

      assert.deepEqual(filesAddedSince(before), []);
      const stored = await api.repository.getEvent(event.id);
      assert.equal(stored.imagePath, null);
    });

    it("rejects an image larger than 2 MiB with 413 and stores nothing", async () => {
      const event = await createEvent(api, api.tokens.organizer);
      const before = uploadSnapshot();

      // A real PNG signature plus more than 2 MiB of extra bytes, so the check
      // that refuses it is the size limit, not the type check.
      const tooLarge = Buffer.concat([
        PNG_BYTES,
        Buffer.alloc(MAX_IMAGE_BYTES, 0x44),
      ]);
      assert.ok(tooLarge.length > MAX_IMAGE_BYTES);

      const response = await uploadImage(
        api,
        api.tokens.organizer,
        event.id,
        imageBody(tooLarge, "image/png"),
      );

      assertError(response, 413, "PAYLOAD_TOO_LARGE");
      assert.deepEqual(filesAddedSince(before), []);

      const stored = await api.repository.getEvent(event.id);
      assert.equal(stored.imagePath, null);
    });

    it("rejects alt text longer than 200 characters with 400", async () => {
      const event = await createEvent(api, api.tokens.organizer);
      const before = uploadSnapshot();

      const tooLong = await uploadImage(
        api,
        api.tokens.organizer,
        event.id,
        imageBody(PNG_BYTES, "image/png", "a".repeat(201)),
      );
      assertError(tooLong, 400, "VALIDATION");
      assert.deepEqual(filesAddedSince(before), []);

      // Exactly 200 is still accepted, so the limit is the 201st character.
      const longest = await uploadImage(
        api,
        api.tokens.organizer,
        event.id,
        imageBody(PNG_BYTES, "image/png", "b".repeat(200)),
      );
      assert.equal(longest.status, 200);
      assert.equal(longest.body.event.imageAlt, "b".repeat(200));
    });
  });

  describe("failure cleanup", () => {
    it("removes the new file when the database update fails", async () => {
      const event = await createEvent(api, api.tokens.organizer);
      const before = uploadSnapshot();

      // Simulate a database failure at the one write the route performs. The
      // repository object is the one the event service holds, so this reaches
      // the real code path without touching the route.
      const original = api.repository.updateEventImage;
      api.repository.updateEventImage = async () => {
        throw new Error("simulated database failure");
      };

      let response;
      try {
        response = await uploadImage(
          api,
          api.tokens.organizer,
          event.id,
          imageBody(JPEG_BYTES, "image/jpeg"),
        );
      } finally {
        api.repository.updateEventImage = original;
      }

      assertError(response, 500, "INTERNAL_ERROR");
      // The file was written, then removed: nothing is left pointing nowhere.
      assert.deepEqual(filesAddedSince(before), []);

      const stored = await api.repository.getEvent(event.id);
      assert.equal(stored.imagePath, null);
      assert.equal(stored.imageAlt, null);
    });

    it("keeps the previous image when a replacement fails", async () => {
      const event = await createEvent(api, api.tokens.organizer);

      const first = await uploadImage(
        api,
        api.tokens.organizer,
        event.id,
        imageBody(JPEG_BYTES, "image/jpeg"),
      );
      assert.equal(first.status, 200);

      const oldPath = uploadedFilePath(first.body.event);
      assert.equal(existsSync(oldPath), true);
      const before = uploadSnapshot();

      const original = api.repository.updateEventImage;
      api.repository.updateEventImage = async () => {
        throw new Error("simulated database failure");
      };

      let response;
      try {
        response = await uploadImage(
          api,
          api.tokens.organizer,
          event.id,
          imageBody(WEBP_BYTES, "image/webp"),
        );
      } finally {
        api.repository.updateEventImage = original;
      }

      assertError(response, 500, "INTERNAL_ERROR");

      // The old file survives, the failed new file is gone, and the stored
      // path still points at the old image.
      assert.equal(existsSync(oldPath), true, "the old image must survive");
      assert.deepEqual(filesAddedSince(before), []);

      const stored = await api.repository.getEvent(event.id);
      assert.equal(stored.imagePath, first.body.event.imagePath);
    });

    it("never overwrites an existing file when the name is taken", async () => {
      // The route always generates a new random name, so the exclusive-create
      // rule is proved on the helper it calls.
      const target = path.join(EVENT_UPLOADS_DIR, "exclusive-create-check.jpg");
      writeFileSync(target, "original content");

      await assert.rejects(
        () => writeNewImageFile(target, Buffer.from("replacement content")),
        (error) => error.code === "EEXIST",
      );

      assert.equal(readFileSync(target, "utf8"), "original content");

      // Only the file this test made is removed.
      rmSync(target, { force: true });
      assert.equal(existsSync(target), false);
    });
  });
});

describe("data safety", () => {
  it("leaves existing events untouched when a new event is rejected", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);

    const rejected = await apiPost(api, "/api/events", {
      body: { ...EVENT, title: "" },
      headers: authHeaders(api.tokens.organizer),
    });
    assertError(rejected, 400, "VALIDATION");

    const list = await apiGet(api, "/api/events");
    assert.equal(list.body.events.length, 1);
    assert.equal(list.body.events[0].id, eventId);
    assert.equal(list.body.events[0].seatsLeft, 50);
  });

  it("leaves seats untouched when a booking is rejected", async () => {
    const eventId = await seedPublishedEvent(api, api.tokens.organizer);

    const rejected = await apiPost(api, "/api/bookings", {
      body: { eventId, tierName: "Regular", quantity: 0 },
      headers: authHeaders(api.tokens.attendee1),
    });
    assertError(rejected, 400, "VALIDATION");

    assert.equal(await seatsLeft(api, eventId), 50);
  });
});
