// public/js/pages/organizer.js
//
// Build 7, Frontend Step 5 — the organizer dashboard.
//
// This file is the only place that talks to public/organizer.html. It checks
// the saved session, asks api.js for the organizer's own events, and draws
// them with ui.js. It never calls fetch, never reads sessionStorage directly
// and never turns data into markup.
//
// The optional cover image is handled here too: the file is checked in the
// browser, shown as a preview, and only then sent to the server as base64. The
// upload is a second request, so a failed upload must never create the event
// again. pendingEventId below remembers an event that is already saved.

import {
  listOwnEvents,
  createEvent,
  uploadEventImage,
  addTier,
  publishEvent,
  unpublishEvent,
  formatPrice,
} from "../api.js";
import { getUser, clearSession } from "../session.js";
import { el } from "../ui.js";

// ---------------------------------------------------------------------------
// Elements from public/organizer.html
// ---------------------------------------------------------------------------
const createForm = document.getElementById("create-event-form");
const titleInput = document.getElementById("event-title");
const cityInput = document.getElementById("event-city");
const venueInput = document.getElementById("event-venue");
const dateInput = document.getElementById("event-date");
const createSubmit = document.getElementById("create-event-submit");
const statusArea = document.getElementById("organizer-status");
const loadingArea = document.getElementById("organizer-loading");
const eventList = document.getElementById("organizer-event-list");
const logoutButton = document.getElementById("logout-button");

// The cover-image controls (see public/organizer.html).
const imageInput = document.getElementById("event-image-input");
const imageFileName = document.getElementById("event-image-file-name");
const imagePreview = document.getElementById("event-image-preview");
const imagePreviewImage = document.getElementById("event-image-preview-image");
const imageRemove = document.getElementById("event-image-remove");
const imageProgress = document.getElementById("event-image-progress");

// The create form and each event card can send one request at a time. The set
// holds event ids, so a slow request on one card does not block another card.
let isCreating = false;
const busyEvents = new Set();

// The browser accepts the same three types and the same 2 MiB limit as the
// server. This check only saves a wasted request; the server checks again.
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

// Three pieces of image state:
//   selectedFile     the file the organizer picked, kept after a failed upload,
//   previewUrl       the object URL shown in the preview (must be revoked),
//   pendingEventId   an event that is saved but still needs its cover image.
let selectedFile = null;
let previewUrl = null;
let pendingEventId = null;
let pendingEventTitle = null;

// A pending upload is remembered in sessionStorage, so a reload can still
// retry it. Only three short text values are stored there: the event id, its
// title and the organizer id. The image file and its base64 text are NEVER
// stored in the browser.
const PENDING_IMAGE_KEY = "event-ticketing-pending-cover-v1";
const CREATE_SUBMIT_LABEL = "Create draft event";
const RETRY_SUBMIT_LABEL = "Retry cover image upload";

// Filled in from the saved session during page initialization.
let organizerId = null;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
function setStatus(message) {
  // textContent is text, never HTML, so a server message cannot run as code.
  statusArea.textContent = message;
  statusArea.hidden = message === "";
}

function clearList() {
  while (eventList.firstChild) {
    eventList.removeChild(eventList.firstChild);
  }
}

function setImageProgress(message) {
  // Same rule as setStatus: text only, never HTML.
  imageProgress.textContent = message;
  imageProgress.hidden = message === "";
}

// One event is one request at a time. The image controls are disabled too, so
// the file cannot change while it is being read or uploaded.
function setCreateBusy(busy) {
  isCreating = busy;
  createSubmit.disabled = busy;
  imageInput.disabled = busy;
  imageRemove.disabled = busy;
}

function setCardBusy(card, busy) {
  for (const button of card.querySelectorAll("button")) {
    button.disabled = busy;
  }
}

