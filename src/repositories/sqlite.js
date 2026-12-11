// src/repositories/sqlite.js
// Build 5 Step 4A/4B — the SQLite repository, events and bookings.
//
// This module is the second implementation of the repository interface that
// src/repositories/memory.js already provides. Both answer the same seven
// event methods with the same return shapes, so a service cannot tell which
// one it was given. That is the whole point of the repository layer.
//
// Three rules were kept exactly as they are in memory.js:
//   1. Read methods return null when a record is missing. Write methods throw
//      a DomainError with an existing ErrorCode.
//   2. Every returned record is a fresh object, built here from database
//      rows. Nothing the caller holds is a live reference to stored data
//      (a database row is a copy anyway, but building a new object means a
//      caller cannot be handed a node:sqlite row by accident).
//   3. The business rules come from src/domain/inventory.js. Validation,
//      trimming, the duplicate tier-name rule and the "no tiers, no
//      publishing" rule are not rewritten here.
//
// Every value is sent as a "?" placeholder. SQL text is never built by
// joining values into it, so a value can never become part of the statement.
//
// createBooking used to be unsafe: it read how many seats were left, decided
// from that number, and only then wrote a count computed from that same stale
// number, so fifty callers could each take the last seat. Build 5 fixed it.
// Seat reservation is now one conditional UPDATE whose WHERE clause tests the
// live row, so the database itself decides whether there is room and that
// decision cannot be separated from the write. See the comment on the method.
//
// The methods are async even though no method awaits anything, so they match
// memory.js and the services keep working with either repository.

import { DomainError, ErrorCode } from "../domain/errors.js";
import { assertTransition } from "../domain/bookingStateMachine.js";
import { newId, newReference } from "../domain/ids.js";
import {
  assertTicketQuantity,
  normalizeEventInput,
  priceFor,
  validateNewTier,
} from "../domain/inventory.js";

// SQLite reports failures as an Error with a numeric `errcode`. The low byte
// of that number is the general result code; 19 means "constraint failed".
// The rest of the number says which constraint, and only those exact codes
// are translated into DomainError below — anything else is a real bug and is
// rethrown untouched.
const SQLITE_CONSTRAINT = 19;
const SQLITE_CONSTRAINT_UNIQUE = 2067;
const SQLITE_CONSTRAINT_FOREIGNKEY = 787;
const SQLITE_CONSTRAINT_PRIMARYKEY = 1555;

// A reference is 8 characters from a 32-character alphabet, so a clash is
// about one in a thousand million. It is handled anyway: `reference` is
// UNIQUE, and a clash means "make another code", never "tell the customer
// no". Up to three fresh codes after the first attempt, then give up and
// report the real error.
const MAX_REFERENCE_RETRIES = 3;

/**
 * The general result code of a node:sqlite error, or undefined if this is not
 * a database error at all.
 *
 * @param {unknown} error
 * @returns {number | undefined}
 */
function constraintKind(error) {
  const errcode = error && typeof error.errcode === "number" ? error.errcode : undefined;
  if (errcode === undefined || (errcode & 0xff) !== SQLITE_CONSTRAINT) {
    return undefined;
  }
  return errcode;
}

/**
 * True when the error is the users_email_ci unique-index violation.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
function isUsersEmailUniqueViolation(error) {
  if (constraintKind(error) !== SQLITE_CONSTRAINT_UNIQUE) {
    return false;
  }
  const text = String(error?.message ?? error?.errstr ?? "");
  return text.includes("users_email_ci");
}

/**
 * Turn a stored event row plus its tier rows into the object the rest of the
 * application already expects.
 *
 * Two shapes are fixed here and must not drift:
 *   - published is stored as 0/1 because SQLite has no boolean type, and is
 *     handed back as true/false.
 *   - dates are returned exactly as stored, never trimmed or reformatted, so
 *     surrounding whitespace survives the round trip the way it does in
 *     memory.js.
 *
 * @param {object} row
 * @param {object[]} tierRows
 * @returns {object}
 */
