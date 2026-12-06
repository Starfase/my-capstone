// src/server.js
// Build 3 Step 4 — thin server bootstrap.
// Build 4 Step 6 — real dependencies are wired here.
// Build 5 Step 4 — the repository is SQLite, backed by a file.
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
import { DATABASE_PATH, PORT } from "./config.js";
import { openDatabase } from "./db/connection.js";
import { createSqliteRepository } from "./repositories/sqlite.js";
import { createMockPaymentGateway } from "./lib/mockPaymentGateway.js";
import { createEventService } from "./services/eventService.js";
import { createBookingService } from "./services/bookingService.js";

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

// One gateway. It is stateless today, but there is no reason to build a second.
const paymentGateway = createMockPaymentGateway();

// One service per use-case area. Both receive the SAME repository object, so a
// booking can see the event and tier an organizer just created. There is no
// second connection and no second repository anywhere in this file.
const eventService = createEventService(repository);
const bookingService = createBookingService(repository, paymentGateway);

// The object createApp hands to the route modules. The keys must match the
// names those modules ask requireService() for.
const services = { eventService, bookingService };

const router = new Router();

// Services are passed at creation time. createApp registers the event and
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
