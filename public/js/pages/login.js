// public/js/pages/login.js
//
// Build 7, Frontend Step 3 — the login and signup page.
//
// This file is the only place that talks to public/login.html. It reads the
// two forms, asks api.js for a token and the user, saves the session with
// session.js, and then sends the browser to the right page.
//
// It never calls fetch and never touches sessionStorage directly: those jobs
// belong to api.js and session.js.

import { login, signup, getCurrentUser } from "../api.js";
import { getUser, saveSession, clearSession } from "../session.js";

// ---------------------------------------------------------------------------
// Elements from public/login.html
// ---------------------------------------------------------------------------
const loginForm = document.getElementById("login-form");
const loginEmail = document.getElementById("login-email");
const loginPassword = document.getElementById("login-password");
const loginSubmit = document.getElementById("login-submit");
const loginTab = document.getElementById("login-tab");

const signupForm = document.getElementById("signup-form");
const signupName = document.getElementById("signup-name");
const signupEmail = document.getElementById("signup-email");
const signupPassword = document.getElementById("signup-password");
const signupRole = document.getElementById("signup-role");
const signupSubmit = document.getElementById("signup-submit");
const signupTab = document.getElementById("signup-tab");

const statusArea = document.getElementById("auth-status");
const loadingArea = document.getElementById("auth-loading");

// One request at a time, from either form. When a request is running, a second
// submit is ignored instead of sending the same sign-in twice.
let isSubmitting = false;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
function setStatus(message) {
  // textContent is text, never HTML, so a backend message cannot run as code.
  statusArea.textContent = message;
}

function setLoading(isLoading) {
  // The loading line has a hidden attribute in login.html.
  loadingArea.hidden = !isLoading;
}

/**
 * Show one form and hide the other, and keep the two tab buttons in step.
 *
 * The inputs are not touched, so each form keeps its own values when the
 * visitor switches between them.
 *
 * @param {"login"|"signup"} which
 * @returns {void}
 */
function showTab(which) {
  const showLogin = which === "login";

  loginForm.hidden = !showLogin;
  signupForm.hidden = showLogin;

  loginTab.setAttribute("aria-selected", showLogin ? "true" : "false");
  signupTab.setAttribute("aria-selected", showLogin ? "false" : "true");

  // An old message about the other form would be confusing.
  setStatus("");
}

/**
 * Send the signed-in user to the page for their role.
 *
 * docs/build-7.md names tickets.html (my tickets) and organizer.html (the
 * organizer dashboard). It does not name a page for staff, so staff go to the
 * public event listing; staff are not sent to the organizer page.
 *
 * @param {string} role
 * @returns {void}
 */
function redirectForRole(role) {
  if (role === "attendee") {
    window.location.assign("./tickets.html");
    return;
  }

  if (role === "organizer") {
    window.location.assign("./organizer.html");
    return;
  }

  // Staff, or any role this page does not know, get the public listing.
  window.location.assign("./index.html");
}

// ---------------------------------------------------------------------------
// Input checks
// ---------------------------------------------------------------------------
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ROLES = ["attendee", "organizer", "staff"];

/**
 * Read and check the login fields.
 *
 * @returns {{ email: string, password: string }}
 * @throws {Error} with a message that can be shown to the visitor
 */
function readLoginInput() {
  const email = loginEmail.value.trim();
  const password = loginPassword.value;

  if (email === "") {
    throw new Error("Please enter your email address.");
  }
  if (!EMAIL_PATTERN.test(email)) {
    throw new Error("Please enter a valid email address.");
  }
  if (password === "") {
    throw new Error("Please enter your password.");
  }
  if (password.length < 8) {
    throw new Error("Password must be at least 8 characters.");
  }

  return { email, password };
}

/**
 * Read and check the signup fields.
 *
 * @returns {{ name: string, email: string, password: string, role: string }}
 * @throws {Error} with a message that can be shown to the visitor
 */
