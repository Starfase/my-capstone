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

    it("has image_path and image_alt on events", () => {
      const byName = new Map(
        db
          .prepare("PRAGMA table_info(events)")
          .all()
          .map((row) => [row.name, row]),
      );

      assert.ok(byName.has("image_path"), "events needs an image_path column");
      assert.ok(byName.has("image_alt"), "events needs an image_alt column");

      // Both are plain nullable TEXT: an event without a cover image keeps
      // NULL, and nothing older has to be rewritten.
      assert.equal(byName.get("image_path").type, "TEXT");
      assert.equal(byName.get("image_alt").type, "TEXT");
      assert.equal(byName.get("image_path").notnull, 0);
      assert.equal(byName.get("image_alt").notnull, 0);

      // The fresh table really accepts image values.
      db.prepare(
        "INSERT INTO events (id, title, city, venue, date, image_path, image_alt) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(
        "fresh-image-event",
        "Fresh Image Event",
        "Lagos",
        "Fresh Hall",
        "2026-02-01",
        "/uploads/events/fresh.png",
        "Fresh cover",
      );

      const row = db
        .prepare("SELECT image_path, image_alt FROM events WHERE id = ?")
        .get("fresh-image-event");
      assert.equal(row.image_path, "/uploads/events/fresh.png");
      assert.equal(row.image_alt, "Fresh cover");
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

    describe("event image columns", () => {
      // The columns the image feature adds. Each test below starts from the
      // same genuine Build 5 fixture, which has neither column.
      const IMAGE_COLUMNS = ["image_path", "image_alt"];

      // The columns that already existed. They must come out unchanged.
      const LEGACY_EVENT_COLUMNS = [
        "id",
        "title",
        "city",
        "venue",
        "date",
        "published",
      ];

      /**
       * Read the event table's column names from an open connection.
       *
       * @param {import("node:sqlite").DatabaseSync} db
       * @returns {string[]}
       */
      function eventColumns(db) {
        return db
          .prepare("PRAGMA table_info(events)")
          .all()
          .map((row) => row.name);
      }

      it("adds image_path and image_alt to an old events table", () => {
        const dir = createTempDir();
        const filePath = dbPath(dir);
        createLegacyDatabase(filePath);

        // Precondition: the fixture is genuinely old, with neither column.
        const old = new DatabaseSync(filePath);
        const oldColumns = eventColumns(old);
        old.close();

        for (const column of IMAGE_COLUMNS) {
          assert.equal(
            oldColumns.includes(column),
            false,
            `the fixture must not already have ${column}`,
          );
        }

        const db = openDatabase(filePath);
        const columns = db.prepare("PRAGMA table_info(events)").all();
        const byName = new Map(columns.map((row) => [row.name, row]));

        for (const column of IMAGE_COLUMNS) {
          assert.ok(byName.has(column), `the migration must add ${column}`);
          assert.equal(byName.get(column).type, "TEXT");
          assert.equal(byName.get(column).notnull, 0);
        }

        db.close();
      });

      it("keeps the existing event records intact", () => {
        const dir = createTempDir();
        const filePath = dbPath(dir);
        createLegacyDatabase(filePath);

        // Read the row BEFORE the migration, so the comparison is against the
        // old database and not against another migrated copy.
        const old = new DatabaseSync(filePath);
        const beforeRow = old
          .prepare("SELECT * FROM events WHERE id = ?")
          .get("legacy-event");
        old.close();

        assert.ok(beforeRow, "the legacy event must exist before migration");

        const db = openDatabase(filePath);
        const afterRow = db
          .prepare("SELECT * FROM events WHERE id = ?")
          .get("legacy-event");

        for (const column of LEGACY_EVENT_COLUMNS) {
          assert.equal(
            afterRow[column],
            beforeRow[column],
            `${column} changed during the migration`,
          );
        }

        assert.equal(afterRow.id, "legacy-event");
        assert.equal(afterRow.title, "Legacy Event");
        assert.equal(afterRow.city, "Lagos");
        assert.equal(afterRow.venue, "Legacy Venue");
        assert.equal(afterRow.date, "2026-01-02");
        assert.equal(afterRow.published, 0);

        db.close();
      });

      it("gives every existing event NULL image values", () => {
        const dir = createTempDir();
        const filePath = dbPath(dir);
        createLegacyDatabase(filePath);

        const db = openDatabase(filePath);

        const rows = db.prepare("SELECT image_path, image_alt FROM events").all();
        assert.equal(rows.length, 1, "the legacy database has one event");

        for (const row of rows) {
          assert.equal(row.image_path, null);
          assert.equal(row.image_alt, null);
        }

        const nullCount = db
          .prepare(
            "SELECT COUNT(*) AS count FROM events WHERE image_path IS NULL AND image_alt IS NULL",
          )
          .get().count;
        assert.equal(nullCount, 1);

        db.close();
      });

      it("keeps stored image values when the database is reopened", () => {
        const dir = createTempDir();
        const filePath = dbPath(dir);
        createLegacyDatabase(filePath);

        const first = openDatabase(filePath);
        first
          .prepare("UPDATE events SET image_path = ?, image_alt = ? WHERE id = ?")
          .run(
            "/uploads/events/legacy-cover.webp",
            "Legacy cover",
            "legacy-event",
          );
        first.close();

        // Every open runs the migration again, which must not clear the image.
        const second = openDatabase(filePath);
        const row = second
          .prepare("SELECT image_path, image_alt FROM events WHERE id = ?")
          .get("legacy-event");

        assert.equal(row.image_path, "/uploads/events/legacy-cover.webp");
        assert.equal(row.image_alt, "Legacy cover");

        second.close();
      });

      it("runs again without adding the image columns a second time", () => {
        const dir = createTempDir();
        const filePath = dbPath(dir);
        createLegacyDatabase(filePath);

        const first = openDatabase(filePath);
        const firstColumns = eventColumns(first);
        first.close();

        // Opening the file again runs the whole migration a second time.
        const second = openDatabase(filePath);
        const secondColumns = eventColumns(second);

        assert.deepEqual(secondColumns, firstColumns);

        for (const column of IMAGE_COLUMNS) {
          assert.equal(
            secondColumns.filter((name) => name === column).length,
            1,
            `${column} must exist exactly once`,
          );
        }

        // A second ADD COLUMN really would fail: that is the error the column
        // check in migrateBuild7 prevents.
        assert.throws(() => {
          second.exec("ALTER TABLE events ADD COLUMN image_path TEXT");
        }, /duplicate column name/);

        second.close();
      });

      it("keeps foreign-key integrity and the rest of the database working", () => {
        const dir = createTempDir();
        const filePath = dbPath(dir);
        createLegacyDatabase(filePath);

        const db = openDatabase(filePath);

        // Foreign keys are still on, and no row breaks one.
        assert.equal(db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
        assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);

        // The legacy booking still joins to its own tier and event.
        const joined = db
          .prepare(
            "SELECT b.reference, t.name AS tier_name, e.title AS event_title " +
              "FROM bookings b " +
              "JOIN ticket_tiers t ON t.id = b.tier_id " +
              "JOIN events e ON e.id = b.event_id " +
              "WHERE b.id = ?",
          )
          .get("legacy-booking");

        assert.equal(joined.reference, "LEGACYREF");
        assert.equal(joined.tier_name, "General");
        assert.equal(joined.event_title, "Legacy Event");

        // The new columns did not weaken the keys on the other tables.
        assert.throws(() => {
          db.prepare(
            "INSERT INTO ticket_tiers (id, event_id, name, price_cents, capacity, sold) VALUES (?, ?, ?, ?, ?, ?)",
          ).run("bad-tier", "missing-event", "Bad", 100, 1, 0);
        }, /FOREIGN KEY constraint failed/);

        // And an image value on an event with a real organizer works.
        db.prepare(
          "INSERT INTO users (id, name, email) VALUES (?, ?, ?)",
        ).run("image-organizer", "Image Organizer", "image-organizer@example.com");

        db.prepare("UPDATE events SET organizer_id = ? WHERE id = ?").run(
          "image-organizer",
          "legacy-event",
        );

        assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);

        db.close();
      });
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
