// src/http/routes/events.js
//
// Build 4 Step 6, Checkpoint C — the event routes.
//
// Seven routes, each one a thin adapter:
//   read the request -> call one eventService method -> choose a status code.
//
// No business rule lives here. Blank titles, prices, capacities, publishing
// rules, search, filtering and sorting all stay in src/domain/ and
// src/services/eventService.js. This file must not decide any of them a
// second time.
//
// Request bodies are copied field by field on purpose. A client must not be
// able to choose an id, publish itself, or otherwise write a field it does
// not own: anything outside the listed fields is simply never read.
//
// Every success body is an object with one named key, mirroring the error
// shape {"error": {...}} used by src/http/app.js.

import { randomUUID } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import path from "node:path";
import { HttpError, requireService } from "./requestHelpers.js";
import { parseEventSearchQuery } from "./queryParams.js";
import { requireRole, requireUser } from "../guards.js";
import { EVENT_UPLOADS_DIR } from "../../config.js";

/**
 * Register a route whose request must carry a JSON body.
 *
 * `expectsJsonBody` is read by src/http/app.js BEFORE the handler runs: when
 * it is true the body is parsed, and a malformed or empty body becomes
 * 400 BAD_REQUEST without the handler ever being called. When it is false the
 * body is not read at all.
 *
 * The flag is set by looking the route up again, which is safe because a
 * pattern only matches itself: ":id" compiles to "([^/]+)", so the literal
 * path "/api/events/:id/tiers" still matches that route.
 *
 * src/http/app.js has the same few lines for its own built-in routes. The
 * copy here keeps this module self-contained, so adding the event routes does
 * not require editing that file.
 *
 * @param {import("../router.js").Router} router
 * @param {string} method
 * @param {string} pattern
 * @param {Function} handler
 */
function addJsonRoute(router, method, pattern, handler) {
  router.add(method, pattern, handler);

  const match = router.findRoute(method, pattern);
  if (match) {
    match.route.expectsJsonBody = true;
  }
}

// ---------------------------------------------------------------------------
// Uploaded event image rules
// ---------------------------------------------------------------------------
//
// The route below decides these rules. File handling is an HTTP concern here,
// not a business rule, so it is not in src/domain/ or the service.

// The largest image the route accepts AFTER decoding from base64.
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

// The longest alt text the route accepts.
const MAX_IMAGE_ALT_LENGTH = 200;

// Standard base64 uses 4 characters for every 3 bytes, so this is the longest
// encoded string that can still decode to MAX_IMAGE_BYTES.
const MAX_BASE64_LENGTH = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 4;

// Standard base64 letters only, with at most two padding characters at the end.
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

// The three accepted types. Nothing else is stored, whatever the client says.
const ALLOWED_IMAGE_MIME_TYPES = Object.freeze([
  "image/jpeg",
  "image/png",
  "image/webp",
]);

// A stored reference must look exactly like this: one generated filename in
// the uploads folder. Anything else is not a file this app wrote, so it is
// never deleted.
const UPLOAD_REFERENCE_PATTERN =
  /^\/uploads\/events\/([A-Za-z0-9_-]+\.(jpg|jpeg|png|webp))$/;

/**
 * Check the declared MIME type against the allow-list.
 *
 * @param {unknown} value
 * @returns {string} the normalised MIME type
 * @throws {HttpError} 400 VALIDATION
 */
function requireDeclaredImageType(value) {
  if (typeof value !== "string") {
    throw new HttpError(
      400,
      "VALIDATION",
      "mimeType must be image/jpeg, image/png or image/webp",
    );
  }

  const normalised = value.trim().toLowerCase();

  if (!ALLOWED_IMAGE_MIME_TYPES.includes(normalised)) {
    throw new HttpError(
      400,
      "VALIDATION",
      "mimeType must be image/jpeg, image/png or image/webp",
    );
  }

  return normalised;
}

