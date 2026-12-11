// src/services/bookingService.js
//
// Build 4 Step 5 — booking use cases.
//
// The service receives the repository and the payment gateway as arguments
// (dependency injection). It never imports the memory repository, the mock
// gateway or anything from src/http/, so the same code works with a real
// database and a real provider later.
//
// What lives here, because no lower layer can express it:
//   - who is asking (a booking may only be paid or cancelled by its owner),
//   - which states this build allows (only pending bookings may be paid or
//     cancelled, even though the state machine allows more),
//   - mutual exclusion: one payment or cancellation per booking at a time.
//
// Everything else is delegated: pricing, seat accounting and status moves are
// domain rules, reached through the repository.
//
// No locks and no transactions: Build 4 is a single process. The in-flight
// Set below is enough because Node runs one function at a time between
// awaits. It is per service instance, so Step 6 must create exactly one
// booking service for the server.

import { DomainError, ErrorCode } from "../domain/errors.js";

/**
 * Reject anything that is not a plain object before its fields are read.
 * Arrays and null are objects to typeof, so they are checked explicitly.
 *
 * The prototype check rejects objects that carry their own behaviour, such as
 * a Date, a Map or an instance of a class: those are objects to typeof but they
 * are not plain data. An object created with Object.create(null) has no
 * prototype at all, so it stays allowed.
 *
 * @param {unknown} value
 * @param {string} label - used in the error message
 * @throws {DomainError} VALIDATION
 */
function assertPlainObject(value, label) {
  const prototype =
    value !== null && typeof value === "object"
      ? Object.getPrototypeOf(value)
      : undefined;

  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    (prototype !== Object.prototype && prototype !== null)
  ) {
    throw new DomainError(`${label} must be an object`, ErrorCode.VALIDATION);
  }
}

/**
 * Every use case here needs to know who is asking. A missing or blank id is
 * invalid input, not an authorisation decision.
 *
 * @param {unknown} userId
 * @throws {DomainError} VALIDATION
 */
function requireUserId(userId) {
  if (typeof userId !== "string" || userId.trim() === "") {
    throw new DomainError(
      "a non-blank userId is required",
      ErrorCode.VALIDATION,
    );
  }
}

/**
 * Build the booking use cases.
 *
 * @param {{
 *   createBooking: Function,
 *   getBooking: Function,
 *   getEvent: Function,
 *   listBookingsByUser: Function,
 *   transitionBooking: Function,
 *   cancelBooking: Function,
 * }} repository - injected, never imported here
 * @param {{ charge: (input: { amountCents: number, cardToken: string }) => Promise<{ success: boolean }> }} paymentGateway
 */
