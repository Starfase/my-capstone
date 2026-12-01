// test/bookingService.test.js
// Build 4 Step 5 — the booking service.
//
// Tested over the real memory repository and the real mock gateway for
// behaviour, with a spy gateway to count calls, scripted gateways for broken
// responses, a controllable gateway for concurrency, and a stub repository to
// prove the service only needs the documented interface.
//
// Cases map to S06 (book), S07 (pay, decline, retry, double pay) from
// docs/build-2.md and docs/build-4.md, plus the Build 4 cancellation rule.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createBookingService } from "../src/services/bookingService.js";
import { createMemoryRepository } from "../src/repositories/memory.js";
import { createMockPaymentGateway } from "../src/lib/mockPaymentGateway.js";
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

async function expectDomainError(promise, code) {
  const error = await promise.then(
    () => null,
    (caught) => caught,
  );

  assert.ok(error instanceof DomainError, "expected a DomainError to be thrown");
  assert.equal(error.code, code);
  return error;
}

async function expectAnyError(promise) {
  const error = await promise.then(
    () => null,
    (caught) => caught,
  );

  assert.ok(error instanceof Error, "expected an error to be thrown");
  return error;
}

/** Wrap a gateway and record every charge call. */
function spyGateway(inner = createMockPaymentGateway()) {
  const calls = [];

  return {
    calls,
    async charge(input) {
      calls.push(input);
      return inner.charge(input);
    },
  };
}

/** A gateway that answers from a script, in order. Throws Error entries. */
function scriptedGateway(...responses) {
  const calls = [];

  return {
    calls,
    async charge(input) {
      calls.push(input);
      const next = responses.shift();
      if (next instanceof Error) {
        throw next;
      }
      return next;
    },
  };
}

/**
 * A gateway whose charge stays pending until the test calls succeed() or
 * fail(). This is how a "still charging" moment is created deterministically.
 */
function makeControllableGateway() {
  const calls = [];
  let resolveCharge;
  let rejectCharge;
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });

  return {
    calls,
    started,
    charge(input) {
      calls.push(input);
      markStarted();
      return new Promise((resolve, reject) => {
        resolveCharge = resolve;
        rejectCharge = reject;
      });
    },
    succeed(result = { success: true }) {
      resolveCharge(result);
    },
    fail(error) {
      rejectCharge(error);
    },
  };
}

/**
 * A repository that backs onto a real memory repository but holds
 * cancelBooking() open until the test releases it, so a payment can be
 * attempted while a cancellation is in progress.
 */
function makeSlowCancelRepository() {
  const inner = createMemoryRepository();
  let releaseCancel;

  const repository = {
    createBooking: (input) => inner.createBooking(input),
    getBooking: (reference) => inner.getBooking(reference),
    transitionBooking: (reference, move) =>
      inner.transitionBooking(reference, move),
    cancelBooking(reference) {
      return new Promise((resolve, reject) => {
        releaseCancel = () => inner.cancelBooking(reference).then(resolve, reject);
      });
    },
  };

  return {
    repository,
    inner,
    releaseCancel: () => releaseCancel(),
  };
}

async function makePublishedEvent(repository) {
  const event = await repository.createEvent(EVENT);
  await repository.addTier(event.id, GENERAL);
  return repository.publishEvent(event.id);
}

async function seatsLeft(repository) {
  const [summary] = await repository.listEventSummaries();
  return summary.seatsLeft;
}