function readSignupInput() {
  const name = signupName.value.trim();
  const email = signupEmail.value.trim();
  const password = signupPassword.value;
  const role = signupRole.value;

  if (name === "") {
    throw new Error("Please enter your name.");
  }
  if (email === "") {
    throw new Error("Please enter your email address.");
  }
  if (!EMAIL_PATTERN.test(email)) {
    throw new Error("Please enter a valid email address.");
  }
  if (password.length < 8) {
    throw new Error("Password must be at least 8 characters.");
  }
  if (!ROLES.includes(role)) {
    throw new Error("Please choose a role.");
  }

  return { name, email, password, role };
}

// ---------------------------------------------------------------------------
// Turn a token into a saved session
// ---------------------------------------------------------------------------
/**
 * Fetch the user for a fresh token, save both parts, then redirect.
 *
 * The session is saved only after GET /api/auth/me succeeds. If that request
 * fails, nothing is saved and the visitor sees an error instead of a page
 * that is half signed in.
 *
 * @param {string} token
 * @returns {Promise<void>}
 * @throws {Error} with a message that can be shown to the visitor
 */
async function finishAuthentication(token) {
  let user;

  try {
    const result = await getCurrentUser(token);
    user = result.user;

    if (!user) {
      throw new Error("the user was missing from the response");
    }
  } catch (error) {
    // The token was not usable, so do not leave a partial session behind.
    clearSession();
    throw new Error(
      "Your sign-in worked, but your account could not be loaded. Please try again.",
    );
  }

  try {
    // saveSession checks both values and writes them as one JSON entry, so
    // either both are saved or neither is.
    saveSession({ token, user });
  } catch (error) {
    clearSession();
    throw new Error(
      "Your account was verified, but the session could not be saved in this browser. Please try again.",
    );
  }

  redirectForRole(user.role);
}

// ---------------------------------------------------------------------------
// Submit handlers
// ---------------------------------------------------------------------------
async function handleLoginSubmit(event) {
  event.preventDefault();

  // A second click while the first request is still running does nothing.
  if (isSubmitting) {
    return;
  }

  let input;
  try {
    input = readLoginInput();
  } catch (error) {
    setStatus(error.message);
    return;
  }

  isSubmitting = true;
  loginSubmit.disabled = true;
  setStatus("");
  setLoading(true);

  // A new sign-in must not reuse an old, incomplete session.
  clearSession();

  try {
    const result = await login(input);
    await finishAuthentication(result.token);
  } catch (error) {
    setStatus(
      error && error.message ? error.message : "Log in failed. Please try again.",
    );
  } finally {
    isSubmitting = false;
    loginSubmit.disabled = false;
    setLoading(false);
  }
}

async function handleSignupSubmit(event) {
  event.preventDefault();

  if (isSubmitting) {
    return;
  }

  let input;
  try {
    input = readSignupInput();
  } catch (error) {
    setStatus(error.message);
    return;
  }

  isSubmitting = true;
  signupSubmit.disabled = true;
  setStatus("");
  setLoading(true);

  clearSession();

  try {
    const result = await signup(input);
    await finishAuthentication(result.token);
  } catch (error) {
    setStatus(
      error && error.message
        ? error.message
        : "Sign up failed. Please try again.",
    );
  } finally {
    isSubmitting = false;
    signupSubmit.disabled = false;
    setLoading(false);
  }
}

// ---------------------------------------------------------------------------
// Wire up the page
// ---------------------------------------------------------------------------
loginTab.addEventListener("click", () => showTab("login"));
signupTab.addEventListener("click", () => showTab("signup"));

loginForm.addEventListener("submit", handleLoginSubmit);
signupForm.addEventListener("submit", handleSignupSubmit);

// The HTML starts on the login tab; this makes that state explicit in JS too.
showTab("login");

// A visitor who is already signed in does not need this page.
const existingUser = getUser();
if (existingUser !== null) {
  redirectForRole(existingUser.role);
}
