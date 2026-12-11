// src/domain/inventory.js
//
// In-memory event, tier and booking store for Build 1.
//
// Money is stored as whole numbers of kobo/cents. Dates are ISO strings.
// A failed operation must not change any data.

import { DomainError, ErrorCode } from "./errors.js";

function isWholeNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

import { newId, newReference } from "./ids.js";
import { Queue } from "./waitlistQueue.js";

const BOOKING_STATUS = Object.freeze({
  PENDING: "pending",
  PAID: "paid",
  CANCELLED: "cancelled",
});

const VALID_STATUSES = Object.freeze([
  BOOKING_STATUS.PENDING,
  BOOKING_STATUS.PAID,
  BOOKING_STATUS.CANCELLED,
]);

export function createStore() {
  return {
    users: new Map(),
    events: new Map(),
    bookings: new Map(),
    waitlists: new Map(),
  };
}

/**
 * Validate and normalise the fields a new draft event is made of.
 *
 * The checks run in this order on purpose: title, city, date, then venue.
 * The date is returned exactly as it arrived, including any surrounding
 * whitespace, because that is how the store has always kept it. Only title,
 * city and venue are trimmed.
 *
 * @param {{ title: string, city: string, venue?: string, date: string }} event
 * @returns {{ title: string, city: string, venue: string, date: string }}
 * @throws {DomainError} VALIDATION
 */
export function normalizeEventInput(event) {
  const title = event.title;
  const city = event.city;
  const venue = event.venue;
  const date = event.date;

  if (typeof title !== "string" || title.trim() === "") {
    throw new DomainError("event title must not be blank", ErrorCode.VALIDATION);
  }
  if (typeof city !== "string" || city.trim() === "") {
    throw new DomainError("event city must not be blank", ErrorCode.VALIDATION);
  }
  if (typeof date !== "string" || !isValidDate(date)) {
    throw new DomainError("event date must be a valid date", ErrorCode.VALIDATION);
  }
  if (venue !== undefined && (typeof venue !== "string" || venue.trim() === "")) {
    throw new DomainError("event venue must not be blank if provided", ErrorCode.VALIDATION);
  }

  return {
    title: title.trim(),
    city: city.trim(),
    venue: venue ? venue.trim() : "",
    date,
  };
}

export function createEvent(store, event, organizerId = null) {
  const normalized = normalizeEventInput(event);

  if (organizerId !== null && !store.users.has(organizerId)) {
    throw new DomainError("user not found", ErrorCode.NOT_FOUND);
  }

  const id = newId();
  const newEvent = {
    id,
    title: normalized.title,
    city: normalized.city,
    venue: normalized.venue,
    date: normalized.date,
    published: false,
    tiers: [],
    organizerId,
  };

  store.events.set(id, newEvent);
  return newEvent;
}

/**
 * Validate a new ticket tier and return its normalised fields.
 *
 * The duplicate-name rule needs the event, so it stays in addTier; this
 * function knows only about one tier's own fields.
 *
 * @param {{ name: string, priceCents: number, capacity: number }} tier
 * @returns {{ name: string, priceCents: number, capacity: number }}
 * @throws {DomainError} VALIDATION
 */
export function validateNewTier(tier) {
  const name = tier.name;
  const priceCents = tier.priceCents;
  const capacity = tier.capacity;

  if (typeof name !== "string" || name.trim() === "") {
    throw new DomainError("tier name must not be blank", ErrorCode.VALIDATION);
  }
  if (!isWholeNumber(priceCents)) {
    throw new DomainError("tier price must be a whole number of kobo/cents", ErrorCode.VALIDATION);
  }
  if (typeof capacity !== "number" || !Number.isFinite(capacity) || !Number.isInteger(capacity) || capacity < 1) {
    throw new DomainError("tier capacity must be a whole number of at least 1", ErrorCode.VALIDATION);
  }

  return { name: name.trim(), priceCents, capacity };
}

