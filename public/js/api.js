// public/js/api.js
//
// Build 6 — the single door the pages use to reach data.
//
// The pages never touch mockData.js and never call fetch. They call the four
// functions in this file, and they get a Promise back, exactly as they will
// when Build 7 points these same functions at the real REST API.
//
// What "mock" means here: the data lives in public/js/mockData.js, not on a
// server, so every rule the server owns has to be written down again in this
// file:
//   - which events a public list may show (published only),
//   - searching, filtering and sorting,
//   - the booking rules (quantity 1..10, real tier, enough seats),
//   - what a card token means for a booking.
// The rules copy src/domain/eventSearch.js, src/domain/inventory.js,
// src/services/bookingService.js and src/lib/mockPaymentGateway.js so the
// screen behaves the same way the real API will.
//
// This file imports nothing from src/, no Node.js module and no package: a
// browser can only load files it can download, and src/ is server code.
//
// Money rule: prices stay whole numbers of kobo (250000 means ₦2,500). Only
// formatPrice() turns one into text, and every price on every screen must go
// through it.

import { createMockData } from "./mockData.js";

// Until Build 7 adds sign-in, the mock build has exactly one attendee.
const ATTENDEE_USER_ID = "attendee-1";

// The only two card tokens the mock payment provider accepts. A real card
// number is never one of these, so it can never be "paid" by accident, and it
// is never sent, stored or logged.
const CARD_TOKEN_SUCCESS = "tok_success";
const CARD_TOKEN_DECLINED = "tok_declined";

// HTTP status per error code, copied from docs/api-examples.md. The page can
// read error.status to show the same kind of message the real API would send.
const STATUS_BY_CODE = Object.freeze({
  VALIDATION: 400,
  BAD_REQUEST: 400,
  UNAUTHENTICATED: 401,
  PAYMENT_DECLINED: 402,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  INVALID_STATE: 409,
  INVALID_TRANSITION: 409,
  SOLD_OUT: 409,
});

/**
 * Build the Error a rejected Promise carries.
 *
 * Every failure in this file goes through here, so a caller can always trust
 * three fields:
 *   error.code    machine-readable, for example "SOLD_OUT" (safe to compare),
 *   error.message human text, safe to show,
 *   error.status  the HTTP status the real API would answer with.
 *
 * @param {string} code
 * @param {string} message
 * @returns {Error}
 */
function apiError(code, message) {
  const error = new Error(message);
  error.name = "ApiError";
  error.code = code;
  error.status = STATUS_BY_CODE[code] === undefined ? 400 : STATUS_BY_CODE[code];
  return error;
}

// ---------------------------------------------------------------------------
// Copies: what leaves this file must not be a live piece of the store.
//
// A page that changes a returned event would otherwise change the store and
// break every later screen. The real API sends copies too, because JSON is
// copied when it is parsed.
// ---------------------------------------------------------------------------

function copyTier(tier) {
  return {
    id: tier.id,
    name: tier.name,
    priceCents: tier.priceCents,
    capacity: tier.capacity,
    sold: tier.sold,
  };
}

function copyEvent(event) {
  return {
    id: event.id,
    title: event.title,
    city: event.city,
    venue: event.venue,
    date: event.date,
    published: event.published,
    imageSrc: event.imageSrc,
    imageAlt: event.imageAlt,
    tiers: event.tiers.map(copyTier),
  };
}

function copyBooking(booking) {
  return {
    id: booking.id,
    reference: booking.reference,
    eventId: booking.eventId,
    tierId: booking.tierId,
    tierName: booking.tierName,
    quantity: booking.quantity,
    amountCents: booking.amountCents,
    status: booking.status,
    created: booking.created,
    userId: booking.userId,
  };
}

