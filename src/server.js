// src/server.js
// Build 3 Step 4 — thin server bootstrap.
// Build 4 Step 6 — real dependencies are wired here.
// Build 5 Step 4 — the repository is SQLite, backed by a file.
// Build 7 — authentication is wired here, after the secret check below.
//
// Keeps server startup separate from the HTTP application so that the app
// can be imported and tested without binding a port.
//
// This file is the ONE place where the concrete objects are chosen: which
// repository, where its data lives, which payment gateway, and how many of
// each. Everything below takes them as arguments, so swapping one repository
// implementation for another is an edit to this file only.
//
// Exactly one instance of each is created. The booking service is the one
// that must never be duplicated: it keeps an in-flight set that stops two
// payments or cancellations racing on the same booking, and that guard only
// works if every request reaches the same instance.

import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { createApp } from "./http/app.js";
import { Router } from "./http/router.js";
import {
  AUTH_TOKEN_SECRET,
  DATABASE_PATH,
  EVENT_UPLOADS_DIR,
  PORT,
} from "./config.js";
import { openDatabase } from "./db/connection.js";
import { createSqliteRepository } from "./repositories/sqlite.js";
import { createMockPaymentGateway } from "./lib/mockPaymentGateway.js";
import { createEventService } from "./services/eventService.js";
import { createBookingService } from "./services/bookingService.js";
import { createAuthService } from "./services/authService.js";

// Build 7: refuse to start without a signing secret. This check runs before
// the database folder is created and before the connection is opened, so a
// missing secret cannot leave a database file, an open connection or a bound
// port behind. config.js only reads the value; the startup failure lives here.
if (AUTH_TOKEN_SECRET === "") {
  console.error("authentication error — the server was not started.");
  console.error("  reason:   AUTH_TOKEN_SECRET is missing or blank.");
  process.exit(1);
}

// The database file lives in a folder that may not exist yet, so the folder is
// created first. mkdirSync is synchronous and, with { recursive: true }, it
// builds any missing parent folders and does nothing at all if the folder is
// already there — it never throws just because the folder exists.
//
// openDatabase() opens ONE connection, turns foreign keys on, switches the
// journal to WAL and runs schema.sql, so by the time it returns the tables
// exist. It also reads both settings back and throws if they did not take
// effect, so a failure here is real and not a silent misconfiguration.
//
// createSqliteRepository() wraps that one connection. It is called without a
// second argument on purpose: that argument is the overselling barrier hook,
// which belongs to the demo script, not to normal server operation.
let repository;

try {
  mkdirSync(dirname(DATABASE_PATH), { recursive: true });
  const db = openDatabase(DATABASE_PATH);
  repository = createSqliteRepository(db);
} catch (error) {
  // Without its database the server can only serve errors, so it is clearer to
  // refuse to start than to listen on a port and fail request after request.
  // console.error writes to stderr, and process.exit(1) ends the process with
  // a non-zero exit code immediately — nothing below this block runs, so the
  // HTTP server is never created and no port is bound.
  console.error("database error — the server was not started.");
  console.error("  database: " + DATABASE_PATH);
  console.error(
    "  reason:   " + (error && error.message ? error.message : String(error)),
  );
  process.exit(1);
}

// Uploaded event images live in their own folder, outside public/, and it may
// not exist yet on a fresh checkout. It is created here, before the server
// starts listening, with the same recursive mkdirSync used above.
//
// A failure is not swallowed: without a writable uploads folder the upload
// route cannot work, so the server refuses to start instead of quietly
// accepting uploads it cannot store.
try {
  mkdirSync(EVENT_UPLOADS_DIR, { recursive: true });
} catch (error) {
  console.error("uploads error — the server was not started.");
  console.error("  folder:   " + EVENT_UPLOADS_DIR);
  console.error(
    "  reason:   " + (error && error.message ? error.message : String(error)),
  );
  process.exit(1);
}

// One gateway. It is stateless today, but there is no reason to build a second.
const paymentGateway = createMockPaymentGateway();

// One service per use-case area. All three receive the SAME repository object,
// so auth, events and bookings share one source of data. There is no second
// connection and no second repository anywhere in this file.
const eventService = createEventService(repository);
const bookingService = createBookingService(repository, paymentGateway);
const authService = createAuthService(repository);

// The object createApp hands to the route modules. The keys must match the
// names those modules ask requireService() for. repository is shared so the
// auth guards resolve the caller from the same data the services use.
const services = { repository, eventService, bookingService, authService };

const router = new Router();

// Services are passed at creation time. createApp registers the auth, event and
// booking routes on this router before returning the request handler, so the
// routes are in place before the server starts listening.
const handler = createApp(router, services);

const server = createServer(handler);

server.on("error", (error) => {
  console.error("server failed to start:", error.message);
  process.exitCode = 1;
});

server.listen(PORT, () => {
  // Keep startup output minimal and intentional. The database path is printed
  // because this is the one thing that decides which data the server is using:
  // a wrong DATABASE_PATH otherwise looks exactly like a wrong application.
  console.log(`listening on http://localhost:${PORT}`);
  console.log(`database:   ${DATABASE_PATH} (WAL journal, foreign keys on)`);
});