function redirectIfSignedOut(error) {
  if (error && error.code === "UNAUTHENTICATED") {
    clearSession();
    window.location.assign("./login.html");
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// The cover image: pick, preview and clear
// ---------------------------------------------------------------------------
function revokePreviewUrl() {
  // A blob URL keeps the whole file in memory until it is revoked. Revoking it
  // twice is harmless, so this can be called before every new preview.
  if (previewUrl !== null) {
    URL.revokeObjectURL(previewUrl);
    previewUrl = null;
  }
}

function clearImageSelection() {
  selectedFile = null;
  imageInput.value = "";

  revokePreviewUrl();
  imagePreviewImage.removeAttribute("src");
  imagePreview.hidden = true;

  imageFileName.textContent = "";
  imageFileName.hidden = true;
  refreshImageControls();
}

// The remove button has two jobs. With no pending event it removes the picked
// file. With a pending event it is the way to keep the saved event and stop
// trying the image, so the label says that instead. While a pending event
// exists the button is always shown, even with no file, because after a reload
// there is nothing to remove yet.
function refreshImageControls() {
  if (pendingEventId !== null) {
    imageRemove.hidden = false;
    imageRemove.textContent = "Continue without a cover image";
    return;
  }

  imageRemove.hidden = selectedFile === null;
  imageRemove.textContent = "Remove selected image";
}

function formatFileSize(bytes) {
  const kilobytes = Math.round(bytes / 1024);
  return `${kilobytes < 1 ? 1 : kilobytes} KB`;
}

/**
 * Check one selected file. Returns "" when it is acceptable, or a sentence
 * that says what is wrong.
 *
 * @param {File} file
 * @returns {string}
 */
function validateImageFile(file) {
  if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
    return "Please choose a JPEG, PNG or WebP image.";
  }
  if (file.size > MAX_IMAGE_BYTES) {
    return `That image is ${formatFileSize(file.size)}. The maximum size is 2 MB.`;
  }
  return "";
}

function showImagePreview(file) {
  revokePreviewUrl();
  previewUrl = URL.createObjectURL(file);

  imagePreviewImage.src = previewUrl;
  // The file name is text, so it cannot become markup here.
  imagePreviewImage.alt = `Preview of ${file.name}.`;
  imagePreview.hidden = false;

  imageFileName.textContent = `${file.name} · ${formatFileSize(file.size)}`;
  imageFileName.hidden = false;
  refreshImageControls();
}

function handleImageChange() {
  const file =
    imageInput.files && imageInput.files.length > 0 ? imageInput.files[0] : null;

  if (file === null) {
    clearImageSelection();
    setImageProgress("");
    return;
  }

  const problem = validateImageFile(file);
  if (problem !== "") {
    // A refused file is cleared, so the form never holds one the server would
    // reject. The message stays visible so the organizer knows why.
    clearImageSelection();
    setImageProgress(problem);
    return;
  }

  selectedFile = file;
  showImagePreview(file);
  setImageProgress("");
}

function handleImageRemove() {
  if (pendingEventId !== null) {
    // The event is already saved. Removing the image now means "keep the event
    // and finish without a cover", so the form goes back to its normal state.
    clearImageSelection();
    abandonPendingUpload();
    return;
  }

  clearImageSelection();
  setImageProgress("Cover image removed. The event will be created without one.");
}

// ---------------------------------------------------------------------------
// The pending upload: form state and sessionStorage
// ---------------------------------------------------------------------------
function enterPendingState(eventId, title) {
  pendingEventId = eventId;
  pendingEventTitle = title;

  // The event is saved already. These four fields belong to it, so they are
  // locked until the image question is answered.
  titleInput.disabled = true;
  cityInput.disabled = true;
  venueInput.disabled = true;
  dateInput.disabled = true;

  createSubmit.textContent = RETRY_SUBMIT_LABEL;
  refreshImageControls();
  savePendingUpload();
}

function leavePendingState() {
  pendingEventId = null;
  pendingEventTitle = null;

  titleInput.disabled = false;
  cityInput.disabled = false;
  venueInput.disabled = false;
  dateInput.disabled = false;

  createSubmit.textContent = CREATE_SUBMIT_LABEL;
  refreshImageControls();
  clearPendingUpload();
}

function abandonPendingUpload() {
  const title = pendingEventTitle;

  leavePendingState();
  createForm.reset();
  clearImageSelection();
  setStatus(`Event "${title}" was created as a draft without a cover image.`);
  setImageProgress("");
  loadEvents();
}

function getSessionStorage() {
  // sessionStorage can be missing or blocked, so reaching it never throws.
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      return window.sessionStorage;
    }
  } catch (error) {
    return null;
  }
  return null;
}