// ---------------------------------------------------------------------------
// Dates
//
// Event dates in the project are plain "YYYY-MM-DD" strings, or a full
// timestamp such as "2026-12-05T17:00:00". A YYYY-MM-DD (date-only) filter
// compares calendar dates, so an event at 17:00 on 2026-12-05 is still "on"
// 2026-12-05 and is included by a to filter of "2026-12-05". A filter that
// contains a timestamp instead compares the exact moments. Both filter
// boundaries are inclusive.
// ---------------------------------------------------------------------------

function isRealCalendarDate(year, month, day) {
  if (year < 1 || month < 1 || month > 12 || day < 1) {
    return false;
  }

  let lastDayOfMonth;
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    lastDayOfMonth = leap ? 29 : 28;
  } else if (month === 4 || month === 6 || month === 9 || month === 11) {
    lastDayOfMonth = 30;
  } else {
    lastDayOfMonth = 31;
  }

  return day <= lastDayOfMonth;
}

/**
 * Read a date filter ("from" or "to") and describe how it must be compared.
 *
 * There are two kinds of filter, exactly as in src/domain/eventSearch.js:
 *
 *   - date-only (a whole "YYYY-MM-DD"): the calendar day decides, so an event
 *     at 17:00 on 2026-12-05 is still "on" 2026-12-05 and is included by a
 *     `to` of "2026-12-05".
 *   - anything else that Date.parse can read (a full timestamp): the exact
 *     moment decides.
 *
 * A date-only value is checked against the real calendar first, so 2026-02-30
 * is rejected instead of being quietly rolled over into March.
 *
 * @param {unknown} value
 * @param {string} name - "from" or "to", used in the message
 * @returns {{ dateOnly: boolean, calendarDate: string|undefined, time: number|undefined }}
 * @throws {Error} VALIDATION
 */
function readDateFilter(value, name) {
  if (typeof value !== "string") {
    throw apiError("VALIDATION", `${name} must be a valid date string`);
  }

  const trimmed = value.trim();
  const dateOnlyMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);

  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);

    if (!isRealCalendarDate(year, month, day)) {
      throw apiError("VALIDATION", `${name} is not a valid date`);
    }

    return { dateOnly: true, calendarDate: trimmed, time: undefined };
  }

  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw apiError("VALIDATION", `${name} is not a valid date`);
  }

  return { dateOnly: false, calendarDate: undefined, time: parsed };
}

/**
 * Take the calendar day out of an event date, so it can be compared as text.
 *
 * An event date may be "2026-12-05" or a full stamp like
 * "2026-12-05T17:00:00". Both answer "2026-12-05". A value with no readable
 * day answers null, which a date-only filter treats as "does not match".
 *
 * Text comparison works because year, then month, then day come first.
 *
 * @param {string} value
 * @returns {string|null}
 */
function calendarDatePart(value) {
  const match = String(value).match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{2}:\d{2}:\d{2})?/,
  );

  if (!match) {
    return null;
  }

  return `${match[1]}-${match[2]}-${match[3]}`;
}

// ---------------------------------------------------------------------------
// Sorting, written by hand
//
// The project does not use Array.prototype.sort, so this is a merge sort: split
// the list in half until every piece has one item, then merge the pieces back
// in order. It never changes the list it is given (everything is copied), and
// it is stable, which is why the title tie-breaker is only a last resort.
// ---------------------------------------------------------------------------

function mergeSort(items, compare) {
  if (items.length < 2) {
    return items.slice();
  }

  const middle = Math.floor(items.length / 2);
  const left = mergeSort(items.slice(0, middle), compare);
  const right = mergeSort(items.slice(middle), compare);

  const merged = [];
  let i = 0;
  let j = 0;

  while (i < left.length && j < right.length) {
    // "< 0" means right[j] belongs before left[i]. On a tie the left item
    // stays first, which is what "stable" means.
    if (compare(right[j], left[i]) < 0) {
      merged.push(right[j]);
      j += 1;
    } else {
      merged.push(left[i]);
      i += 1;
    }
  }

  while (i < left.length) {
    merged.push(left[i]);
    i += 1;
  }
  while (j < right.length) {
    merged.push(right[j]);
    j += 1;
  }

  return merged;
}