export function addTier(store, eventId, tier) {
  const event = store.events.get(eventId);
  if (!event) {
    throw new DomainError("event not found", ErrorCode.NOT_FOUND);
  }

  const normalized = validateNewTier(tier);

  if (event.tiers.some((t) => t.name === normalized.name)) {
    throw new DomainError("tier name must be unique per event", ErrorCode.VALIDATION);
  }

  const newTier = {
    id: newId(),
    name: normalized.name,
    priceCents: normalized.priceCents,
    capacity: normalized.capacity,
    sold: 0,
  };

  event.tiers.push(newTier);
  return newTier;
}

/**
 * Reject a ticket quantity outside 1..10, or one that is not a whole number.
 *
 * This runs before any lookup, so an invalid quantity on an unknown event is
 * a VALIDATION error, not a NOT_FOUND one.
 *
 * @param {unknown} quantity
 * @throws {DomainError} VALIDATION
 */
export function assertTicketQuantity(quantity) {
  if (!isWholeNumber(quantity) || quantity < 1 || quantity > 10) {
    throw new DomainError("ticket quantity must be a whole number from 1 to 10", ErrorCode.VALIDATION);
  }
}

/**
 * The amount a booking costs, in whole kobo/cents.
 *
 * @param {number} priceCents
 * @param {number} quantity
 * @returns {number}
 */
export function priceFor(priceCents, quantity) {
  return priceCents * quantity;
}

export function bookTickets(store, eventId, tierName, quantity) {
  assertTicketQuantity(quantity);

  const event = store.events.get(eventId);
  if (!event) {
    throw new DomainError("event not found", ErrorCode.NOT_FOUND);
  }

  const tier = event.tiers.find((t) => t.name === tierName);
  if (!tier) {
    throw new DomainError("tier not found", ErrorCode.NOT_FOUND);
  }

  const seatsLeft = tier.capacity - tier.sold;
  if (seatsLeft < quantity) {
    throw new DomainError("not enough seats available", ErrorCode.SOLD_OUT);
  }

  const booking = {
    id: newId(),
    reference: newReference(),
    eventId,
    tierId: tier.id,
    tierName: tier.name,
    quantity,
    amountCents: priceFor(tier.priceCents, quantity),
    status: BOOKING_STATUS.PENDING,
    created: new Date().toISOString(),
  };

  tier.sold += quantity;
  store.bookings.set(booking.reference, booking);
  return booking;
}

export function cancelBooking(store, reference) {
  const booking = store.bookings.get(reference);
  if (!booking) {
    throw new DomainError("booking not found", ErrorCode.NOT_FOUND);
  }

  if (booking.status === BOOKING_STATUS.CANCELLED) {
    throw new DomainError("booking is already cancelled", ErrorCode.INVALID_STATE);
  }

  booking.status = BOOKING_STATUS.CANCELLED;

  const event = store.events.get(booking.eventId);
  if (event) {
    const tier = event.tiers.find((t) => t.id === booking.tierId);
    if (tier) {
      tier.sold -= booking.quantity;
    }
  }

  return booking;
}

export function findBookingByReference(store, reference) {
  return store.bookings.get(reference);
}

export function joinWaitlist(store, eventId, tierName, person) {
  const event = store.events.get(eventId);
  if (!event) {
    throw new DomainError("event not found", ErrorCode.NOT_FOUND);
  }

  const tier = event.tiers.find((t) => t.name === tierName);
  if (!tier) {
    throw new DomainError("tier not found", ErrorCode.NOT_FOUND);
  }

  if (tier.capacity - tier.sold > 0) {
    throw new DomainError("tier still has seats available", ErrorCode.NOT_SOLD_OUT);
  }

  const key = `${eventId}:${tier.id}`;
  let queue = store.waitlists.get(key);
  if (!queue) {
    queue = new Queue();
    store.waitlists.set(key, queue);
  }

  queue.enqueue(person);
  return queue.size();
}