/**
 * Turn the base64 text into bytes, refusing bad or oversized input first.
 *
 * The encoded length is checked BEFORE decoding, so a huge string is refused
 * without building a large Buffer. The decoded length is checked again
 * afterwards, because padding makes the estimate a little imprecise.
 *
 * @param {unknown} raw
 * @returns {Buffer} the decoded image bytes
 * @throws {HttpError} 400 VALIDATION or 413 PAYLOAD_TOO_LARGE
 */
function decodeImageBase64(raw) {
  if (typeof raw !== "string") {
    throw new HttpError(400, "VALIDATION", "imageBase64 must be a base64 string");
  }

  const encoded = raw.trim();

  if (encoded === "") {
    throw new HttpError(400, "VALIDATION", "imageBase64 must not be empty");
  }

  if (encoded.startsWith("data:")) {
    throw new HttpError(
      400,
      "VALIDATION",
      "imageBase64 must not include a data URL prefix",
    );
  }

  if (encoded.length > MAX_BASE64_LENGTH) {
    throw new HttpError(
      413,
      "PAYLOAD_TOO_LARGE",
      "image must be 2 MiB or smaller",
    );
  }

  if (encoded.length % 4 !== 0 || !BASE64_PATTERN.test(encoded)) {
    throw new HttpError(
      400,
      "VALIDATION",
      "imageBase64 must be standard base64",
    );
  }

  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  const estimatedBytes = (encoded.length / 4) * 3 - padding;

  if (estimatedBytes > MAX_IMAGE_BYTES) {
    throw new HttpError(
      413,
      "PAYLOAD_TOO_LARGE",
      "image must be 2 MiB or smaller",
    );
  }

  const buffer = Buffer.from(encoded, "base64");

  if (buffer.length === 0) {
    throw new HttpError(400, "VALIDATION", "imageBase64 must contain image data");
  }

  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new HttpError(
      413,
      "PAYLOAD_TOO_LARGE",
      "image must be 2 MiB or smaller",
    );
  }

  return buffer;
}

/**
 * Identify an image from its first bytes, never from its name or its
 * declared type.
 *
 * @param {Buffer} buffer
 * @returns {{ mimeType: string, extension: string } | null} null when the
 *   bytes are not a JPEG, PNG or WebP image
 */
function detectImageType(buffer) {
  // JPEG: FF D8 FF
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return { mimeType: "image/jpeg", extension: "jpg" };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { mimeType: "image/png", extension: "png" };
  }

  // WebP: "RIFF" at bytes 0-3 and "WEBP" at bytes 8-11.
  if (
    buffer.length >= 12 &&
    buffer.toString("latin1", 0, 4) === "RIFF" &&
    buffer.toString("latin1", 8, 12) === "WEBP"
  ) {
    return { mimeType: "image/webp", extension: "webp" };
  }

  return null;
}

/**
 * Trim the supplied alt text, or build one from the event title.
 *
 * @param {unknown} rawAlt
 * @param {string} eventTitle
 * @returns {string} the alt text to store, never blank
 * @throws {HttpError} 400 VALIDATION
 */
function resolveImageAlt(rawAlt, eventTitle) {
  if (rawAlt !== undefined && rawAlt !== null && typeof rawAlt !== "string") {
    throw new HttpError(400, "VALIDATION", "imageAlt must be a string");
  }

  const trimmed = typeof rawAlt === "string" ? rawAlt.trim() : "";

  if (trimmed.length > MAX_IMAGE_ALT_LENGTH) {
    throw new HttpError(
      400,
      "VALIDATION",
      "imageAlt must be 200 characters or fewer",
    );
  }

  if (trimmed !== "") {
    return trimmed;
  }

  const title = typeof eventTitle === "string" ? eventTitle.trim() : "";
  const fallback = "Cover image for " + (title === "" ? "event" : title);

  return fallback.length > MAX_IMAGE_ALT_LENGTH
    ? fallback.slice(0, MAX_IMAGE_ALT_LENGTH)
    : fallback;
}

/**
 * Delete a file, ignoring any failure.
 *
 * @param {string} absolutePath
 * @returns {Promise<boolean>} true when the file was removed
 */