export function createBookingService(repository, paymentGateway) {
  // Booking references with a payment or cancellation in progress. Checked
  // and filled without an await in between, so two requests cannot both win.
  const inFlight = new Set();

  return {
    /**
     * Book seats for one user.
     *
     * Quantity, tier existence, seat availability and pricing remain domain
     * rules; the service only insists that a caller is identified.
     *
     * @param {{ userId: string, eventId: string, tierName: string, quantity: number }} input
     * @returns {Promise<object>} the pending booking
     * @throws {DomainError} VALIDATION, NOT_FOUND or SOLD_OUT
     */
    async createBooking(input) {
      assertPlainObject(input, "booking");

      const { userId, eventId, tierName, quantity } = input;
      requireUserId(userId);

      return repository.createBooking({
        userId,
        eventId,
        tierName,
        quantity,
      });
    },

    /**
     * List one user's bookings, with the event title on each row.
     *
     * The repository does the scoping: it filters by the supplied user id and
     * joins each booking to its event, so this method only checks that a caller
     * is identified and passes the answer through. No filtering happens here,
     * because a second filter in JavaScript would be a second place to get the
     * S13 privacy rule wrong.
     *
     * The result is oldest first (creation order), so a caller that wants the
     * newest first can reverse a copy of it.
     *
     * @param {string} userId - the authenticated user's id, never a request value
     * @returns {Promise<object[]>} that user's bookings, each with eventTitle
     * @throws {DomainError} VALIDATION when the user id is missing or blank
     */
    async listBookings(userId) {
      requireUserId(userId);

      return repository.listBookingsByUser(userId);
    },

    /**
     * Read one booking, but only for the person who made it.
     *
     * The order is the same one payBooking and cancelBooking use, and it is the
     * order that matters: existence first, ownership second. An unknown
     * reference is NOT_FOUND; a reference that exists but belongs to someone
     * else is FORBIDDEN. Swapping those two would tell a stranger whether a
     * reference exists, which is exactly what S13 forbids.
     *
     * The event is read only after ownership has passed, so a stranger cannot
     * learn an event title through somebody else's reference. eventTitle is
     * added to a new object; the stored booking is never changed.
     *
     * @param {string} reference
     * @param {{ userId: string }} options
     * @returns {Promise<object>} the booking with eventTitle added
     * @throws {DomainError} VALIDATION, NOT_FOUND or FORBIDDEN
     */
    async getBookingForUser(reference, options) {
      assertPlainObject(options, "booking read options");

      const { userId } = options;
      requireUserId(userId);

      const booking = await repository.getBooking(reference);
      if (!booking) {
        throw new DomainError("booking not found", ErrorCode.NOT_FOUND);
      }

      if (booking.userId !== userId) {
        throw new DomainError(
          "only the person who made the booking can read it",
          ErrorCode.FORBIDDEN,
        );
      }

      const event = await repository.getEvent(booking.eventId);
      const eventTitle =
        event && typeof event.title === "string" ? event.title : null;

      return { ...booking, eventTitle };
    },

    /**
     * Pay for a pending booking with a mock card token.
     *
     * Order matters:
     *   1. validate the caller, before any lookup,
     *   2. the booking must exist,
     *   3. only its owner may pay,
     *   4. only a pending booking may be paid,
     *   5. only one payment or cancellation per booking at a time,
     *   6. charge the gateway, then move the booking pending -> paid.
     *
     * Nothing is written when the card is declined or the gateway fails: the
     * booking stays pending and the owner may try again.
     *
     * @param {string} reference
     * @param {{ userId: string, cardToken: string }} options
     * @returns {Promise<object>} the paid booking
     * @throws {DomainError} VALIDATION, NOT_FOUND, FORBIDDEN,
     *   INVALID_TRANSITION, INVALID_STATE or PAYMENT_DECLINED
     */
    async payBooking(reference, options) {
      assertPlainObject(options, "payment options");

      const { userId, cardToken } = options;
      requireUserId(userId);

      const booking = await repository.getBooking(reference);
      if (!booking) {
        throw new DomainError("booking not found", ErrorCode.NOT_FOUND);
      }

      if (booking.userId !== userId) {
        throw new DomainError(
          "only the person who made the booking can pay for it",
          ErrorCode.FORBIDDEN,
        );
      }

      if (booking.status !== "pending") {
        throw new DomainError(
          `cannot pay a booking that is "${booking.status}"`,
          ErrorCode.INVALID_TRANSITION,
        );
      }

      if (inFlight.has(reference)) {
        throw new DomainError(
          "a payment or cancellation for this booking is already in progress",
          ErrorCode.INVALID_STATE,
        );
      }

      inFlight.add(reference);
      try {
        const result = await paymentGateway.charge({
          amountCents: booking.amountCents,
          cardToken,
        });

        // Anything that is not a plain object with its own boolean success
        // field is a broken gateway, not a decline. Arrays are rejected even
        // when someone puts a success property on one. Fail safely and never
        // mark the booking paid.
        if (
          result === null ||
          typeof result !== "object" ||
          Array.isArray(result) ||
          !Object.hasOwn(result, "success") ||
          typeof result.success !== "boolean"
        ) {
          throw new Error("payment gateway returned an unexpected response");
        }

        if (result.success !== true) {
          throw new DomainError("card was declined", ErrorCode.PAYMENT_DECLINED);
        }

        return await repository.transitionBooking(reference, {
          from: "pending",
          to: "paid",
        });
      } finally {
        // Released on every path: success, decline, unknown token, gateway
        // error, malformed response or a failed status write.
        inFlight.delete(reference);
      }
    },

    /**
     * Cancel a pending booking and give its seats back.
     *
     * The repository's cancelBooking() is the only cancellation path because
     * it restores tier.sold. The domain helper would also cancel a paid
     * booking, so the service restricts this build to pending bookings.
     *
     * @param {string} reference
     * @param {{ userId: string }} options
     * @returns {Promise<object>} the cancelled booking
     * @throws {DomainError} VALIDATION, NOT_FOUND, FORBIDDEN or INVALID_STATE
     */
    async cancelBooking(reference, options) {
      assertPlainObject(options, "cancellation options");

      const { userId } = options;
      requireUserId(userId);

      const booking = await repository.getBooking(reference);
      if (!booking) {
        throw new DomainError("booking not found", ErrorCode.NOT_FOUND);
      }

      if (booking.userId !== userId) {
        throw new DomainError(
          "only the person who made the booking can cancel it",
          ErrorCode.FORBIDDEN,
        );
      }

      if (booking.status !== "pending") {
        throw new DomainError(
          "only pending bookings can be cancelled",
          ErrorCode.INVALID_STATE,
        );
      }

      if (inFlight.has(reference)) {
        throw new DomainError(
          "a payment or cancellation for this booking is already in progress",
          ErrorCode.INVALID_STATE,
        );
      }

      inFlight.add(reference);
      try {
        return await repository.cancelBooking(reference);
      } finally {
        inFlight.delete(reference);
      }
    },
  };
}
