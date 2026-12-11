// public/js/api.js
//
// Build 7, Frontend Step 2 — the one door between the pages and the real API.
//
// Build 6 kept the data in public/js/mockData.js and pretended to be a server.
// That is gone. Every function below now sends a real HTTP request to the
// Express-free Node server in src/ and returns the JSON it answers with:
//
//   GET  /api/events?q=...          public event search
//   GET  /api/events/:id            one published event, with its tiers
//   GET  /api/events/mine           the signed-in organizer's own events
//   POST /api/events                create a draft event
//   POST /api/events/:id/tiers      add a ticket tier
//   POST /api/events/:id/publish    make an event public
//   POST /api/events/:id/unpublish  hide it again
//   POST /api/events/:id/image      upload or replace the cover image
//   POST /api/bookings              hold seats (a pending booking)
//   GET  /api/bookings              the signed-in attendee's bookings
//   GET  /api/bookings/:reference   one of the attendee's bookings
//   POST /api/bookings/:reference/pay      pay with a card token
//   POST /api/bookings/:reference/cancel   give the seats back
//   POST /api/auth/signup           create an account, get a token
//   POST /api/auth/login            log in, get a token
//   GET  /api/auth/me               the signed-in user
//
// Rules this file follows, every time:
//   - the caller is identified by the token from session.js, sent as
//     "Authorization: Bearer <token>". A user id is NEVER put in a request
//     body, because the server decides identity from the token alone;
//   - the server owns every business rule. This file does not re-check
//     quantities, prices or ownership: it sends the request and reports the
//     server's answer, so the screen and the API can never disagree;
//   - a failure is thrown as an ApiError with three fields the pages rely on:
//       error.code    "SOLD_OUT", "FORBIDDEN", ...
//       error.message a sentence that is safe to show the user
//       error.status  the HTTP status the server answered with
//   - there is no mock fallback. If the server is down, the page shows an
//     error instead of old fake data.
//
// Money rule: prices stay whole numbers of kobo (250000 means ₦2,500). Only
// formatPrice() turns one into text, and every price on every screen must go
// through it.

import { getToken, getUser } from "./session.js";

// ---------------------------------------------------------------------------
// Artwork
//
// The Build 6 mock events carried imageSrc and imageAlt. The real API does
// not: an event is only a title, city, venue and date, because the build does
// not have image upload. home.js and event.js still draw an <img>, so this
// module fills the two fields in itself:
//   - the seeded demo events have artwork files whose names match their
//     titles, so those keep their own picture;
//   - any other event (one created on the organizer page) gets one shared
//     placeholder, rather than a broken image.
// This is presentation only. Nothing here is sent back to the server.
// ---------------------------------------------------------------------------

const EVENT_ARTWORK_DIR = "./images/events/";
const DEFAULT_EVENT_ARTWORK = `${EVENT_ARTWORK_DIR}abuja-jazz-night.webp`;

const KNOWN_EVENT_ARTWORK_SLUGS = new Set([
  "abuja-family-fun-day",
  "abuja-jazz-night",
  "abuja-tech-summit",
  "draft-new-year-party",
  "enugu-comedy-night",
  "lagos-afrobeats-concert",
  "lagos-tech-meetup",
  "ph-wine-food-fair",
]);

/**
 * Turn a title into the file-name part of an artwork path:
 * "Abuja Jazz Night" becomes "abuja-jazz-night".
 *
 * @param {unknown} title
 * @returns {string}
 */