function isStoredText(value) {
  return typeof value === "string" && value.trim() !== "";
}

function savePendingUpload() {
  if (pendingEventId === null || organizerId === null) {
    return;
  }

  const storage = getSessionStorage();
  if (storage === null) {
    return;
  }

  try {
    storage.setItem(
      PENDING_IMAGE_KEY,
      JSON.stringify({
        eventId: pendingEventId,
        title: pendingEventTitle,
        organizerId: organizerId,
      }),
    );
  } catch (error) {
    // Storage can be full or blocked. The retry still works in this tab.
  }
}

function clearPendingUpload() {
  const storage = getSessionStorage();
  if (storage === null) {
    return;
  }

  try {
    storage.removeItem(PENDING_IMAGE_KEY);
  } catch (error) {
    // Nothing useful to do: the page is already in the right state.
  }
}

/**
 * Read the saved pending upload, if it is usable.
 *
 * Any damaged value is deleted and treated as "nothing pending", so a bad
 * entry can never block normal event creation.
 *
 * @returns {{ eventId: string, title: string, organizerId: string } | null}
 */
function readPendingUpload() {
  const storage = getSessionStorage();
  if (storage === null) {
    return null;
  }

  let raw;
  try {
    raw = storage.getItem(PENDING_IMAGE_KEY);
  } catch (error) {
    return null;
  }
  if (raw === null) {
    return null;
  }

  let stored;
  try {
    stored = JSON.parse(raw);
  } catch (error) {
    clearPendingUpload();
    return null;
  }

  const isObject =
    typeof stored === "object" && stored !== null && !Array.isArray(stored);

  if (
    !isObject ||
    !isStoredText(stored.eventId) ||
    !isStoredText(stored.title) ||
    !isStoredText(stored.organizerId)
  ) {
    clearPendingUpload();
    return null;
  }

  return {
    eventId: stored.eventId,
    title: stored.title,
    organizerId: stored.organizerId,
  };
}

function restorePendingUpload() {
  const stored = readPendingUpload();

  if (stored === null) {
    return;
  }

  // Never let one organizer retry another organizer's upload.
  if (stored.organizerId !== organizerId) {
    clearPendingUpload();
    return;
  }

  enterPendingState(stored.eventId, stored.title);
  setStatus(
    `Event "${stored.title}" is already saved as a draft. Its cover image still needs uploading.`,
  );
  setImageProgress(
    `Choose a cover image, then press "${RETRY_SUBMIT_LABEL}", or press "Continue without a cover image".`,
  );
}

// ---------------------------------------------------------------------------
// The cover image: upload
// ---------------------------------------------------------------------------
function readFileAsBase64(file) {
  // FileReader is built into the browser. A data URL looks like
  // "data:image/png;base64,AAAA...", so only the part after the comma is sent.
  return new Promise((resolve, reject) => {
    const reader = new FileReader();

    reader.addEventListener("load", () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const commaAt = result.indexOf(",");

      if (commaAt === -1) {
        reject(new Error("The image could not be read."));
        return;
      }
      resolve(result.slice(commaAt + 1));
    });

    reader.addEventListener("error", () => {
      reject(new Error("The image could not be read."));
    });

    reader.readAsDataURL(file);
  });
}

/**
 * Send the selected file to one saved event.
 *
 * The file's own type is sent, and imageAlt is left out so the server builds
 * its fallback text from the event title.
 *
 * @param {string} eventId
 * @returns {Promise<void>}
 */
async function uploadCoverImage(eventId) {
  const file = selectedFile;
  if (file === null) {
    return;
  }

  setImageProgress("Preparing image…");
  const imageBase64 = await readFileAsBase64(file);

  setImageProgress("Uploading cover image…");
  await uploadEventImage(eventId, { mimeType: file.type, imageBase64 });
}

function imageErrorMessage(error) {
  if (error && typeof error.message === "string" && error.message !== "") {
    return `The cover image did not upload: ${error.message}`;
  }
  return "The cover image did not upload. Please try again.";
}