async function makeFixture(options = {}) {
  const repository = options.repository ?? createMemoryRepository();
  const gateway = options.gateway ?? spyGateway();
  const service = createBookingService(repository, gateway);

  const event = options.event ?? (await makePublishedEvent(repository));
  const booking = await service.createBooking({
    userId: options.userId ?? "user-1",
    eventId: event.id,
    tierName: GENERAL.name,
    quantity: options.quantity ?? 2,
  });

  return { repository, gateway, service, event, booking };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("booking service", () => {
  describe("dependency injection", () => {
    it("builds without calling the repository or the gateway", () => {
      const service = createBookingService({}, {});

      assert.equal(typeof service.createBooking, "function");
      assert.equal(typeof service.payBooking, "function");
      assert.equal(typeof service.cancelBooking, "function");
    });

    it("pays through the injected gateway using the stored amount", async () => {
      const gateway = spyGateway();
      const { service, booking, repository } = await makeFixture({ gateway });

      const paid = await service.payBooking(booking.reference, {
        userId: "user-1",
        cardToken: "tok_success",
      });

      assert.equal(paid.status, "paid");
      assert.deepEqual(gateway.calls, [
        { amountCents: GENERAL.priceCents * 2, cardToken: "tok_success" },
      ]);
      assert.equal((await repository.getBooking(booking.reference)).status, "paid");
    });

    it("only needs the documented repository interface", async () => {
      const pending = {
        reference: "REF12345",
        userId: "user-1",
        amountCents: 1000,
        status: "pending",
      };

      const repository = {
        async getBooking(reference) {
          return reference === pending.reference ? { ...pending } : null;
        },
        async transitionBooking(reference, { to }) {
          pending.status = to;
          return { ...pending };
        },
      };

      const charges = [];
      const gateway = {
        async charge(input) {
          charges.push(input);
          return { success: true };
        },
      };

      const service = createBookingService(repository, gateway);

      const paid = await service.payBooking("REF12345", {
        userId: "user-1",
        cardToken: "tok_success",
      });

      assert.equal(paid.status, "paid");
      assert.deepEqual(charges, [
        { amountCents: 1000, cardToken: "tok_success" },
      ]);
    });
  });

  // -------------------------------------------------------------------------
  // S06: create a booking
  // -------------------------------------------------------------------------

  describe("createBooking", () => {
    it("creates a pending booking for its owner and reduces seats", async () => {
      const { service, repository, event, booking } = await makeFixture();

      assert.equal(booking.status, "pending");
      assert.equal(booking.userId, "user-1");
      assert.equal(booking.quantity, 2);
      assert.equal(booking.eventId, event.id);
      assert.equal(booking.amountCents, GENERAL.priceCents * 2);
      assert.match(booking.reference, /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/);
      assert.equal(await seatsLeft(repository), GENERAL.capacity - 2);
      assert.deepEqual(await repository.getBooking(booking.reference), booking);
    });

    it("rejects invalid input shapes instead of throwing a TypeError", async () => {
      const { service, repository } = await makeFixture();
      const before = await seatsLeft(repository);

      for (const input of [null, [], "booking", 42, undefined]) {
        const error = await expectDomainError(
          service.createBooking(input),
          ErrorCode.VALIDATION,
        );
        assert.match(error.message, /object/);
      }

      assert.equal(await seatsLeft(repository), before);
    });

    it("rejects a missing or blank userId and takes no seats", async () => {
      const { service, repository, event } = await makeFixture();
      const before = await seatsLeft(repository);

      for (const userId of [undefined, "", "   ", 123, null]) {
        await expectDomainError(
          service.createBooking({
            userId,
            eventId: event.id,
            tierName: GENERAL.name,
            quantity: 1,
          }),
          ErrorCode.VALIDATION,
        );
      }

      assert.equal(await seatsLeft(repository), before);
    });

    it("rejects invalid quantities and takes no seats", async () => {
      const { service, repository, event } = await makeFixture();
      const before = await seatsLeft(repository);

      for (const quantity of [0, -1, 1.5, 11, "2"]) {
        await expectDomainError(
          service.createBooking({
            userId: "user-1",
            eventId: event.id,
            tierName: GENERAL.name,
            quantity,
          }),
          ErrorCode.VALIDATION,
        );
      }

      assert.equal(await seatsLeft(repository), before);
    });

    it("rejects an unknown event or tier", async () => {
      const { service, repository, event } = await makeFixture();
      const before = await seatsLeft(repository);

      await expectDomainError(
        service.createBooking({
          userId: "user-1",
          eventId: "no-such-event",
          tierName: GENERAL.name,
          quantity: 1,
        }),
        ErrorCode.NOT_FOUND,
      );

      await expectDomainError(
        service.createBooking({
          userId: "user-1",
          eventId: event.id,
          tierName: "No such tier",
          quantity: 1,
        }),
        ErrorCode.NOT_FOUND,
      );

      assert.equal(await seatsLeft(repository), before);
    });

    it("rejects a sold-out tier", async () => {
      const repository = createMemoryRepository();
      const service = createBookingService(repository, createMockPaymentGateway());
      const event = await repository.createEvent(EVENT);
      await repository.addTier(event.id, {
        name: "General",
        priceCents: 100000,
        capacity: 1,
      });
      await repository.publishEvent(event.id);

      await expectDomainError(
        service.createBooking({
          userId: "user-1",
          eventId: event.id,
          tierName: "General",
          quantity: 2,
        }),
        ErrorCode.SOLD_OUT,
      );

      assert.equal(await seatsLeft(repository), 1);
    });
  });

  // -------------------------------------------------------------------------
  // S07: pay
  // -------------------------------------------------------------------------

  describe("payBooking", () => {
    it("pays a pending booking exactly once and never stores the token", async () => {
      const { service, gateway, repository, booking } = await makeFixture();

      const paid = await service.payBooking(booking.reference, {
        userId: "user-1",
        cardToken: "tok_success",
      });

      assert.equal(paid.status, "paid");
      assert.equal(paid.reference, booking.reference);
      assert.equal((await repository.getBooking(booking.reference)).status, "paid");
      assert.equal(gateway.calls.length, 1);
      assert.equal("cardToken" in paid, false);
      assert.equal(JSON.stringify(paid).includes("tok_success"), false);
      assert.equal(await seatsLeft(repository), GENERAL.capacity - 2);
    });

    it("a declined payment leaves the booking pending", async () => {
      const { service, gateway, repository, booking } = await makeFixture();

      await expectDomainError(
        service.payBooking(booking.reference, {
          userId: "user-1",
          cardToken: "tok_declined",
        }),
        ErrorCode.PAYMENT_DECLINED,
      );

      assert.equal((await repository.getBooking(booking.reference)).status, "pending");
      assert.equal(await seatsLeft(repository), GENERAL.capacity - 2);
      assert.equal(gateway.calls.length, 1);
    });

    it("allows a retry after a decline", async () => {
      const { service, gateway, repository, booking } = await makeFixture();

      await expectDomainError(
        service.payBooking(booking.reference, {
          userId: "user-1",
          cardToken: "tok_declined",
        }),
        ErrorCode.PAYMENT_DECLINED,
      );

      const paid = await service.payBooking(booking.reference, {
        userId: "user-1",
        cardToken: "tok_success",
      });

      assert.equal(paid.status, "paid");
      assert.equal(gateway.calls.length, 2);
      assert.equal((await repository.getBooking(booking.reference)).status, "paid");
    });

    it("refuses a second payment for an already paid booking", async () => {
      const { service, gateway, booking } = await makeFixture();

      await service.payBooking(booking.reference, {
        userId: "user-1",
        cardToken: "tok_success",
      });

      await expectDomainError(
        service.payBooking(booking.reference, {
          userId: "user-1",
          cardToken: "tok_success",
        }),
        ErrorCode.INVALID_TRANSITION,
      );

      assert.equal(gateway.calls.length, 1, "the card is charged only once");
    });

    it("refuses to pay a cancelled booking", async () => {
      const { service, gateway, booking } = await makeFixture();
      await service.cancelBooking(booking.reference, { userId: "user-1" });

      await expectDomainError(
        service.payBooking(booking.reference, {
          userId: "user-1",
          cardToken: "tok_success",
        }),
        ErrorCode.INVALID_TRANSITION,
      );

      assert.equal(gateway.calls.length, 0);
    });

    it("rejects an unknown reference without charging", async () => {
      const { service, gateway } = await makeFixture();

      await expectDomainError(
        service.payBooking("NOSUCHREF", {
          userId: "user-1",
          cardToken: "tok_success",
        }),
        ErrorCode.NOT_FOUND,
      );

      assert.equal(gateway.calls.length, 0);
    });

    it("rejects a different owner without charging", async () => {
      const { service, gateway, repository, booking } = await makeFixture();

      await expectDomainError(
        service.payBooking(booking.reference, {
          userId: "user-2",
          cardToken: "tok_success",
        }),
        ErrorCode.FORBIDDEN,
      );

      assert.equal(gateway.calls.length, 0);
      assert.equal((await repository.getBooking(booking.reference)).status, "pending");
    });

    it("checks the user id before looking the booking up", async () => {
      let lookups = 0;
      const repository = {
        async getBooking() {
          lookups += 1;
          return null;
        },
      };
      const gateway = {
        async charge() {
          throw new Error("the gateway must not be called");
        },
      };
      const service = createBookingService(repository, gateway);

      await expectDomainError(
        service.payBooking("REF12345", { userId: "" }),
        ErrorCode.VALIDATION,
      );
      await expectDomainError(
        service.payBooking("REF12345", { userId: "   " }),
        ErrorCode.VALIDATION,
      );

      assert.equal(lookups, 0);
    });

    it("rejects invalid options shapes instead of throwing a TypeError", async () => {
      const { service, gateway, booking } = await makeFixture();

      for (const options of [null, [], "options", 42, undefined]) {
        await expectDomainError(
          service.payBooking(booking.reference, options),
          ErrorCode.VALIDATION,
        );
      }

      assert.equal(gateway.calls.length, 0);
    });

    it("rejects a missing, blank or non-string user id", async () => {
      const { service, gateway, booking } = await makeFixture();

      for (const userId of [undefined, "", "   ", 123, null]) {
        await expectDomainError(
          service.payBooking(booking.reference, {
            userId,
            cardToken: "tok_success",
          }),
          ErrorCode.VALIDATION,
        );
      }

      assert.equal(gateway.calls.length, 0);
    });

    it("an unknown token leaves the booking pending and releases the guard", async () => {
      const { service, gateway, repository, booking } = await makeFixture();

      await expectDomainError(
        service.payBooking(booking.reference, {
          userId: "user-1",
          cardToken: "4242424242424242",
        }),
        ErrorCode.VALIDATION,
      );

      assert.equal((await repository.getBooking(booking.reference)).status, "pending");

      const paid = await service.payBooking(booking.reference, {
        userId: "user-1",
        cardToken: "tok_success",
      });

      assert.equal(paid.status, "paid", "the guard was released");
      assert.equal(gateway.calls.length, 2);
    });

    it("a thrown gateway error leaves the booking pending and releases the guard", async () => {
      const gateway = scriptedGateway(new Error("gateway exploded"), {
        success: true,
      });
      const { service, repository, booking } = await makeFixture({ gateway });

      const error = await expectAnyError(
        service.payBooking(booking.reference, {
          userId: "user-1",
          cardToken: "tok_success",
        }),
      );

      assert.match(error.message, /gateway exploded/);
      assert.equal((await repository.getBooking(booking.reference)).status, "pending");

      const paid = await service.payBooking(booking.reference, {
        userId: "user-1",
        cardToken: "tok_success",
      });

      assert.equal(paid.status, "paid", "the guard was released");
      assert.equal(gateway.calls.length, 2);
    });

    it("a malformed gateway response never marks the booking paid", async () => {
      const gateway = scriptedGateway({}, { success: true });
      const { service, repository, booking } = await makeFixture({ gateway });

      const error = await expectAnyError(
        service.payBooking(booking.reference, {
          userId: "user-1",
          cardToken: "tok_success",
        }),
      );

      assert.equal(error instanceof DomainError, false, "not a payment decline");
      assert.equal((await repository.getBooking(booking.reference)).status, "pending");

      const paid = await service.payBooking(booking.reference, {
        userId: "user-1",
        cardToken: "tok_success",
      });

      assert.equal(paid.status, "paid", "the guard was released");
      assert.equal(gateway.calls.length, 2);
    });

    it("rejects an array wearing a success property", async () => {
      const fakeArray = [];
      fakeArray.success = true;

      const gateway = scriptedGateway(fakeArray, { success: true });
      const { service, repository, booking } = await makeFixture({ gateway });

      const error = await expectAnyError(
        service.payBooking(booking.reference, {
          userId: "user-1",
          cardToken: "tok_success",
        }),
      );

      assert.equal(error instanceof DomainError, false, "not a payment decline");
      assert.equal((await repository.getBooking(booking.reference)).status, "pending");

      const paid = await service.payBooking(booking.reference, {
        userId: "user-1",
        cardToken: "tok_success",
      });

      assert.equal(paid.status, "paid", "the guard was released");
      assert.equal(gateway.calls.length, 2);
    });
  });

  // -------------------------------------------------------------------------
  // Cancellation
  // -------------------------------------------------------------------------

  describe("cancelBooking", () => {
    it("cancels a pending booking and restores seats exactly once", async () => {
      const { service, repository, booking } = await makeFixture();

      assert.equal(await seatsLeft(repository), GENERAL.capacity - 2);

      const cancelled = await service.cancelBooking(booking.reference, {
        userId: "user-1",
      });

      assert.equal(cancelled.status, "cancelled");
      assert.equal(await seatsLeft(repository), GENERAL.capacity);

      await expectDomainError(
        service.cancelBooking(booking.reference, { userId: "user-1" }),
        ErrorCode.INVALID_STATE,
      );

      assert.equal(await seatsLeft(repository), GENERAL.capacity);
    });

    it("refuses to cancel a paid booking and does not restore seats", async () => {
      const { service, repository, booking } = await makeFixture();
      await service.payBooking(booking.reference, {
        userId: "user-1",
        cardToken: "tok_success",
      });

      await expectDomainError(
        service.cancelBooking(booking.reference, { userId: "user-1" }),
        ErrorCode.INVALID_STATE,
      );

      assert.equal((await repository.getBooking(booking.reference)).status, "paid");
      assert.equal(await seatsLeft(repository), GENERAL.capacity - 2);
    });

    it("rejects a different owner and changes nothing", async () => {
      const { service, repository, booking } = await makeFixture();

      await expectDomainError(
        service.cancelBooking(booking.reference, { userId: "user-2" }),
        ErrorCode.FORBIDDEN,
      );

      assert.equal((await repository.getBooking(booking.reference)).status, "pending");
      assert.equal(await seatsLeft(repository), GENERAL.capacity - 2);
    });

    it("rejects an unknown reference", async () => {
      const { service } = await makeFixture();

      await expectDomainError(
        service.cancelBooking("NOSUCHREF", { userId: "user-1" }),
        ErrorCode.NOT_FOUND,
      );
    });

    it("rejects invalid options shapes instead of throwing a TypeError", async () => {
      const { service, booking } = await makeFixture();

      for (const options of [null, [], "options", 42, undefined]) {
        await expectDomainError(
          service.cancelBooking(booking.reference, options),
          ErrorCode.VALIDATION,
        );
      }
    });

    it("rejects a missing, blank or non-string user id", async () => {
      const { service, repository, booking } = await makeFixture();

      for (const userId of [undefined, "", "   ", 123, null]) {
        await expectDomainError(
          service.cancelBooking(booking.reference, { userId }),
          ErrorCode.VALIDATION,
        );
      }

      assert.equal((await repository.getBooking(booking.reference)).status, "pending");
    });
  });

  // -------------------------------------------------------------------------
  // In-flight guard
  // -------------------------------------------------------------------------

  describe("in-flight guard", () => {
    it("lets only one of two simultaneous payments reach the gateway", async () => {
      const gateway = makeControllableGateway();
      const { service, repository, booking } = await makeFixture({ gateway });

      const first = service.payBooking(booking.reference, {
        userId: "user-1",
        cardToken: "tok_success",
      });
      await gateway.started;

      await expectDomainError(
        service.payBooking(booking.reference, {
          userId: "user-1",
          cardToken: "tok_success",
        }),
        ErrorCode.INVALID_STATE,
      );

      assert.equal(gateway.calls.length, 1, "only the first reached the gateway");

      gateway.succeed();
      const paid = await first;
      assert.equal(paid.status, "paid");

      await expectDomainError(
        service.payBooking(booking.reference, {
          userId: "user-1",
          cardToken: "tok_success",
        }),
        ErrorCode.INVALID_TRANSITION,
      );
      assert.equal(gateway.calls.length, 1);
      assert.equal(await seatsLeft(repository), GENERAL.capacity - 2);
    });

    it("rejects a cancellation while a payment is in progress", async () => {
      const gateway = makeControllableGateway();
      const { service, repository, booking } = await makeFixture({ gateway });

      const payment = service.payBooking(booking.reference, {
        userId: "user-1",
        cardToken: "tok_success",
      });
      await gateway.started;

      await expectDomainError(
        service.cancelBooking(booking.reference, { userId: "user-1" }),
        ErrorCode.INVALID_STATE,
      );

      gateway.succeed();
      const paid = await payment;

      assert.equal(paid.status, "paid");
      assert.equal((await repository.getBooking(booking.reference)).status, "paid");
      assert.equal(await seatsLeft(repository), GENERAL.capacity - 2);
    });

    it("rejects a payment while a cancellation is in progress", async () => {
      const { repository, inner, releaseCancel } = makeSlowCancelRepository();
      const gateway = spyGateway();
      const service = createBookingService(repository, gateway);

      const event = await makePublishedEvent(inner);
      const booking = await repository.createBooking({
        userId: "user-1",
        eventId: event.id,
        tierName: GENERAL.name,
        quantity: 2,
      });

      const cancelling = service.cancelBooking(booking.reference, {
        userId: "user-1",
      });
      await new Promise((resolve) => setImmediate(resolve));

      await expectDomainError(
        service.payBooking(booking.reference, {
          userId: "user-1",
          cardToken: "tok_success",
        }),
        ErrorCode.INVALID_STATE,
      );

      assert.equal(gateway.calls.length, 0);

      releaseCancel();
      const cancelled = await cancelling;

      assert.equal(cancelled.status, "cancelled");
      assert.equal(await seatsLeft(inner), GENERAL.capacity);
    });

    it("releases the guard when the paid transition fails", async () => {
      const pending = {
        reference: "REF12345",
        userId: "user-1",
        amountCents: 1000,
        status: "pending",
      };
      let writes = 0;

      const repository = {
        async getBooking() {
          return { ...pending };
        },
        async transitionBooking(reference, { to }) {
          writes += 1;
          if (writes === 1) {
            throw new Error("repository write failed");
          }
          pending.status = to;
          return { ...pending };
        },
      };

      const charges = [];
      const gateway = {
        async charge() {
          charges.push({});
          return { success: true };
        },
      };

      const service = createBookingService(repository, gateway);

      await expectAnyError(
        service.payBooking("REF12345", {
          userId: "user-1",
          cardToken: "tok_success",
        }),
      );

      const paid = await service.payBooking("REF12345", {
        userId: "user-1",
        cardToken: "tok_success",
      });

      assert.equal(paid.status, "paid", "the guard was released");
      assert.equal(charges.length, 2);
    });
  });
});