async function removeFileQuietly(absolutePath) {
  try {
    await unlink(absolutePath);
    return true;
  } catch (error) {
    return false;
  }
}

/**
 * Create a new file with exclusive creation and write the whole image to it.
 *
 * The path is opened with "wx": the file is created only when that name is
 * free, and an existing file can never be overwritten. A file this call did
 * not create is never deleted, so an EEXIST error leaves the old file alone.
 *
 * A write can fail after the file already exists (a full disk, a device
 * error, the process being stopped). The partial file is then removed, so the
 * uploads folder never keeps half an image.
 *
 * `openFile` is a parameter so a check can pass a fake opener. Production
 * code always uses node:fs open().
 *
 * @param {string} absolutePath
 * @param {Buffer} buffer
 * @param {typeof open} [openFile]
 * @returns {Promise<void>}
 * @throws the original filesystem error
 */
export async function writeNewImageFile(absolutePath, buffer, openFile = open) {
  // If this throws EEXIST, nothing was created, so nothing is removed below.
  const handle = await openFile(absolutePath, "wx");

  try {
    await handle.writeFile(buffer);
    await handle.close();
  } catch (error) {
    // The write or the close failed. The file at this path was created by
    // this call, so removing it cannot delete somebody else's file.
    try {
      await handle.close();
    } catch (closeError) {
      // The handle may already be closed. The partial file still goes.
    }

    await removeFileQuietly(absolutePath);
    throw error;
  }
}

/**
 * Delete a previous image, but only when it is a reference this app wrote.
 *
 * The path must match UPLOAD_REFERENCE_PATTERN and must resolve inside
 * EVENT_UPLOADS_DIR. Any other value is left alone, so a stored value can
 * never make this route delete an arbitrary file.
 *
 * @param {unknown} imagePath - the value stored on the event
 * @returns {Promise<boolean>} true when a file was removed
 */
async function removePreviousImage(imagePath) {
  const match =
    typeof imagePath === "string" ? imagePath.match(UPLOAD_REFERENCE_PATTERN) : null;

  if (!match) {
    return false;
  }

  const uploadsRoot = path.resolve(EVENT_UPLOADS_DIR);
  const candidate = path.resolve(uploadsRoot, match[1]);
  const relative = path.relative(uploadsRoot, candidate);
  const outside =
    relative === ".." ||
    relative.startsWith(".." + path.sep) ||
    path.isAbsolute(relative);

  if (outside) {
    return false;
  }

  return removeFileQuietly(candidate);
}

/**
 * Register the seven event routes on a router.
 *
 * The services object is the one createApp receives from src/server.js. It is
 * looked up lazily inside each handler with requireService, because the
 * existing tests build an app with no services at all and those apps must
 * still register their routes.
 *
 * @param {import("../router.js").Router} router
 * @param {{ eventService?: object, repository?: object }} services
 */
