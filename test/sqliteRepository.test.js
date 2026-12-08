// test/sqliteRepository.test.js
// Build 7 — SQLite repository tests.

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import { openDatabase } from "../src/db/connection.js";
import { createSqliteRepository } from "../src/repositories/sqlite.js";
import { DomainError, ErrorCode } from "../src/domain/errors.js";

const VALID_EVENT = Object.freeze({
  title: "Lagos Jazz Night",
  city: "Lagos",
  venue: "Eko Hotel",
  date: "2026-12-01",
});

const GENERAL = Object.freeze({
  name: "General",
  priceCents: 500000,
  capacity: 100,
});

let db;
let repository;

beforeEach(() => {
  db = openDatabase(":memory:");
  repository = createSqliteRepository(db);
});

afterEach(() => {
  db.close();
});

async function expectDomainError(promise, code) {
  const error = await promise.then(
    () => null,
    (caught) => caught,
  );

  assert.ok(error instanceof DomainError, "expected a DomainError to be thrown");
  assert.equal(error.code, code);
  return error;
}

describe("sqlite repository", () => {
  describe("users", () => {
    it("creates and retrieves a user with camelCase fields", async () => {
      const created = await repository.createUser({
        id: "user-1",
        email: "User@Example.com",
        passwordHash: "secret-hash",
        role: "organizer",
      });

      assert.equal(created.id, "user-1");
      assert.equal(created.name, null);
      assert.equal(created.email, "User@Example.com");
      assert.equal(created.passwordHash, "secret-hash");
      assert.equal(created.role, "organizer");
      assert.equal(typeof created.created, "string");

      assert.deepEqual(await repository.getUserById("user-1"), created);
      assert.deepEqual(
        await repository.getUserByEmail("user@example.com"),
        created,
      );
    });

    it("stores and returns a supplied name exactly", async () => {
      const created = await repository.createUser({
        id: "named-user",
        name: "  Alice  ",
        email: "alice@example.com",
        passwordHash: "alice-hash",
        role: "attendee",
      });

      assert.equal(created.name, "  Alice  ");
      assert.deepEqual(await repository.getUserById("named-user"), created);
    });

    it("defaults name to null when it is omitted", async () => {
      const created = await repository.createUser({
        id: "unnamed-user",
        email: "unnamed@example.com",
        passwordHash: "unnamed-hash",
        role: "attendee",
      });

      assert.equal(created.name, null);
    });

    it("accepts an explicit null name", async () => {
      const created = await repository.createUser({
        id: "null-name-user",
        name: null,
        email: "null-name@example.com",
        passwordHash: "null-name-hash",
        role: "attendee",
      });

      assert.equal(created.name, null);
    });

    it("rejects blank and whitespace-only names without creating a user", async () => {
      const countBefore = db.prepare("SELECT COUNT(*) AS count FROM users").get().count;

      for (const name of ["", "   ", "\t\n"]) {
        await expectDomainError(
          repository.createUser({
            id: `blank-name-${name.length}`,
            name,
            email: `blank-${name.length}@example.com`,
            passwordHash: "hash",
            role: "attendee",
          }),
          ErrorCode.VALIDATION,
        );
        assert.equal(await repository.getUserById(`blank-name-${name.length}`), null);
      }

      const countAfter = db.prepare("SELECT COUNT(*) AS count FROM users").get().count;
      assert.equal(countAfter, countBefore);
    });

    it("rejects non-string names without creating a user", async () => {
      const countBefore = db.prepare("SELECT COUNT(*) AS count FROM users").get().count;

      for (const name of [123, {}, [], true]) {
        await expectDomainError(
          repository.createUser({
            id: `non-string-name-${String(name)}`,
            name,
            email: `${String(name)}@example.com`,
            passwordHash: "hash",
            role: "attendee",
          }),
          ErrorCode.VALIDATION,
        );
        assert.equal(await repository.getUserById(`non-string-name-${String(name)}`), null);
      }

      const countAfter = db.prepare("SELECT COUNT(*) AS count FROM users").get().count;
      assert.equal(countAfter, countBefore);
    });

    it("rejects duplicate emails case-insensitively and duplicate ids separately", async () => {
      await repository.createUser({
        id: "user-1",
        email: "User@Example.com",
        passwordHash: "hash-1",
        role: "attendee",
      });

      await expectDomainError(
        repository.createUser({
          id: "user-2",
          email: "user@example.com",
          passwordHash: "hash-2",
          role: "attendee",
        }),
        ErrorCode.EMAIL_TAKEN,
      );

      await expectDomainError(
        repository.createUser({
          id: "user-1",
          email: "other@example.com",
          passwordHash: "hash-3",
          role: "attendee",
        }),
        ErrorCode.VALIDATION,
      );
    });

    it("preserves an existing user in ensureUser and creates defaults for a missing user", async () => {
      const created = await repository.createUser({
        id: "user-1",
        email: "User@Example.com",
        passwordHash: "secret-hash",
        role: "organizer",
      });

      const preserved = await repository.ensureUser("user-1");
      assert.deepEqual(preserved, created);

      const missing = await repository.ensureUser("new-user");
      assert.equal(missing.id, "new-user");
      assert.equal(missing.name, null);
      assert.equal(missing.email, null);
      assert.equal(missing.passwordHash, null);
      assert.equal(missing.role, "attendee");
      assert.equal(typeof missing.created, "string");
    });
  });

  describe("organizer-owned events", () => {
    it("stores and returns organizerId and lists owned events", async () => {
      await repository.createUser({
        id: "organizer-1",
        email: "org1@example.com",
        passwordHash: "hash-1",
        role: "organizer",
      });
      await repository.createUser({
        id: "organizer-2",
        email: "org2@example.com",
        passwordHash: "hash-2",
        role: "organizer",
      });

      const draft = await repository.createEvent(VALID_EVENT, "organizer-1");
      const published = await repository.createEvent(
        { ...VALID_EVENT, title: "Published Event" },
        "organizer-1",
      );
      await repository.addTier(published.id, GENERAL);
      await repository.publishEvent(published.id);

      const other = await repository.createEvent(
        { ...VALID_EVENT, title: "Other Event" },
        "organizer-2",
      );
      await repository.addTier(other.id, GENERAL);
      await repository.publishEvent(other.id);

      const unowned = await repository.createEvent({
        ...VALID_EVENT,
        title: "Unowned Event",
      });

      assert.equal((await repository.getEvent(draft.id)).organizerId, "organizer-1");
      assert.equal((await repository.getEvent(unowned.id)).organizerId, null);

      const owned = await repository.listEventsByOwner("organizer-1");
      assert.equal(owned.length, 2);
      assert.ok(owned.some((event) => event.id === draft.id && event.published === false));
      assert.ok(owned.some((event) => event.id === published.id && event.published === true));
      assert.ok(!owned.some((event) => event.id === other.id));
      assert.ok(!owned.some((event) => event.id === unowned.id));

      const summaries = await repository.listEventSummaries();
      assert.equal(summaries.length, 2);
      assert.ok(summaries.some((summary) => summary.id === published.id));
      assert.ok(summaries.some((summary) => summary.id === other.id));
      assert.ok(!summaries.some((summary) => summary.id === draft.id));
    });

    it("requires an existing organizer and allows unowned events", async () => {
      await expectDomainError(
        repository.createEvent(VALID_EVENT, "missing-organizer"),
        ErrorCode.NOT_FOUND,
      );

      const unowned = await repository.createEvent(VALID_EVENT);
      assert.equal(unowned.organizerId, null);
    });
  });

  describe("booking-time user upsert", () => {
    it("creates a missing attendee user when booking", async () => {
      const event = await repository.createEvent(VALID_EVENT);
      await repository.addTier(event.id, GENERAL);
      await repository.publishEvent(event.id);

      const booking = await repository.createBooking({
        userId: "new-booker",
        eventId: event.id,
        tierName: GENERAL.name,
        quantity: 1,
      });

      assert.equal(booking.userId, "new-booker");

      const user = await repository.getUserById("new-booker");
      assert.equal(user.id, "new-booker");
      assert.equal(user.name, null);
      assert.equal(user.email, null);
      assert.equal(user.passwordHash, null);
      assert.equal(user.role, "attendee");
    });

    it("does not overwrite an existing user's fields when booking", async () => {
      const existing = await repository.createUser({
        id: "existing-booker",
        email: "booker@example.com",
        passwordHash: "existing-hash",
        role: "organizer",
      });

      const event = await repository.createEvent(VALID_EVENT);
      await repository.addTier(event.id, GENERAL);
      await repository.publishEvent(event.id);

      await repository.createBooking({
        userId: "existing-booker",
        eventId: event.id,
        tierName: GENERAL.name,
        quantity: 1,
      });

      const user = await repository.getUserById("existing-booker");
      assert.deepEqual(user, existing);
    });

    it("rolls back a newly inserted user when booking fails", async () => {
      const event = await repository.createEvent(VALID_EVENT);
      await repository.addTier(event.id, {
        name: GENERAL.name,
        priceCents: GENERAL.priceCents,
        capacity: 1,
      });
      await repository.publishEvent(event.id);

      await expectDomainError(
        repository.createBooking({
          userId: "failed-booker",
          eventId: event.id,
          tierName: GENERAL.name,
          quantity: 2,
        }),
        ErrorCode.SOLD_OUT,
      );

      assert.equal(await repository.getUserById("failed-booker"), null);
    });
  });
});
