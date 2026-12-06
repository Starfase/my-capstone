// scripts/oversell-demo.js
// Build 5 — the overselling demo (fixed version).
//
// This file is a demonstration, not production code. It proves the fix that
// createBooking now has in src/repositories/sqlite.js: many callers still
// read the same seat count and decide there is room, but the seat is reserved
// by one conditional UPDATE, so only one of them can win the last seat.
//
// What it does, in order:
//   1. open a brand-new in-memory database (gone when the process exits),
//   2. create one event with one tier: capacity 1, sold 0,
//   3. build a barrier that releases only when 50 booking attempts have
//      arrived, and pass it to the repository as `beforeBookingWrite`,
//   4. fire all 50 bookings at once with Promise.all, one distinct user each,
//   5. count successes, SOLD_OUT errors and anything unexpected,
//   6. ask SQLite directly what is actually stored,
//   7. close the database in a finally block, so an error still cleans up.
//
// There are no timers and no sleeps anywhere: the barrier is what lines the
// 50 callers up, so the run is deterministic. All 50 read `sold = 0` before
// any of them writes, which is exactly the interleaving the bug needs.
//
// Run it with: node scripts/oversell-demo.js (or npm run oversell)
// Expected (fixed) result: 1 successful booking, 49 SOLD_OUT, 1 seat sold
// and 1 booking record — for a tier that only had 1 seat.

import { openDatabase } from "../src/db/connection.js";
import { createSqliteRepository } from "../src/repositories/sqlite.js";
import { DomainError, ErrorCode } from "../src/domain/errors.js";

// The demo's numbers. The tier has room for one person; fifty people ask.
const TIER_CAPACITY = 1;
const TOTAL_ATTEMPTS = 50;
const TICKETS_PER_ATTEMPT = 1;

/**
 * Run the demonstration.
 *
 * Everything is inside try/finally: if any step throws (for example the
 * database refuses the schema), the connection is still closed before the
 * error is reported.
 *
 * @returns {Promise<void>}
 */