// api.js fills imageSrc with bundled artwork when an event has no upload, so
// only a server upload path means "this event has a real cover image".
function hasUploadedCover(event) {
  return typeof event.imageSrc === "string" && event.imageSrc.startsWith("/uploads/");
}

// ---------------------------------------------------------------------------
// Read and check the forms
// ---------------------------------------------------------------------------
function readEventInput() {
  const title = titleInput.value.trim();
  const city = cityInput.value.trim();
  const venue = venueInput.value.trim();
  const date = dateInput.value.trim();

  if (title === "") {
    throw new Error("Please enter an event title.");
  }
  if (city === "") {
    throw new Error("Please enter a city.");
  }
  if (venue === "") {
    throw new Error("Please enter a venue.");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error("Please choose a valid date.");
  }

  return { title, city, venue, date };
}

function readTierInput(nameInput, priceInput, capacityInput) {
  const name = nameInput.value.trim();
  if (name === "") {
    throw new Error("Please enter a tier name.");
  }

  // Naira is turned into whole kobo from its text, so an amount with more than
  // two decimal places is refused instead of being rounded.
  const priceText = priceInput.value.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(priceText)) {
    throw new Error(
      "Price must be a non-negative amount with at most two decimal places.",
    );
  }

  const [wholePart, fractionPart = ""] = priceText.split(".");
  const priceCents = Number(wholePart + fractionPart.padEnd(2, "0"));
  if (!Number.isSafeInteger(priceCents) || priceCents < 0) {
    throw new Error("Price is not a valid amount.");
  }

  const capacityText = capacityInput.value.trim();
  if (!/^\d+$/.test(capacityText)) {
    throw new Error("Capacity must be a whole number of at least 1.");
  }

  const capacity = Number(capacityText);
  if (!Number.isSafeInteger(capacity) || capacity < 1) {
    throw new Error("Capacity must be a whole number of at least 1.");
  }

  return { name, priceCents, capacity };
}

// ---------------------------------------------------------------------------
// Draw one event card
// ---------------------------------------------------------------------------
function buildTierForm(event, index, card) {
  const nameId = `tier-name-${index}`;
  const priceId = `tier-price-${index}`;
  const capacityId = `tier-capacity-${index}`;

  const nameInput = el("input", {
    id: nameId,
    name: "name",
    type: "text",
    required: true,
  });
  const priceInput = el("input", {
    id: priceId,
    name: "price",
    type: "number",
    min: "0",
    step: "0.01",
    required: true,
  });
  const capacityInput = el("input", {
    id: capacityId,
    name: "capacity",
    type: "number",
    min: "1",
    step: "1",
    required: true,
  });

  const form = el("form", { className: "tier-form" }, [
    el("h4", { textContent: "Add a ticket tier" }),
    el("div", { className: "field" }, [
      el("label", { htmlFor: nameId, textContent: "Tier name" }),
      nameInput,
    ]),
    el("div", { className: "field" }, [
      el("label", { htmlFor: priceId, textContent: "Price (₦)" }),
      priceInput,
    ]),
    el("div", { className: "field" }, [
      el("label", { htmlFor: capacityId, textContent: "Capacity" }),
      capacityInput,
    ]),
    el("div", { className: "actions" }, [
      el("button", { type: "submit", textContent: "Add tier" }),
    ]),
  ]);

  form.addEventListener("submit", (submitEvent) =>
    handleAddTier(submitEvent, event, card, {
      nameInput,
      priceInput,
      capacityInput,
    }),
  );

  return form;
}