function toEvent(row, tierRows) {
  return {
    id: row.id,
    title: row.title,
    city: row.city,
    venue: row.venue,
    date: row.date,
    published: row.published === 1,
    tiers: tierRows.map(toTier),
    organizerId: row.organizer_id,
    imagePath: row.image_path === undefined ? null : row.image_path,
    imageAlt: row.image_alt === undefined ? null : row.image_alt,
  };
}

/**
 * Turn one users row into the object memory.js returns.
 *
 * @param {object} row
 * @returns {object}
 */
function toUser(row) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    passwordHash: row.password_hash,
    role: row.role,
    created: row.created,
  };
}

/**
 * Turn one ticket_tiers row into a tier object.
 *
 * The column names are snake_case and the object keys are camelCase; this is
 * the only place that translation happens.
 *
 * @param {object} row
 * @returns {{ id: string, name: string, priceCents: number, capacity: number, sold: number }}
 */
function toTier(row) {
  return {
    id: row.id,
    name: row.name,
    priceCents: row.price_cents,
    capacity: row.capacity,
    sold: row.sold,
  };
}

/**
 * Turn one bookings row into the object memory.js returns.
 *
 * The column names are snake_case and the object keys are camelCase; this is
 * the only place that translation happens. userId is last because memory.js
 * adds it last, and the services read these exact names.
 *
 * @param {object} row
 * @returns {object}
 */
function toBooking(row) {
  return {
    id: row.id,
    reference: row.reference,
    eventId: row.event_id,
    tierId: row.tier_id,
    tierName: row.tier_name,
    quantity: row.quantity,
    amountCents: row.amount_cents,
    status: row.status,
    created: row.created,
    userId: row.user_id,
  };
}

/**
 * Run a few statements as one all-or-nothing unit.
 *
 * BEGIN IMMEDIATE takes the write lock at once instead of at the first
 * write, so two writers cannot both start and only then discover the clash.
 * The work function must be synchronous: node:sqlite is synchronous, and an
 * await inside the transaction would hold the lock across other requests.
 *
 * If anything throws, every change made since BEGIN is undone by ROLLBACK and
 * the original error is rethrown. That is what stops a reserved seat from
 * surviving without its booking.
 *
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {() => T} work
 * @returns {T}
 * @template T
 */
function withWriteTransaction(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // If the transaction is already gone, the original error is still the
      // one worth reporting.
    }
    throw error;
  }
}

/**
 * Build a repository over an open SQLite connection.
 *
 * The connection is passed in, never opened here: src/db/connection.js owns
 * opening and it already applied the schema and turned foreign keys on. One
 * repository therefore uses one connection, and closing the database stays
 * the caller's decision.
 *
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {{ beforeBookingWrite?: (input: { eventId: string, tierName: string, quantity: number }) => Promise<void> }} [options]
    *   beforeBookingWrite is a test seam for the overselling demonstration. It
   *   is awaited once per createBooking, after the event and tier lookup and
   *   before the transaction, so all callers can be released together.
   *   Normal operation never passes it, so the server never pauses.
 */