// Same title, same id: the two summaries are interchangeable, so neither moves.
function tieBreak(a, b) {
  if (a.title !== b.title) {
    return a.title < b.title ? -1 : 1;
  }
  if (a.id !== b.id) {
    return a.id < b.id ? -1 : 1;
  }
  return 0;
}

function compareByDate(a, b) {
  const difference = Date.parse(a.date) - Date.parse(b.date);
  if (difference !== 0) {
    return difference;
  }
  return tieBreak(a, b);
}

function compareByPrice(a, b) {
  // An event with no tiers has cheapestPriceCents === null. It has no price to
  // compare, so it goes last rather than pretending to cost zero.
  if (a.cheapestPriceCents === null && b.cheapestPriceCents === null) {
    return tieBreak(a, b);
  }
  if (a.cheapestPriceCents === null) {
    return 1;
  }
  if (b.cheapestPriceCents === null) {
    return -1;
  }
  if (a.cheapestPriceCents !== b.cheapestPriceCents) {
    return a.cheapestPriceCents - b.cheapestPriceCents;
  }
  return tieBreak(a, b);
}

function compareByAvailability(a, b) {
  // Most seats left first, so b - a (reversed) is on purpose.
  const difference = b.seatsLeft - a.seatsLeft;
  if (difference !== 0) {
    return difference;
  }
  return tieBreak(a, b);
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

function isWholeNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value);
}

// ---------------------------------------------------------------------------
// The API itself
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Browser persistence for the shared default store only.
//
// createMockApi() itself stays pure and in-memory, so tests that pass their
// own store get an isolated API. Only the one default store created below is
// saved to sessionStorage, and only when a booking or payment succeeds.
// ---------------------------------------------------------------------------

const STORAGE_KEY = "event-ticketing-build6-v1";

/**
 * Safely reach sessionStorage. It may be missing (Node, privacy mode, or a
 * locked-down browser) and even reading it can throw, so this never throws.
 *
 * @returns {Storage|null}
 */
function getSessionStorage() {
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      return window.sessionStorage;
    }
    if (typeof globalThis !== "undefined" && globalThis.sessionStorage) {
      return globalThis.sessionStorage;
    }
  } catch (error) {
    return null;
  }
  return null;
}

