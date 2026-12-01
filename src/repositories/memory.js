// src/repositories/memory.js
//
// Build 4 Step 3 — the memory repository.
//
// This module is the only door between the application and stored data. It
// wraps the store and the rules that already live in src/domain/inventory.js,
// so no business rule is written twice: validation, pricing, seat
// accounting, publishing rules and cancellation all delegate to the domain.
//
// Layer note: docs/architecture.md draws data below rules. For now the store
// lives in inventory.js, so this adapter deliberately depends on the domain
// instead of moving storage out of it. When a real database arrives the
// domain rules can move above this file without any service changing.
//
// Two conventions are stated once here rather than guessed at call sites:
//   1. Read methods return null when a record is missing. Write methods throw
//      the appropriate DomainError.
//   2. Every returned record is a deep copy (structuredClone). A caller can
//      therefore change what it received without changing stored data. If a
//      change must last, it has to go through a method on this repository.
//
// Every method is async because services must not care whether data comes
// from memory, a file or a database. No method contains an await: the whole
// body runs in one turn of the event loop, which is what makes the status
// compare-and-set in transitionBooking atomic for this single-process app.
// Locks and transactions are deliberately out of scope for Build 4.

import { DomainError, ErrorCode } from "../domain/errors.js";
import { assertTransition } from "../domain/bookingStateMachine.js";
import * as inventory from "../domain/inventory.js";

/**
 * Deep-copy a record. structuredClone is built into Node; it copies nested
 * arrays and objects, so nested tiers cannot leak a reference to the store.
 *
 * @template T
 * @param {T} record
 * @returns {T}
 */
function clone(record) {
  return structuredClone(record);
}

/**
 * Deep-copy a record that may be absent. Reads answer null, never undefined,
 * so callers only have one "missing" value to check.
 *
 * @template T
 * @param {T | undefined | null} record
 * @returns {T | null}
 */
function cloneOrNull(record) {
  return record === undefined || record === null ? null : structuredClone(record);
}

/**
 * Build a repository over an in-memory store.
 *
 * A new store is created when none is passed, so two factories never share
 * data. Tests pass their own store so they can prove that a failed call
 * changed nothing.
 *
 * @param {ReturnType<typeof inventory.createStore>} [store]
 */