export function createSqliteRepository(db, { beforeBookingWrite } = {}) {
  // Prepared once, at construction. Preparing a statement parses and plans
  // the SQL, so doing it here rather than on every call keeps the methods
  // short and the queries in one place.
  const insertEvent = db.prepare(`
    INSERT INTO events (id, title, city, venue, date, published, organizer_id)
    VALUES (?, ?, ?, ?, ?, 0, ?)
  `);
  const selectEvent = db.prepare(`
    SELECT id, title, city, venue, date, published, organizer_id,
           image_path, image_alt
    FROM events
    WHERE id = ?
  `);
  const selectAllEvents = db.prepare(`
    SELECT id, title, city, venue, date, published, organizer_id,
           image_path, image_alt
    FROM events
    ORDER BY rowid
  `);
  const selectTiersForEvent = db.prepare(`
    SELECT id, name, price_cents, capacity, sold
    FROM ticket_tiers
    WHERE event_id = ?
    ORDER BY rowid
  `);
  const selectTier = db.prepare(`
    SELECT id, name, price_cents, capacity, sold
    FROM ticket_tiers
    WHERE event_id = ? AND id = ?
  `);
  const selectTierByName = db.prepare(`
    SELECT id, name, price_cents, capacity, sold
    FROM ticket_tiers
    WHERE event_id = ? AND name = ?
  `);
  const insertTier = db.prepare(`
    INSERT INTO ticket_tiers (id, event_id, name, price_cents, capacity, sold)
    VALUES (?, ?, ?, ?, ?, 0)
  `);
  const countTiers = db.prepare(`
    SELECT COUNT(*) AS count FROM ticket_tiers WHERE event_id = ?
  `);
  const setPublished = db.prepare(`
    UPDATE events SET published = ? WHERE id = ?
  `);
  const updateEventImage = db.prepare(`
    UPDATE events
    SET image_path = ?, image_alt = ?
    WHERE id = ?
  `);
  const selectBooking = db.prepare(`
    SELECT id, reference, event_id, tier_id, tier_name, user_id,
           quantity, amount_cents, status, created
    FROM bookings
    WHERE reference = ?
  `);
  const selectBookingStatus = db.prepare(`
    SELECT status FROM bookings WHERE reference = ?
  `);
  // One statement for a whole user's list. The LEFT JOIN brings the event
  // title back with each booking, so there is no second query per row. b.rowid
  // is the insertion order, which is the order the bookings were created and
  // the same order the memory repository returns. The user id is a bound
  // parameter, never part of the SQL text, so it cannot change the statement.
  const selectBookingsByUser = db.prepare(`
    SELECT b.id, b.reference, b.event_id, b.tier_id, b.tier_name, b.user_id,
           b.quantity, b.amount_cents, b.status, b.created,
           e.title AS event_title
    FROM bookings b
    LEFT JOIN events e ON e.id = b.event_id
    WHERE b.user_id = ?
    ORDER BY b.rowid
  `);
  const selectUserById = db.prepare(`
    SELECT id, name, email, password_hash, role, created
    FROM users
    WHERE id = ?
  `);
  const selectUserByEmail = db.prepare(`
    SELECT id, name, email, password_hash, role, created
    FROM users
    WHERE lower(email) = lower(?)
  `);
  const insertUser = db.prepare(`
    INSERT INTO users (id) VALUES (?) ON CONFLICT(id) DO NOTHING
  `);
  const insertUserFull = db.prepare(`
    INSERT INTO users (id, name, email, password_hash, role)
    VALUES (?, ?, ?, ?, ?)
  `);
  // The seat reservation. Relative (`sold = sold + ?`) so it adds to the
  // stored count instead of replacing it, and conditional (`sold + ? <=
  // capacity`) so the row is only changed while it still has room. The
  // decision and the write are this one statement, which is what stops two
  // callers from both taking the last seat.
  const reserveSeats = db.prepare(`
    UPDATE ticket_tiers
    SET sold = sold + ?
    WHERE id = ? AND event_id = ? AND sold + ? <= capacity
  `);
  const insertBooking = db.prepare(`
    INSERT INTO bookings (id, reference, event_id, tier_id, tier_name, user_id,
                          quantity, amount_cents, status, created)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const transitionStatus = db.prepare(`
    UPDATE bookings SET status = ? WHERE reference = ? AND status = ?
  `);
  const cancelStatus = db.prepare(`
    UPDATE bookings SET status = 'cancelled'
    WHERE reference = ? AND status <> 'cancelled'
  `);
  const restoreSeats = db.prepare(`
    UPDATE ticket_tiers SET sold = sold - ? WHERE id = ? AND event_id = ?
  `);

  /**
   * Read one event with its tiers, or null.
   *
   * Shared by getEvent, publishEvent and unpublishEvent so all three answer
   * with exactly the same object.
   *
   * @param {string} eventId
   * @returns {object | null}
   */
  function readEvent(eventId) {
    const row = selectEvent.get(eventId);
    if (!row) {
      return null;
    }
    return toEvent(row, selectTiersForEvent.all(eventId));
  }

  /**
   * Throw NOT_FOUND the way memory.js does when an event is missing.
   *
   * @param {string} eventId
   * @returns {object} the raw row (used only to know it exists)
   */
  function requireEventRow(eventId) {
    const row = selectEvent.get(eventId);
    if (!row) {
      throw new DomainError("event not found", ErrorCode.NOT_FOUND);
    }
    return row;
  }

  /**
   * Insert a booking, making a fresh reference if the code is already taken.
   *
   * Only one failure is retried: SQLITE_CONSTRAINT_UNIQUE on the booking
   * insert. In this table that is the UNIQUE rule on `reference`; a clash on
   * the primary key comes back as a different code (1555), so it is not
   * retried. A CHECK violation, a foreign key failure or a closed database is
   * rethrown untouched, because retrying it would only hide a bug.
   *
   * The seat reservation already ran and is NOT repeated here: this function
   * only inserts the row, and the caller's transaction still covers both.
   *
   * @param {object} booking
   * @param {string} userId
   */
  function insertBookingWithRetry(booking, userId) {
    let retries = 0;

    for (;;) {
      try {
        insertBooking.run(
          booking.id,
          booking.reference,
          booking.eventId,
          booking.tierId,
          booking.tierName,
          userId,
          booking.quantity,
          booking.amountCents,
          booking.status,
          booking.created,
        );
        return;
      } catch (error) {
        const unique = constraintKind(error) === SQLITE_CONSTRAINT_UNIQUE;

        if (!unique || retries >= MAX_REFERENCE_RETRIES) {
          throw error;
        }

        retries += 1;
        booking.reference = newReference();
      }
    }
  }

  /**
   * Synchronous upsert used by both ensureUser and createBooking.
   *
   * @param {string} id
   * @returns {object}
   */
  function ensureUserRow(id) {
    insertUser.run(id);
    return toUser(selectUserById.get(id));
  }

  return {
    // -----------------------------------------------------------------------
    // Events
    // -----------------------------------------------------------------------

    /**
     * Validate and save a new draft event.
     *
     * normalizeEventInput does the checking and the trimming, so a blank
     * title/city, a bad date or a blank venue is rejected before any SQL
     * runs. published starts at 0 (draft) and the new event has no tiers,
     * both of which the INSERT states literally.
     *
     * @param {{ title: string, city: string, venue?: string, date: string }} event
     * @returns {Promise<object>} the saved event (unpublished, no tiers)
     * @throws {DomainError} VALIDATION for a blank title/city/venue or a bad date
     */
    async createEvent(event, organizerId = null) {
      const normalized = normalizeEventInput(event);

      if (organizerId !== null && organizerId !== undefined) {
        if (typeof organizerId !== "string" || organizerId.trim() === "") {
          throw new DomainError("user not found", ErrorCode.NOT_FOUND);
        }
      } else {
        organizerId = null;
      }

      const id = newId();

      try {
        insertEvent.run(
          id,
          normalized.title,
          normalized.city,
          normalized.venue,
          normalized.date,
          organizerId,
        );
      } catch (error) {
        if (constraintKind(error) === SQLITE_CONSTRAINT_FOREIGNKEY) {
          throw new DomainError("user not found", ErrorCode.NOT_FOUND);
        }
        throw error;
      }

      const row = selectEvent.get(id);
      return toEvent(row, []);
    },

    /**
     * Read one event, including its tiers.
     *
     * Tiers come back in the order they were added, which is what the memory
     * repository's array gives a caller.
     *
     * @param {string} eventId
     * @returns {Promise<object | null>} null when the event does not exist
     */
    async getEvent(eventId) {
      return readEvent(eventId);
    },

    /**
     * Add a ticket tier to an existing event.
     *
     * The order of the three checks is deliberate and matches memory.js:
     *   1. does the event exist? (NOT_FOUND beats a VALIDATION complaint
     *      about the tier, because the caller asked about a nonexistent
     *      event),
     *   2. validate the tier's own fields,
     *   3. is the name already used on this event?
     *
     * The UNIQUE (event_id, name) constraint in the schema is the safety net
     * for the same rule. SQLite compares it case-sensitively, exactly like
     * the memory repository's === comparison, so "Regular" and "regular" can
     * both exist. If the net is ever hit, the constraint failure is reported
     * as the same VALIDATION error the duplicate check throws, because that
     * is what it means.
     *
     * @param {string} eventId
     * @param {{ name: string, priceCents: number, capacity: number }} tier
     * @returns {Promise<object>} the new tier (sold starts at 0)
     * @throws {DomainError} NOT_FOUND without the event, VALIDATION for bad
     *   input or a duplicate tier name on that event
     */
    async addTier(eventId, tier) {
      requireEventRow(eventId);

      const normalized = validateNewTier(tier);

      if (selectTierByName.get(eventId, normalized.name)) {
        throw new DomainError(
          "tier name must be unique per event",
          ErrorCode.VALIDATION,
        );
      }

      const id = newId();

      try {
        insertTier.run(
          id,
          eventId,
          normalized.name,
          normalized.priceCents,
          normalized.capacity,
        );
      } catch (error) {
        const kind = constraintKind(error);

        if (kind === SQLITE_CONSTRAINT_UNIQUE) {
          throw new DomainError(
            "tier name must be unique per event",
            ErrorCode.VALIDATION,
          );
        }
        if (kind === SQLITE_CONSTRAINT_FOREIGNKEY) {
          throw new DomainError("event not found", ErrorCode.NOT_FOUND);
        }
        throw error;
      }

      return toTier(selectTier.get(eventId, id));
    },

    /**
     * Read one tier by id.
     *
     * Both the event and the tier are part of the WHERE clause, so a tier id
     * from a different event cannot leak through.
     *
     * @param {string} eventId
     * @param {string} tierId
     * @returns {Promise<object | null>} null when the event or tier is missing
     */
    async getTier(eventId, tierId) {
      const row = selectTier.get(eventId, tierId);
      return row ? toTier(row) : null;
    },

    /**
     * Publish an event so it appears in public listings.
     *
     * The "at least one tier" rule is the same rule memory.js gets from
     * inventory.publishEvent, including its message: an event nobody can buy
     * a ticket for is not publishable.
     *
     * @param {string} eventId
     * @returns {Promise<object>} the published event
     * @throws {DomainError} NOT_FOUND without the event, INVALID_STATE when
     *   it has no ticket tiers
     */
    async publishEvent(eventId) {
      requireEventRow(eventId);

      if (countTiers.get(eventId).count === 0) {
        throw new DomainError(
          "cannot publish an event with no ticket tiers",
          ErrorCode.INVALID_STATE,
        );
      }

      setPublished.run(1, eventId);
      return readEvent(eventId);
    },

    /**
     * Unpublish an event so it disappears from public listings.
     *
     * There is no extra rule: an event with no tiers or with tiers can both
     * be unpublished, which is what memory.js does too.
     *
     * @param {string} eventId
     * @returns {Promise<object>} the unpublished event
     * @throws {DomainError} NOT_FOUND without the event
     */
    async unpublishEvent(eventId) {
      requireEventRow(eventId);

      setPublished.run(0, eventId);
      return readEvent(eventId);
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
      requireEventRow(eventId);

      updateEventImage.run(
        imagePath === undefined ? null : imagePath,
        imageAlt === undefined ? null : imageAlt,
        eventId,
      );

      return readEvent(eventId);
    },

    /**
     * List event summaries (search, filtering and sorting happen in
     * src/domain/eventSearch.js, not here).
     *
     * The summary shape and its two calculated fields are copied from
     * memory.js's buildEventSummary on purpose, because a caller must not be
     * able to tell which repository it is using:
     *   - cheapestPriceCents is null when the event has no tiers,
     *   - seatsLeft is the sum of capacity - sold over the tiers, 0 with none.
     *
     * Rows come back in insertion order (ORDER BY rowid), which is the order
     * the memory store's Map values are read in.
     *
     * publishedOnly defaults to true and is only turned off by an explicit
     * false, so listEventSummaries({}) and listEventSummaries() are the same.
     *
     * @param {{ publishedOnly?: boolean }} [options]
     * @returns {Promise<object[]>} a new array of new summary objects
     */
    async listEventSummaries(options = {}) {
      const publishedOnly = options.publishedOnly !== false;
      const summaries = [];

      for (const row of selectAllEvents.all()) {
        if (publishedOnly && row.published !== 1) {
          continue;
        }

        const tiers = selectTiersForEvent.all(row.id);

        let cheapestPriceCents = null;
        let seatsLeft = 0;

        for (let i = 0; i < tiers.length; i++) {
          const tier = tiers[i];
          seatsLeft += tier.capacity - tier.sold;

          if (cheapestPriceCents === null || tier.price_cents < cheapestPriceCents) {
            cheapestPriceCents = tier.price_cents;
          }
        }

        summaries.push({
          id: row.id,
          title: row.title,
          venue: row.venue,
          city: row.city,
          date: row.date,
          cheapestPriceCents,
          seatsLeft,
          // A NULL column comes back as null, and a missing column as
          // undefined. Both become null, so the shape matches memory.js's
          // buildEventSummary exactly.
          imagePath: row.image_path === undefined ? null : row.image_path,
          imageAlt: row.image_alt === undefined ? null : row.image_alt,
        });
      }

      return summaries;
    },

    /**
     * List every event owned by one organizer, including unpublished drafts.
     *
     * @param {string} ownerId
     * @returns {Promise<object[]>} events in insertion order
     */
    async listEventsByOwner(ownerId) {
      const owned = [];
      for (const row of selectAllEvents.all()) {
        if (row.organizer_id === ownerId) {
          owned.push(toEvent(row, selectTiersForEvent.all(row.id)));
        }
      }
      return owned;
    },

    // -----------------------------------------------------------------------
    // Users
    // -----------------------------------------------------------------------

    /**
     * Create a user with the given id, email, password hash and role.
     *
     * @param {{ id: string, email: string | null, passwordHash: string | null, role: string }} input
     * @returns {Promise<object>} the created user
     * @throws {DomainError} VALIDATION for invalid input or a duplicate id,
     *   EMAIL_TAKEN for a duplicate email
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

      if (selectUserById.get(id)) {
        throw new DomainError("user id already exists", ErrorCode.VALIDATION);
      }
      if (email !== null && selectUserByEmail.get(email)) {
        throw new DomainError("email is already in use", ErrorCode.EMAIL_TAKEN);
      }

      try {
        insertUserFull.run(
          id,
          name,
          email,
          passwordHash,
          role,
        );
      } catch (error) {
        if (isUsersEmailUniqueViolation(error)) {
          throw new DomainError("email is already in use", ErrorCode.EMAIL_TAKEN);
        }
        if (constraintKind(error) === SQLITE_CONSTRAINT_PRIMARYKEY) {
          throw new DomainError("user id already exists", ErrorCode.VALIDATION);
        }
        throw error;
      }

      return toUser(selectUserById.get(id));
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
      const row = selectUserByEmail.get(email);
      return row ? toUser(row) : null;
    },

    /**
     * Look up a user by id.
     *
     * @param {string} id
     * @returns {Promise<object | null>} null when no such user exists
     */
    async getUserById(id) {
      const row = selectUserById.get(id);
      return row ? toUser(row) : null;
    },

    /**
     * Create a minimal attendee user if one does not already exist.
     *
     * @param {string} id
     * @returns {Promise<object>} the user (existing or newly created)
     */
    async ensureUser(id) {
      if (typeof id !== "string" || id.trim() === "") {
        throw new DomainError("user id must be a non-blank string", ErrorCode.VALIDATION);
      }

      return ensureUserRow(id);
    },

    // -----------------------------------------------------------------------
    // Bookings
    // -----------------------------------------------------------------------

    /**
     * Book seats, owned by one user.
     *
     * The checks run in memory.js's order and produce its exact messages:
     *   1. the owner id must be a non-blank string (the raw value is kept,
     *      untrimmed, because ownership is compared for equality later),
     *   2. the quantity must be a whole number from 1 to 10,
     *   3. the event must exist,
     *   4. the tier name must exist on that event.
     *
     * There is no fifth JavaScript check for seats, and that is the point: a
     * count read here and used here would be stale by the time it was written,
     * which is exactly the lost-update bug Build 5 exists to fix. The event and
     * tier reads are kept, but only for NOT_FOUND and for the booking's
     * metadata — nothing about availability is decided from `tier.sold`.
     *
     * The conditional UPDATE is the authority instead:
     *
     *   UPDATE ticket_tiers
     *   SET sold = sold + ?
     *   WHERE id = ? AND event_id = ? AND sold + ? <= capacity
     *
     * `sold = sold + ?` is relative, so it adds to the count stored at the
     * moment the row is written. The WHERE clause re-tests capacity in that
     * same statement, against that same live row. Because it is one statement,
     * no other writer can slip in between deciding and writing. Zero changed
     * rows means there was no room left, and the caller gets SOLD_OUT.
     *
     * The read happens outside every transaction on purpose, so 50 readers
     * cannot queue behind one writer and hide the race.
     *
     * The write is one short transaction: the user row (created on demand,
     * because there is no sign-in until Build 7), the seat reservation and the
     * booking row all commit together or not at all.
     *
     * @param {{ userId: string, eventId: string, tierName: string, quantity: number }} [input]
     * @returns {Promise<object>} the pending booking
     * @throws {DomainError} VALIDATION, NOT_FOUND or SOLD_OUT
     */
    async createBooking({ userId, eventId, tierName, quantity } = {}) {
      if (typeof userId !== "string" || userId.trim() === "") {
        throw new DomainError(
          "booking must have a non-blank userId",
          ErrorCode.VALIDATION,
        );
      }

      assertTicketQuantity(quantity);

      const event = selectEvent.get(eventId);
      if (!event) {
        throw new DomainError("event not found", ErrorCode.NOT_FOUND);
      }

      const tier = selectTierByName.get(eventId, tierName);
      if (!tier) {
        throw new DomainError("tier not found", ErrorCode.NOT_FOUND);
      }

      // No JavaScript seat check here, and that is the fix. A count read now
      // would be stale by the time it was written, so availability is not
      // decided from `tier.sold` at all. The tier row above is used only for
      // its id, name and price.
      //
      // The overselling demo parks every caller here, before the transaction,
      // so all of them can be released together. Normal operation never passes
      // this option, so this hook is absent.
      if (beforeBookingWrite) {
        await beforeBookingWrite({ eventId, tierName, quantity });
      }

      const booking = {
        id: newId(),
        reference: newReference(),
        eventId,
        tierId: tier.id,
        tierName: tier.name,
        quantity,
        amountCents: priceFor(tier.price_cents, quantity),
        status: "pending",
        created: new Date().toISOString(),
      };

      return withWriteTransaction(db, () => {
        ensureUserRow(userId);

        // The database decides and reserves the seats in one statement: it
        // adds `quantity` to sold only if the row still has room for it.
        const reserved = reserveSeats.run(quantity, tier.id, eventId, quantity);

        if (reserved.changes === 0) {
          // The tier exists (it was read above) but had no room left. Throwing
          // rolls back the user insert made a moment ago, and no booking is
          // written.
          throw new DomainError(
            "not enough seats available",
            ErrorCode.SOLD_OUT,
          );
        }

        // If this throws, the transaction rolls back the reservation above, so
        // no seat is ever taken by a request that failed to record a booking.
        insertBookingWithRetry(booking, userId);

        return { ...booking, userId };
      });
    },

    /**
     * Look a booking up by its reference code.
     *
     * The lookup is case-sensitive, exactly like the memory repository's Map
     * key: a lowercased reference finds nothing.
     *
     * @param {string} reference
     * @returns {Promise<object | null>} null when no such booking exists
     */
    async getBooking(reference) {
      const row = selectBooking.get(reference);
      return row ? toBooking(row) : null;
    },

    /**
     * List one user's bookings, in creation order, with the event title.
     *
     * One prepared statement does the whole job: it filters by the bound user
     * id, joins the event so the title arrives with the booking, and orders by
     * b.rowid, which is the order rows were inserted. That is the same order
     * the memory repository returns from its Map, so a caller cannot tell the
     * two implementations apart.
     *
     * toBooking is reused unchanged, and eventTitle is added to the new object
     * only. The stored booking keeps its ten columns, so the create, pay and
     * cancel responses do not change. A booking whose event row is missing
     * still comes back, with eventTitle null, because the join is a LEFT JOIN.
     *
     * An empty result is an empty array, not null: a user with no bookings is a
     * normal answer, not a missing record.
     *
     * @param {string} userId
     * @returns {Promise<object[]>} that user's bookings, each with eventTitle
     */
    async listBookingsByUser(userId) {
      return selectBookingsByUser.all(userId).map((row) => ({
        ...toBooking(row),
        eventTitle: row.event_title ?? null,
      }));
    },

    /**
     * Move a booking from one status to another, but only if it really is in
     * the status the caller expected.
     *
     * The order matches memory.js:
     *   1. the booking must exist (NOT_FOUND),
     *   2. a move to "cancelled" is refused, because cancelling must go
     *      through cancelBooking so the seats come back (INVALID_TRANSITION),
     *   3. the move itself must be legal in the state machine
     *      (INVALID_TRANSITION), even when the stored status equals `from`,
     *   4. the stored status must equal `from` (INVALID_TRANSITION), so a
     *      second caller cannot move a booking someone else already moved.
     *
     * The write is a compare-and-set: `WHERE reference = ? AND status = ?`.
     * One UPDATE is atomic, so the decision and the write cannot be separated
     * by another caller — no lock and no second check are needed. Zero changed
     * rows means the row moved (or vanished) since the read above, so the row
     * is re-read to report which of the two happened.
     *
     * @param {string} reference
     * @param {{ from: string, to: string }} [move]
     * @returns {Promise<object>} the updated booking
     * @throws {DomainError} NOT_FOUND or INVALID_TRANSITION
     */
    async transitionBooking(reference, { from, to } = {}) {
      const current = selectBookingStatus.get(reference);
      if (!current) {
        throw new DomainError("booking not found", ErrorCode.NOT_FOUND);
      }

      if (to === "cancelled") {
        throw new DomainError(
          "cancelling must use cancelBooking so seats are restored",
          ErrorCode.INVALID_TRANSITION,
        );
      }

      assertTransition(from, to);

      if (current.status !== from) {
        throw new DomainError(
          `booking is "${current.status}", not "${from}"`,
          ErrorCode.INVALID_TRANSITION,
        );
      }

      const moved = transitionStatus.run(to, reference, from);
      if (moved.changes === 0) {
        // Someone else moved it between our read and our write.
        const now = selectBookingStatus.get(reference);
        if (!now) {
          throw new DomainError("booking not found", ErrorCode.NOT_FOUND);
        }
        throw new DomainError(
          `booking is "${now.status}", not "${from}"`,
          ErrorCode.INVALID_TRANSITION,
        );
      }

      return toBooking(selectBooking.get(reference));
    },

    /**
     * Cancel a booking and give its seats back to the tier.
     *
     * The status change and the seat restoration share one transaction, so a
     * crash between them is impossible and a booking is never cancelled twice.
     *
     * The status write is guarded (`status <> 'cancelled'`). Two cancellations
     * racing can therefore only have one winner: the loser changes zero rows
     * and never reaches the seat restore, so seats cannot be restored twice.
     * Zero changed rows is then re-read to tell a missing booking (NOT_FOUND)
     * from one already cancelled (INVALID_STATE).
     *
     * Seats are restored with a relative `sold = sold - ?`, never an absolute
     * value. If the tier row is somehow gone, nothing is restored — the same
     * tolerance memory.js has — and the CHECK constraint still forbids a
     * negative count.
     *
     * A paid booking can be cancelled here; the "pending only" rule for this
     * build is a service rule, exactly as it is with memory.js.
     *
     * @param {string} reference
     * @returns {Promise<object>} the cancelled booking
     * @throws {DomainError} NOT_FOUND or INVALID_STATE when already cancelled
     */
    async cancelBooking(reference) {
      const booking = selectBooking.get(reference);
      if (!booking) {
        throw new DomainError("booking not found", ErrorCode.NOT_FOUND);
      }

      if (booking.status === "cancelled") {
        throw new DomainError(
          "booking is already cancelled",
          ErrorCode.INVALID_STATE,
        );
      }

      const cancelled = withWriteTransaction(db, () => {
        const changed = cancelStatus.run(reference);
        if (changed.changes === 0) {
          return false;
        }

        restoreSeats.run(booking.quantity, booking.tier_id, booking.event_id);
        return true;
      });

      if (!cancelled) {
        const now = selectBookingStatus.get(reference);
        if (!now) {
          throw new DomainError("booking not found", ErrorCode.NOT_FOUND);
        }
        throw new DomainError(
          "booking is already cancelled",
          ErrorCode.INVALID_STATE,
        );
      }

      return toBooking(selectBooking.get(reference));
    },
  };
}
