// src/services/eventService.js
//
// Build 4 Step 4 — event use cases for the HTTP layer.
//
// The service sits between the routes and the repository. It receives the
// repository as an argument (dependency injection), so it never imports the
// memory repository and can be tested with any object that has the same
// methods.
//
// Almost every rule already exists below this layer:
//   - src/domain/inventory.js validates events, tiers and publishing,
//   - src/domain/eventSearch.js filters and sorts public summaries.
//
// The service adds only what belongs to a use case:
//   - public search always asks for published events,
//   - sortBy defaults to "date" when the caller omits it,
//   - argument shapes are checked first, so a bad value answers VALIDATION
//     instead of a TypeError,
//   - venue is required, because S02 asks for it. The domain on its own
//     treats venue as optional, so this check is deliberately here.
//
// Errors are DomainError with an existing ErrorCode and are never wrapped:
// src/http/app.js turns the code into the agreed HTTP status.

import * as eventSearch from "../domain/eventSearch.js";
import { DomainError, ErrorCode } from "../domain/errors.js";

const DEFAULT_SORT_BY = "date";

/**
 * Reject anything that is not a plain object before the domain reads fields
 * from it. Arrays and null are objects to typeof, so they are checked too.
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
 * S02 asks for a venue, so the service requires one even though
 * inventory.createEvent accepts a missing venue and stores "".
 *
 * @param {unknown} venue
 * @throws {DomainError} VALIDATION
 */
function assertVenue(venue) {
  if (typeof venue !== "string" || venue.trim() === "") {
    throw new DomainError("event venue must not be blank", ErrorCode.VALIDATION);
  }
}

/**
 * Require the caller to own the event before any change is attempted.
 *
 * The event is read from the repository, so ownership is decided by the
 * persisted organizerId, never by a value supplied by the client. An unknown
 * event keeps the existing NOT_FOUND behaviour; an event owned by someone else
 * (or by nobody) is FORBIDDEN.
 *
 * @param {{
 *   getEvent: (eventId: string) => Promise<object | null>,
 * }} repository
 * @param {string} eventId
 * @param {string} organizerId - the authenticated organizer's id
 * @returns {Promise<object>} the owned event
 * @throws {DomainError} NOT_FOUND when the event does not exist
 * @throws {DomainError} FORBIDDEN when the caller does not own it
 */
async function requireOwnedEvent(repository, eventId, organizerId) {
  const event = await repository.getEvent(eventId);

  if (!event) {
    throw new DomainError("event not found", ErrorCode.NOT_FOUND);
  }

  if (
    typeof organizerId !== "string" ||
    organizerId.trim() === "" ||
    event.organizerId !== organizerId
  ) {
    throw new DomainError(
      "only the organizer who owns this event can change it",
      ErrorCode.FORBIDDEN,
    );
  }

  return event;
}

/**
 * Build the event use cases over a repository.
 *
 * @param {{
 *   createEvent: Function,
 *   getEvent: Function,
 *   addTier: Function,
 *   publishEvent: Function,
 *   unpublishEvent: Function,
 *   listEventSummaries: Function,
 * }} repository - injected, never imported here
 */