function renderEvent(event, index) {
  const tiers = Array.isArray(event.tiers) ? event.tiers : [];

  // Only an uploaded image is drawn on the card. An event without one keeps the
  // plain card it had before, instead of the bundled placeholder artwork.
  const coverImage = hasUploadedCover(event)
    ? el("img", {
        className: "organizer-event-image",
        src: event.imageSrc,
        alt: event.imageAlt,
        loading: "lazy",
      })
    : null;

  const tierSection =
    tiers.length === 0
      ? el("p", {
          className: "no-tiers",
          textContent: "No ticket tiers yet.",
        })
      : el(
          "ul",
          { className: "tier-summary-list" },
          tiers.map((tier) =>
            el("li", { className: "tier-summary" }, [
              el("strong", { textContent: tier.name }),
              ` — ${formatPrice(tier.priceCents)} · Capacity ${tier.capacity} · Sold ${tier.sold}`,
            ]),
          ),
        );

  const card = el("article", { className: "organizer-event-card" }, [
    coverImage,
    el("h3", { className: "organizer-event-title", textContent: event.title }),
    el("p", { className: "event-meta" }, [
      el("span", { textContent: event.city }),
      " · ",
      el("span", { textContent: event.venue }),
    ]),
    el("p", { className: "event-date", textContent: event.date }),
    el("p", {
      className: "event-status-label",
      textContent: event.published ? "Status: Published" : "Status: Draft",
    }),
    el("h4", { textContent: "Ticket tiers" }),
    tierSection,
  ]);

  card.appendChild(buildTierForm(event, index, card));

  const publishButton = el("button", {
    type: "button",
    textContent: event.published ? "Unpublish" : "Publish",
  });
  publishButton.addEventListener("click", () =>
    handlePublishToggle(event, card),
  );
  card.appendChild(el("div", { className: "actions" }, [publishButton]));

  return card;
}

// ---------------------------------------------------------------------------
// Load the organizer's own events, drafts included
// ---------------------------------------------------------------------------
async function loadEvents() {
  loadingArea.hidden = false;
  clearList();

  try {
    const result = await listOwnEvents();

    if (result.events.length === 0) {
      eventList.appendChild(
        el("p", {
          className: "no-events",
          textContent: "You have no events yet. Create one above.",
        }),
      );
      return;
    }

    for (let index = 0; index < result.events.length; index += 1) {
      eventList.appendChild(renderEvent(result.events[index], index));
    }
  } catch (error) {
    if (redirectIfSignedOut(error)) {
      return;
    }
    setStatus(
      error && error.message
        ? error.message
        : "Could not load your events. Please try again.",
    );
  } finally {
    loadingArea.hidden = true;
  }
}

// ---------------------------------------------------------------------------
// Create an event, then upload its cover image if one was chosen
// ---------------------------------------------------------------------------
function finishCreate(title) {
  // The form and the picked file are finished with, so both are cleared. The
  // preview URL is revoked inside clearImageSelection().
  createForm.reset();
  clearImageSelection();
  setStatus(`Event "${title}" was created as a draft.`);
}

// Create the event, or return null when it failed (the message is already set).
async function createEventSafely(input) {
  try {
    const result = await createEvent(input);
    return result.event;
  } catch (error) {
    if (redirectIfSignedOut(error)) {
      return null;
    }
    setStatus(
      error && error.message
        ? error.message
        : "Could not create the event. Please try again.",
    );
    return null;
  }
}

async function saveCoverImage(event) {
  if (selectedFile === null) {
    // No image chosen: the old flow, with no upload request at all.
    finishCreate(event.title);
    await loadEvents();
    return;
  }

  // The pending state is kept BEFORE the upload, and also saved to
  // sessionStorage. If the upload fails, or the page is reloaded, the next
  // submit must reuse this id instead of creating a second event.
  enterPendingState(event.id, event.title);

  try {
    await uploadCoverImage(event.id);
  } catch (error) {
    if (redirectIfSignedOut(error)) {
      return;
    }
    setStatus(
      `Event "${event.title}" was created as a draft, but its cover image did not upload.`,
    );
    setImageProgress(imageErrorMessage(error));
    await loadEvents();
    return;
  }

  leavePendingState();
  finishCreate(event.title);
  setImageProgress(`Cover image uploaded for "${event.title}".`);
  await loadEvents();
}