async function main() {
  // A fresh in-memory database. openDatabase applies schema.sql and turns
  // foreign keys on, so the tables exist before the repository is built.
  const db = openDatabase(":memory:");

  try {
    // -----------------------------------------------------------------------
    // The barrier
    // -----------------------------------------------------------------------
    //
    // One promise is shared by every caller. Each caller says "I have
    // arrived"; the fiftieth one resolves the promise, which lets all fifty
    // continue in the same turn of the event loop. This is a promise barrier,
    // not a lock: nobody waits for a timer, and the order is fixed.
    let arrived = 0;
    let releaseAll;
    const everyoneArrived = new Promise((resolve) => {
      releaseAll = resolve;
    });

    function beforeBookingWrite() {
      arrived += 1;

      if (arrived === TOTAL_ATTEMPTS) {
        releaseAll();
      }

      return everyoneArrived;
    }

    // The repository awaits this after the event and tier lookup and before
    // the transaction, so all fifty callers reach the barrier before any seat
    // is reserved.
    const repository = createSqliteRepository(db, { beforeBookingWrite });

    // -----------------------------------------------------------------------
    // One event, one tier, one seat
    // -----------------------------------------------------------------------
    const event = await repository.createEvent({
      title: "Lagos Tech Meetup",
      city: "Lagos",
      venue: "Yaba",
      date: "2026-12-01",
    });

    const tier = await repository.addTier(event.id, {
      name: "General",
      priceCents: 500000,
      capacity: TIER_CAPACITY,
    });

    console.log("Overselling demo (fixed version)");
    console.log("--------------------------------");
    console.log("Event:            ", event.title);
    console.log("Tier:             ", tier.name);
    console.log(
      `Capacity:          ${tier.capacity} seat (starts with sold = ${tier.sold})`,
    );
    console.log(
      `Booking attempts:  ${TOTAL_ATTEMPTS} (each asks for ${TICKETS_PER_ATTEMPT})`,
    );
    console.log("");

    // -----------------------------------------------------------------------
    // 50 bookings at the same time
    // -----------------------------------------------------------------------
    //
    // Each attempt is wrapped so it resolves with a result object instead of
    // rejecting. That keeps Promise.all alive for all fifty: one rejection
    // would otherwise stop the wait and hide the rest of the results.
    const attempts = [];

    for (let index = 1; index <= TOTAL_ATTEMPTS; index += 1) {
      // A distinct user per attempt, so the bookings cannot collide on the
      // user row. Padding keeps the ids easy to read and to sort.
      const userId = `user-${String(index).padStart(2, "0")}`;

      attempts.push(
        repository
          .createBooking({
            userId,
            eventId: event.id,
            tierName: tier.name,
            quantity: TICKETS_PER_ATTEMPT,
          })
          .then((booking) => ({ ok: true, booking }))
          .catch((error) => ({ ok: false, error })),
      );
    }

    const results = await Promise.all(attempts);
    console.log(
      `All ${TOTAL_ATTEMPTS} attempts reached the barrier and were released together.`,
    );
    console.log("");

    // -----------------------------------------------------------------------
    // Count what happened
    // -----------------------------------------------------------------------
    let successful = 0;
    const soldOut = [];
    const unexpected = [];

    for (const result of results) {
      if (result.ok) {
        successful += 1;
        continue;
      }

      if (
        result.error instanceof DomainError &&
        result.error.code === ErrorCode.SOLD_OUT
      ) {
        soldOut.push(result.error);
        continue;
      }

      // Anything that is not a SOLD_OUT DomainError is a real problem: a
      // validation bug, a database failure, a thrown string. Keep it so the
      // summary can show it rather than count it as a normal outcome.
      unexpected.push(result.error);
    }

    // -----------------------------------------------------------------------
    // Ask SQLite directly, not the repository
    // -----------------------------------------------------------------------
    //
    // The repository's methods were all the suspects; the database is the
    // witness. These two queries read the stored state as it really is.
    const seatRow = db
      .prepare("SELECT sold, capacity FROM ticket_tiers WHERE id = ?")
      .get(tier.id);
    const bookingRow = db.prepare("SELECT COUNT(*) AS count FROM bookings").get();

    const seatsSold = seatRow.sold;
    const seatsLeft = seatRow.capacity - seatRow.sold;
    const bookingRecords = bookingRow.count;

    // -----------------------------------------------------------------------
    // The summary
    // -----------------------------------------------------------------------
    console.log("Results");
    console.log("  Successful bookings: ", successful);
    console.log("  SOLD_OUT errors:     ", soldOut.length);
    console.log("  Unexpected errors:   ", unexpected.length);

    if (unexpected.length > 0) {
      for (const error of unexpected) {
        console.log(
          `    - ${error && error.name ? error.name : typeof error}: ${
            error && error.message ? error.message : String(error)
          }`,
        );
      }
    }

    console.log("");
    console.log("What SQLite actually stored");
    console.log("  Seats sold (ticket_tiers.sold):", seatsSold);
    console.log("  Seats available:              ", seatsLeft);
    console.log("  Booking records (bookings):   ", bookingRecords);
    console.log("");

    if (bookingRecords > seatRow.capacity) {
      console.log("BUG CONFIRMED — the tier was oversold.");
      console.log(
        `  ${bookingRecords} bookings exist for ${seatRow.capacity} seat(s), ` +
          `so ${bookingRecords - seatRow.capacity} customer(s) hold a ticket ` +
          "that does not exist.",
      );
      console.log(
        `  ${seatRow.capacity - seatsSold === 0 ? "The seat count says sold out" : "The seat count disagrees"}, ` +
          `while ${successful} bookings were accepted.`,
      );
    } else {
      console.log("No overselling was detected in this run.");
      console.log(
        `  ${bookingRecords} booking record(s) exist for ${seatRow.capacity} seat(s), ` +
          `and ${soldOut.length} of the ${TOTAL_ATTEMPTS} attempts were refused ` +
          "as SOLD_OUT.",
      );
      console.log(
        "  The recorded bookings did not exceed the tier capacity in this run.",
      );
    }
  } finally {
    // Closing happens on success and on failure alike. An in-memory database
    // would disappear anyway, but the demo should model real cleanup.
    db.close();
  }
}

main().catch((error) => {
  console.error("Overselling demo failed:");
  console.error(error);
  process.exitCode = 1;
});