export function nextOnWaitlist(store, eventId, tierName) {
  const event = store.events.get(eventId);
  if (!event) {
    throw new DomainError("event not found", ErrorCode.NOT_FOUND);
  }

  const tier = event.tiers.find((t) => t.name === tierName);
  if (!tier) {
    throw new DomainError("tier not found", ErrorCode.NOT_FOUND);
  }

  const key = `${eventId}:${tier.id}`;
  const queue = store.waitlists.get(key);
  if (!queue) {
    return null;
  }
  if (queue.size() === 0) {
    return null;
  }
  return queue.peek();
}

export function publishEvent(store, eventId) {
  const event = store.events.get(eventId);
  if (!event) {
    throw new DomainError("event not found", ErrorCode.NOT_FOUND);
  }

  if (event.tiers.length === 0) {
    throw new DomainError("cannot publish an event with no ticket tiers", ErrorCode.INVALID_STATE);
  }

  event.published = true;
  return event;
}

export function unpublishEvent(store, eventId) {
  const event = store.events.get(eventId);
  if (!event) {
    throw new DomainError("event not found", ErrorCode.NOT_FOUND);
  }

  event.published = false;
  return event;
}

function buildEventSummary(event) {
  let cheapestPriceCents = null;
  let seatsLeft = 0;

  const tiers = event.tiers;
  if (tiers.length > 0) {
    let first = true;
    for (let i = 0; i < tiers.length; i++) {
      const tier = tiers[i];
      const tierSeatsLeft = tier.capacity - tier.sold;
      seatsLeft += tierSeatsLeft;

      if (first || tier.priceCents < cheapestPriceCents) {
        cheapestPriceCents = tier.priceCents;
        first = false;
      }
    }
  }

  // An event with no uploaded image has no imagePath/imageAlt, or keeps them
  // as null. Both become null here, so every summary has the same shape.
  return {
    id: event.id,
    title: event.title,
    venue: event.venue,
    city: event.city,
    date: event.date,
    cheapestPriceCents,
    seatsLeft,
    imagePath: event.imagePath === undefined ? null : event.imagePath,
    imageAlt: event.imageAlt === undefined ? null : event.imageAlt,
  };
}

export function listEventSummaries(store, options = {}) {
  const publishedOnly = options.publishedOnly !== false;
  const summaries = [];

  for (const event of store.events.values()) {
    if (publishedOnly && event.published === false) {
      continue;
    }

    summaries.push(buildEventSummary(event));
  }

  return summaries;
}

const LAST_DAY_OF_MONTH = Object.freeze({
  1: 31,
  2: 28,
  3: 31,
  4: 30,
  5: 31,
  6: 30,
  7: 31,
  8: 31,
  9: 30,
  10: 31,
  11: 30,
  12: 31,
});

function isGregorianLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/**
 * Is this a usable event date?
 *
 * An exact YYYY-MM-DD string is checked against the real calendar, so
 * 2026-02-30 and 2023-02-29 are rejected while 2024-02-29 is accepted.
 * Anything else is handed to `new Date`, which accepts ISO timestamps and
 * other strings it can parse. The value is never trimmed here: the store
 * keeps the date exactly as the caller sent it.
 *
 * @param {unknown} date
 * @returns {boolean}
 */
export function isValidDate(date) {
  if (typeof date !== "string") {
    return false;
  }

  const isoDatePattern = /^(\d{4})-(\d{2})-(\d{2})$/;
  const match = date.match(isoDatePattern);

  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);

    if (year < 1 || month < 1 || month > 12 || day < 1) {
      return false;
    }

    if (isGregorianLeapYear(year)) {
      return day <= (month === 2 ? 29 : LAST_DAY_OF_MONTH[month]);
    }
    return day <= LAST_DAY_OF_MONTH[month];
  }

  const parsed = new Date(date);
  return !Number.isNaN(parsed.getTime());
}