/**
 * Check that a parsed value looks like a saved default store.
 *
 * This validates the real shape of the data, not just the top-level arrays,
 * so a damaged or hand-edited storage entry is rejected and replaced with
 * fresh mock data instead of crashing later.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidStoredState(value) {
  if (!isPlainObject(value)) {
    return false;
  }
  if (!Array.isArray(value.events)) {
    return false;
  }
  if (!Array.isArray(value.bookings)) {
    return false;
  }
  if (
    typeof value.nextBookingNumber !== "number" ||
    !Number.isSafeInteger(value.nextBookingNumber) ||
    value.nextBookingNumber <= 0
  ) {
    return false;
  }

  const eventIds = new Set();

  for (const event of value.events) {
    if (!isPlainObject(event)) {
      return false;
    }
    if (typeof event.id !== "string" || event.id.length === 0) {
      return false;
    }
    if (typeof event.title !== "string") {
      return false;
    }
    if (typeof event.city !== "string") {
      return false;
    }
    if (typeof event.venue !== "string") {
      return false;
    }
    if (typeof event.date !== "string") {
      return false;
    }
    if (typeof event.published !== "boolean") {
      return false;
    }
    if (typeof event.imageSrc !== "string" || event.imageSrc.length === 0) {
      return false;
    }
    if (typeof event.imageAlt !== "string" || event.imageAlt.length === 0) {
      return false;
    }
    const imageSlug = event.id.startsWith("evt_") ? event.id.slice(4) : event.id;
    // The artwork may be stored as the original PNG or as the migrated WebP.
    // Both are local, slug-matched paths; anything else is rejected.
    if (
      !new RegExp("^\\./images/events/[a-z0-9-]+\\.(png|webp)$").test(
        event.imageSrc,
      )
    ) {
      return false;
    }
    const pngPath = `./images/events/${imageSlug}.png`;
    const webpPath = `./images/events/${imageSlug}.webp`;
    if (event.imageSrc !== pngPath && event.imageSrc !== webpPath) {
      return false;
    }
    if (!Array.isArray(event.tiers)) {
      return false;
    }

    const tierIds = new Set();
    for (const tier of event.tiers) {
      if (!isPlainObject(tier)) {
        return false;
      }
      if (typeof tier.id !== "string" || tier.id.length === 0) {
        return false;
      }
      if (typeof tier.name !== "string") {
        return false;
      }
      if (!Number.isSafeInteger(tier.priceCents) || tier.priceCents < 0) {
        return false;
      }
      if (!Number.isSafeInteger(tier.capacity) || tier.capacity < 0) {
        return false;
      }
      if (!Number.isSafeInteger(tier.sold) || tier.sold < 0) {
        return false;
      }
      if (tier.sold > tier.capacity) {
        return false;
      }
      if (tierIds.has(tier.id)) {
        return false;
      }
      tierIds.add(tier.id);
    }

    if (eventIds.has(event.id)) {
      return false;
    }
    eventIds.add(event.id);
  }

  // Every saved booking entry must be [reference, booking object], and the
  // key must be the booking's own reference.
  for (const entry of value.bookings) {
    if (!Array.isArray(entry) || entry.length !== 2) {
      return false;
    }
    if (typeof entry[0] !== "string" || entry[0].length === 0) {
      return false;
    }
    if (!isPlainObject(entry[1])) {
      return false;
    }

    const booking = entry[1];
    if (typeof booking.id !== "string" || booking.id.length === 0) {
      return false;
    }
    if (typeof booking.reference !== "string" || booking.reference.length === 0) {
      return false;
    }
    if (entry[0] !== booking.reference) {
      return false;
    }
    if (typeof booking.eventId !== "string" || booking.eventId.length === 0) {
      return false;
    }
    if (typeof booking.tierId !== "string" || booking.tierId.length === 0) {
      return false;
    }
    if (typeof booking.tierName !== "string") {
      return false;
    }
    if (!Number.isSafeInteger(booking.quantity) || booking.quantity < 1 || booking.quantity > 10) {
      return false;
    }
    if (!Number.isSafeInteger(booking.amountCents) || booking.amountCents < 0) {
      return false;
    }
    if (booking.status !== "pending" && booking.status !== "paid" && booking.status !== "cancelled") {
      return false;
    }
    if (typeof booking.created !== "string") {
      return false;
    }
    if (typeof booking.userId !== "string") {
      return false;
    }
  }

  return true;
}

/**
 * Read the saved default store, or build fresh mock data if nothing valid is
 * stored. Malformed JSON and unavailable storage are treated as "no saved
 * state" rather than crashing the page.
 *
 * @returns {ReturnType<typeof createMockData>}
 */
function loadDefaultStore() {
  const storage = getSessionStorage();
  if (storage !== null) {
    try {
      const raw = storage.getItem(STORAGE_KEY);
      if (raw !== null) {
        const parsed = JSON.parse(raw);
        if (isValidStoredState(parsed)) {
          // Older saved state may still point at PNG artwork. Migrate those
          // paths to WebP on restore without changing any event, tier, booking
          // or counter data.
          const events = parsed.events.map((event) => {
            if (
              isPlainObject(event) &&
              typeof event.imageSrc === "string" &&
              event.imageSrc.endsWith(".png")
            ) {
              return {
                ...event,
                imageSrc: `${event.imageSrc.slice(0, -".png".length)}.webp`,
              };
            }
            return event;
          });

          return {
            events,
            bookings: new Map(parsed.bookings),
            nextBookingNumber: parsed.nextBookingNumber,
          };
        }
      }
    } catch (error) {
      // Malformed JSON or a storage error: fall through to fresh data.
    }
  }

  return createMockData();
}

