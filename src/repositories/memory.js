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
    async createEvent(event, organizerId = null) {
      const created = inventory.createEvent(store, event, organizerId);
      // Newly created events have no image yet. Keep the field present and
      // null, so every event object has the same shape.
      if (created.imagePath === undefined) {
        created.imagePath = null;
      }
      if (created.imageAlt === undefined) {
        created.imageAlt = null;
      }
      return clone(created);
    },

    /**
     * List every event owned by one organizer, including unpublished drafts.
     *
     * @param {string} ownerId
     * @returns {Promise<object[]>} a new array of cloned events
     */
    async listEventsByOwner(ownerId) {
      const owned = [];
      for (const event of store.events.values()) {
        if (event.organizerId === ownerId) {
          const copy = clone(event);
          if (copy.imagePath === undefined) {
            copy.imagePath = null;
          }
          if (copy.imageAlt === undefined) {
            copy.imageAlt = null;
          }
          owned.push(copy);
        }
      }
      return owned;
    },

    /**
     * Read one event, including its tiers.
     *
     * @param {string} eventId
     * @returns {Promise<object | null>} null when the event does not exist
     */
    async getEvent(eventId) {
      const event = store.events.get(eventId);
      if (event === undefined || event === null) {
        return null;
      }
      const copy = clone(event);
      if (copy.imagePath === undefined) {
        copy.imagePath = null;
      }
      if (copy.imageAlt === undefined) {
        copy.imageAlt = null;
      }
      return copy;
    },

    /**
     * Store an image reference and alt text on an existing event.
     *
     * Only event data is stored here. File handling belongs to the upload
     * route, not to this repository.
     *
     * @param {string} eventId
     * @param {string | null} imagePath
     * @param {string | null} imageAlt
     * @returns {Promise<object>} the updated event
     * @throws {DomainError} NOT_FOUND when the event does not exist
     */
    async updateEventImage(eventId, imagePath, imageAlt) {
      const event = store.events.get(eventId);
      if (event === undefined || event === null) {
        throw new DomainError("event not found", ErrorCode.NOT_FOUND);
      }

      event.imagePath = imagePath === undefined ? null : imagePath;
      event.imageAlt = imageAlt === undefined ? null : imageAlt;

      const copy = clone(event);
      if (copy.imagePath === undefined) {
        copy.imagePath = null;
      }
      if (copy.imageAlt === undefined) {
        copy.imageAlt = null;
      }
      return copy;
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
      const event = inventory.publishEvent(store, eventId);
      const copy = clone(event);
      if (copy.imagePath === undefined) {
        copy.imagePath = null;
      }
      if (copy.imageAlt === undefined) {
        copy.imageAlt = null;
      }
      return copy;
    },

    /**
     * Unpublish an event so it disappears from public listings.
     *
     * @param {string} eventId
     * @returns {Promise<object>} the unpublished event
     * @throws {DomainError} NOT_FOUND without the event
     */
    async unpublishEvent(eventId) {
      const event = inventory.unpublishEvent(store, eventId);
      const copy = clone(event);
      if (copy.imagePath === undefined) {
        copy.imagePath = null;
      }
      if (copy.imageAlt === undefined) {
        copy.imageAlt = null;
      }
      return copy;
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
    // Users
    // -----------------------------------------------------------------------

    /**
     * Create a user with the given id, email, password hash and role.
     *
     * Email uniqueness is case-insensitive. A null email is allowed for more
     * than one user, because booking-time users have no email.
     *
     * @param {{ id: string, email: string | null, passwordHash: string | null, role: string }} input
     * @returns {Promise<object>} the created user
     * @throws {DomainError} VALIDATION for an invalid role, EMAIL_TAKEN for a
     *   duplicate email
     */
    async createUser({ id, name = null, email, passwordHash, role } = {}) {
      if (typeof id !== "string" || id.trim() === "") {
        throw new DomainError("user id must be a non-blank string", ErrorCode.VALIDATION);
      }
      if (name !== null && typeof name !== "string") {
        throw new DomainError("user name must be a string or null", ErrorCode.VALIDATION);
      }
      if (typeof name === "string" && name.trim() === "") {
        throw new DomainError("user name must not be blank", ErrorCode.VALIDATION);
      }
      if (email !== null && typeof email !== "string") {
        throw new DomainError("user email must be a string or null", ErrorCode.VALIDATION);
      }
      if (passwordHash !== null && typeof passwordHash !== "string") {
        throw new DomainError("user password hash must be a string or null", ErrorCode.VALIDATION);
      }

      const allowedRoles = ["attendee", "organizer", "staff"];
      if (!allowedRoles.includes(role)) {
        throw new DomainError("invalid user role", ErrorCode.VALIDATION);
      }

      if (store.users.has(id)) {
        throw new DomainError("user id already exists", ErrorCode.VALIDATION);
      }

      if (email !== null) {
        const normalizedEmail = email.toLowerCase();
        for (const existing of store.users.values()) {
          if (
            existing.email !== null &&
            typeof existing.email === "string" &&
            existing.email.toLowerCase() === normalizedEmail
          ) {
            throw new DomainError("email is already in use", ErrorCode.EMAIL_TAKEN);
          }
        }
      }

      const user = {
        id,
        name,
        email,
        passwordHash,
        role,
        created: new Date().toISOString(),
      };

      store.users.set(id, user);
      return clone(user);
    },

    /**
     * Look up a user by email, ignoring case.
     *
     * @param {string} email
     * @returns {Promise<object | null>} null when no such user exists
     */
    async getUserByEmail(email) {
      if (typeof email !== "string") {
        return null;
      }

      const normalizedEmail = email.toLowerCase();
      for (const user of store.users.values()) {
        if (
          typeof user.email === "string" &&
          user.email.toLowerCase() === normalizedEmail
        ) {
          return clone(user);
        }
      }
      return null;
    },

    /**
     * Look up a user by id.
     *
     * @param {string} id
     * @returns {Promise<object | null>} null when no such user exists
     */
    async getUserById(id) {
      return cloneOrNull(store.users.get(id));
    },

    /**
     * Create a minimal attendee user if one does not already exist.
     *
     * Existing users are returned unchanged.
     *
     * @param {string} id
     * @returns {Promise<object>} the user (existing or newly created)
     */
    async ensureUser(id) {
      if (typeof id !== "string" || id.trim() === "") {
        throw new DomainError("user id must be a non-blank string", ErrorCode.VALIDATION);
      }

      const existing = store.users.get(id);
      if (existing) {
        return clone(existing);
      }

      const user = {
        id,
        name: null,
        email: null,
        passwordHash: null,
        role: "attendee",
        created: new Date().toISOString(),
      };

      store.users.set(id, user);
      return clone(user);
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

      await this.ensureUser(userId);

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
     * List one user's bookings, in creation order.
     *
     * The store keys bookings by reference, so this walks the Map's values and
     * keeps the rows whose userId matches exactly. Map values come back in the
     * order they were inserted, which is the order the bookings were created,
     * so nothing needs sorting. That order is the same one SQLite produces with
     * ORDER BY rowid, which keeps the two repositories interchangeable.
     *
     * Each row is a deep copy, like every other read in this file. eventTitle is
     * added to the copy only: the stored booking keeps its existing shape, so
     * the create, pay and cancel responses do not change. A booking whose event
     * is somehow missing still comes back, with eventTitle null.
     *
     * @param {string} userId
     * @returns {Promise<object[]>} that user's bookings, each with eventTitle
     */
    async listBookingsByUser(userId) {
      const bookings = [];

      for (const booking of store.bookings.values()) {
        if (booking.userId !== userId) {
          continue;
        }

        const event = store.events.get(booking.eventId);

        bookings.push({
          ...clone(booking),
          eventTitle: event ? event.title : null,
        });
      }

      return bookings;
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
