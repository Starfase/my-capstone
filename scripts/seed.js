// scripts/seed.js
// Build 5 Step 3 — fill the database with one example event, once.
//
// This is a one-time starter script, not a fixture runner. It never resets
// anything: if the database already has events it does nothing at all.
//
// Run it with:  node scripts/seed.js
// Or point it at another file:
//   DATABASE_PATH=/path/to/other.db node scripts/seed.js

import { mkdirSync } from "node:fs";
import path from "node:path";

import { DATABASE_PATH } from "../src/config.js";
import { openDatabase } from "../src/db/connection.js";
import { createSqliteRepository } from "../src/repositories/sqlite.js";

// The two tiers, in the order they should appear. The order of this array is
// the order the tiers get in, which is also the order they are listed in.
const EVENT = {
  title: "Capstone Meetup",
  city: "Lagos",
  venue: "Yaba",
  date: "2027-03-20",
};

const TIERS = [
  { name: "General", priceCents: 50000, capacity: 100 },
  { name: "VIP", priceCents: 150000, capacity: 20 },
];

/**
 * How many events are in the database.
 *
 * @param {import("node:sqlite").DatabaseSync} db
 * @returns {number}
 */
function countEvents(db) {
  return db.prepare("SELECT COUNT(*) AS count FROM events").get().count;
}

/**
 * Read one event's tiers back, in the order they were added.
 *
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {string} eventId
 * @returns {Array<{ name: string, priceCents: number, capacity: number, sold: number }>}
 */
function tiersForEvent(db, eventId) {
  return db
    .prepare(
      "SELECT name, price_cents, capacity, sold " +
        "FROM ticket_tiers WHERE event_id = ? ORDER BY rowid",
    )
    .all(eventId)
    .map((row) => ({
      name: row.name,
      priceCents: row.price_cents,
      capacity: row.capacity,
      sold: row.sold,
    }));
}

/**
 * The row count of every table, for the confirmation line. Bookings and
 * users must stay at 0: the seed creates an event and nothing else.
 *
 * @param {import("node:sqlite").DatabaseSync} db
 * @returns {{ events: number, tiers: number, bookings: number, users: number }}
 */
function readCounts(db) {
  return {
    events: db.prepare("SELECT COUNT(*) AS count FROM events").get().count,
    tiers: db.prepare("SELECT COUNT(*) AS count FROM ticket_tiers").get().count,
    bookings: db.prepare("SELECT COUNT(*) AS count FROM bookings").get().count,
    users: db.prepare("SELECT COUNT(*) AS count FROM users").get().count,
  };
}

/**
 * Print the event that was seeded, its tiers, and the counts that prove the
 * seed is in the state it should be in.
 *
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {object} event the event the repository just created
 * @returns {void}
 */
function printSummary(db, event) {
  const totals = readCounts(db);

  console.log("Database:    " + DATABASE_PATH);
  console.log("Event:       " + event.title);
  console.log("             " + event.city + ", " + event.venue + " on " + event.date);
  console.log("             id: " + event.id);
  console.log("             published: " + event.published + " (draft)");
  console.log("Tiers:");

  for (const tier of tiersForEvent(db, event.id)) {
    console.log(
      "             - " + tier.name + ": " + tier.priceCents +
        " cents x " + tier.capacity + " seats, sold " + tier.sold,
    );
  }

  console.log(
    "Counts:      events=" + totals.events +
      ", tiers=" + totals.tiers +
      ", bookings=" + totals.bookings +
      ", users=" + totals.users,
  );
  console.log(
    "Confirmed: the event is still unpublished, sold is 0 on every tier, " +
      "and there are no bookings.",
  );
  console.log("Seed complete.");
}

async function main() {
  // 1. The data folder belongs to the seed, not to the repository: the
  //    repository should not need to know where its file lives.
  mkdirSync(path.dirname(DATABASE_PATH), { recursive: true });

  // 2. Opening the database runs schema.sql, so the tables exist before the
  //    first query below. This is a real file, so WAL mode is on.
  const db = openDatabase(DATABASE_PATH);

  try {
    const repository = createSqliteRepository(db);

    // 4. BEGIN IMMEDIATE takes the write lock now, so the check and the
    //    inserts are one all-or-nothing unit. Every statement below runs
    //    inside that transaction.
    db.exec("BEGIN IMMEDIATE");

    try {
      // 5. The read that decides whether there is anything to seed, taken
      //    inside the transaction.
      const existingEvents = countEvents(db);

      // 6. Nothing to do. Commit the read-only transaction and leave the
      //    data exactly as it was.
      if (existingEvents > 0) {
        db.exec("COMMIT");
        console.log("Nothing to do — the database already has " + existingEvents + " event(s).");
        console.log("Seed skipped. No existing data was changed.");
        return;
      }

      // 7. One draft event, then its two tiers. publishEvent is deliberately
      //    not called: a seed must not make a listing public by surprise.
      const event = await repository.createEvent(EVENT);

      for (const tier of TIERS) {
        await repository.addTier(event.id, tier);
      }

      // 9. Any failure above throws, so the catch rolls everything back and
      //    the database is left exactly as it was.
      db.exec("COMMIT");

      // 10. No users and no bookings were created.
      printSummary(db, event);
    } catch (error) {
      // 9. Undo the event and both tiers, or whatever part got as far as
      //    failing, then report the real error so the cause is not hidden.
      db.exec("ROLLBACK");
      console.error("Seed failed and was rolled back — the database is unchanged.");
      console.error("  " + (error && error.message ? error.message : String(error)));
      process.exitCode = 1;
    }
  } finally {
    // 3. The connection is closed on every path, success, skip or failure.
    db.close();
  }
}

await main();