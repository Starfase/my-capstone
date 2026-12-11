// public/js/pages/event.js
//
// Build 6 — event details, booking and mock checkout.
//
// All data comes from api.js and all nodes are built with ui.js. There is no
// fetch, no innerHTML and no direct mock-data import here.

import { getEvent, createBooking, pay, formatPrice, getPendingBooking, loadPendingBooking } from "../api.js";
import { el } from "../ui.js";
import { getUser, clearSession } from "../session.js";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
// Informational mock hold length only. Build 6 does not expire bookings, so
// reaching zero changes the message and nothing else.
const HOLD_DURATION_SECONDS = 10 * 60;

// ---------------------------------------------------------------------------
// Elements from public/event.html
// ---------------------------------------------------------------------------
const eventStatus = document.getElementById("event-status");
const eventTitle = document.getElementById("event-title");
const eventCity = document.getElementById("event-city");
const eventVenue = document.getElementById("event-venue");
const eventDate = document.getElementById("event-date");
const eventArtwork = document.getElementById("event-artwork");
const tierList = document.getElementById("tier-list");
const tierSelect = document.getElementById("tier-select");
const ticketQuantity = document.getElementById("ticket-quantity");
const selectionSummary = document.getElementById("selection-summary");
const bookingForm = document.getElementById("booking-form");
const bookingStatus = document.getElementById("booking-status");
const bookingSubmitButton = bookingForm.querySelector('button[type="submit"]');
const checkoutSection = document.getElementById("checkout-section");
const bookingReference = document.getElementById("booking-reference");
const bookingTotal = document.getElementById("booking-total");
const holdCountdown = document.getElementById("hold-countdown");
const paymentForm = document.getElementById("payment-form");
const cardToken = document.getElementById("card-token");
const paymentStatus = document.getElementById("payment-status");
const payButton = paymentForm.querySelector('button[type="submit"]');

// ---------------------------------------------------------------------------
// Page state
// ---------------------------------------------------------------------------
const params = new URLSearchParams(window.location.search);
const eventId = params.get("id");

let event = null;          // the loaded event (with tiers)
let booking = null;        // the current pending/paid booking
let countdownInterval = null;
let isBooking = false;     // guards against duplicate booking submits
let isPaying = false;      // guards against duplicate payment submits

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
function setStatus(element, message) {
  element.textContent = message;
}

function clearChildren(element) {
  while (element.firstChild) {
  element.removeChild(element.firstChild);
  }
}

function seatsRemaining(tier) {
  return tier.capacity - tier.sold;
}

// ---------------------------------------------------------------------------
// Sign-in gate
// ---------------------------------------------------------------------------
// Reading an event never needs an account, but reserving or paying does. A
// signed-out visitor is sent to the login page instead of being shown a server
// error that they cannot act on.
function redirectToLogin() {
  window.location.assign("./login.html");
}

function isSignedIn() {
  return getUser() !== null;
}

// A saved token can still be rejected (it may have expired or been revoked).
// The API reports that as UNAUTHENTICATED: clear the dead session and ask the
// visitor to sign in again. Returns true when it handled the error, so the
// caller can stop and leave the other error handling alone.
function redirectIfUnauthenticated(error) {
  if (error && error.code === "UNAUTHENTICATED") {
  clearSession();
  redirectToLogin();
  return true;
  }
  return false;
}

function formatTierOption(tier) {
  const remaining = seatsRemaining(tier);
  if (remaining === 0) {
  return `${tier.name} — Sold out`;
  }
  return `${tier.name} — ${formatPrice(tier.priceCents)} (${remaining} left)`;
}

