// src/server.js
// Build 3 Step 4 — thin server bootstrap.
// Build 4 Step 6 — real dependencies are wired here.
//
// Keeps server startup separate from the HTTP application so that the app
// can be imported and tested without binding a port.
//
// This file is the ONE place where the concrete objects are chosen: which
// repository, which payment gateway, and how many of each. Everything below
// takes them as arguments, so swapping the memory repository for a database
// later means editing this file only.
//
// Exactly one instance of each is created. The booking service is the one
// that must never be duplicated: it keeps an in-flight set that stops two
// payments or cancellations racing on the same booking, and that guard only
// works if every request reaches the same instance.

import { createServer } from "node:http";
import { createApp } from "./http/app.js";
import { Router } from "./http/router.js";
import { PORT } from "./config.js";
import { createMemoryRepository } from "./repositories/memory.js";
import { createMockPaymentGateway } from "./lib/mockPaymentGateway.js";
import { createEventService } from "./services/eventService.js";
import { createBookingService } from "./services/bookingService.js";

// One shared store. The repository is a thin wrapper over it, and both
// services read and write through it, so a booking can see the event and
// tier an organizer just created.
const repository = createMemoryRepository();

// One gateway. It is stateless today, but there is no reason to build a second.
const paymentGateway = createMockPaymentGateway();

// One service per use-case area, sharing the repository above.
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
  // Keep startup output minimal and intentional.
  console.log(`listening on http://localhost:${PORT}`);
});