// Send the chosen file to the event that is already saved. This is the path a
// second submit takes after an upload failure, so no event is created again.
async function retryPendingImage() {
  const eventId = pendingEventId;
  const title = pendingEventTitle;

  if (selectedFile === null) {
    // Nothing to send. This happens after a reload, and the event must never be
    // created again. The organizer picks a file, or uses the continue button.
    setStatus(
      `Event "${title}" is already saved as a draft. Choose a cover image to retry.`,
    );
    setImageProgress(
      `No cover image is selected. Press "Continue without a cover image" to keep the event as it is.`,
    );
    return;
  }

  try {
    await uploadCoverImage(eventId);
  } catch (error) {
    if (redirectIfSignedOut(error)) {
      return;
    }
    setStatus(
      `Event "${title}" is already saved, but its cover image still did not upload.`,
    );
    setImageProgress(imageErrorMessage(error));
    return;
  }

  leavePendingState();
  finishCreate(title);
  setImageProgress(`Cover image uploaded for "${title}".`);
  await loadEvents();
}

async function handleCreateSubmit(submitEvent) {
  submitEvent.preventDefault();

  if (isCreating) {
    return;
  }

  if (pendingEventId !== null) {
    // The event exists already. Only its image is missing, so only the image is
    // sent. Creating another event here is exactly the duplicate to avoid.
    setStatus("");
    setCreateBusy(true);
    try {
      await retryPendingImage();
    } finally {
      setCreateBusy(false);
    }
    return;
  }

  let input;
  try {
    input = readEventInput();
  } catch (error) {
    setStatus(error.message);
    return;
  }

  setCreateBusy(true);
  setStatus("");

  try {
    const event = await createEventSafely(input);
    if (event !== null) {
      await saveCoverImage(event);
    }
  } finally {
    setCreateBusy(false);
  }
}

// ---------------------------------------------------------------------------
// Add a ticket tier
// ---------------------------------------------------------------------------
async function handleAddTier(submitEvent, event, card, fields) {
  submitEvent.preventDefault();

  if (busyEvents.has(event.id)) {
    return;
  }

  let input;
  try {
    input = readTierInput(
      fields.nameInput,
      fields.priceInput,
      fields.capacityInput,
    );
  } catch (error) {
    setStatus(error.message);
    return;
  }

  busyEvents.add(event.id);
  setCardBusy(card, true);
  setStatus("");

  try {
    await addTier(event.id, input);
    setStatus(`Tier "${input.name}" was added to "${event.title}".`);
    await loadEvents();
  } catch (error) {
    if (redirectIfSignedOut(error)) {
      return;
    }
    setStatus(
      error && error.message
        ? error.message
        : "Could not add the ticket tier. Please try again.",
    );
  } finally {
    busyEvents.delete(event.id);
    setCardBusy(card, false);
  }
}

// ---------------------------------------------------------------------------
// Publish or unpublish an event
// ---------------------------------------------------------------------------
async function handlePublishToggle(event, card) {
  if (busyEvents.has(event.id)) {
    return;
  }

  busyEvents.add(event.id);
  setCardBusy(card, true);
  setStatus("");

  try {
    if (event.published) {
      await unpublishEvent(event.id);
      setStatus(`"${event.title}" is now a draft.`);
    } else {
      await publishEvent(event.id);
      setStatus(`"${event.title}" is now published.`);
    }
    await loadEvents();
  } catch (error) {
    if (redirectIfSignedOut(error)) {
      return;
    }
    setStatus(
      error && error.message
        ? error.message
        : "Could not change the event. Please try again.",
    );
  } finally {
    busyEvents.delete(event.id);
    setCardBusy(card, false);
  }
}

// ---------------------------------------------------------------------------
// Logout
// ---------------------------------------------------------------------------
function handleLogout() {
  clearSession();
  window.location.assign("./login.html");
}

// ---------------------------------------------------------------------------
// Protect the page, then load
// ---------------------------------------------------------------------------
const currentUser = getUser();

if (currentUser === null) {
  window.location.assign("./login.html");
} else if (currentUser.role !== "organizer") {
  if (currentUser.role === "attendee") {
    window.location.assign("./tickets.html");
  } else {
    // Staff have no page of their own in Build 7, and they are not organizers.
    window.location.assign("./index.html");
  }
} else {
  organizerId = currentUser.id;

  createForm.addEventListener("submit", handleCreateSubmit);
  imageInput.addEventListener("change", handleImageChange);
  imageRemove.addEventListener("click", handleImageRemove);
  logoutButton.addEventListener("click", handleLogout);

  // A reload must not lose an event that still needs its cover image.
  restorePendingUpload();
  loadEvents();
}