function artworkSlug(title) {
  return String(title)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * The two image fields the pages expect, built from the event title.
 *
 * @param {unknown} title
 * @returns {{ imageSrc: string, imageAlt: string }}
 */
function artworkFor(title) {
  const slug = artworkSlug(title);
  const imageSrc = KNOWN_EVENT_ARTWORK_SLUGS.has(slug)
    ? `${EVENT_ARTWORK_DIR}${slug}.webp`
    : DEFAULT_EVENT_ARTWORK;

  return {
    imageSrc,
    imageAlt: `Artwork for the event "${String(title)}".`,
  };
}

/**
 * The two image fields for one event, uploaded image first.
 *
 * When the server has an uploaded image, the event carries imagePath (a path
 * such as "/uploads/events/<name>.png"). That file wins over the bundled
 * artwork. Its alt text is used when it has one; a blank alt falls back to the
 * artwork sentence, because an empty alt would hide the picture from someone
 * who cannot see it.
 *
 * An event with no uploaded image (imagePath null, blank or absent, which is
 * every event created before image upload existed) gets exactly the bundled
 * artwork it got before.
 *
 * @param {object} event - a summary or a full event from the API
 * @returns {{ imageSrc: string, imageAlt: string }}
 */
function imageFieldsFor(event) {
  const fallback = artworkFor(event.title);

  const uploaded =
    typeof event.imagePath === "string" ? event.imagePath.trim() : "";

  if (uploaded === "") {
    return fallback;
  }

  const alt =
    typeof event.imageAlt === "string" && event.imageAlt.trim() !== ""
      ? event.imageAlt.trim()
      : fallback.imageAlt;

  return { imageSrc: uploaded, imageAlt: alt };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * Build the Error a rejected Promise carries.
 *
 * Every failure in this file goes through here, so a caller can always trust
 * error.code, error.message and error.status (see the note at the top).
 *
 * @param {string} code - machine-readable, for example "SOLD_OUT"
 * @param {string} message - human text, safe to show
 * @param {number} [status] - the HTTP status, or 0 when no request was made
 * @returns {Error}
 */
function apiError(code, message, status = 0) {
  const error = new Error(message);
  error.name = "ApiError";
  error.code = code;
  error.status = status;
  return error;
}

/**
 * Turn a failed HTTP response into an ApiError.
 *
 * The backend always answers a failure with
 * {"error": {"code": "...", "message": "..."}} (see src/http/app.js). When a
 * proxy, a 404 page or a crashed server sends something else instead, the
 * status is still kept and a readable sentence is built from it, so the page
 * never has to deal with a missing error body.
 *
 * @param {Response} response
 * @param {unknown} data - the parsed body, or null when it was not JSON
 * @returns {Error}
 */
function errorFromResponse(response, data) {
  const body = isPlainObject(data) && isPlainObject(data.error) ? data.error : null;

  const code =
    body !== null && typeof body.code === "string" && body.code !== ""
      ? body.code
      : `HTTP_${response.status}`;

  const message =
    body !== null &&
    typeof body.message === "string" &&
    body.message.trim() !== ""
      ? body.message
      : `the server answered with HTTP ${response.status}`;

  return apiError(code, message, response.status);
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/**
 * True for a value created by {} or JSON.parse and not by a class.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isPlainObject(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

/**
 * True for a whole number, such as 250000 kobo.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isWholeNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value);
}

/**
 * Read one named value out of a success body.
 *
 * A success body always has exactly one key, for example {booking: {...}}, so
 * a missing key means the server and this file disagree about the contract.
 * That is reported as an error rather than passed on as undefined, which would
 * break a page much further away from the cause.
 *
 * @param {unknown} data
 * @param {string} key
 * @param {string} label - used in the message
 * @returns {unknown}
 */
function readEnvelope(data, key, label) {
  if (!isPlainObject(data) || data[key] === undefined || data[key] === null) {
    throw apiError(
      "INVALID_RESPONSE",
      `the server response did not include ${label}`,
      502,
    );
  }
  return data[key];
}

/**
 * Read one named list out of a success body, such as {events: [...]}.
 *
 * @param {unknown} data
 * @param {string} key
 * @param {string} label
 * @returns {unknown[]}
 */
function readList(data, key, label) {
  const value = readEnvelope(data, key, label);
  if (!Array.isArray(value)) {
    throw apiError("INVALID_RESPONSE", `${label} was not a list`, 502);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Response shapes
//
// The pages were written against the Build 6 shapes. The real API sends almost
// the same fields, so the small differences are fixed here, once, instead of
// changing home.js or event.js:
//   - a public event summary needs imageSrc and imageAlt (see Artwork above);
//   - an event detail needs the same two fields;
//   - a tier is already {id, name, priceCents, capacity, sold}.
// ---------------------------------------------------------------------------

/**
 * Turn a list summary into the shape home.js draws.
 *
 * @param {unknown} summary
 * @returns {object}
 */
function toEventSummary(summary) {
  if (!isPlainObject(summary)) {
    throw apiError("INVALID_RESPONSE", "an event summary was not an object", 502);
  }

  return {
    id: summary.id,
    title: summary.title,
    venue: summary.venue,
    city: summary.city,
    date: summary.date,
    // null means "this event has no tiers yet", which home.js already shows
    // as "No tickets".
    cheapestPriceCents:
      summary.cheapestPriceCents === undefined ? null : summary.cheapestPriceCents,
    seatsLeft: summary.seatsLeft,
    ...imageFieldsFor(summary),
  };
}

/**
 * Turn a tier into the shape event.js draws.
 *
 * @param {unknown} tier
 * @returns {object}
 */
function toTier(tier) {
  if (!isPlainObject(tier)) {
    throw apiError("INVALID_RESPONSE", "a ticket tier was not an object", 502);
  }

  return {
    id: tier.id,
    name: tier.name,
    priceCents: tier.priceCents,
    capacity: tier.capacity,
    sold: tier.sold,
  };
}

/**
 * Turn a full event into the shape event.js and the organizer page draw.
 *
 * @param {unknown} event
 * @returns {object}
 */
function toEvent(event) {
  if (!isPlainObject(event)) {
    throw apiError("INVALID_RESPONSE", "an event was not an object", 502);
  }

  const tiers = Array.isArray(event.tiers) ? event.tiers.map(toTier) : [];

  return {
    id: event.id,
    title: event.title,
    city: event.city,
    venue: event.venue,
    date: event.date,
    published: event.published,
    organizerId: event.organizerId === undefined ? null : event.organizerId,
    tiers,
    ...imageFieldsFor(event),
  };
}

// ---------------------------------------------------------------------------
// The request helper
// ---------------------------------------------------------------------------

/**
 * Send one request and return the parsed JSON body.
 *
 * This is the only place in the browser that calls fetch. Everything else in
 * this file is a thin description of one endpoint on top of it.
 *
 * @param {"GET"|"POST"} method
 * @param {string} path - an absolute path such as "/api/events"
 * @param {{ body?: unknown, auth?: boolean, token?: string }} [options]
 *   body: the object to send as JSON (omitted means "send no body at all").
 *   auth: false for a public endpoint, so no Authorization header is sent.
 *   token: an explicit bearer token to use instead of the saved session token.
 * @returns {Promise<unknown>} the parsed success body
 * @throws {Error} ApiError for a bad token, a failed request or a failed parse
 */
async function request(method, path, options = {}) {
  const { body, auth = true, token: suppliedToken } = options;

  const headers = { Accept: "application/json" };
  let payload;

  if (body !== undefined) {
    try {
      payload = JSON.stringify(body);
    } catch (error) {
      // A cyclic object or a BigInt cannot become JSON. That is a mistake in
      // the calling page, so it is reported before any request is made.
      throw apiError(
        "VALIDATION",
        "the request body could not be turned into JSON",
        400,
      );
    }
    headers["Content-Type"] = "application/json";
  }

  if (auth) {
    // An explicitly supplied token takes precedence over the saved session,
    // so a caller can authenticate a request before saving a session.
    const hasSuppliedToken = suppliedToken !== undefined;
    const token = hasSuppliedToken ? suppliedToken : getToken();

    if (
      typeof token !== "string" ||
      token.trim() === "" ||
      /\s/.test(token)
    ) {
      // No point asking the server: without a token the answer would be 401.
      throw apiError("UNAUTHENTICATED", "please log in to continue", 401);
    }
    headers.Authorization = `Bearer ${token}`;
  }

  let response;
  try {
    response = await fetch(path, { method, headers, body: payload });
  } catch (cause) {
    // fetch only rejects when the request never reached the server (offline,
    // wrong address). An HTTP error status resolves normally, below.
    throw apiError(
      "NETWORK",
      "could not reach the server. Check your connection and try again.",
      0,
    );
  }

  const data = await readJsonBody(response);

  if (!response.ok) {
    throw errorFromResponse(response, data);
  }

  return data;
}

/**
 * Read a response body as JSON without ever throwing.
 *
 * A successful delete or a proxy error page may have no JSON at all. In that
 * case null is returned and the caller decides what it means, so a non-JSON
 * answer can never crash a page with "Unexpected token <".
 *
 * @param {Response} response
 * @returns {Promise<unknown>} the parsed value, or null
 */
async function readJsonBody(response) {
  let text;
  try {
    text = await response.text();
  } catch (error) {
    return null;
  }

  if (text === "") {
    return null;
  }

  try {
    return JSON.parse(text);
  } catch (error) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

/**
 * Create an account and get a token.
 *
 * POST /api/auth/signup accepts name, email, password and an optional role.
 * The password is sent as-is over the connection and is never stored in this
 * file or in the browser: only the token that comes back is kept, by
 * session.js.
 *
 * @param {{ name: string, email: string, password: string, role?: string }} input
 * @returns {Promise<{ token: string }>}
 */
export function signup(input) {
  if (!isPlainObject(input)) {
    throw apiError("VALIDATION", "signup details must be an object", 400);
  }

  // Field by field, so nothing else a caller passes can travel to the server.
  const body = {
    name: input.name,
    email: input.email,
    password: input.password,
  };
  if (input.role !== undefined) {
    body.role = input.role;
  }

  return request("POST", "/api/auth/signup", { body, auth: false });
}

/**
 * Log in and get a token.
 *
 * POST /api/auth/login gives the same INVALID_CREDENTIALS answer for an
 * unknown email and a wrong password, so this client cannot be used to find
 * out which emails exist.
 *
 * @param {{ email: string, password: string }} input
 * @returns {Promise<{ token: string }>}
 */
export function login(input) {
  if (!isPlainObject(input)) {
    throw apiError("VALIDATION", "login details must be an object", 400);
  }

  return request("POST", "/api/auth/login", {
    body: { email: input.email, password: input.password },
    auth: false,
  });
}

/**
 * Read the signed-in user.
 *
 * When a token is passed, it is used for this request only and is not stored.
 * That lets the login/signup flow fetch the user before saving a session.
 *
 * @param {string} [token]
 * @returns {Promise<{ user: object }>}
 */
export function getCurrentUser(token) {
  const options = token === undefined ? {} : { token };
  return request("GET", "/api/auth/me", options);
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

// The only search options GET /api/events understands. Sending anything else
// is refused by the backend, so a typo is caught here first.
const SEARCH_OPTIONS = Object.freeze([
  "q",
  "city",
  "from",
  "to",
  "maxPriceCents",
  "onlyAvailable",
  "sortBy",
]);

/**
 * Turn the search form's criteria into a query string.
 *
 * Blank text and undefined values are left out entirely, so a cleared search
 * box means "no filter" instead of "q=". Max price is already whole kobo and
 * onlyAvailable is already a boolean when it arrives here (home.js did that
 * conversion), so they are only turned back into text for the URL.
 *
 * @param {object} criteria
 * @returns {string} for example "q=jazz&sortBy=price"
 */
function buildEventQuery(criteria) {
  if (!isPlainObject(criteria)) {
    throw apiError("VALIDATION", "search criteria must be an object", 400);
  }

  const params = new URLSearchParams();

  for (const key of Object.keys(criteria)) {
    if (!SEARCH_OPTIONS.includes(key)) {
      throw apiError("VALIDATION", `unknown search option: ${key}`, 400);
    }
  }

  for (const key of SEARCH_OPTIONS) {
    const value = criteria[key];

    if (value === undefined || value === null) {
      continue;
    }

    if (typeof value === "boolean") {
      params.set(key, value ? "true" : "false");
    } else if (typeof value === "number") {
      params.set(key, String(value));
    } else if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed !== "") {
        params.set(key, trimmed);
      }
    } else {
      throw apiError("VALIDATION", `${key} has a value the search cannot use`, 400);
    }
  }

  return params.toString();
}

/**
 * The published events that match the criteria. Public: no token is sent.
 *
 * Criteria (all optional):
 *   q              text in the title or venue
 *   city           exact city, case-insensitive
 *   from / to      inclusive date limits, "YYYY-MM-DD"
 *   maxPriceCents  cheapest tier at most this many kobo
 *   onlyAvailable  true keeps events with seats left
 *   sortBy         "date" (the default), "price" or "availability"
 *
 * @param {object} [criteria]
 * @returns {Promise<{ events: object[] }>}
 */
export async function listEvents(criteria = {}) {
  const query = buildEventQuery(criteria);
  const path = query === "" ? "/api/events" : `/api/events?${query}`;

  const data = await request("GET", path, { auth: false });
  return { events: readList(data, "events", "an event list").map(toEventSummary) };
}

/**
 * One published event with its ticket tiers. Public: no token is sent.
 *
 * An unpublished draft answers NOT_FOUND, exactly like an unknown id, so this
 * call cannot reveal that a draft exists.
 *
 * @param {string} eventId
 * @returns {Promise<{ event: object }>}
 */
export async function getEvent(eventId) {
  const data = await request(
    "GET",
    `/api/events/${encodeURIComponent(eventId)}`,
    { auth: false },
  );

  return { event: toEvent(readEnvelope(data, "event", "an event")) };
}

/**
 * The signed-in organizer's own events, drafts included.
 *
 * @returns {Promise<{ events: object[] }>}
 */
export async function listOwnEvents() {
  const data = await request("GET", "/api/events/mine");
  return { events: readList(data, "events", "an event list").map(toEvent) };
}

/**
 * Create a draft event owned by the signed-in organizer.
 *
 * Only the four fields an event is made of are sent. The id, the published
 * flag, the tiers and the organizer are decided by the server: organizerId
 * comes from the token, never from this body.
 *
 * @param {{ title: string, city: string, venue: string, date: string }} input
 * @returns {Promise<{ event: object }>}
 */
export async function createEvent(input) {
  if (!isPlainObject(input)) {
    throw apiError("VALIDATION", "event details must be an object", 400);
  }

  const data = await request("POST", "/api/events", {
    body: {
      title: input.title,
      city: input.city,
      venue: input.venue,
      date: input.date,
    },
  });

  return { event: toEvent(readEnvelope(data, "event", "an event")) };
}

/**
 * Add a ticket tier to one of the signed-in organizer's events.
 *
 * @param {string} eventId
 * @param {{ name: string, priceCents: number, capacity: number }} tier
 * @returns {Promise<{ tier: object }>}
 */
export async function addTier(eventId, tier) {
  if (!isPlainObject(tier)) {
    throw apiError("VALIDATION", "tier details must be an object", 400);
  }

  const data = await request(
    "POST",
    `/api/events/${encodeURIComponent(eventId)}/tiers`,
    {
      body: {
        name: tier.name,
        priceCents: tier.priceCents,
        capacity: tier.capacity,
      },
    },
  );

  return { tier: toTier(readEnvelope(data, "tier", "a ticket tier")) };
}

/**
 * Publish one of the signed-in organizer's events.
 *
 * A publish with no tiers is refused by the server with INVALID_STATE. There
 * is no body: the event id is in the path and the organizer is the token.
 *
 * @param {string} eventId
 * @returns {Promise<{ event: object }>}
 */
export async function publishEvent(eventId) {
  const data = await request(
    "POST",
    `/api/events/${encodeURIComponent(eventId)}/publish`,
  );

  return { event: toEvent(readEnvelope(data, "event", "an event")) };
}

/**
 * Hide one of the signed-in organizer's events again.
 *
 * @param {string} eventId
 * @returns {Promise<{ event: object }>}
 */
export async function unpublishEvent(eventId) {
  const data = await request(
    "POST",
    `/api/events/${encodeURIComponent(eventId)}/unpublish`,
  );

  return { event: toEvent(readEnvelope(data, "event", "an event")) };
}

/**
 * Upload or replace the cover image of one of the organizer's events.
 *
 * POST /api/events/:id/image takes JSON, not a form upload:
 *   { mimeType, imageBase64, imageAlt? }
 * The picture travels as base64 text, because that is the contract the backend
 * accepts. The server checks the bytes, writes the file and stores the
 * reference, then answers { event } with the new imagePath and imageAlt.
 *
 * Only those three fields are sent. organizerId is never sent: the server
 * reads the organizer from the token, so a page cannot upload to somebody
 * else's event.
 *
 * @param {string} eventId
 * @param {{ mimeType: string, imageBase64: string, imageAlt?: string }} image
 * @returns {Promise<{ event: object }>}
 * @throws {Error} ApiError such as VALIDATION, PAYLOAD_TOO_LARGE, FORBIDDEN
 *   or NOT_FOUND, with the server's status
 */
export async function uploadEventImage(eventId, image) {
  if (!isPlainObject(image)) {
    throw apiError("VALIDATION", "image details must be an object", 400);
  }

  const body = {
    mimeType: image.mimeType,
    imageBase64: image.imageBase64,
  };

  // An omitted alt text is left out of the body, so the server can build its
  // own fallback from the event title. An empty string is sent as it is, and
  // the server also treats that as "no alt text".
  if (image.imageAlt !== undefined) {
    body.imageAlt = image.imageAlt;
  }

  const data = await request(
    "POST",
    `/api/events/${encodeURIComponent(eventId)}/image`,
    { body },
  );

  return { event: toEvent(readEnvelope(data, "event", "an event")) };
}

// ---------------------------------------------------------------------------
// Bookings
// ---------------------------------------------------------------------------

/**
 * Book seats and hold them in a pending booking.
 *
 * Only eventId, tierName and quantity are sent. userId is deliberately absent:
 * the server reads the attendee from the token, so a page cannot book (or pay
 * for, or cancel) anything as somebody else. The price is computed by the
 * server from the stored tier, never from the request.
 *
 * @param {{ eventId: string, tierName: string, quantity: number }} input
 * @returns {Promise<{ booking: object }>}
 */
export async function createBooking(input) {
  if (!isPlainObject(input)) {
    throw apiError("VALIDATION", "booking must be an object", 400);
  }

  const data = await request("POST", "/api/bookings", {
    body: {
      eventId: input.eventId,
      tierName: input.tierName,
      quantity: input.quantity,
    },
  });

  const booking = readEnvelope(data, "booking", "a booking");
  rememberBooking(booking);
  return { booking };
}

/**
 * The signed-in attendee's own bookings, oldest first.
 *
 * These read responses carry eventTitle (the server joins the event); the
 * create/pay/cancel responses do not, and this file does not add it to them.
 *
 * @returns {Promise<{ bookings: object[] }>}
 */
export async function listBookings() {
  const data = await request("GET", "/api/bookings");
  const bookings = readList(data, "bookings", "a booking list");

  for (const booking of bookings) {
    rememberBooking(booking);
  }

  return { bookings };
}

/**
 * Read one of the signed-in attendee's bookings.
 *
 * Somebody else's reference answers FORBIDDEN; an unknown one answers
 * NOT_FOUND. Both are thrown, so the page can show the message.
 *
 * @param {string} reference
 * @returns {Promise<{ booking: object }>}
 */
export async function getBooking(reference) {
  const data = await request(
    "GET",
    `/api/bookings/${encodeURIComponent(reference)}`,
  );

  const booking = readEnvelope(data, "booking", "a booking");
  rememberBooking(booking);
  return { booking };
}

/**
 * Pay a pending booking with a card token.
 *
 * Only the token is sent. A real card number is never accepted, stored or
 * logged, and the amount charged comes from the stored booking.
 *
 * @param {string} reference
 * @param {{ cardToken?: string }} [input]
 * @returns {Promise<{ booking: object }>}
 */
export async function pay(reference, input = {}) {
  if (!isPlainObject(input)) {
    throw apiError("VALIDATION", "payment options must be an object", 400);
  }

  const body = input.cardToken === undefined ? {} : { cardToken: input.cardToken };

  const data = await request(
    "POST",
    `/api/bookings/${encodeURIComponent(reference)}/pay`,
    { body },
  );

  const booking = readEnvelope(data, "booking", "a booking");
  rememberBooking(booking);
  return { booking };
}

/**
 * Cancel a pending booking and give its seats back.
 *
 * No body is sent at all: the reference is in the path and the attendee is
 * the token, and the backend reads no body on this route.
 *
 * @param {string} reference
 * @returns {Promise<{ booking: object }>}
 */
export async function cancelBooking(reference) {
  const data = await request(
    "POST",
    `/api/bookings/${encodeURIComponent(reference)}/cancel`,
  );

  const booking = readEnvelope(data, "booking", "a booking");
  rememberBooking(booking);
  return { booking };
}

// ---------------------------------------------------------------------------
// The pending-booking cache
//
// event.js asks "is there a pending booking for this event?" synchronously, on
// page load, so it cannot wait for a network answer. This module therefore
// remembers what it already knows: every booking it created, paid, cancelled
// or read is kept here by event id, newest last.
//
// This is NOT saved data and NOT a mock: it only holds responses the server
// just sent. Its one limit is worth knowing: because nothing is written to
// sessionStorage any more, a full page reload starts with an empty cache, and
// the event page will not restore a checkout screen from a booking made
// before that reload. The organizer page and My Tickets page read the real
// list, so nothing is lost server-side.
// ---------------------------------------------------------------------------

const pendingByEventId = new Map();

// The authenticated user that currently owns the in-memory cache above.
// null means "nobody": either no one is signed in, or the cache is empty.
let pendingCacheUserId = null;

/**
 * The id of the signed-in user, or null when there is no valid session.
 *
 * @returns {string|null}
 */
function currentPendingUserId() {
  const user = getUser();
  if (!isPlainObject(user)) {
    return null;
  }
  if (typeof user.id !== "string" || user.id === "") {
    return null;
  }
  return user.id;
}

/**
 * Make sure the in-memory cache belongs to the signed-in user.
 *
 * When the user id changed (or there is no user at all) the cache is cleared
 * before anything reads or writes it, so one attendee can never see another
 * attendee's cached booking in the same tab. Returns the current user id,
 * or null when nobody is signed in.
 *
 * @returns {string|null}
 */
function ensurePendingCacheUser() {
  const userId = currentPendingUserId();
  if (userId === null) {
    // No authenticated user: drop any previous user's cache.
    pendingByEventId.clear();
    pendingCacheUserId = null;
    return null;
  }
  if (pendingCacheUserId !== userId) {
    // A different user is now signed in: start with an empty cache.
    pendingByEventId.clear();
    pendingCacheUserId = userId;
  }
  return userId;
}

/**
 * Remember one booking so getPendingBooking() can answer without a request.
 *
 * A pending booking replaces the previous one for that event. A paid or
 * cancelled booking removes it, because it is no longer blocking a new one.
 *
 * @param {unknown} booking
 * @returns {void}
 */
function rememberBooking(booking) {
  if (!isPlainObject(booking)) {
    return;
  }
  if (typeof booking.eventId !== "string" || booking.eventId === "") {
    return;
  }

  // The cache is scoped to the signed-in user. Only a booking whose userId
  // matches the signed-in user's id exactly is cached. A missing, blank,
  // malformed or different userId is never cached.
  const userId = ensurePendingCacheUser();
  if (userId === null) {
    return;
  }
  if (booking.userId !== userId) {
    return;
  }

  if (booking.status === "pending") {
    pendingByEventId.set(booking.eventId, booking);
  } else {
    pendingByEventId.delete(booking.eventId);
  }
}

/**
 * The latest pending booking this module knows about for one event.
 *
 * Synchronous on purpose, because event.js calls it without `await`. Returns a
 * copy, so a page that changes the result cannot change the cache.
 *
 * @param {string} eventId
 * @returns {object|null}
 */
export function getPendingBooking(eventId) {
  // Clear the cache first if the signed-in user changed since it was built.
  ensurePendingCacheUser();
  const booking = pendingByEventId.get(eventId);
  return booking === undefined ? null : { ...booking };
}

/**
 * Ask the server whether this attendee still has a pending booking for one
 * event, and remember the answer.
 *
 * getPendingBooking() above cannot survive a page reload: it only knows what
 * this tab has seen since the page loaded. After a reload the server still
 * holds the attendee's seats, but the checkout screen has disappeared. This
 * function closes that gap by reading the real list from
 * GET /api/bookings (through listBookings(), so the request logic is not
 * written twice), then putting the matching booking back into the cache.
 *
 * The list arrives oldest first, so the LAST matching entry is the newest
 * pending booking, and that is the one returned.
 *
 * @param {string} eventId
 * @returns {Promise<object|null>} the newest pending booking for the event,
 *   or null when there is none or nobody is signed in
 * @throws {Error} ApiError for a network or server failure (never for a
 *   missing sign-in, which is not an error on a public page)
 */
export async function loadPendingBooking(eventId) {
  // A visitor who is not signed in cannot have a booking, and asking the
  // server would only produce a 401. No request is made in that case. The
  // cache is cleared so a previous user's booking cannot linger.
  if (getToken() === null) {
    pendingByEventId.clear();
    pendingCacheUserId = null;
    return null;
  }

  // Make sure the cache belongs to whoever is signed in now, and remember
  // who that is so an account switch during the request can be detected.
  const pendingUserIdBeforeRequest = ensurePendingCacheUser();
  if (pendingUserIdBeforeRequest === null) {
    return null;
  }

  let bookings;
  try {
    // listBookings() also remembers every row it returns, so after this call
    // the rest of the visit can use the synchronous cache again.
    const result = await listBookings();
    bookings = result.bookings;
    // An account switch during the request must not let the previous user's
    // booking be returned to the new user.
    const pendingUserIdAfterRequest = ensurePendingCacheUser();
    if (pendingUserIdAfterRequest !== pendingUserIdBeforeRequest) {
      return null;
    }
  } catch (error) {
    // An expired or revoked token means "not signed in any more", not "this
    // event cannot be shown". The public event details must still load.
    if (error && error.code === "UNAUTHENTICATED") {
      // The saved user object may still exist, but the server rejected the
      // token. Clear the cache explicitly rather than relying on
      // ensurePendingCacheUser(), which would keep a stale user id.
      pendingByEventId.clear();
      pendingCacheUserId = null;
      return null;
    }
    // Anything else (offline, 500, a malformed response) is a real failure and
    // must not be hidden from the caller.
    throw error;
  }

  let newestPending = null;

  for (const booking of bookings) {
    if (!isPlainObject(booking)) {
      continue;
    }
    if (
      booking.eventId === eventId &&
      booking.status === "pending" &&
      booking.userId === pendingUserIdBeforeRequest
    ) {
      // Keep going: a later match is a newer booking.
      newestPending = booking;
    }
  }

  if (newestPending === null) {
    // The server says there is no pending booking for this event, so any
    // entry left in the cache is out of date and must not be offered again.
    pendingByEventId.delete(eventId);
    return null;
  }

  rememberBooking(newestPending);

  // A copy, like getPendingBooking() returns, so a page that changes the
  // result cannot change the cache.
  return { ...newestPending };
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
    throw apiError("VALIDATION", "priceCents must be a whole number of kobo", 400);
  }

  const naira = Math.floor(priceCents / 100);
  const kobo = priceCents % 100;
  const koboText = kobo === 0 ? "" : `.${String(kobo).padStart(2, "0")}`;

  return `₦${groupThousands(naira)}${koboText}`;
}
