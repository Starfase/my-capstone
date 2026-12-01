// test/memoryRepository.test.js
// Build 4 Step 3 — the memory repository.
//
// These tests pin four things:
//   - every method is asynchronous and hides the store behind an interface,
//   - the store rejects bad input without changing anything,
//   - what a caller receives is a copy, so it cannot edit stored data,
//   - booking ownership and status moves behave as agreed.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createMemoryRepository } from "../src/repositories/memory.js";
import { createStore } from "../src/domain/inventory.js";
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

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function makeRepository() {
  const store = createStore();
  return { store, repository: createMemoryRepository(store) };
}

/**
 * Serialise the two collections we change, so a test can prove that a failed
 * call left the store exactly as it was.
 */
function snapshot(store) {
  return {
    events: JSON.stringify([...store.events.values()]),
    bookings: JSON.stringify([...store.bookings.values()]),
  };
}

function assertUnchanged(store, before, label) {
  assert.deepEqual(snapshot(store), before, `${label}: the store must not change`);
}

/**
 * Await a promise that must reject with a DomainError carrying `code`.
 * Showing the failure as an assertion (instead of an unhandled rejection)
 * makes a wrong error code easy to read in the test output.
 */
async function expectDomainError(promise, code) {
  const error = await promise.then(
    () => null,
    (caught) => caught,
  );

  assert.ok(error instanceof DomainError, "expected a DomainError to be thrown");
  assert.equal(error.code, code);
  return error;
}

async function seedPublishedEvent(repository, tier = GENERAL) {
  const created = await repository.createEvent(VALID_EVENT);
  await repository.addTier(created.id, tier);
  return repository.publishEvent(created.id);
}

async function seedBooking(repository, options = {}) {
  const event = options.event ?? (await seedPublishedEvent(repository));

  const booking = await repository.createBooking({
    userId: options.userId ?? "user-1",
    eventId: event.id,
    tierName: options.tierName ?? GENERAL.name,
    quantity: options.quantity ?? 2,
  });

  return { event, booking };
}

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

