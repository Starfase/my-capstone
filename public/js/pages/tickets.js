// public/js/pages/tickets.js
//
// Build 7, Frontend Step 4 — the My Tickets page.
//
// This file is the only place that talks to public/tickets.html. It checks the
// saved session, asks api.js for the signed-in attendee's bookings, and draws
// them with ui.js. It never calls fetch, never reads sessionStorage directly
// and never turns data into markup.

import { listBookings, formatPrice } from "../api.js";
import { getUser, clearSession } from "../session.js";
import { el } from "../ui.js";

// ---------------------------------------------------------------------------
// Elements from public/tickets.html
// ---------------------------------------------------------------------------
const loadingArea = document.getElementById("tickets-loading");
const statusArea = document.getElementById("tickets-status");
const emptyState = document.getElementById("tickets-empty");
const bookingList = document.getElementById("booking-list");
const logoutButton = document.getElementById("logout-button");

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
function setStatus(message) {
  // textContent is text, never HTML, so a server message cannot run as code.
  statusArea.textContent = message;
  statusArea.hidden = message === "";
}

function clearList() {
  // Remove children one at a time, so no markup string is involved.
  while (bookingList.firstChild) {
    bookingList.removeChild(bookingList.firstChild);
  }
}

function formatStatus(status) {
  const text = typeof status === "string" && status !== "" ? status : "unknown";
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function formatCreated(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return String(value);
  }
  return date.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function detail(label, value) {
  return el("div", { className: "ticket-detail" }, [
    el("dt", { textContent: label }),
    el("dd", { textContent: value }),
  ]);
}

// ---------------------------------------------------------------------------
// Draw one booking
// ---------------------------------------------------------------------------
function renderBooking(booking) {
  const title =
    typeof booking.eventTitle === "string" && booking.eventTitle.trim() !== ""
      ? booking.eventTitle
      : "Event unavailable";

  const card = el("article", { className: "ticket-card" }, [
    el("h2", { className: "ticket-event-title", textContent: title }),
    el("dl", { className: "ticket-details" }, [
      detail("Booking reference", booking.reference),
      detail("Ticket tier", booking.tierName),
      detail("Quantity", booking.quantity),
      detail("Amount", formatPrice(booking.amountCents)),
      detail("Status", formatStatus(booking.status)),
      detail("Booked", formatCreated(booking.created)),
    ]),
  ]);

  // event.html reads its event id from the query string. Only add the link
  // when the booking carries an event id.
  if (typeof booking.eventId === "string" && booking.eventId !== "") {
    card.appendChild(
      el("a", {
        className: "view-event-link",
        href: `./event.html?id=${encodeURIComponent(booking.eventId)}`,
        textContent: "View event",
      }),
    );
  }

  return card;
}

// ---------------------------------------------------------------------------
// Load the attendee's bookings
// ---------------------------------------------------------------------------
async function loadBookings() {
  setStatus("");
  emptyState.hidden = true;
  clearList();
  loadingArea.hidden = false;

  try {
    const result = await listBookings();
    const bookings = result.bookings;

    if (bookings.length === 0) {
      emptyState.hidden = false;
      return;
    }

    for (const booking of bookings) {
      bookingList.appendChild(renderBooking(booking));
    }
  } catch (error) {
    // A saved token can still be rejected by the server (it may have expired).
    // Treat that as signed out instead of showing a page that cannot load.
    if (error && error.code === "UNAUTHENTICATED") {
      clearSession();
      window.location.assign("./login.html");
      return;
    }

    setStatus(
      error && error.message
        ? error.message
        : "Could not load your tickets. Please try again.",
    );
  } finally {
    // The loading line goes away whether the request worked or failed.
    loadingArea.hidden = true;
  }
}

// ---------------------------------------------------------------------------
// Redirects and logout
// ---------------------------------------------------------------------------
function redirectForRole(role) {
  if (role === "organizer") {
    window.location.assign("./organizer.html");
    return;
  }

  // Staff have no page of their own in Build 7, and they are not sent to the
  // organizer dashboard.
  window.location.assign("./index.html");
}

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
} else if (currentUser.role !== "attendee") {
  // My Tickets is the attendee page. Organizers have their own dashboard.
  redirectForRole(currentUser.role);
} else {
  logoutButton.addEventListener("click", handleLogout);
  loadBookings();
}