export function registerEventRoutes(router, services) {
  const getEventService = () => requireService(services, "eventService");
  const getRepository = () => requireService(services, "repository");

  // -------------------------------------------------------------------------
  // POST /api/events — create a draft event. S02.
  // -------------------------------------------------------------------------
  addJsonRoute(
    router,
    "POST",
    "/api/events",
    async (req, params, requestInfo) => {
      const repository = getRepository();
      const authUser = await requireUser(req, repository);
      requireRole(authUser, ["organizer"]);

      const eventService = getEventService();
      const body = requestInfo.body ?? {};

      // Only the four fields a draft event is made of. title, city, venue and
      // date are validated downstream; id, published and tiers are not
      // readable from here, so a client cannot set them. organizerId comes
      // from the authenticated organizer, never from the request body.
      const event = await eventService.createEvent(
        {
          title: body.title,
          city: body.city,
          venue: body.venue,
          date: body.date,
        },
        authUser.id,
      );

      return { statusCode: 201, body: { event } };
    },
  );

  // -------------------------------------------------------------------------
  // POST /api/events/:id/tiers — add a ticket tier. S03.
  // -------------------------------------------------------------------------
  addJsonRoute(
    router,
    "POST",
    "/api/events/:id/tiers",
    async (req, params, requestInfo) => {
      const repository = getRepository();
      const authUser = await requireUser(req, repository);
      requireRole(authUser, ["organizer"]);

      const eventService = getEventService();
      const body = requestInfo.body ?? {};

      // The unknown-event check, the price and capacity rules and the
      // duplicate-name rule all belong to the domain, reached through the
      // service. tier.id and tier.sold are created there, never accepted here.
      //
      // authUser.id is passed so the service can decide ownership: whether
      // this organizer may change this event is not a route decision.
      const tier = await eventService.addTier(
        params.id,
        {
          name: body.name,
          priceCents: body.priceCents,
          capacity: body.capacity,
        },
        authUser.id,
      );

      return { statusCode: 201, body: { tier } };
    },
  );

  // -------------------------------------------------------------------------
  // POST /api/events/:id/publish — make it public. S04.
  // -------------------------------------------------------------------------
  router.add("POST", "/api/events/:id/publish", async (req, params) => {
    const repository = getRepository();
    const authUser = await requireUser(req, repository);
    requireRole(authUser, ["organizer"]);

    const eventService = getEventService();

    // Publishing an event with no tiers is refused by the domain with
    // INVALID_STATE; there is no body, so nothing is parsed for this route.
    // The service also checks that authUser.id owns the event.
    const event = await eventService.publishEvent(params.id, authUser.id);

    return { statusCode: 200, body: { event } };
  });

  // -------------------------------------------------------------------------
  // POST /api/events/:id/unpublish — hide it again. S04.
  // -------------------------------------------------------------------------
  router.add("POST", "/api/events/:id/unpublish", async (req, params) => {
    const repository = getRepository();
    const authUser = await requireUser(req, repository);
    requireRole(authUser, ["organizer"]);

    const eventService = getEventService();

    const event = await eventService.unpublishEvent(params.id, authUser.id);

    return { statusCode: 200, body: { event } };
  });

  // -------------------------------------------------------------------------
  // POST /api/events/:id/image — upload or replace the cover image.
  // -------------------------------------------------------------------------
  //
  // The body is JSON: { mimeType, imageBase64, imageAlt? }. The image is not a
  // multipart upload, so it travels inside the existing JSON body parser and
  // its 4 MiB limit. The decoded image itself is capped at 2 MiB.
  addJsonRoute(
    router,
    "POST",
    "/api/events/:id/image",
    async (req, params, requestInfo) => {
      const repository = getRepository();
      const authUser = await requireUser(req, repository);
      requireRole(authUser, ["organizer"]);

      const eventService = getEventService();
      const body = requestInfo.body ?? {};

      // Authorize BEFORE anything touches the disk. This reads the event and
      // decides ownership from the saved organizerId, never from the body, so
      // a missing event answers NOT_FOUND (404) and another organizer's event
      // answers FORBIDDEN (403) before a single byte is stored. It also
      // returns the owned event, which supplies the title for the alt text.
      const ownedEvent = await eventService.assertCanUploadEventImage(
        params.id,
        authUser.id,
      );

      const mimeType = requireDeclaredImageType(body.mimeType);
      const imageBuffer = decodeImageBase64(body.imageBase64);
      const detected = detectImageType(imageBuffer);

      if (detected === null) {
        throw new HttpError(
          400,
          "VALIDATION",
          "image data is not a JPEG, PNG or WebP image",
        );
      }

      // The declared type must match the real bytes. A PNG renamed as a JPEG
      // is refused instead of being stored with a wrong extension.
      if (detected.mimeType !== mimeType) {
        throw new HttpError(
          400,
          "VALIDATION",
          "image data does not match the declared mimeType",
        );
      }

      const imageAlt = resolveImageAlt(body.imageAlt, ownedEvent.title);

      // The filename is generated here with randomUUID, and the extension
      // comes from the bytes that were just checked. The event id, the client
      // filename and the declared mime type never become part of the path.
      const fileName = `${randomUUID()}.${detected.extension}`;
      const filePath = path.join(path.resolve(EVENT_UPLOADS_DIR), fileName);

      try {
        // "wx" creates the file only when it does not exist yet, and a partial
        // file from a failed write is removed inside the helper.
        await writeNewImageFile(filePath, imageBuffer);
      } catch (error) {
        // The message is fixed: a filesystem path or errno from this machine
        // must never reach the client. The original error keeps its stack in
        // the server log; the client gets the usual 500 shape.
        throw new HttpError(500, "INTERNAL_ERROR", "the image could not be stored");
      }

      const imagePath = "/uploads/events/" + fileName;

      let updatedEvent;
      try {
        updatedEvent = await eventService.updateEventImage(
          params.id,
          authUser.id,
          imagePath,
          imageAlt,
        );
      } catch (error) {
        // The database was not updated, so the new file is not referenced by
        // anything: remove it and re-throw the ORIGINAL error unchanged, so
        // the client sees the same status and code as any other failure.
        await removeFileQuietly(filePath);
        throw error;
      }

      // A replacement removes the old file only AFTER the database points at
      // the new one, so a failed update can never leave the event without an
      // image. A failed removal is ignored: the upload already succeeded.
      if (ownedEvent.imagePath && ownedEvent.imagePath !== imagePath) {
        await removePreviousImage(ownedEvent.imagePath);
      }

      return { statusCode: 200, body: { event: updatedEvent } };
    },
  );

  // -------------------------------------------------------------------------
  // GET /api/events — public search, filter and sort. S05.
  // -------------------------------------------------------------------------
  router.add("GET", "/api/events", async (req, params, requestInfo) => {
    const eventService = getEventService();

    // The query string is text; this turns it into domain-shaped values
    // (maxPriceCents as a number, onlyAvailable as a boolean) and refuses
    // unknown or repeated parameters. Dates and sortBy are left to the domain
    // and the service, which already validate and default them.
    //
    // requestInfo.query is supplied by src/http/app.js (Checkpoint E).
    const { criteria, sortBy } = parseEventSearchQuery(requestInfo.query);

    // The service always asks the repository for published events only, so a
    // draft can never appear here.
    const events = await eventService.searchEvents(criteria, sortBy);

    return { statusCode: 200, body: { events } };
  });

  // -------------------------------------------------------------------------
  // GET /api/events/mine — the signed-in organizer's own events. S02-S04.
  // -------------------------------------------------------------------------
  //
  // This is registered BEFORE GET /api/events/:id on purpose. The router
  // returns the FIRST route whose pattern matches, and ":id" compiles to
  // "([^/]+)", which also matches the literal word "mine". If the dynamic
  // route came first it would capture /api/events/mine, pass "mine" to
  // getPublicEvent and answer 404 forever. Order is the only thing that keeps
  // this route reachable.
  //
  // Drafts are included because this is the organizer's own list, not a
  // public one. The owner id comes from the verified token, never from the
  // request, so a caller cannot ask for somebody else's events.
  router.add("GET", "/api/events/mine", async (req) => {
    const repository = getRepository();
    const authUser = await requireUser(req, repository);
    requireRole(authUser, ["organizer"]);

    const eventService = getEventService();
    const events = await eventService.listOwnEvents(authUser.id);

    return { statusCode: 200, body: { events } };
  });

  // -------------------------------------------------------------------------
  // GET /api/events/:id — one published event with its ticket tiers. S05/S06.
  // -------------------------------------------------------------------------
  //
  // Public: no Authorization header is read, because a visitor browsing an
  // event has not signed in. Hiding drafts is the service's job
  // (getPublicEvent), which answers NOT_FOUND for a missing OR unpublished
  // event, so this route cannot reveal that a draft exists.
  router.add("GET", "/api/events/:id", async (req, params) => {
    const eventService = getEventService();

    const event = await eventService.getPublicEvent(params.id);

    return { statusCode: 200, body: { event } };
  });
}