/**
 * Save the default store after a successful change. Failures are ignored so a
 * full or blocked storage never breaks a booking.
 *
 * @param {ReturnType<typeof createMockData>} store
 */
function saveDefaultStore(store) {
  const storage = getSessionStorage();
  if (storage === null) {
    return;
  }

  try {
    storage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        events: store.events,
        bookings: Array.from(store.bookings.entries()),
        nextBookingNumber: store.nextBookingNumber,
      }),
    );
  } catch (error) {
    // Ignore quota and serialization errors.
  }
}

/**
 * Build one mock API over one mock store.
 *
 * Call it with no argument in the browser (the default store is created for
 * you) or with your own store in a check, so each test starts from clean data.
 *
 * @param {ReturnType<typeof createMockData>} [data]
 * @returns {{
 *   listEvents: (criteria?: object) => Promise<{ events: object[] }>,
 *   getEvent: (eventId: string) => Promise<{ event: object }>,
 *   createBooking: (input: object) => Promise<{ booking: object }>,
 *   pay: (reference: string, input?: object) => Promise<{ booking: object }>
 * }}
 */
export function createMockApi(data = createMockData()) {
  const store = data;

  /**
   * Find one event by id, published or not. Used inside this file only: the
   * public getEvent() must hide unpublished events.
   *
   * @param {string} eventId
   * @returns {object|undefined}
   */
  function findEvent(eventId) {
    for (const event of store.events) {
      if (event.id === eventId) {
        return event;
      }
    }
    return undefined;
  }

  /**
   * Turn one event into the short shape a list shows: just enough for a card,
   * plus the two numbers every filter needs.
   *
   * cheapestPriceCents is the lowest tier price, or null when there are no
   * tiers. seatsLeft is the free seats added up across every tier.
   *
   * @param {object} event
   * @returns {object}
   */
  function buildSummary(event) {
    let cheapestPriceCents = null;
    let seatsLeft = 0;

    for (const tier of event.tiers) {
      const tierSeatsLeft = tier.capacity - tier.sold;
      seatsLeft += tierSeatsLeft;

      if (cheapestPriceCents === null || tier.priceCents < cheapestPriceCents) {
        cheapestPriceCents = tier.priceCents;
      }
    }

    return {
      id: event.id,
      title: event.title,
      venue: event.venue,
      city: event.city,
      date: event.date,
      imageSrc: event.imageSrc,
      imageAlt: event.imageAlt,
      cheapestPriceCents,
      seatsLeft,
    };
  }

  return {
    /**
     * Search, filter and sort the published events.
     *
     * All criteria are optional:
     *   q              text in the title or venue, case-insensitive
     *   city           exact city, case-insensitive
     *   from           event date on or after this date (inclusive)
     *   to             event date on or before this date (inclusive)
     *   maxPriceCents  cheapest tier price at most this much
     *   onlyAvailable  true keeps events with seats left
     *   sortBy         "date" (the default), "price" or "availability"
     *
     * An empty result is `{ events: [] }`, not an error.
     *
     * @param {object} [criteria]
     * @returns {Promise<{ events: object[] }>}
     */
    async listEvents(criteria = {}) {
      if (!isPlainObject(criteria)) {
        throw apiError("VALIDATION", "search criteria must be an object");
      }

      const { q, city, from, to, maxPriceCents, onlyAvailable } = criteria;
      const sortBy = criteria.sortBy === undefined ? "date" : criteria.sortBy;

      if (q !== undefined && typeof q !== "string") {
        throw apiError("VALIDATION", "q must be text");
      }
      if (city !== undefined && typeof city !== "string") {
        throw apiError("VALIDATION", "city must be text");
      }

      const fromFilter = from === undefined ? undefined : readDateFilter(from, "from");
      const toFilter = to === undefined ? undefined : readDateFilter(to, "to");

      if (maxPriceCents !== undefined) {
        if (!isWholeNumber(maxPriceCents) || maxPriceCents < 0) {
          throw apiError("VALIDATION", "maxPriceCents must be a whole number");
        }
      }

      if (onlyAvailable !== undefined && typeof onlyAvailable !== "boolean") {
        throw apiError("VALIDATION", "onlyAvailable must be true or false");
      }

      if (sortBy !== "date" && sortBy !== "price" && sortBy !== "availability") {
        throw apiError("VALIDATION", `unknown sortBy: ${sortBy}`);
      }

      // Filter. Every summary is freshly built, and the store is only read.
      const matches = [];
      for (const event of store.events) {
        if (!event.published) {
          continue;
        }

        const summary = buildSummary(event);

        if (q !== undefined) {
          const haystack = `${summary.title} ${summary.venue}`.toLowerCase();
          if (!haystack.includes(q.toLowerCase())) {
            continue;
          }
        }

        if (city !== undefined && summary.city.toLowerCase() !== city.toLowerCase()) {
          continue;
        }

        // A date-only filter compares the calendar day, so it is inclusive of
        // that whole day. A timestamp filter compares the exact moment.
        if (fromFilter !== undefined) {
          if (fromFilter.dateOnly) {
            const eventDay = calendarDatePart(summary.date);
            if (eventDay === null || eventDay < fromFilter.calendarDate) {
              continue;
            }
          } else {
            const eventTime = Date.parse(summary.date);
            if (Number.isNaN(eventTime) || eventTime < fromFilter.time) {
              continue;
            }
          }
        }

        if (toFilter !== undefined) {
          if (toFilter.dateOnly) {
            const eventDay = calendarDatePart(summary.date);
            if (eventDay === null || eventDay > toFilter.calendarDate) {
              continue;
            }
          } else {
            const eventTime = Date.parse(summary.date);
            if (Number.isNaN(eventTime) || eventTime > toFilter.time) {
              continue;
            }
          }
        }

        if (maxPriceCents !== undefined) {
          // null means "no tiers at all", which cannot have a price, so it is
          // left out whenever a maximum price is asked for.
          if (
            summary.cheapestPriceCents === null ||
            summary.cheapestPriceCents > maxPriceCents
          ) {
            continue;
          }
        }

        if (onlyAvailable === true && summary.seatsLeft <= 0) {
          continue;
        }

        matches.push(summary);
      }

      let compare;
      if (sortBy === "price") {
        compare = compareByPrice;
      } else if (sortBy === "availability") {
        compare = compareByAvailability;
      } else {
        compare = compareByDate;
      }

      return { events: mergeSort(matches, compare) };
    },

    /**
     * Read one event with all of its tiers.
     *
     * The real Build 4 API has no "get one event" route yet, so this mock reads
     * the store directly. What it must not do is leak a draft: an unpublished
     * event is answered exactly like an id that does not exist.
     *
     * @param {string} eventId
     * @returns {Promise<{ event: object }>}
     */
    async getEvent(eventId) {
      const event = findEvent(eventId);

      if (event === undefined || !event.published) {
        throw apiError("NOT_FOUND", "event not found");
      }

      return { event: copyEvent(event) };
    },

    /**
     * Book seats and hold them in a pending booking.
     *
     * Checks run in this order, and nothing is written until all of them pass:
     *   1. quantity is a whole number from 1 to 10,
     *   2. the event exists,
     *   3. the tier name matches exactly,
     *   4. enough seats are left.
     *
     * Only then does the tier's sold count go up, the counter advance and the
     * booking join the Map. A rejected call therefore leaves no trace.
     *
     * @param {{ eventId: string, tierName: string, quantity: number }} input
     * @returns {Promise<{ booking: object }>}
     */
    async createBooking(input) {
      if (!isPlainObject(input)) {
        throw apiError("VALIDATION", "booking must be an object");
      }

      const { eventId, tierName, quantity } = input;

      if (!isWholeNumber(quantity) || quantity < 1 || quantity > 10) {
        throw apiError(
          "VALIDATION",
          "ticket quantity must be a whole number from 1 to 10",
        );
      }

      const event = findEvent(eventId);
      if (event === undefined) {
        throw apiError("NOT_FOUND", "event not found");
      }

      let tier;
      for (const candidate of event.tiers) {
        if (candidate.name === tierName) {
          tier = candidate;
          break;
        }
      }
      if (tier === undefined) {
        throw apiError("NOT_FOUND", "tier not found");
      }

      const seatsLeft = tier.capacity - tier.sold;
      if (seatsLeft < quantity) {
        throw apiError("SOLD_OUT", "not enough seats available");
      }

      // Eight characters, like a real reference ("KMDHPBAJ"), but predictable
      // instead of random so a demo run twice shows the same codes.
      const reference = `MOCK${String(store.nextBookingNumber).padStart(4, "0")}`;

      const booking = {
        id: `bkg_${reference.toLowerCase()}`,
        reference,
        eventId: event.id,
        tierId: tier.id,
        tierName: tier.name,
        quantity,
        // The price comes from the stored tier, never from the caller, and the
        // multiply keeps it a whole number of kobo.
        amountCents: tier.priceCents * quantity,
        status: "pending",
        created: new Date().toISOString(),
        userId: ATTENDEE_USER_ID,
      };

      // Everything passed: now, and only now, change the store.
      tier.sold += quantity;
      store.nextBookingNumber += 1;
      store.bookings.set(booking.reference, booking);

      return { booking: copyBooking(booking) };
    },

    /**
     * Pay a pending booking with a mock card token.
     *
     * tok_success  the booking becomes "paid"
     * tok_declined the Promise rejects with PAYMENT_DECLINED and the booking
     *              stays "pending", so the attendee can try again
     * anything else rejects with VALIDATION
     *
     * The order matches src/services/bookingService.js: the booking is found
     * and checked before the token is looked at, so a missing booking is
     * NOT_FOUND and a paid one is INVALID_TRANSITION even if the token is junk.
     *
     * Only the token is read. No card number is accepted, kept or logged.
     *
     * @param {string} reference
     * @param {{ cardToken?: string }} [input]
     * @returns {Promise<{ booking: object }>}
     */
    async pay(reference, input = {}) {
      if (!isPlainObject(input)) {
        throw apiError("VALIDATION", "payment options must be an object");
      }

      const booking = store.bookings.get(reference);
      if (booking === undefined) {
        throw apiError("NOT_FOUND", "booking not found");
      }

      if (booking.status !== "pending") {
        throw apiError(
          "INVALID_TRANSITION",
          "only pending bookings can be paid",
        );
      }

      const cardToken = input.cardToken;
      if (cardToken !== CARD_TOKEN_SUCCESS && cardToken !== CARD_TOKEN_DECLINED) {
        // The attempted value is deliberately not repeated in the message: a
        // card number sent by mistake must not come back out in an error.
        throw apiError(
          "VALIDATION",
          "card token is not recognised; use tok_success or tok_declined",
        );
      }

      if (cardToken === CARD_TOKEN_DECLINED) {
        // No `return` value matters here: the Promise rejects below, and the
        // booking is untouched, which is what "try again" needs.
        throw apiError("PAYMENT_DECLINED", "payment was declined");
      }

      booking.status = "paid";
      return { booking: copyBooking(booking) };
    },

    /**
     * Find the latest pending booking for this attendee and event.
     *
     * The returned booking is a copy, so callers cannot change the store by
     * accident. Returns null when there is no pending booking.
     *
     * @param {string} eventId
     * @returns {object|null}
     */
    getPendingBooking(eventId) {
      let found = null;
      for (const candidate of store.bookings.values()) {
        if (
          candidate.userId === ATTENDEE_USER_ID &&
          candidate.eventId === eventId &&
          candidate.status === "pending"
        ) {
          // Map keeps insertion order, so the last match is the newest booking.
          found = candidate;
        }
      }

      return found === null ? null : copyBooking(found);
    },
  };
}

