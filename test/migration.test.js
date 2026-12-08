// test/migration.test.js
// Build 7 — database migration tests.
//
// These tests check that a fresh database has the Build 7 schema, that an
// older Build 5 database migrates in place without losing data, and that the
// migration is idempotent and enforces the new constraints.

import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DatabaseSync } from "node:sqlite";

import { openDatabase } from "../src/db/connection.js";

const BUILD5_SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE users (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT,
  created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE events (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  city TEXT NOT NULL,
  venue TEXT NOT NULL,
  date TEXT NOT NULL,
  published INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1))
);

CREATE TABLE ticket_tiers (
  id TEXT PRIMARY KEY NOT NULL,
  event_id TEXT NOT NULL REFERENCES events (id),
  name TEXT NOT NULL,
  price_cents INTEGER NOT NULL
    CHECK (typeof(price_cents) = 'integer' AND price_cents >= 0),
  capacity INTEGER NOT NULL
    CHECK (typeof(capacity) = 'integer' AND capacity >= 1),
  sold INTEGER NOT NULL DEFAULT 0,
  CHECK (typeof(sold) = 'integer'),
  CHECK (sold >= 0 AND sold <= capacity),
  UNIQUE (event_id, name),
  UNIQUE (event_id, id)
);

CREATE TABLE bookings (
  id TEXT PRIMARY KEY NOT NULL,
  reference TEXT NOT NULL UNIQUE,
  event_id TEXT NOT NULL,
  tier_id TEXT NOT NULL,
  tier_name TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users (id),
  quantity INTEGER NOT NULL
    CHECK (typeof(quantity) = 'integer' AND quantity >= 1 AND quantity <= 10),
  amount_cents INTEGER NOT NULL
    CHECK (typeof(amount_cents) = 'integer' AND amount_cents >= 0),
  status TEXT NOT NULL
    CHECK (status IN ('pending', 'paid', 'cancelled', 'refunded', 'checked_in')),
  created TEXT NOT NULL,
  FOREIGN KEY (event_id, tier_id) REFERENCES ticket_tiers (event_id, id)
);
`;

const tempDirs = [];

function createTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "migration-test-"));
  tempDirs.push(dir);
  return dir;
}

function dbPath(dir) {
  return path.join(dir, "test.db");
}

function createLegacyDatabase(filePath) {
  const db = new DatabaseSync(filePath);
  db.exec(BUILD5_SCHEMA);

  db.prepare(
    "INSERT INTO users (id, name, created) VALUES (?, ?, ?)",
  ).run("legacy-user", "Legacy User", "2026-01-01T00:00:00.000Z");

  db.prepare(
    "INSERT INTO events (id, title, city, venue, date, published) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("legacy-event", "Legacy Event", "Lagos", "Legacy Venue", "2026-01-02", 0);

  db.prepare(
    "INSERT INTO ticket_tiers (id, event_id, name, price_cents, capacity, sold) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("legacy-tier", "legacy-event", "General", 500000, 100, 0);

  db.prepare(
    "INSERT INTO bookings (id, reference, event_id, tier_id, tier_name, user_id, quantity, amount_cents, status, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "legacy-booking",
    "LEGACYREF",
    "legacy-event",
    "legacy-tier",
    "General",
    "legacy-user",
    2,
    1000000,
    "pending",
    "2026-01-03T00:00:00.000Z",
  );

  db.close();
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("migration", () => {
  describe("fresh database", () => {
    let db;

    beforeEach(() => {
      const dir = createTempDir();
      db = openDatabase(dbPath(dir));
    });

    afterEach(() => {
      db.close();
    });

    it("has the Build 7 user columns", () => {
      const columns = db
        .prepare("PRAGMA table_info(users)")
        .all()
        .map((row) => row.name);

      assert.deepEqual(new Set(columns), new Set([
        "id",
        "name",
        "email",
        "password_hash",
        "role",
        "created",
      ]));
    });

    it("has organizer_id on events", () => {
      const columns = db
        .prepare("PRAGMA table_info(events)")
        .all()
        .map((row) => row.name);

      assert.ok(columns.includes("organizer_id"));
    });

    it("creates users_email_ci", () => {
      const row = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'users_email_ci'")
        .get();

      assert.ok(row);
      assert.equal(row.name, "users_email_ci");
    });

    it("rejects invalid roles", () => {
      assert.throws(() => {
        db.prepare("INSERT INTO users (id, role) VALUES (?, ?)").run("bad-role-user", "admin");
      }, /CHECK constraint failed/);
    });

    it("enforces the event organizer foreign key", () => {
      assert.throws(() => {
        db.prepare(
          "INSERT INTO events (id, title, city, venue, date, organizer_id) VALUES (?, ?, ?, ?, ?, ?)",
        ).run("bad-event", "Bad", "Lagos", "Venue", "2026-01-01", "missing-user");
      }, /FOREIGN KEY constraint failed/);
    });
  });

  describe("existing Build 5 database", () => {
    it("migrates legacy data without loss", () => {
      const dir = createTempDir();
      const filePath = dbPath(dir);
      createLegacyDatabase(filePath);

      const db = openDatabase(filePath);

      const user = db.prepare("SELECT * FROM users WHERE id = ?").get("legacy-user");
      assert.equal(user.name, "Legacy User");
      assert.equal(user.email, null);
      assert.equal(user.password_hash, null);
      assert.equal(user.role, "attendee");
      assert.equal(user.created, "2026-01-01T00:00:00.000Z");

      const event = db.prepare("SELECT * FROM events WHERE id = ?").get("legacy-event");
      assert.equal(event.title, "Legacy Event");
      assert.equal(event.organizer_id, null);

      const tier = db.prepare("SELECT * FROM ticket_tiers WHERE id = ?").get("legacy-tier");
      assert.equal(tier.capacity, 100);
      assert.equal(tier.sold, 0);

      const booking = db.prepare("SELECT * FROM bookings WHERE id = ?").get("legacy-booking");
      assert.equal(booking.user_id, "legacy-user");
      assert.equal(booking.quantity, 2);
      assert.equal(booking.status, "pending");

      db.close();
    });

    it("is idempotent", () => {
      const dir = createTempDir();
      const filePath = dbPath(dir);
      createLegacyDatabase(filePath);

      function snapshot() {
        const db = openDatabase(filePath);
        const result = {
          users: db.prepare("SELECT id, name, email, password_hash, role, created FROM users ORDER BY id").all(),
          events: db.prepare("SELECT id, title, organizer_id FROM events ORDER BY id").all(),
          tiers: db.prepare("SELECT * FROM ticket_tiers ORDER BY id").all(),
          bookings: db.prepare("SELECT * FROM bookings ORDER BY id").all(),
          indexes: db
            .prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'index' AND name = 'users_email_ci'")
            .get().count,
        };
        db.close();
        return result;
      }

      const first = snapshot();
      const second = snapshot();
      const third = snapshot();

      assert.deepEqual(second, first);
      assert.deepEqual(third, first);
      assert.equal(first.indexes, 1);
    });

    it("enforces case-insensitive email uniqueness and allows multiple NULL emails", () => {
      const dir = createTempDir();
      const filePath = dbPath(dir);
      createLegacyDatabase(filePath);

      const db = openDatabase(filePath);

      db.prepare("INSERT INTO users (id, email) VALUES (?, ?)").run("null-email-1", null);
      db.prepare("INSERT INTO users (id, email) VALUES (?, ?)").run("null-email-2", null);
      db.prepare("INSERT INTO users (id, email) VALUES (?, ?)").run("case-user-1", "A@B.com");

      assert.throws(() => {
        db.prepare("INSERT INTO users (id, email) VALUES (?, ?)").run("case-user-2", "a@b.com");
      }, /UNIQUE constraint failed: index 'users_email_ci'/);

      db.close();
    });

    it("rejects invalid roles and organizer foreign keys after migration", () => {
      const dir = createTempDir();
      const filePath = dbPath(dir);
      createLegacyDatabase(filePath);

      const db = openDatabase(filePath);

      assert.throws(() => {
        db.prepare("INSERT INTO users (id, role) VALUES (?, ?)").run("bad-role-user", "admin");
      }, /CHECK constraint failed/);

      assert.throws(() => {
        db.prepare(
          "INSERT INTO events (id, title, city, venue, date, organizer_id) VALUES (?, ?, ?, ?, ?, ?)",
        ).run("bad-event", "Bad", "Lagos", "Venue", "2026-01-01", "missing-user");
      }, /FOREIGN KEY constraint failed/);

      db.close();
    });
  });
});