// ---------------------------------------------------------------------------
// Load and display the event
// ---------------------------------------------------------------------------
async function loadEvent() {
  if (!eventId) {
  setStatus(eventStatus, "No event id was given in the URL. Open an event from the listing page.");
  bookingForm.hidden = true;
  return;
  }

  setStatus(eventStatus, "Loading event…");

  try {
  const result = await getEvent(eventId);
  event = result.event;

  eventTitle.textContent = event.title;
  eventCity.textContent = event.city;
  eventVenue.textContent = event.venue;
  eventDate.textContent = event.date;
  clearChildren(eventArtwork);
  eventArtwork.appendChild(
    el("img", {
      className: "event-detail-artwork",
      src: event.imageSrc,
      alt: event.imageAlt,
      loading: "eager",
    }),
  );
  setStatus(eventStatus, "");

  renderTiers();
  populateTierSelect();

  // A booking made earlier in this session may still be pending. Restore its
  // checkout screen instead of starting over, and keep the original hold time.
  const pendingBooking = getPendingBooking(event.id) ?? (await loadPendingBooking(event.id));
  if (pendingBooking) {
  booking = pendingBooking;
  bookingReference.textContent = booking.reference;
  bookingTotal.textContent = formatPrice(booking.amountCents);
  checkoutSection.hidden = false;
  setStatus(paymentStatus, "");
  payButton.disabled = false;
  startCountdownFrom(booking.created);
  }

  updateSelection();
  } catch (error) {
  setStatus(eventStatus, error && error.message ? error.message : "Could not load this event.");
  bookingForm.hidden = true;
  }
}

// ---------------------------------------------------------------------------
// Tier display
// ---------------------------------------------------------------------------
function renderTiers() {
  clearChildren(tierList);

  if (!event || !event.tiers || event.tiers.length === 0) {
  tierList.appendChild(el("p", { className: "no-tiers", textContent: "No ticket tiers are available for this event." }));
  return;
  }

  const allSoldOut = event.tiers.every((tier) => seatsRemaining(tier) === 0);

  for (const tier of event.tiers) {
  const remaining = seatsRemaining(tier);
  const soldOut = remaining === 0;

  const tierCard = el("article", { className: soldOut ? "tier-card sold-out" : "tier-card" }, [
    el("h3", { className: "tier-name", textContent: tier.name }),
    el("p", { className: "tier-price" }, ["Price: ", formatPrice(tier.priceCents)]),
    el("p", { className: "tier-availability", textContent: soldOut ? "Sold out" : `${remaining} seat${remaining === 1 ? "" : "s"} left` }),
  ]);

  tierList.appendChild(tierCard);
  }

  if (allSoldOut) {
  tierList.appendChild(el("p", { className: "all-sold-out", textContent: "All tickets for this event are sold out." }));
  bookingSubmitButton.disabled = true;
  } else {
  bookingSubmitButton.disabled = false;
  }
}

function populateTierSelect() {
  clearChildren(tierSelect);

  if (!event || !event.tiers) {
  return;
  }

  for (const tier of event.tiers) {
  const remaining = seatsRemaining(tier);
  const soldOut = remaining === 0;

  const option = el("option", {
    value: tier.name,
    textContent: formatTierOption(tier),
    disabled: soldOut,
  });
  tierSelect.appendChild(option);
  }

  // Make sure the first selectable (non-sold-out) tier is chosen.
  const firstAvailable = event.tiers.find((tier) => seatsRemaining(tier) > 0);
  if (firstAvailable) {
  tierSelect.value = firstAvailable.name;
  } else if (event.tiers.length > 0) {
  tierSelect.value = event.tiers[0].name;
  }
}

// ---------------------------------------------------------------------------
// Quantity picker and selection summary
// ---------------------------------------------------------------------------
function selectedTier() {
  if (!event || !event.tiers) {
  return null;
  }
  return event.tiers.find((tier) => tier.name === tierSelect.value) || null;
}

// A booking that has not been paid yet must not be replaced by a new one.
function hasPendingBooking() {
  return booking !== null && booking.status === "pending";
}