// ---------------------------------------------------------------------------
// The shared default store.
//
// The pages import these four functions directly. They must share ONE store, or
// a booking made on the event page would be invisible on the next screen, so
// the API below is built once, when the module loads.
// ---------------------------------------------------------------------------

// The shared default store is loaded from sessionStorage when the module starts,
// so a booking survives a page navigation or refresh. createMockApi() stays
// independent: only this one store is persisted.
const defaultStore = loadDefaultStore();
const defaultApi = createMockApi(defaultStore);

/**
 * The published events that match the criteria. See createMockApi().listEvents.
 * @param {object} [criteria]
 * @returns {Promise<{ events: object[] }>}
 */
export function listEvents(criteria = {}) {
  return defaultApi.listEvents(criteria);
}

/**
 * One published event with its tiers. See createMockApi().getEvent.
 * @param {string} eventId
 * @returns {Promise<{ event: object }>}
 */
export function getEvent(eventId) {
  return defaultApi.getEvent(eventId);
}

/**
 * Book seats and get a pending booking. See createMockApi().createBooking.
 *
 * After a successful booking the default store is saved, so the reserved seats
 * survive navigation. A failed booking changes nothing and is not saved.
 *
 * @param {{ eventId: string, tierName: string, quantity: number }} input
 * @returns {Promise<{ booking: object }>}
 */
