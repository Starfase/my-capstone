// test/eventService.test.js
// Build 4 Step 4 — the event service.
// Build 7 — organizer ownership for tiers, publishing and unpublishing.
//
// The service is tested over the real memory repository (it is in memory, so
// no network or fake data layer is needed) plus one fake repository that
// proves the public-only rule and the dependency injection.
//
// Cases map to S02 (create), S03 (tiers), S04 (publish/unpublish) and S05
// (search, filter, sort) from docs/build-2.md and docs/build-4.md, plus the
// Build 7 ownership rule.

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

const ORGANIZER_ID = "organizer-1";
const OTHER_ORGANIZER_ID = "organizer-2";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

async function makeService() {
  const repository = createMemoryRepository();

  await repository.createUser({
    id: ORGANIZER_ID,
    name: "Organizer One",
    email: "organizer1@example.com",
    passwordHash: null,
    role: "organizer",
  });
  await repository.createUser({
    id: OTHER_ORGANIZER_ID,
    name: "Organizer Two",
    email: "organizer2@example.com",
    passwordHash: null,
    role: "organizer",
  });

  const service = createEventService(repository);
  return { repository, service };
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

async function seedPublished(
  service,
  eventInput = {},
  tier = GENERAL,
  organizerId = ORGANIZER_ID,
) {
  const event = await service.createEvent(
    { ...EVENT, ...eventInput },
    organizerId,
  );
  await service.addTier(event.id, tier, organizerId);
  return service.publishEvent(event.id, organizerId);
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
      const first = await makeService();
      const second = await makeService();

      await seedPublished(first.service, { title: "Only In First" });

      assert.deepEqual(titles(await first.service.searchEvents()), [
        "Only In First",
      ]);
      assert.deepEqual(await second.service.searchEvents(), []);
    });
  });

  // -------------------------------------------------------------------------
  // S02: create events
  // -------------------------------------------------------------------------

  describe("createEvent", () => {
    it("saves a draft event that is not public", async () => {
      const { repository, service } = await makeService();

      const event = await service.createEvent(EVENT);

      assert.equal(typeof event.id, "string");
      assert.equal(event.title, EVENT.title);
      assert.equal(event.published, false);
      assert.deepEqual(event.tiers, []);
      assert.deepEqual(await repository.getEvent(event.id), event);
      assert.deepEqual(await service.searchEvents(), []);
    });

    it("rejects invalid events and changes nothing", async () => {
      const { repository, service } = await makeService();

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
      const { repository, service } = await makeService();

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
      const { repository, service } = await makeService();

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
      const { service } = await makeService();
      const event = await service.createEvent(EVENT, ORGANIZER_ID);

      const tier = await service.addTier(
        event.id,
        {
          name: "General",
          priceCents: 500000,
          capacity: 100,
        },
        ORGANIZER_ID,
      );

      assert.equal(tier.sold, 0);
      assert.equal(tier.capacity, 100);

      await service.publishEvent(event.id, ORGANIZER_ID);
      const [summary] = await service.searchEvents();
      assert.equal(summary.seatsLeft, 100);
      assert.equal(summary.cheapestPriceCents, 500000);
    });

    it("rejects invalid prices and capacities and changes nothing", async () => {
      const { repository, service } = await makeService();
      const event = await service.createEvent(EVENT, ORGANIZER_ID);

      const invalidTiers = [
        { name: "VIP", priceCents: 12.5, capacity: 10 },
        { name: "VIP", priceCents: -1, capacity: 10 },
        { name: "VIP", priceCents: 1000, capacity: 0 },
        { name: "VIP", priceCents: 1000, capacity: 2.5 },
      ];

      for (const tier of invalidTiers) {
        await expectDomainError(
          service.addTier(event.id, tier, ORGANIZER_ID),
          ErrorCode.VALIDATION,
        );
      }

      assert.deepEqual((await repository.getEvent(event.id)).tiers, []);
    });

    it("rejects an unknown event", async () => {
      const { service } = await makeService();

      await expectDomainError(
        service.addTier("no-such-event", GENERAL, ORGANIZER_ID),
        ErrorCode.NOT_FOUND,
      );
    });

    it("rejects a duplicate tier name on the same event", async () => {
      const { repository, service } = await makeService();
      const event = await service.createEvent(EVENT, ORGANIZER_ID);
      await service.addTier(event.id, GENERAL, ORGANIZER_ID);

      await expectDomainError(
        service.addTier(event.id, { ...GENERAL }, ORGANIZER_ID),
        ErrorCode.VALIDATION,
      );

      assert.equal((await repository.getEvent(event.id)).tiers.length, 1);
    });

    it("rejects invalid tier shapes instead of throwing a TypeError", async () => {
      const { repository, service } = await makeService();
      const event = await service.createEvent(EVENT, ORGANIZER_ID);

      const invalidShapes = [null, [], "General", 42];

      for (const tier of invalidShapes) {
        await expectDomainError(
          service.addTier(event.id, tier, ORGANIZER_ID),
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
      const { service } = await makeService();
      const event = await service.createEvent(EVENT, ORGANIZER_ID);
      await service.addTier(event.id, GENERAL, ORGANIZER_ID);

      assert.deepEqual(await service.searchEvents(), []);

      const published = await service.publishEvent(event.id, ORGANIZER_ID);

      assert.equal(published.published, true);
      assert.deepEqual(titles(await service.searchEvents()), [EVENT.title]);
    });

    it("refuses to publish an event without tiers and changes nothing", async () => {
      const { repository, service } = await makeService();
      const event = await service.createEvent(EVENT, ORGANIZER_ID);

      await expectDomainError(
        service.publishEvent(event.id, ORGANIZER_ID),
        ErrorCode.INVALID_STATE,
      );

      assert.equal((await repository.getEvent(event.id)).published, false);
      assert.deepEqual(await service.searchEvents(), []);
    });

    it("rejects an unknown id when publishing", async () => {
      const { repository, service } = await makeService();

      await expectDomainError(
        service.publishEvent("no-such-event", ORGANIZER_ID),
        ErrorCode.NOT_FOUND,
      );

      assert.deepEqual(await repository.listEventSummaries({ publishedOnly: false }), []);
    });

    it("unpublishing an event removes it from public search", async () => {
      const { repository, service } = await makeService();
      const event = await seedPublished(service);

      assert.deepEqual(titles(await service.searchEvents()), [EVENT.title]);

      const unpublished = await service.unpublishEvent(event.id, ORGANIZER_ID);

      assert.equal(unpublished.published, false);
      assert.deepEqual(await service.searchEvents(), []);
      assert.equal(
        (await repository.listEventSummaries({ publishedOnly: false })).length,
        1,
        "the event still exists, it is just not public",
      );
    });

    it("rejects an unknown id when unpublishing", async () => {
      const { service } = await makeService();

      await expectDomainError(
        service.unpublishEvent("no-such-event", ORGANIZER_ID),
        ErrorCode.NOT_FOUND,
      );
    });

    it("never shows drafts in public search, even when the text matches", async () => {
      const { service } = await makeService();

      await service.createEvent(
        { ...EVENT, title: "Hidden Draft Party" },
        ORGANIZER_ID,
      );
      await seedPublished(service, { title: "Public Party" });

      assert.deepEqual(titles(await service.searchEvents({ q: "Hidden" })), []);
      assert.deepEqual(titles(await service.searchEvents()), ["Public Party"]);
    });
  });

  // -------------------------------------------------------------------------
  // Build 7: organizer ownership
  // -------------------------------------------------------------------------

  describe("event ownership", () => {
    it("allows the owner to add a tier, publish and unpublish", async () => {
      const { service } = await makeService();
      const event = await service.createEvent(EVENT, ORGANIZER_ID);

      const tier = await service.addTier(event.id, GENERAL, ORGANIZER_ID);
      assert.equal(tier.name, GENERAL.name);

      const published = await service.publishEvent(event.id, ORGANIZER_ID);
      assert.equal(published.published, true);

      const unpublished = await service.unpublishEvent(event.id, ORGANIZER_ID);
      assert.equal(unpublished.published, false);
    });

    it("forbids another organizer from all three operations", async () => {
      const { repository, service } = await makeService();
      const event = await service.createEvent(EVENT, ORGANIZER_ID);

      await expectDomainError(
        service.addTier(event.id, GENERAL, OTHER_ORGANIZER_ID),
        ErrorCode.FORBIDDEN,
      );
      await expectDomainError(
        service.publishEvent(event.id, OTHER_ORGANIZER_ID),
        ErrorCode.FORBIDDEN,
      );
      await expectDomainError(
        service.unpublishEvent(event.id, OTHER_ORGANIZER_ID),
        ErrorCode.FORBIDDEN,
      );

      const stored = await repository.getEvent(event.id);
      assert.equal(stored.tiers.length, 0);
      assert.equal(stored.published, false);
    });

    it("forbids modifying an event with no organizer", async () => {
      const { repository, service } = await makeService();
      const event = await service.createEvent(EVENT);
      assert.equal(event.organizerId, null);

      await expectDomainError(
        service.addTier(event.id, GENERAL, ORGANIZER_ID),
        ErrorCode.FORBIDDEN,
      );
      await expectDomainError(
        service.publishEvent(event.id, ORGANIZER_ID),
        ErrorCode.FORBIDDEN,
      );
      await expectDomainError(
        service.unpublishEvent(event.id, ORGANIZER_ID),
        ErrorCode.FORBIDDEN,
      );

      const stored = await repository.getEvent(event.id);
      assert.equal(stored.tiers.length, 0);
      assert.equal(stored.published, false);
    });

    it("returns NOT_FOUND for an unknown event for all three operations", async () => {
      const { service } = await makeService();

      await expectDomainError(
        service.addTier("no-such-event", GENERAL, ORGANIZER_ID),
        ErrorCode.NOT_FOUND,
      );
      await expectDomainError(
        service.publishEvent("no-such-event", ORGANIZER_ID),
        ErrorCode.NOT_FOUND,
      );
      await expectDomainError(
        service.unpublishEvent("no-such-event", ORGANIZER_ID),
        ErrorCode.NOT_FOUND,
      );
    });

    it("leaves tiers and publication state unchanged after rejected attempts", async () => {
      const { repository, service } = await makeService();
      const draft = await service.createEvent(EVENT, ORGANIZER_ID);

      await expectDomainError(
        service.addTier(draft.id, GENERAL, OTHER_ORGANIZER_ID),
        ErrorCode.FORBIDDEN,
      );
      await expectDomainError(
        service.publishEvent(draft.id, OTHER_ORGANIZER_ID),
        ErrorCode.FORBIDDEN,
      );
      await expectDomainError(
        service.unpublishEvent(draft.id, OTHER_ORGANIZER_ID),
        ErrorCode.FORBIDDEN,
      );

      const storedDraft = await repository.getEvent(draft.id);
      assert.equal(storedDraft.tiers.length, 0);
      assert.equal(storedDraft.published, false);

      const published = await seedPublished(service);
      await expectDomainError(
        service.unpublishEvent(published.id, OTHER_ORGANIZER_ID),
        ErrorCode.FORBIDDEN,
      );

      const storedPublished = await repository.getEvent(published.id);
      assert.equal(storedPublished.published, true);
      assert.equal(storedPublished.tiers.length, 1);
    });
  });

  // -------------------------------------------------------------------------
  // S05: search, filter and sort
  // -------------------------------------------------------------------------

  describe("searchEvents", () => {
    it("matches text in the title or venue, ignoring case", async () => {
      const { service } = await makeService();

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
      const { service } = await makeService();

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
      const { service } = await makeService();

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
      const { service } = await makeService();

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
      const { service } = await makeService();
      await seedPublished(service, {
        title: "Late Show",
        date: "2026-12-05T17:00:00",
      });

      assert.deepEqual(titles(await service.searchEvents({ to: "2026-12-05" })), [
        "Late Show",
      ]);
    });

    it("defaults to published events sorted by date", async () => {
      const { service } = await makeService();

      await seedPublished(service, { title: "Later", date: "2026-12-20" });
      await seedPublished(service, { title: "Earlier", date: "2026-12-01" });

      assert.deepEqual(titles(await service.searchEvents()), [
        "Earlier",
        "Later",
      ]);
    });

    it("filters to events with seats left when onlyAvailable is true", async () => {
      const { repository, service } = await makeService();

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
      const { service } = await makeService();
      await seedPublished(service);

      assert.deepEqual(await service.searchEvents({ q: "nothing matches" }), []);
    });

    it("rejects a bad date", async () => {
      const { service } = await makeService();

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
      const { service } = await makeService();

      await expectDomainError(
        service.searchEvents({ maxPriceCents: 1000.5 }),
        ErrorCode.VALIDATION,
      );
    });

    it("rejects an unknown sort option and an explicit null", async () => {
      const { service } = await makeService();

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
      const { service } = await makeService();

      for (const criteria of [null, [], "q", 42]) {
        await expectDomainError(
          service.searchEvents(criteria),
          ErrorCode.VALIDATION,
        );
      }
    });
  });

  // -------------------------------------------------------------------------
  // Build 7: creation and ownership forwarding
  // -------------------------------------------------------------------------

  describe("createEvent forwarding", () => {
    it("forwards input and organizerId to repository.createEvent", async () => {
      let received;
      const fakeRepository = {
        async createEvent(input, organizerId) {
          received = { input, organizerId };
          return { id: "event-1", ...input, organizerId };
        },
      };
      const service = createEventService(fakeRepository);

      const result = await service.createEvent(EVENT, "organizer-1");

      assert.deepEqual(received, { input: EVENT, organizerId: "organizer-1" });
      assert.equal(result.id, "event-1");
      assert.equal(result.organizerId, "organizer-1");
    });

    it("forwards null when no organizer ID is given", async () => {
      let received;
      const fakeRepository = {
        async createEvent(input, organizerId) {
          received = { input, organizerId };
          return { id: "event-2", ...input, organizerId };
        },
      };
      const service = createEventService(fakeRepository);

      await service.createEvent(EVENT);

      assert.deepEqual(received, { input: EVENT, organizerId: null });
    });
  });

  describe("listOwnEvents", () => {
    it("delegates to repository.listEventsByOwner with the owner ID", async () => {
      let receivedOwnerId;
      const ownedEvents = [{ id: "draft-1", published: false }];
      const fakeRepository = {
        async listEventsByOwner(ownerId) {
          receivedOwnerId = ownerId;
          return ownedEvents;
        },
      };
      const service = createEventService(fakeRepository);

      const result = await service.listOwnEvents("organizer-1");

      assert.equal(receivedOwnerId, "organizer-1");
      assert.deepEqual(result, ownedEvents);
    });

    it("returns owned events including unpublished drafts", async () => {
      const ownedEvents = [
        { id: "draft-1", published: false },
        { id: "published-1", published: true },
      ];
      const fakeRepository = {
        async listEventsByOwner() {
          return ownedEvents;
        },
      };
      const service = createEventService(fakeRepository);

      const result = await service.listOwnEvents("organizer-1");

      assert.equal(result.length, 2);
      assert.ok(result.some((event) => event.published === false));
      assert.ok(result.some((event) => event.published === true));
    });
  });

  describe("public search", () => {
    it("always asks repository.listEventSummaries for published events only", async () => {
      let received;
      const fakeRepository = {
        async listEventSummaries(options) {
          received = options;
          return [];
        },
      };
      const service = createEventService(fakeRepository);

      await service.searchEvents({ q: "jazz" }, "price");

      assert.deepEqual(received, { publishedOnly: true });
    });
  });
});