export function createMemoryRepository(store = inventory.createStore()) {
  return {
    // -----------------------------------------------------------------------
    // Events
    // -----------------------------------------------------------------------

    /**
     * Validate and save a new draft event.
     *
     * @param {{ title: string, city: string, venue?: string, date: string }} event
     * @returns {Promise<object>} the saved event (unpublished, no tiers)
     * @throws {DomainError} VALIDATION for a blank title/city/venue or a bad date
     */
    async createEvent(event) {
      return clone(inventory.createEvent(store, event));
    },

    /**
     * Read one event, including its tiers.
     *
     * @param {string} eventId
     * @returns {Promise<object | null>} null when the event does not exist
     */
    async getEvent(eventId) {
      return cloneOrNull(store.events.get(eventId));
    },

    /**
     * Add a ticket tier to an existing event.
     *
     * @param {string} eventId
     * @param {{ name: string, priceCents: number, capacity: number }} tier
     * @returns {Promise<object>} the new tier (sold starts at 0)
     * @throws {DomainError} NOT_FOUND without the event, VALIDATION for bad
     *   input or a duplicate tier name on that event
     */
    async addTier(eventId, tier) {
      return clone(inventory.addTier(store, eventId, tier));
    },

    /**
     * Read one tier by id.
     *
     * @param {string} eventId
     * @param {string} tierId
     * @returns {Promise<object | null>} null when the event or tier is missing
     */
    async getTier(eventId, tierId) {
      const event = store.events.get(eventId);
      if (!event) {
        return null;
      }

      const tier = event.tiers.find((candidate) => candidate.id === tierId);
      return cloneOrNull(tier);
    },

    /**
     * Publish an event so it appears in public listings.
     *
     * @param {string} eventId
     * @returns {Promise<object>} the published event
     * @throws {DomainError} NOT_FOUND without the event, INVALID_STATE when
     *   it has no ticket tiers
     */
    async publishEvent(eventId) {
      return clone(inventory.publishEvent(store, eventId));
    },

    /**
     * Unpublish an event so it disappears from public listings.
     *
     * @param {string} eventId
     * @returns {Promise<object>} the unpublished event
     * @throws {DomainError} NOT_FOUND without the event
     */
    async unpublishEvent(eventId) {
      return clone(inventory.unpublishEvent(store, eventId));
    },

    /**
     * List public event summaries (search, filtering and sorting happen in
     * src/domain/eventSearch.js, not here).
     *
     * @param {{ publishedOnly?: boolean }} [options]
     * @returns {Promise<object[]>} a new array of new summary objects
     */
    async listEventSummaries(options = {}) {
      return clone(inventory.listEventSummaries(store, options));
    },

    // -----------------------------------------------------------------------
    // Bookings
    // -----------------------------------------------------------------------

    /**
     * Book seats, owned by one user.
     *
     * The userId is checked before bookTickets runs, so a booking with no
     * owner cannot silently take seats. It is stored exactly as supplied,
     * because ownership checks later compare it for equality.
     *
     * Whether the event is published, and whether this user may book, are
     * service decisions. Ownership is written once here; no method changes it.
     *
     * @param {{ userId: string, eventId: string, tierName: string, quantity: number }} input
     * @returns {Promise<object>} the pending booking
     * @throws {DomainError} VALIDATION for a missing userId or bad quantity,
     *   NOT_FOUND for an unknown event/tier, SOLD_OUT when seats are short
     */
    async createBooking({ userId, eventId, tierName, quantity } = {}) {
      if (typeof userId !== "string" || userId.trim() === "") {
        throw new DomainError(
          "booking must have a non-blank userId",
          ErrorCode.VALIDATION,
        );
      }

      const booking = inventory.bookTickets(
        store,
        eventId,
        tierName,
        quantity,
      );

      booking.userId = userId;
      return clone(booking);
    },

    /**
     * Look a booking up by its reference code. The store keys bookings by
     * reference, so this is a single Map lookup, not a scan.
     *
     * @param {string} reference
     * @returns {Promise<object | null>} null when no such booking exists
     */
    async getBooking(reference) {
      return cloneOrNull(store.bookings.get(reference));
    },

    /**
     * Move a booking from one status to another, but only if it really is in
     * the status the caller expected.
     *
     * The order matters:
     *   1. the booking must exist (NOT_FOUND),
     *   2. the move itself must be legal in the state machine
     *      (INVALID_TRANSITION, e.g. pending -> refunded),
     *   3. the stored status must equal "from" (INVALID_TRANSITION), so a
     *      second caller cannot move a booking someone else already moved.
     *
     * This protects the status. It does not by itself stop a service from
     * calling the payment gateway twice; the in-flight payment guard belongs
     * to bookingService.
     *
     * A move to "cancelled" is always refused. Cancelling must go through
     * cancelBooking, which also gives the seats back to the tier; a
     * status-only move would leave tier.sold too high and quietly lose
     * available seats.
     *
     * @param {string} reference
     * @param {{ from: string, to: string }} move
     * @returns {Promise<object>} the updated booking
     * @throws {DomainError} NOT_FOUND or INVALID_TRANSITION
     */
    async transitionBooking(reference, { from, to } = {}) {
      const booking = store.bookings.get(reference);
      if (!booking) {
        throw new DomainError("booking not found", ErrorCode.NOT_FOUND);
      }

      if (to === "cancelled") {
        throw new DomainError(
          "cancelling must use cancelBooking so seats are restored",
          ErrorCode.INVALID_TRANSITION,
        );
      }

      assertTransition(from, to);

      if (booking.status !== from) {
        throw new DomainError(
          `booking is "${booking.status}", not "${from}"`,
          ErrorCode.INVALID_TRANSITION,
        );
      }

      booking.status = to;
      return clone(booking);
    },

    /**
     * Cancel a booking and give its seats back to the tier.
     *
     * The "unpaid bookings only" rule for Build 4 is a service rule and is
     * not duplicated here; this delegates to the domain cancellation.
     *
     * @param {string} reference
     * @returns {Promise<object>} the cancelled booking
     * @throws {DomainError} NOT_FOUND or INVALID_STATE when already cancelled
     */
    async cancelBooking(reference) {
      return clone(inventory.cancelBooking(store, reference));
    },
  };
}