export async function createBooking(input) {
  const result = await defaultApi.createBooking(input);
  saveDefaultStore(defaultStore);
  return result;
}

/**
 * Pay a pending booking with a mock card token. See createMockApi().pay.
 *
 * Only a successful payment is saved. A declined or invalid payment leaves
 * the pending booking and the saved state unchanged.
 *
 * @param {string} reference
 * @param {{ cardToken?: string }} [input]
 * @returns {Promise<{ booking: object }>}
 */
export async function pay(reference, input = {}) {
  const result = await defaultApi.pay(reference, input);
  saveDefaultStore(defaultStore);
  return result;
}

/**
 * Return the latest pending booking for the current attendee and event.
 *
 * This reads the shared default store, so it survives navigation. The returned
 * booking is a copy. Returns null when there is no pending booking.
 *
 * @param {string} eventId
 * @returns {object|null}
 */
export function getPendingBooking(eventId) {
  return defaultApi.getPendingBooking(eventId);
}

// ---------------------------------------------------------------------------
// Money formatting: the one place kobo become readable naira.
// ---------------------------------------------------------------------------

/**
 * Put commas in a whole number: 2500 becomes "2,500".
 *
 * @param {number} value - a whole number of 0 or more
 * @returns {string}
 */
function groupThousands(value) {
  const digits = String(value);
  let grouped = "";
  let count = 0;

  // Walk backwards so a comma lands after every third digit.
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    grouped = digits[i] + grouped;
    count += 1;
    if (count % 3 === 0 && i > 0) {
      grouped = "," + grouped;
    }
  }

  return grouped;
}

/**
 * Format whole kobo as naira: 250000 becomes "₦2,500".
 *
 * 100 kobo make ₦1, so 250000 kobo is 2,500 naira. Only a price that is not a
 * whole number of 0 or more is refused, because that is not money this project
 * can have produced.
 *
 * @param {number} priceCents
 * @returns {string}
 */
export function formatPrice(priceCents) {
  if (!isWholeNumber(priceCents) || priceCents < 0) {
    throw apiError("VALIDATION", "priceCents must be a whole number of kobo");
  }

  const naira = Math.floor(priceCents / 100);
  const kobo = priceCents % 100;
  const koboText = kobo === 0 ? "" : `.${String(kobo).padStart(2, "0")}`;

  return `₦${groupThousands(naira)}${koboText}`;
}