function updateSelection() {
  const tier = selectedTier();
  if (!tier) {
  selectionSummary.textContent = "";
  return;
  }

  const remaining = seatsRemaining(tier);
  const soldOut = remaining === 0;

  // Quantity limits follow the selected tier.
  const maxAllowed = soldOut ? 1 : Math.min(10, remaining);
  ticketQuantity.min = "1";
  ticketQuantity.max = String(maxAllowed);

  let quantity = Number(ticketQuantity.value);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > maxAllowed) {
  quantity = 1;
  ticketQuantity.value = "1";
  }

  if (soldOut) {
  selectionSummary.textContent = `${tier.name} is sold out.`;
  bookingSubmitButton.disabled = true;
  return;
  }

  const total = tier.priceCents * quantity;
  selectionSummary.textContent = `${tier.name}: ${formatPrice(tier.priceCents)} each, ${remaining} seat${remaining === 1 ? "" : "s"} left. Quantity ${quantity}: ${formatPrice(total)}.`;
  // A pending booking blocks new reservations even when seats remain.
  bookingSubmitButton.disabled = hasPendingBooking();
}

// Keep the summary in step with the controls.
tierSelect.addEventListener("change", updateSelection);
ticketQuantity.addEventListener("input", updateSelection);
ticketQuantity.addEventListener("change", updateSelection);

// ---------------------------------------------------------------------------
// Booking
// ---------------------------------------------------------------------------
async function handleBookingSubmit(submitEvent) {
  submitEvent.preventDefault();

  if (isBooking) {
  return;
  }
  if (hasPendingBooking()) {
  setStatus(
    bookingStatus,
    `You already have a pending booking (${booking.reference}). Pay for it before reserving more tickets.`,
  );
  return;
  }
  if (!event) {
  setStatus(bookingStatus, "Event is not loaded yet.");
  return;
  }

  const tier = selectedTier();
  if (!tier) {
  setStatus(bookingStatus, "Please choose a ticket tier.");
  return;
  }

  const remaining = seatsRemaining(tier);
  if (remaining === 0) {
  setStatus(bookingStatus, "That tier is sold out.");
  return;
  }

  let quantity = Number(ticketQuantity.value);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10 || quantity > remaining) {
  setStatus(bookingStatus, "Quantity must be a whole number from 1 to " + Math.min(10, remaining) + ".");
  ticketQuantity.value = "1";
  updateSelection();
  return;
  }

  // Reserving seats needs an account: go to the login page before any request.
  if (!isSignedIn()) {
  redirectToLogin();
  return;
  }

  isBooking = true;
  bookingSubmitButton.disabled = true;
  setStatus(bookingStatus, "Reserving tickets…");

  try {
  const result = await createBooking({
    eventId: event.id,
    tierName: tier.name,
    quantity: quantity,
  });
  booking = result.booking;

  setStatus(bookingStatus, `Booking created. Reference ${booking.reference}.`);
  bookingReference.textContent = booking.reference;
  bookingTotal.textContent = formatPrice(booking.amountCents);
  // A new booking is pending: clear any stale payment result and re-enable Pay now.
  setStatus(paymentStatus, "");
  payButton.disabled = false;
  checkoutSection.hidden = false;

  startCountdown();

  // Refresh the event so the newly reserved seats show up.
  await refreshEventAfterBooking(tier.name);
  } catch (error) {
  if (redirectIfUnauthenticated(error)) {
    return;
  }
  setStatus(bookingStatus, error && error.message ? error.message : "Could not create the booking.");
  } finally {
  isBooking = false;
  // Re-enable the button only if tickets remain.
  const stillAvailable = event && event.tiers && event.tiers.some((t) => seatsRemaining(t) > 0);
  bookingSubmitButton.disabled = !(stillAvailable && !hasPendingBooking());
  }
}

async function refreshEventAfterBooking(bookedTierName) {
  try {
  const result = await getEvent(event.id);
  event = result.event;
  renderTiers();
  populateTierSelect();
  // Keep the same tier selected if it still has seats.
  if (event.tiers.some((t) => t.name === bookedTierName && seatsRemaining(t) > 0)) {
    tierSelect.value = bookedTierName;
  } else {
    const firstAvailable = event.tiers.find((t) => seatsRemaining(t) > 0);
    if (firstAvailable) {
      tierSelect.value = firstAvailable.name;
    }
  }
  updateSelection();
  } catch (error) {
  // The booking already succeeded; a refresh failure is not fatal.
  setStatus(bookingStatus, (bookingStatus.textContent + " (Could not refresh availability.)").trim());
  }
}