describe("memory repository", () => {
  describe("contract", () => {
    it("every method returns a promise", async () => {
      const { repository } = makeRepository();
      const event = await seedPublishedEvent(repository);
      const tier = event.tiers[0];
      const { booking } = await seedBooking(repository, { event });

      const calls = [
        repository.createEvent(VALID_EVENT),
        repository.getEvent(event.id),
        repository.addTier(event.id, {
          name: "VIP",
          priceCents: 100000,
          capacity: 5,
        }),
        repository.getTier(event.id, tier.id),
        repository.publishEvent(event.id),
        repository.unpublishEvent(event.id),
        repository.listEventSummaries(),
        repository.createBooking({
          userId: "user-2",
          eventId: event.id,
          tierName: GENERAL.name,
          quantity: 1,
        }),
        repository.getBooking(booking.reference),
        repository.transitionBooking(booking.reference, {
          from: "pending",
          to: "paid",
        }),
        repository.cancelBooking(booking.reference),
      ];

      for (const call of calls) {
        assert.ok(call instanceof Promise, "method must return a promise");
      }

      // Consume them all so a rejection cannot escape as unhandled.
      await Promise.allSettled(calls);
    });

    it("two repositories do not share data", async () => {
      const first = createMemoryRepository();
      const second = createMemoryRepository();

      const event = await first.createEvent(VALID_EVENT);

      assert.equal(await second.getEvent(event.id), null);
      assert.deepEqual(await second.listEventSummaries({ publishedOnly: false }), []);
    });

    it("uses the store it is given", async () => {
      const { store, repository } = makeRepository();

      const event = await repository.createEvent(VALID_EVENT);

      assert.equal(store.events.size, 1);
      assert.equal(store.events.get(event.id).title, VALID_EVENT.title);
    });
  });

  // -------------------------------------------------------------------------
  // Defensive copies
  // -------------------------------------------------------------------------

  describe("defensive copies", () => {
    it("changing a returned event does not change the stored event", async () => {
      const { repository } = makeRepository();
      const created = await repository.createEvent(VALID_EVENT);

      created.title = "Changed by a caller";
      created.published = true;
      created.tiers.push({ id: "not-a-real-tier" });

      const stored = await repository.getEvent(created.id);
      assert.equal(stored.title, VALID_EVENT.title);
      assert.equal(stored.published, false);
      assert.deepEqual(stored.tiers, []);
    });

    it("changing a returned tier does not change the stored tier", async () => {
      const { repository } = makeRepository();
      const event = await repository.createEvent(VALID_EVENT);
      const tier = await repository.addTier(event.id, GENERAL);

      tier.sold = 99;
      tier.priceCents = 1;

      const stored = await repository.getTier(event.id, tier.id);
      assert.equal(stored.sold, 0);
      assert.equal(stored.priceCents, GENERAL.priceCents);
    });

    it("changing a returned booking does not change the stored booking", async () => {
      const { repository } = makeRepository();
      const { booking } = await seedBooking(repository);

      booking.status = "paid";
      booking.quantity = 1000;

      const stored = await repository.getBooking(booking.reference);
      assert.equal(stored.status, "pending");
      assert.equal(stored.quantity, 2);
    });

    it("the summary list and its entries are copies", async () => {
      const { repository } = makeRepository();
      const event = await seedPublishedEvent(repository);

      const summaries = await repository.listEventSummaries();
      assert.equal(summaries.length, 1);

      summaries.push({ id: "not-a-real-event" });
      summaries[0].title = "Changed by a caller";

      const again = await repository.listEventSummaries();
      assert.equal(again.length, 1);
      assert.equal(again[0].id, event.id);
      assert.equal(again[0].title, VALID_EVENT.title);
    });
  });

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  describe("createEvent", () => {
    it("saves a trimmed draft event with no tiers", async () => {
      const { repository } = makeRepository();

      const event = await repository.createEvent({
        title: "  Lagos Jazz Night  ",
        city: "  Lagos ",
        venue: "  Eko Hotel ",
        date: "2026-12-01",
      });

      assert.equal(typeof event.id, "string");
      assert.equal(event.title, "Lagos Jazz Night");
      assert.equal(event.city, "Lagos");
      assert.equal(event.venue, "Eko Hotel");
      assert.equal(event.date, "2026-12-01");
      assert.equal(event.published, false);
      assert.deepEqual(event.tiers, []);
      assert.deepEqual(await repository.getEvent(event.id), event);
    });

    it("stores an empty venue when none is given", async () => {
      const { repository } = makeRepository();

      const event = await repository.createEvent({
        title: "Lagos Jazz Night",
        city: "Lagos",
        date: "2026-12-01",
      });

      assert.equal(event.venue, "");
    });

    it("rejects invalid events and changes nothing", async () => {
      const { store, repository } = makeRepository();
      const before = snapshot(store);

      const invalidEvents = [
        { title: "", city: "Lagos", date: "2026-12-01" },
        { title: "   ", city: "Lagos", date: "2026-12-01" },
        { title: "Jazz", city: "  ", date: "2026-12-01" },
        { title: "Jazz", city: "Lagos", date: "not a date" },
        { title: "Jazz", city: "Lagos", date: "2026-02-30" },
        { title: "Jazz", city: "Lagos", venue: "  ", date: "2026-12-01" },
        { city: "Lagos", date: "2026-12-01" },
        { title: "Jazz", date: "2026-12-01" },
      ];

      for (const input of invalidEvents) {
        await expectDomainError(
          repository.createEvent(input),
          ErrorCode.VALIDATION,
        );
      }

      assertUnchanged(store, before, "createEvent");
    });
  });

  describe("getEvent", () => {
    it("returns null for an unknown id", async () => {
      const { repository } = makeRepository();

      assert.equal(await repository.getEvent("no-such-event"), null);
    });
  });

  // -------------------------------------------------------------------------
  // Tiers
  // -------------------------------------------------------------------------

  describe("addTier", () => {
    it("adds a tier with zero sold and it shows in the summary", async () => {
      const { repository } = makeRepository();
      const event = await repository.createEvent(VALID_EVENT);

      const tier = await repository.addTier(event.id, {
        name: "  General ",
        priceCents: 500000,
        capacity: 100,
      });

      assert.equal(typeof tier.id, "string");
      assert.equal(tier.name, "General");
      assert.equal(tier.priceCents, 500000);
      assert.equal(tier.capacity, 100);
      assert.equal(tier.sold, 0);

      await repository.publishEvent(event.id);
      const [summary] = await repository.listEventSummaries();
      assert.equal(summary.seatsLeft, 100);
      assert.equal(summary.cheapestPriceCents, 500000);
    });

    it("rejects a duplicate tier name on the same event and changes nothing", async () => {
      const { store, repository } = makeRepository();
      const event = await repository.createEvent(VALID_EVENT);
      await repository.addTier(event.id, GENERAL);

      const before = snapshot(store);

      await expectDomainError(
        repository.addTier(event.id, { ...GENERAL, name: "General" }),
        ErrorCode.VALIDATION,
      );

      assertUnchanged(store, before, "duplicate tier");
      const stored = await repository.getEvent(event.id);
      assert.equal(stored.tiers.length, 1);
    });

    it("allows the same tier name on a different event", async () => {
      const { repository } = makeRepository();
      const first = await repository.createEvent(VALID_EVENT);
      const second = await repository.createEvent({
        ...VALID_EVENT,
        title: "Abuja Jazz Night",
        city: "Abuja",
      });

      await repository.addTier(first.id, GENERAL);
      const tier = await repository.addTier(second.id, GENERAL);

      assert.equal(tier.name, "General");
    });

    it("rejects invalid prices and capacities and changes nothing", async () => {
      const { store, repository } = makeRepository();
      const event = await repository.createEvent(VALID_EVENT);
      const before = snapshot(store);

      const invalidTiers = [
        { name: "  ", priceCents: 100, capacity: 1 },
        { name: "VIP", priceCents: -100, capacity: 1 },
        { name: "VIP", priceCents: 12.5, capacity: 1 },
        { name: "VIP", priceCents: "500", capacity: 1 },
        { name: "VIP", priceCents: 100, capacity: 0 },
        { name: "VIP", priceCents: 100, capacity: 2.5 },
        { name: "VIP", priceCents: 100 },
      ];

      for (const tier of invalidTiers) {
        await expectDomainError(
          repository.addTier(event.id, tier),
          ErrorCode.VALIDATION,
        );
      }

      assertUnchanged(store, before, "addTier");
    });

    it("rejects an unknown event and changes nothing", async () => {
      const { store, repository } = makeRepository();
      const before = snapshot(store);

      await expectDomainError(
        repository.addTier("no-such-event", GENERAL),
        ErrorCode.NOT_FOUND,
      );

      assertUnchanged(store, before, "addTier unknown event");
    });
  });

  describe("getTier", () => {
    it("returns a tier by id", async () => {
      const { repository } = makeRepository();
      const event = await repository.createEvent(VALID_EVENT);
      const tier = await repository.addTier(event.id, GENERAL);

      const stored = await repository.getTier(event.id, tier.id);

      assert.deepEqual(stored, tier);
    });

    it("returns null for an unknown tier or event", async () => {
      const { repository } = makeRepository();
      const event = await repository.createEvent(VALID_EVENT);
      await repository.addTier(event.id, GENERAL);

      assert.equal(await repository.getTier(event.id, "no-such-tier"), null);
      assert.equal(await repository.getTier("no-such-event", "no-such-tier"), null);
    });
  });

  // -------------------------------------------------------------------------
  // Publishing and summaries
  // -------------------------------------------------------------------------

  describe("publishEvent and unpublishEvent", () => {
    it("publishes an event with a tier and unpublishes it again", async () => {
      const { repository } = makeRepository();
      const event = await repository.createEvent(VALID_EVENT);
      await repository.addTier(event.id, GENERAL);

      assert.deepEqual(await repository.listEventSummaries(), []);

      const published = await repository.publishEvent(event.id);
      assert.equal(published.published, true);
      assert.equal((await repository.listEventSummaries()).length, 1);

      const unpublished = await repository.unpublishEvent(event.id);
      assert.equal(unpublished.published, false);
      assert.deepEqual(await repository.listEventSummaries(), []);
    });

    it("refuses to publish an event with no tiers and changes nothing", async () => {
      const { store, repository } = makeRepository();
      const event = await repository.createEvent(VALID_EVENT);
      const before = snapshot(store);

      await expectDomainError(
        repository.publishEvent(event.id),
        ErrorCode.INVALID_STATE,
      );

      assertUnchanged(store, before, "publish without tiers");
      assert.equal((await repository.getEvent(event.id)).published, false);
    });

    it("rejects unknown ids", async () => {
      const { repository } = makeRepository();

      await expectDomainError(
        repository.publishEvent("no-such-event"),
        ErrorCode.NOT_FOUND,
      );
      await expectDomainError(
        repository.unpublishEvent("no-such-event"),
        ErrorCode.NOT_FOUND,
      );
    });
  });

  describe("listEventSummaries", () => {
    it("hides drafts by default and includes them on request", async () => {
      const { repository } = makeRepository();
      await repository.createEvent(VALID_EVENT);
      await seedPublishedEvent(repository);

      assert.equal((await repository.listEventSummaries()).length, 1);
      assert.equal(
        (await repository.listEventSummaries({ publishedOnly: false })).length,
        2,
      );
    });

    it("reports the cheapest price and the total seats left", async () => {
      const { repository } = makeRepository();
      const event = await repository.createEvent(VALID_EVENT);
      await repository.addTier(event.id, GENERAL);
      await repository.addTier(event.id, {
        name: "VIP",
        priceCents: 200000,
        capacity: 50,
      });
      await repository.publishEvent(event.id);

      const [summary] = await repository.listEventSummaries();

      assert.equal(summary.cheapestPriceCents, 200000);
      assert.equal(summary.seatsLeft, 150);
    });
  });

  // -------------------------------------------------------------------------
  // Bookings
  // -------------------------------------------------------------------------

  describe("createBooking", () => {
    it("creates a pending booking with an owner, reference and amount", async () => {
      const { repository } = makeRepository();
      const event = await seedPublishedEvent(repository);

      const booking = await repository.createBooking({
        userId: "user-1",
        eventId: event.id,
        tierName: GENERAL.name,
        quantity: 3,
      });

      assert.equal(typeof booking.id, "string");
      assert.equal(booking.userId, "user-1");
      assert.equal(booking.status, "pending");
      assert.equal(booking.quantity, 3);
      assert.equal(booking.amountCents, GENERAL.priceCents * 3);
      assert.equal(booking.eventId, event.id);
      assert.equal(booking.tierName, GENERAL.name);
      assert.match(booking.reference, /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/);

      const [summary] = await repository.listEventSummaries();
      assert.equal(summary.seatsLeft, GENERAL.capacity - 3);

      assert.deepEqual(await repository.getBooking(booking.reference), booking);
    });

    it("rejects invalid user ids and changes nothing", async () => {
      const { store, repository } = makeRepository();
      const event = await seedPublishedEvent(repository);
      const before = snapshot(store);

      const invalidUserIds = ["", "   ", 123, null, undefined];

      for (const userId of invalidUserIds) {
        await expectDomainError(
          repository.createBooking({
            userId,
            eventId: event.id,
            tierName: GENERAL.name,
            quantity: 1,
          }),
          ErrorCode.VALIDATION,
        );
      }

      assertUnchanged(store, before, "invalid userId");
      const [summary] = await repository.listEventSummaries();
      assert.equal(summary.seatsLeft, GENERAL.capacity);
    });

    it("rejects invalid quantities and changes nothing", async () => {
      const { store, repository } = makeRepository();
      const event = await seedPublishedEvent(repository);
      const before = snapshot(store);

      const invalidQuantities = [0, -1, 1.5, 11, "2", null, undefined];

      for (const quantity of invalidQuantities) {
        await expectDomainError(
          repository.createBooking({
            userId: "user-1",
            eventId: event.id,
            tierName: GENERAL.name,
            quantity,
          }),
          ErrorCode.VALIDATION,
        );
      }

      assertUnchanged(store, before, "invalid quantity");
      const [summary] = await repository.listEventSummaries();
      assert.equal(summary.seatsLeft, GENERAL.capacity);
    });

    it("rejects an unknown event or tier and changes nothing", async () => {
      const { store, repository } = makeRepository();
      const event = await seedPublishedEvent(repository);
      const before = snapshot(store);

      await expectDomainError(
        repository.createBooking({
          userId: "user-1",
          eventId: "no-such-event",
          tierName: GENERAL.name,
          quantity: 1,
        }),
        ErrorCode.NOT_FOUND,
      );

      await expectDomainError(
        repository.createBooking({
          userId: "user-1",
          eventId: event.id,
          tierName: "No such tier",
          quantity: 1,
        }),
        ErrorCode.NOT_FOUND,
      );

      assertUnchanged(store, before, "unknown event or tier");
    });

    it("rejects a sold-out tier and changes nothing", async () => {
      const { store, repository } = makeRepository();
      const event = await seedPublishedEvent(repository, {
        name: "General",
        priceCents: 500000,
        capacity: 2,
      });
      const before = snapshot(store);

      await expectDomainError(
        repository.createBooking({
          userId: "user-1",
          eventId: event.id,
          tierName: GENERAL.name,
          quantity: 3,
        }),
        ErrorCode.SOLD_OUT,
      );

      assertUnchanged(store, before, "sold out");
      const [summary] = await repository.listEventSummaries();
      assert.equal(summary.seatsLeft, 2);
    });

    it("gives each booking a different reference", async () => {
      const { repository } = makeRepository();
      const event = await seedPublishedEvent(repository);

      const first = await repository.createBooking({
        userId: "user-1",
        eventId: event.id,
        tierName: GENERAL.name,
        quantity: 1,
      });
      const second = await repository.createBooking({
        userId: "user-2",
        eventId: event.id,
        tierName: GENERAL.name,
        quantity: 1,
      });

      assert.notEqual(first.reference, second.reference);
      assert.equal((await repository.getBooking(first.reference)).userId, "user-1");
      assert.equal((await repository.getBooking(second.reference)).userId, "user-2");
    });
  });

  describe("getBooking", () => {
    it("returns null for an unknown reference", async () => {
      const { repository } = makeRepository();

      assert.equal(await repository.getBooking("NOSUCHREF"), null);
    });

    it("matches the reference exactly, without changing case", async () => {
      const { repository } = makeRepository();
      const { booking } = await seedBooking(repository);

      assert.equal(await repository.getBooking(booking.reference.toLowerCase()), null);
    });
  });

  describe("transitionBooking", () => {
    it("moves a pending booking to paid and stores it", async () => {
      const { repository } = makeRepository();
      const { booking } = await seedBooking(repository);

      const paid = await repository.transitionBooking(booking.reference, {
        from: "pending",
        to: "paid",
      });

      assert.equal(paid.status, "paid");
      assert.equal((await repository.getBooking(booking.reference)).status, "paid");
    });

    it("refuses to cancel through a status transition and changes nothing", async () => {
      const { store, repository } = makeRepository();
      const { booking } = await seedBooking(repository, { quantity: 2 });

      const seatsBefore = (await repository.listEventSummaries())[0].seatsLeft;
      const before = snapshot(store);

      const error = await expectDomainError(
        repository.transitionBooking(booking.reference, {
          from: "pending",
          to: "cancelled",
        }),
        ErrorCode.INVALID_TRANSITION,
      );

      assert.match(error.message, /cancelBooking/);
      assert.equal(
        (await repository.getBooking(booking.reference)).status,
        "pending",
      );
      assert.equal(
        (await repository.listEventSummaries())[0].seatsLeft,
        seatsBefore,
      );
      assertUnchanged(store, before, "transition to cancelled");
    });

    it("refuses a wrong expected state and changes nothing", async () => {
      const { store, repository } = makeRepository();
      const { booking } = await seedBooking(repository);
      await repository.transitionBooking(booking.reference, {
        from: "pending",
        to: "paid",
      });

      const before = snapshot(store);

      const error = await expectDomainError(
        repository.transitionBooking(booking.reference, {
          from: "pending",
          to: "paid",
        }),
        ErrorCode.INVALID_TRANSITION,
      );

      assert.equal(error.message, 'booking is "paid", not "pending"');
      assertUnchanged(store, before, "wrong expected state");
      assert.equal((await repository.getBooking(booking.reference)).status, "paid");
    });

    it("refuses an illegal move even when the expected state matches", async () => {
      const { repository } = makeRepository();
      const { booking } = await seedBooking(repository);

      await expectDomainError(
        repository.transitionBooking(booking.reference, {
          from: "pending",
          to: "refunded",
        }),
        ErrorCode.INVALID_TRANSITION,
      );

      assert.equal((await repository.getBooking(booking.reference)).status, "pending");
    });

    it("refuses to leave a final state", async () => {
      const { repository } = makeRepository();
      const { booking } = await seedBooking(repository);

      await repository.transitionBooking(booking.reference, {
        from: "pending",
        to: "paid",
      });
      await repository.transitionBooking(booking.reference, {
        from: "paid",
        to: "checked_in",
      });

      await expectDomainError(
        repository.transitionBooking(booking.reference, {
          from: "checked_in",
          to: "refunded",
        }),
        ErrorCode.INVALID_TRANSITION,
      );

      assert.equal(
        (await repository.getBooking(booking.reference)).status,
        "checked_in",
      );
    });

    it("rejects an unknown reference and changes nothing", async () => {
      const { store, repository } = makeRepository();
      const before = snapshot(store);

      await expectDomainError(
        repository.transitionBooking("NOSUCHREF", {
          from: "pending",
          to: "paid",
        }),
        ErrorCode.NOT_FOUND,
      );

      assertUnchanged(store, before, "transition unknown reference");
    });

    it("only one of two identical transitions succeeds", async () => {
      const { repository } = makeRepository();
      const { booking } = await seedBooking(repository);
      const move = { from: "pending", to: "paid" };

      await repository.transitionBooking(booking.reference, move);

      await expectDomainError(
        repository.transitionBooking(booking.reference, move),
        ErrorCode.INVALID_TRANSITION,
      );

      assert.equal((await repository.getBooking(booking.reference)).status, "paid");
    });
  });

  describe("cancelBooking", () => {
    it("cancels a pending booking and gives the seats back", async () => {
      const { repository } = makeRepository();
      const { booking } = await seedBooking(repository, { quantity: 2 });

      assert.equal((await repository.listEventSummaries())[0].seatsLeft, 98);

      const cancelled = await repository.cancelBooking(booking.reference);

      assert.equal(cancelled.status, "cancelled");
      assert.equal((await repository.listEventSummaries())[0].seatsLeft, 100);
    });

    it("refuses a second cancellation and does not restore seats twice", async () => {
      const { store, repository } = makeRepository();
      const { booking } = await seedBooking(repository, { quantity: 2 });
      await repository.cancelBooking(booking.reference);

      const before = snapshot(store);

      await expectDomainError(
        repository.cancelBooking(booking.reference),
        ErrorCode.INVALID_STATE,
      );

      assertUnchanged(store, before, "second cancellation");
      assert.equal((await repository.listEventSummaries())[0].seatsLeft, 100);
    });

    it("rejects an unknown reference", async () => {
      const { repository } = makeRepository();

      await expectDomainError(
        repository.cancelBooking("NOSUCHREF"),
        ErrorCode.NOT_FOUND,
      );
    });
  });
});
