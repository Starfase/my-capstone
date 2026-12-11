// public/js/pages/home.js
//
// Build 6 — the event-browsing page.
//
// This file is the only place that talks to the page. It reads the form,
// asks api.js for events, and draws the results with ui.js. It never touches
// mock data or fetch, and it never builds HTML from a string.

import { listEvents, formatPrice } from "../api.js";
import { el } from "../ui.js";
import { getUser, clearSession } from "../session.js";

// ---------------------------------------------------------------------------
// Elements on the page (from public/index.html)
// ---------------------------------------------------------------------------
const form = document.getElementById("filter-form");
const searchInput = document.getElementById("search-input");
const cityFilter = document.getElementById("city-filter");
const dateFrom = document.getElementById("date-from");
const dateTo = document.getElementById("date-to");
const maxPrice = document.getElementById("max-price");
const sortBy = document.getElementById("sort-by");
const onlyAvailable = document.getElementById("only-available");
const statusArea = document.getElementById("event-status");
const eventList = document.getElementById("event-list");
const featuredEvent = document.getElementById("featured-event");
const logoutButton = document.getElementById("home-logout-button");

// A counter so an old, slow request cannot overwrite a newer result. Every
// load gets a new number; when it finishes we only apply it if the number is
// still the latest one.
let latestRequestId = 0;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
function setStatus(message) {
  // textContent is text, never HTML, so a message can never run as code.
  statusArea.textContent = message;
}

function clearList() {
  // Remove children one at a time instead of assigning innerHTML.
  while (eventList.firstChild) {
    eventList.removeChild(eventList.firstChild);
  }
}

function clearFeatured() {
  while (featuredEvent.firstChild) {
    featuredEvent.removeChild(featuredEvent.firstChild);
  }
}

// ---------------------------------------------------------------------------
// Read the form and turn it into criteria for listEvents().
// ---------------------------------------------------------------------------
function readCriteria() {
  const criteria = {};

  const q = searchInput.value.trim();
  if (q) {
    criteria.q = q;
  }

  const city = cityFilter.value.trim();
  if (city) {
    criteria.city = city;
  }

  // Dates stay as YYYY-MM-DD strings; api.js validates them.
  const from = dateFrom.value.trim();
  if (from) {
    criteria.from = from;
  }

  const to = dateTo.value.trim();
  if (to) {
    criteria.to = to;
  }

  // The input shows naira (with up to two decimals). The API wants whole
  // kobo. ₦2,500.00 -> 250000. The amount is parsed from its text so that a
  // value with more than two decimals is rejected instead of being rounded,
  // and so floating point cannot turn ₦0.01 into 0.9999999 kobo.
  const priceText = maxPrice.value.trim();
  if (priceText !== "") {
    // Only a non-negative decimal with 0, 1 or 2 digits after the point.
    if (!/^\d+(\.\d{1,2})?$/.test(priceText)) {
      throw new Error(
        "Maximum price must be a valid, non-negative amount with at most two decimal places.",
      );
    }

    const [wholePart, fractionPart = ""] = priceText.split(".");
    const kobo = Number(wholePart + fractionPart.padEnd(2, "0"));
    if (!Number.isSafeInteger(kobo) || kobo < 0) {
      throw new Error(
        "Maximum price must be a valid, non-negative amount with at most two decimal places.",
      );
    }
    criteria.maxPriceCents = kobo;
  }

  // always a real boolean, never a string
  criteria.onlyAvailable = onlyAvailable.checked;

  const sortValue = sortBy.value;
  if (sortValue) {
    criteria.sortBy = sortValue;
  }

  return criteria;
}

// ---------------------------------------------------------------------------
// Draw one event card.
// ---------------------------------------------------------------------------
function renderEventCard(event) {
  const seatsText =
    event.seatsLeft === 0
      ? "Sold out"
      : `${event.seatsLeft} seat${event.seatsLeft === 1 ? "" : "s"} left`;

  const priceText =
    event.cheapestPriceCents === null ||
    event.cheapestPriceCents === undefined
      ? "No tickets"
      : formatPrice(event.cheapestPriceCents);

  const card = el("article", { className: "event-card" }, [
    el("img", {
      className: "event-card-artwork",
      src: event.imageSrc,
      alt: event.imageAlt,
      loading: "lazy",
    }),
    el("h3", { className: "event-title", textContent: event.title }),
    el("p", { className: "event-meta" }, [
      el("span", { className: "event-city", textContent: event.city }),
      " · ",
      el("span", { className: "event-venue", textContent: event.venue }),
    ]),
    el("p", { className: "event-date", textContent: event.date }),
    el("p", { className: "event-price" }, ["From ", priceText]),
    el(
      "p",
      {
        className:
          event.seatsLeft === 0
            ? "event-availability sold-out"
            : "event-availability",
        textContent: seatsText,
      },
    ),
    el("a", {
      className: "view-event-link",
      href: `./event.html?id=${encodeURIComponent(event.id)}`,
      textContent: "View event",
    }),
  ]);

  return card;
}