bookingForm.addEventListener("submit", handleBookingSubmit);

// ---------------------------------------------------------------------------
// Countdown (informational only)
// ---------------------------------------------------------------------------
function updateCountdownDisplay(seconds) {
  const minutes = Math.floor(seconds / 60);
  const secs = seconds % 60;
  holdCountdown.textContent = `${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function clearCountdown() {
  if (countdownInterval !== null) {
  clearInterval(countdownInterval);
  countdownInterval = null;
  }
}

function startCountdown() {
  clearCountdown();
  let remaining = HOLD_DURATION_SECONDS;
  updateCountdownDisplay(remaining);

  countdownInterval = setInterval(() => {
  remaining -= 1;
  if (remaining <= 0) {
    remaining = 0;
    updateCountdownDisplay(0);
    clearCountdown();
    setStatus(
      bookingStatus,
      "The seat-hold countdown reached 00:00. Automatic expiry is not implemented in Build 6, so this pending booking was not cancelled.",
    );
  } else {
    updateCountdownDisplay(remaining);
  }
  }, 1000);
}

// Restore the informational hold timer from a booking's original created time,
// so a page reload does not grant a fresh ten minutes.
function startCountdownFrom(createdAt) {
  clearCountdown();

  const createdTime = Date.parse(createdAt);
  const endTime = Number.isNaN(createdTime)
    ? Date.now() + HOLD_DURATION_SECONDS * 1000
    : createdTime + HOLD_DURATION_SECONDS * 1000;

  function tick() {
    const remainingSeconds = Math.ceil((endTime - Date.now()) / 1000);
    if (remainingSeconds <= 0) {
      updateCountdownDisplay(0);
      clearCountdown();
      setStatus(
        bookingStatus,
        "The seat-hold countdown reached 00:00. Automatic expiry is not implemented in Build 6, so this pending booking was not cancelled.",
      );
      return false;
    }

    updateCountdownDisplay(remainingSeconds);
    return true;
  }

  // If the hold already expired, show 00:00 and leave payment available.
  if (!tick()) {
    return;
  }

  countdownInterval = setInterval(() => {
    if (!tick()) {
      clearCountdown();
    }
  }, 1000);
}

// ---------------------------------------------------------------------------
// Payment
// ---------------------------------------------------------------------------
async function handlePaymentSubmit(submitEvent) {
  submitEvent.preventDefault();

  if (isPaying) {
  return;
  }
  if (!booking) {
  setStatus(paymentStatus, "There is no booking to pay for yet.");
  return;
  }
  if (booking.status === "paid") {
  setStatus(paymentStatus, "This booking is already paid.");
  return;
  }

  // Paying needs an account: go to the login page before any request.
  if (!isSignedIn()) {
  redirectToLogin();
  return;
  }

  isPaying = true;
  payButton.disabled = true;
  setStatus(paymentStatus, "Processing payment…");

  try {
  const result = await pay(booking.reference, { cardToken: cardToken.value });
  booking = result.booking;

  setStatus(paymentStatus, `Payment successful. Booking ${booking.reference} is paid.`);
  bookingReference.textContent = booking.reference;
  bookingTotal.textContent = formatPrice(booking.amountCents);

  // The booking is paid: no more payment attempts are needed.
  payButton.disabled = true;
  clearCountdown();
  // Paying frees the attendee to book again if seats remain.
  updateSelection();
  } catch (error) {
  if (redirectIfUnauthenticated(error)) {
    return;
  }

  const message = error && error.message ? error.message : "Payment failed.";
  setStatus(paymentStatus, message);

  if (error && error.code === "PAYMENT_DECLINED") {
    // The booking stays pending and the form stays usable for another try,
    // using the SAME booking reference.
    payButton.disabled = false;
  } else {
    // Other errors: keep the form usable unless the booking is already paid.
    payButton.disabled = booking.status === "paid";
  }
  } finally {
  isPaying = false;
  if (booking.status !== "paid") {
    payButton.disabled = false;
  }
  }
}

paymentForm.addEventListener("submit", handlePaymentSubmit);

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
loadEvent();