export function createEventService(repository) {
  return {
    /**
     * Create a draft event.
     *
     * The title/city/date rules and the trimming still run in the domain.
     *
     * @param {{ title: string, city: string, venue: string, date: string }} input
     * @returns {Promise<object>} the saved draft event
     * @throws {DomainError} VALIDATION
     */
    async createEvent(input, organizerId = null) {
      assertPlainObject(input, "event");
      assertVenue(input.venue);

      return repository.createEvent(input, organizerId);
    },

    /**
     * List every event owned by one organizer, including unpublished drafts.
     *
     * @param {string} ownerId
     * @returns {Promise<object[]>} the organizer's events
     */
    async listOwnEvents(ownerId) {
      return repository.listEventsByOwner(ownerId);
    },

    /**
     * Read one event for the public event page.
     *
     * The event is read through the repository, never from the caller, and its
     * tiers come with it. An unpublished draft is answered exactly like an id
     * that does not exist, so this method cannot be used to discover a draft or
     * to read its tiers before the organizer publishes it.
     *
     * @param {string} eventId
     * @returns {Promise<object>} the published event, including its ticket tiers
     * @throws {DomainError} NOT_FOUND when the event is missing or unpublished
     */
    async getPublicEvent(eventId) {
      const event = await repository.getEvent(eventId);

      if (!event || !event.published) {
        throw new DomainError("event not found", ErrorCode.NOT_FOUND);
      }

      return event;
    },

    /**
     * Add a ticket tier to an event owned by the authenticated organizer.
     *
     * Ownership is checked first. Price, capacity, duplicate names and the
     * event's existence after that are the existing domain rules.
     *
     * @param {string} eventId
     * @param {{ name: string, priceCents: number, capacity: number }} tier
     * @param {string} organizerId - the authenticated organizer's id
     * @returns {Promise<object>} the new tier
     * @throws {DomainError} NOT_FOUND, FORBIDDEN or VALIDATION
     */
    async addTier(eventId, tier, organizerId) {
      await requireOwnedEvent(repository, eventId, organizerId);

      assertPlainObject(tier, "tier");

      return repository.addTier(eventId, tier);
    },

    /**
     * Publish an event owned by the authenticated organizer.
     *
     * @param {string} eventId
     * @param {string} organizerId - the authenticated organizer's id
     * @returns {Promise<object>} the published event
     * @throws {DomainError} NOT_FOUND, FORBIDDEN or INVALID_STATE (no tiers)
     */
    async publishEvent(eventId, organizerId) {
      await requireOwnedEvent(repository, eventId, organizerId);

      return repository.publishEvent(eventId);
    },

    /**
     * Unpublish an event owned by the authenticated organizer.
     *
     * @param {string} eventId
     * @param {string} organizerId - the authenticated organizer's id
     * @returns {Promise<object>} the unpublished event
     * @throws {DomainError} NOT_FOUND or FORBIDDEN
     */
    async unpublishEvent(eventId, organizerId) {
      await requireOwnedEvent(repository, eventId, organizerId);

      return repository.unpublishEvent(eventId);
    },

    /**
     * Confirm that the authenticated organizer may upload an image for this
     * event.
     *
     * This is a read-only check: it reads the event, decides ownership and
     * changes nothing. The upload route calls it BEFORE it writes a file to
     * disk, so a caller who does not own the event never causes an upload to
     * start. File handling and image validation stay in the route.
     *
     * @param {string} eventId
     * @param {string} organizerId - the authenticated organizer's id
     * @returns {Promise<object>} the owned event
     * @throws {DomainError} NOT_FOUND when the event does not exist
     * @throws {DomainError} FORBIDDEN when the caller does not own it
     */
    async assertCanUploadEventImage(eventId, organizerId) {
      return requireOwnedEvent(repository, eventId, organizerId);
    },

    /**
     * Store an image reference and alt text on an event owned by the
     * authenticated organizer.
     *
     * Ownership is checked first. File handling and image validation belong
     * to the upload route, not to this service.
     *
     * @param {string} eventId
     * @param {string} organizerId - the authenticated organizer's id
     * @param {string | null} imagePath
     * @param {string | null} imageAlt
     * @returns {Promise<object>} the updated event
     * @throws {DomainError} NOT_FOUND or FORBIDDEN
     */
    async updateEventImage(eventId, organizerId, imagePath, imageAlt) {
      await requireOwnedEvent(repository, eventId, organizerId);

      return repository.updateEventImage(eventId, imagePath, imageAlt);
    },

    /**
     * Search, filter and sort the events the public may see.
     *
     * Criteria are domain-shaped values (maxPriceCents is a number,
     * onlyAvailable is a boolean). Turning query strings into those values is
     * the HTTP route helper's job.
     *
     * @param {{
     *   q?: string,
     *   city?: string,
     *   from?: string,
     *   to?: string,
     *   maxPriceCents?: number,
     *   onlyAvailable?: boolean,
     * }} [criteria]
     * @param {"date" | "price" | "availability"} [sortBy] - defaults to "date"
     * @returns {Promise<object[]>} event summaries, filtered and sorted
     * @throws {DomainError} VALIDATION
     */
    async searchEvents(criteria = {}, sortBy = DEFAULT_SORT_BY) {
      assertPlainObject(criteria, "search criteria");

      const summaries = await repository.listEventSummaries({
        publishedOnly: true,
      });

      return eventSearch.searchEvents(summaries, criteria, sortBy);
    },
  };
}
