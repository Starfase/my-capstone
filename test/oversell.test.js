// test/oversell.test.js
// Build 5 — the regression test for last-ticket overselling.
//
// One tier has room for one person. Fifty people ask for that seat at the same
// moment. A correct system sells one ticket and tells the other forty-nine
// "sold out".
//
// The fifty attempts are lined up by a promise barrier, not by timers. The
// repository awaits `beforeBookingWrite` after its seat check and before its
// write, so every caller has already read `sold` and decided "there is room"
// by the time the barrier opens. That is exactly the interleaving the bug
// needs, and it happens the same way on every run.
//
// The implementation in src/repositories/sqlite.js still has the deliberate
// lost-update bug, so THIS TEST IS EXPECTED TO FAIL right now: every one of
// the fifty callers reads sold = 0, every one writes sold = 0 + 1, and every
// one gets a booking. That failure is the evidence the fix will be measured
// against. Do not loosen these assertions to make the broken code pass.

import { it } from "node:test";
import assert from "node:assert/strict";

import { openDatabase } from "../src/db/connection.js";
import { createSqliteRepository } from "../src/repositories/sqlite.js";
import { DomainError, ErrorCode } from "../src/domain/errors.js";

// The tier can hold one person; fifty people try to buy it, one ticket each.
const TIER_CAPACITY = 1;
const TOTAL_ATTEMPTS = 50;
const TICKETS_PER_ATTEMPT = 1;

it(
  "50 simultaneous bookings for the last seat sell exactly one ticket",
  async () => {
    // A brand-new throwaway database. openDatabase applies schema.sql and
    // turns foreign keys on, so the four tables exist before anything is
    // written. Nothing here touches a file on disk.
    const db = openDatabase(":memory:");

    try {
      // ---------------------------------------------------------------------
      // The barrier
      // ---------------------------------------------------------------------
      //
      // One promise is shared by every caller. Each caller counts itself in;
      // the fiftieth resolves the promise, which releases all fifty together
      // in the same turn of the event loop. No sleeps, no guessing at timing.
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

      // The real repository, built over the real connection, with the test
      // seam attached. It is the same object src/server.js builds.
      const repository = createSqliteRepository(db, { beforeBookingWrite });

      // ---------------------------------------------------------------------
      // One event, one tier, one seat
      // ---------------------------------------------------------------------
      const event = await repository.createEvent({
        title: "Last Seat Show",
        city: "Lagos",
        venue: "National Theatre",
        date: "2026-12-20",
      });

      const tier = await repository.addTier(event.id, {
        name: "Regular",
        priceCents: 500000,
        capacity: TIER_CAPACITY,
      });

      assert.equal(tier.sold, 0, "the tier must start with sold = 0");

      // ---------------------------------------------------------------------
      // Fifty bookings at the same moment
      // ---------------------------------------------------------------------
      //
      // Each attempt resolves with a result object instead of rejecting, so
      // Promise.all waits for all fifty even when most of them fail. One
      // rejection would otherwise end the wait early and hide the rest.
      const attempts = [];

      for (let index = 1; index <= TOTAL_ATTEMPTS; index += 1) {
        // A distinct owner per attempt, so the fifty bookings cannot collide
        // on the same user row.
        const userId = `user-${String(index).padStart(2, "0")}`;

        attempts.push(
          repository
            .createBooking({
              userId,
              eventId: event.id,
              tierName: tier.name,
              quantity: TICKETS_PER_ATTEMPT,
            })
            .then(() => ({ ok: true }))
            .catch((error) => ({ ok: false, error })),
        );
      }

      const results = await Promise.all(attempts);

      // ---------------------------------------------------------------------
      // Sort the results into the three outcomes that matter
      // ---------------------------------------------------------------------
      let successful = 0;
      const soldOut = [];
      const unexpected = [];

      for (const result of results) {
        if (result.ok) {
          successful += 1;
          continue;
        }

        // The only acceptable failure: this attempt was correctly refused
        // because the seat was already taken.
        if (
          result.error instanceof DomainError &&
          result.error.code === ErrorCode.SOLD_OUT
        ) {
          soldOut.push(result.error);
          continue;
        }

        // Anything else is a real bug (validation, a database error, a thrown
        // string), so it is kept and counted separately.
        unexpected.push(result.error);
      }

      // ---------------------------------------------------------------------
      // Ask SQLite directly, not the repository
      // ---------------------------------------------------------------------
      //
      // The repository is the suspect; the database is the witness. These two
      // queries read what was actually stored.
      const seatRow = db
        .prepare("SELECT sold FROM ticket_tiers WHERE id = ?")
        .get(tier.id);
      const bookingRow = db
        .prepare("SELECT COUNT(*) AS count FROM bookings WHERE tier_id = ?")
        .get(tier.id);

      const unexpectedText = unexpected
        .map((error) => (error && error.message ? error.message : String(error)))
        .join("; ");

      // ---------------------------------------------------------------------
      // The required fixed behaviour
      // ---------------------------------------------------------------------
      assert.equal(
        successful,
        1,
        `exactly 1 booking may succeed for 1 seat, but ${successful} did`,
      );
      assert.equal(
        soldOut.length,
        TOTAL_ATTEMPTS - 1,
        `exactly ${TOTAL_ATTEMPTS - 1} attempts must be refused as SOLD_OUT, but ${soldOut.length} were`,
      );
      assert.equal(
        unexpected.length,
        0,
        `no attempt may fail any other way, but these did: ${unexpectedText}`,
      );
      assert.equal(
        seatRow.sold,
        1,
        `exactly 1 seat must be recorded as sold, but ticket_tiers says ${seatRow.sold}`,
      );
      assert.equal(
        bookingRow.count,
        1,
        `exactly 1 booking row must exist, but bookings holds ${bookingRow.count}`,
      );
    } finally {
      // Runs after a pass, after a failed assertion and after an unexpected
      // throw, so no run leaves the connection open behind it.
      db.close();
    }
  },
);
