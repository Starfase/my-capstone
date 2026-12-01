// test/eventService.test.js
// Build 4 Step 4 — the event service.
//
// The service is tested over the real memory repository (it is in memory, so
// no network or fake data layer is needed) plus one fake repository that
// proves the public-only rule and the dependency injection.
//
// Cases map to S02 (create), S03 (tiers), S04 (publish/unpublish) and S05
// (search, filter, sort) from docs/build-2.md and docs/build-4.md.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createEventService } from "../src/services/eventService.js";
import { createMemoryRepository } from "../src/repositories/memory.js";
import { DomainError, ErrorCode } from "../src/domain/errors.js";

const EVENT = Object.freeze({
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

function makeService() {
  const repository = createMemoryRepository();
  return { repository, service: createEventService(repository) };
}

async function expectDomainError(promise, code) {
  const error = await promise.then(
    () => null,
    (caught) => caught,
  );

  assert.ok(error instanceof DomainError, "expected a DomainError to be thrown");
  assert.equal(error.code, code);
  return error;
}

async function seedPublished(service, eventInput = {}, tier = GENERAL) {
  const event = await service.createEvent({ ...EVENT, ...eventInput });
  await service.addTier(event.id, tier);
  return service.publishEvent(event.id);
}

function titles(events) {
  return events.map((event) => event.title);
}

// ---------------------------------------------------------------------------
// Dependency injection
// ---------------------------------------------------------------------------

describe("event service", () => {
  describe("dependency injection", () => {
    it("builds without calling the repository", () => {
      const service = createEventService({});

      assert.equal(typeof service.createEvent, "function");
      assert.equal(typeof service.searchEvents, "function");
    });

    it("asks the repository for published events only", async () => {
      let received;

      const fakeRepository = {
        async listEventSummaries(options) {
          received = options;
          return [];
        },
      };

      const service = createEventService(fakeRepository);
      const result = await service.searchEvents();

      assert.deepEqual(received, { publishedOnly: true });
      assert.deepEqual(result, []);
    });

    it("two services do not share data", async () => {
      const first = createEventService(createMemoryRepository());
      const second = createEventService(createMemoryRepository());

      await seedPublished(first, { title: "Only In First" });

      assert.deepEqual(titles(await first.searchEvents()), ["Only In First"]);
      assert.deepEqual(await second.searchEvents(), []);
    });
  });

  // -------------------------------------------------------------------------
  // S02: create events
  // -------------------------------------------------------------------------

  describe("createEvent", () => {
    it("saves a draft event that is not public", async () => {
      const { repository, service } = makeService();

      const event = await service.createEvent(EVENT);

      assert.equal(typeof event.id, "string");
      assert.equal(event.title, EVENT.title);
      assert.equal(event.published, false);
      assert.deepEqual(event.tiers, []);
      assert.deepEqual(await repository.getEvent(event.id), event);
      assert.deepEqual(await service.searchEvents(), []);
    });

    it("rejects invalid events and changes nothing", async () => {
      const { repository, service } = makeService();

      const invalidEvents = [
        { ...EVENT, title: "" },
        { ...EVENT, city: "  " },
        { ...EVENT, date: "2026-02-30" },
        { title: "Missing city", venue: "Eko Hotel", date: "2026-12-01" },
      ];

      for (const input of invalidEvents) {
        await expectDomainError(service.createEvent(input), ErrorCode.VALIDATION);
      }

      assert.deepEqual(await repository.listEventSummaries({ publishedOnly: false }), []);
    });

    it("requires a venue", async () => {
      const { repository, service } = makeService();

      await expectDomainError(
        service.createEvent({
          title: "No venue",
          city: "Lagos",
          date: "2026-12-01",
        }),
        ErrorCode.VALIDATION,
      );

      await expectDomainError(
        service.createEvent({ ...EVENT, venue: "   " }),
        ErrorCode.VALIDATION,
      );

      assert.deepEqual(await repository.listEventSummaries({ publishedOnly: false }), []);
    });

    it("rejects invalid input shapes instead of throwing a TypeError", async () => {
      const { repository, service } = makeService();

      const invalidShapes = [null, [], "an event", 42, undefined];

      for (const input of invalidShapes) {
        const error = await expectDomainError(
          service.createEvent(input),
          ErrorCode.VALIDATION,
        );
        assert.match(error.message, /object/);
      }

      assert.deepEqual(await repository.listEventSummaries({ publishedOnly: false }), []);
    });
  });

  // -------------------------------------------------------------------------
  // S03: ticket tiers
  // -------------------------------------------------------------------------

  describe("addTier", () => {
    it("adds a tier with zero sold and 100 seats left", async () => {
      const { service } = makeService();
      const event = await service.createEvent(EVENT);

      const tier = await service.addTier(event.id, {
        name: "General",
        priceCents: 500000,
        capacity: 100,
      });

      assert.equal(tier.sold, 0);
      assert.equal(tier.capacity, 100);

      await service.publishEvent(event.id);
      const [summary] = await service.searchEvents();
      assert.equal(summary.seatsLeft, 100);
      assert.equal(summary.cheapestPriceCents, 500000);
    });

    it("rejects invalid prices and capacities and changes nothing", async () => {
      const { repository, service } = makeService();
      const event = await service.createEvent(EVENT);

      const invalidTiers = [
        { name: "VIP", priceCents: 12.5, capacity: 10 },
        { name: "VIP", priceCents: -1, capacity: 10 },
        { name: "VIP", priceCents: 1000, capacity: 0 },
        { name: "VIP", priceCents: 1000, capacity: 2.5 },
      ];

      for (const tier of invalidTiers) {
        await expectDomainError(
          service.addTier(event.id, tier),
          ErrorCode.VALIDATION,
        );
      }

      assert.deepEqual((await repository.getEvent(event.id)).tiers, []);
    });

    it("rejects an unknown event", async () => {
      const { service } = makeService();

      await expectDomainError(
        service.addTier("no-such-event", GENERAL),
        ErrorCode.NOT_FOUND,
      );
    });

    it("rejects a duplicate tier name on the same event", async () => {
      const { repository, service } = makeService();
      const event = await service.createEvent(EVENT);
      await service.addTier(event.id, GENERAL);

      await expectDomainError(
        service.addTier(event.id, { ...GENERAL }),
        ErrorCode.VALIDATION,
      );

      assert.equal((await repository.getEvent(event.id)).tiers.length, 1);
    });

    it("rejects invalid tier shapes instead of throwing a TypeError", async () => {
      const { repository, service } = makeService();
      const event = await service.createEvent(EVENT);

      const invalidShapes = [null, [], "General", 42];

      for (const tier of invalidShapes) {
        await expectDomainError(
          service.addTier(event.id, tier),
          ErrorCode.VALIDATION,
        );
      }

      assert.deepEqual((await repository.getEvent(event.id)).tiers, []);
    });
  });

  // -------------------------------------------------------------------------
  // S04: publish and unpublish
  // -------------------------------------------------------------------------

  describe("publishEvent and unpublishEvent", () => {
    it("publishing an event with at least one tier makes it searchable", async () => {
      const { service } = makeService();
      const event = await service.createEvent(EVENT);
      await service.addTier(event.id, GENERAL);

      assert.deepEqual(await service.searchEvents(), []);

      const published = await service.publishEvent(event.id);

      assert.equal(published.published, true);
      assert.deepEqual(titles(await service.searchEvents()), [EVENT.title]);
    });

    it("refuses to publish an event without tiers and changes nothing", async () => {
      const { repository, service } = makeService();
      const event = await service.createEvent(EVENT);

      await expectDomainError(
        service.publishEvent(event.id),
        ErrorCode.INVALID_STATE,
      );

      assert.equal((await repository.getEvent(event.id)).published, false);
      assert.deepEqual(await service.searchEvents(), []);
    });

    it("rejects an unknown id when publishing", async () => {
      const { repository, service } = makeService();

      await expectDomainError(
        service.publishEvent("no-such-event"),
        ErrorCode.NOT_FOUND,
      );

      assert.deepEqual(await repository.listEventSummaries({ publishedOnly: false }), []);
    });

    it("unpublishing an event removes it from public search", async () => {
      const { repository, service } = makeService();
      const event = await seedPublished(service);

      assert.deepEqual(titles(await service.searchEvents()), [EVENT.title]);

      const unpublished = await service.unpublishEvent(event.id);

      assert.equal(unpublished.published, false);
      assert.deepEqual(await service.searchEvents(), []);
      assert.equal(
        (await repository.listEventSummaries({ publishedOnly: false })).length,
        1,
        "the event still exists, it is just not public",
      );
    });

    it("rejects an unknown id when unpublishing", async () => {
      const { service } = makeService();

      await expectDomainError(
        service.unpublishEvent("no-such-event"),
        ErrorCode.NOT_FOUND,
      );
    });

    it("never shows drafts in public search, even when the text matches", async () => {
      const { service } = makeService();

      await service.createEvent({ ...EVENT, title: "Hidden Draft Party" });
      await seedPublished(service, { title: "Public Party" });

      assert.deepEqual(titles(await service.searchEvents({ q: "Hidden" })), []);
      assert.deepEqual(titles(await service.searchEvents()), ["Public Party"]);
    });
  });

  // -------------------------------------------------------------------------
  // S05: search, filter and sort
  // -------------------------------------------------------------------------

  describe("searchEvents", () => {
    it("matches text in the title or venue, ignoring case", async () => {
      const { service } = makeService();

      await seedPublished(service, {
        title: "Lagos Tech Meetup",
        venue: "Landmark Centre",
      });
      await seedPublished(service, {
        title: "Abuja Jazz Night",
        venue: "Transcorp Hilton",
        city: "Abuja",
      });

      assert.deepEqual(titles(await service.searchEvents({ q: "JAZZ" })), [
        "Abuja Jazz Night",
      ]);
      assert.deepEqual(titles(await service.searchEvents({ q: "landmark" })), [
        "Lagos Tech Meetup",
      ]);
    });

    it("filters by city, ignoring case", async () => {
      const { service } = makeService();

      await seedPublished(service, { title: "Lagos Show" });
      await seedPublished(service, {
        title: "Abuja Show",
        city: "Abuja",
        venue: "Transcorp Hilton",
      });

      assert.deepEqual(titles(await service.searchEvents({ city: "lagos" })), [
        "Lagos Show",
      ]);
      assert.deepEqual(titles(await service.searchEvents({ city: "ABUJA" })), [
        "Abuja Show",
      ]);
    });

    it("filters by maximum price and sorts cheapest first", async () => {
      const { service } = makeService();

      await seedPublished(
        service,
        { title: "Mid Show" },
        { name: "General", priceCents: 300000, capacity: 10 },
      );
      await seedPublished(
        service,
        { title: "Cheap Show" },
        { name: "General", priceCents: 100000, capacity: 10 },
      );
      await seedPublished(
        service,
        { title: "Pricey Show" },
        { name: "General", priceCents: 900000, capacity: 10 },
      );

      assert.deepEqual(
        titles(await service.searchEvents({ maxPriceCents: 500000 }, "price")),
        ["Cheap Show", "Mid Show"],
      );
    });

    it("sorts by date with same-day events in title order", async () => {
      const { service } = makeService();

      await seedPublished(service, { title: "Bravo Night", date: "2026-12-05" });
      await seedPublished(service, { title: "Alpha Night", date: "2026-12-05" });
      await seedPublished(service, { title: "Early Night", date: "2026-11-01" });

      assert.deepEqual(titles(await service.searchEvents({}, "date")), [
        "Early Night",
        "Alpha Night",
        "Bravo Night",
      ]);
    });

    it("a date-only 'to' includes an event later that day", async () => {
      const { service } = makeService();
      await seedPublished(service, {
        title: "Late Show",
        date: "2026-12-05T17:00:00",
      });

      assert.deepEqual(titles(await service.searchEvents({ to: "2026-12-05" })), [
        "Late Show",
      ]);
    });

    it("defaults to published events sorted by date", async () => {
      const { service } = makeService();

      await seedPublished(service, { title: "Later", date: "2026-12-20" });
      await seedPublished(service, { title: "Earlier", date: "2026-12-01" });

      assert.deepEqual(titles(await service.searchEvents()), [
        "Earlier",
        "Later",
      ]);
    });

    it("filters to events with seats left when onlyAvailable is true", async () => {
      const { repository, service } = makeService();

      const soldOut = await seedPublished(
        service,
        { title: "Sold Out Show" },
        { name: "General", priceCents: 100000, capacity: 1 },
      );
      await repository.createBooking({
        userId: "user-1",
        eventId: soldOut.id,
        tierName: "General",
        quantity: 1,
      });

      await seedPublished(
        service,
        { title: "Open Show" },
        { name: "General", priceCents: 100000, capacity: 10 },
      );

      assert.deepEqual(
        titles(await service.searchEvents({ onlyAvailable: true })),
        ["Open Show"],
      );
      assert.deepEqual(titles(await service.searchEvents()), [
        "Open Show",
        "Sold Out Show",
      ]);
    });

    it("returns an empty list when nothing matches", async () => {
      const { service } = makeService();
      await seedPublished(service);

      assert.deepEqual(await service.searchEvents({ q: "nothing matches" }), []);
    });

    it("rejects a bad date", async () => {
      const { service } = makeService();

      await expectDomainError(
        service.searchEvents({ from: "not a date" }),
        ErrorCode.VALIDATION,
      );
      await expectDomainError(
        service.searchEvents({ to: "2026-02-30" }),
        ErrorCode.VALIDATION,
      );
    });

    it("rejects a maximum price that is not a whole number", async () => {
      const { service } = makeService();

      await expectDomainError(
        service.searchEvents({ maxPriceCents: 1000.5 }),
        ErrorCode.VALIDATION,
      );
    });

    it("rejects an unknown sort option and an explicit null", async () => {
      const { service } = makeService();

      await expectDomainError(
        service.searchEvents({}, "cheapest"),
        ErrorCode.VALIDATION,
      );
      await expectDomainError(
        service.searchEvents({}, null),
        ErrorCode.VALIDATION,
      );
    });

    it("rejects invalid criteria shapes instead of throwing a TypeError", async () => {
      const { service } = makeService();

      for (const criteria of [null, [], "q", 42]) {
        await expectDomainError(
          service.searchEvents(criteria),
          ErrorCode.VALIDATION,
        );
      }
    });
  });
});