// ---------------------------------------------------------------------------
// Draw the first matching event as the featured event.
// ---------------------------------------------------------------------------
function renderFeaturedEvent(event) {
  const seatsText =
    event.seatsLeft === 0
      ? "Sold out"
      : `${event.seatsLeft} seat${event.seatsLeft === 1 ? "" : "s"} left`;

  const priceText =
    event.cheapestPriceCents === null ||
    event.cheapestPriceCents === undefined
      ? "No tickets"
      : formatPrice(event.cheapestPriceCents);

  return el("article", { className: "featured-event-card" }, [
    el("img", {
      className: "featured-event-artwork",
      src: event.imageSrc,
      alt: event.imageAlt,
      loading: "eager",
    }),
    el("div", { className: "featured-event-content" }, [
      el("p", { className: "featured-event-label", textContent: "Featured event" }),
      el("h2", { className: "featured-event-title", textContent: event.title }),
      el("p", { className: "event-meta" }, [
        el("span", { className: "event-city", textContent: event.city }),
        " · ",
        el("span", { className: "event-venue", textContent: event.venue }),
      ]),
      el("p", { className: "event-date", textContent: event.date }),
      el("p", { className: "event-price" }, ["From ", priceText]),
      el(
        "p",
        {
          className:
            event.seatsLeft === 0
              ? "event-availability sold-out"
              : "event-availability",
          textContent: seatsText,
        },
      ),
      el("a", {
        className: "view-event-link",
        href: `./event.html?id=${encodeURIComponent(event.id)}`,
        textContent: "View event",
      }),
    ]),
  ]);
}

// ---------------------------------------------------------------------------
// Load events (with a request id so stale results are ignored).
// ---------------------------------------------------------------------------
async function loadEvents(criteria) {
  const requestId = ++latestRequestId;

  setStatus("Loading events…");
  clearList();
  clearFeatured();

  try {
    const result = await listEvents(criteria);
    // A newer request started while we were waiting: drop this one.
    if (requestId !== latestRequestId) {
      return;
    }
    const events = result.events || [];

    if (events.length === 0) {
      setStatus("No events found.");
      eventList.appendChild(
        el("p", { className: "no-events", textContent: "No events found." }),
      );
      return;
    }

    featuredEvent.appendChild(renderFeaturedEvent(events[0]));

    setStatus(`${events.length} event${events.length === 1 ? "" : "s"} found.`);
    for (const event of events) {
      eventList.appendChild(renderEventCard(event));
    }
  } catch (error) {
    // Never let an old failure wipe out a newer successful result.
    if (requestId !== latestRequestId) {
      return;
    }
    setStatus(error && error.message ? error.message : "Could not load events.");
    clearList();
    clearFeatured();
  }
}

// ---------------------------------------------------------------------------
// Wire up the form.
// ---------------------------------------------------------------------------
form.addEventListener("submit", (event) => {
  // Stop the browser from reloading the page.
  event.preventDefault();

  let criteria;
  try {
    criteria = readCriteria();
  } catch (error) {
    setStatus(error.message);
    return;
  }

  loadEvents(criteria);
});

// Reset puts every control back to its default, then we reload everything.
form.addEventListener("reset", () => {
  // reset happens after this handler in some browsers, so wait a tick so the
  // controls are cleared before we read them again.
  setTimeout(() => {
    loadEvents({});
  }, 0);
});

// ---------------------------------------------------------------------------
// Account: offer "Log out" only to a signed-in visitor.
//
// getUser() reads through the session module, which treats a missing, empty,
// damaged or unknown-role entry as signed out. So a corrupt session leaves the
// button hidden, and nobody has to check sessionStorage here.
// ---------------------------------------------------------------------------
function handleLogout() {
  clearSession();
  // Reload the public homepage, which then shows its signed-out state.
  window.location.assign("./index.html");
}

if (getUser() !== null) {
  logoutButton.hidden = false;
  logoutButton.addEventListener("click", handleLogout);
}

// ---------------------------------------------------------------------------
// First load: every published event.
// ---------------------------------------------------------------------------
loadEvents({});
