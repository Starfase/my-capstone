// src/db/connection.js
// Build 5 Step 3 — open a SQLite database and make it usable.
//
// There is exactly one exported function, openDatabase(path). It does five
// things, in this order:
//   1. reject a path that is missing, blank or cannot be a database path,
//   2. open the database with node:sqlite (built in, no packages),
//   3. turn foreign keys ON for that connection and prove that it worked,
//   4. for a file-backed database only, switch the journal to WAL,
//   5. run schema.sql so every table exists before the caller touches it.
//
// If any step fails, the half-opened database is closed again before the
// error is rethrown, so a failed open never leaves a connection behind.
//
// There is no default path on purpose: the caller decides where the data
// lives, so a forgotten argument can never quietly create a database.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

/**
 * The absolute path of schema.sql that sits next to this file.
 *
 * import.meta.url is the full URL of *this* module (for example
 * file:///C:/project/src/db/connection.js). new URL("./schema.sql", ...)
 * resolves the sibling file against it, and fileURLToPath turns the result
 * back into an ordinary operating-system path. Doing it this way means the
 * schema is found no matter which directory the program was started from.
 *
 * @type {string}
 */
const SCHEMA_PATH = fileURLToPath(new URL("./schema.sql", import.meta.url));

/**
 * The one path that means "keep everything in RAM" rather than on disk.
 * @type {string}
 */
const MEMORY_PATH = ":memory:";

/**
 * Build 7 migration for databases created by earlier builds.
 *
 * Adds authentication and event-ownership columns without deleting or
 * recreating any data. Foreign keys are already enabled by the caller before
 * this runs. The whole migration is one transaction, and every step is
 * guarded by a column/index existence check, so it is safe to run repeatedly.
 *
 * @param {import("node:sqlite").DatabaseSync} db
 * @throws {Error} if the migration cannot be applied
 */
function migrateBuild7(db) {
  let began = false;
  /** @type {Set<string>} */
  let userColumns;
  /** @type {Set<string>} */
  let eventColumns;

  try {
    db.exec("BEGIN IMMEDIATE");
    began = true;

    userColumns = new Set(
      db.prepare("PRAGMA table_info(users)").all().map((row) => row.name),
    );
    eventColumns = new Set(
      db.prepare("PRAGMA table_info(events)").all().map((row) => row.name),
    );

    if (!userColumns.has("email")) {
      db.exec("ALTER TABLE users ADD COLUMN email TEXT");
    }
    if (!userColumns.has("password_hash")) {
      db.exec("ALTER TABLE users ADD COLUMN password_hash TEXT");
    }
    if (!userColumns.has("role")) {
      db.exec(
        "ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'attendee' CHECK (role IN ('attendee', 'organizer', 'staff'))",
      );
    }
    if (!eventColumns.has("organizer_id")) {
      db.exec("ALTER TABLE events ADD COLUMN organizer_id TEXT REFERENCES users(id)");
    }
    if (!eventColumns.has("image_path")) {
      db.exec("ALTER TABLE events ADD COLUMN image_path TEXT");
    }
    if (!eventColumns.has("image_alt")) {
      db.exec("ALTER TABLE events ADD COLUMN image_alt TEXT");
    }

    // Created only after the email column exists, so old databases do not fail
    // before the migration can add it.
    db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS users_email_ci ON users(lower(email)) WHERE email IS NOT NULL;",
    );

    db.exec("COMMIT");
  } catch (error) {
    if (began) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve the original migration error.
      }
    }
    throw error;
  }
}

/**
 * Open a database, enable foreign keys, apply the schema and return it.
 *
 * @param {string} path A database file path, or ":memory:" for a throwaway
 *   in-memory database.
 * @returns {import("node:sqlite").DatabaseSync} The open connection.
 * @throws {Error} if the path is unusable, or if the database cannot be
 *   prepared. A failed call leaves nothing open.
 */
export function openDatabase(path) {
  const dbPath = validatePath(path);

  // Read the schema first: if schema.sql is missing or unreadable there is no
  // reason to create a database file we would only have to delete again.
  const schema = readFileSync(SCHEMA_PATH, "utf8");

  /** @type {DatabaseSync | undefined} */
  let db;

  try {
    db = new DatabaseSync(dbPath);
    enableForeignKeys(db);

    // WAL (write-ahead logging) is a journal mode that lets readers and one
    // writer work at the same time. It only makes sense for a file on disk;
    // an in-memory database has no journal to switch and rejects the pragma.
    //
    // The pragma *answers* with the mode it ended up in, so the answer is
    // read back and checked: asking is not the same as getting. Note that
    // .get() is needed rather than .exec(), because exec throws rows away.
    if (dbPath !== MEMORY_PATH) {
      const row = db.prepare("PRAGMA journal_mode = WAL").get();
      const mode = row ? row.journal_mode : undefined;

      if (mode !== "wal") {
        throw new Error(
          "failed to enable SQLite WAL mode: journal_mode reports " +
            describe(mode),
        );
      }
    }

    // The schema is run on this very connection, so the tables exist the
    // moment the caller gets the handle back.
    db.exec(schema);

    // Build 7 migration: add authentication and event-ownership columns to
    // databases created by earlier builds. This is idempotent and runs inside
    // one transaction so a failure cannot leave a half-migrated database.
    migrateBuild7(db);

    return db;
  } catch (error) {
    if (db) {
      try {
        db.close();
      } catch {
        // Closing is best effort: whatever went wrong, the original error is
        // the one worth reporting.
      }
    }
    throw error;
  }
}

/**
 * Reject anything that cannot sensibly be a database path.
 *
 * A path must be a string, must not be empty or only spaces, and must not
 * contain a NUL character (U+0000) — an operating system cannot have that in
 * a file name, so passing one on would fail in a confusing way later.
 *
 * The value is returned unchanged: a path is not trimmed, because spaces can
 * legitimately be part of a file name (for example "C:/My Data/app.db").
 *
 * @param {unknown} path
 * @returns {string}
 * @throws {Error} with a message naming the problem.
 */
function validatePath(path) {
  if (typeof path !== "string") {
    throw new Error(
      "database path must be a string, received " + describe(path),
    );
  }
  if (path.trim() === "") {
    throw new Error("database path must not be blank");
  }
  if (path.includes("\0")) {
    throw new Error("database path must not contain a NUL character");
  }
  return path;
}

/**
 * Turn foreign keys on for one connection and confirm that it worked.
 *
 * SQLite has foreign keys OFF by default and the setting belongs to the
 * connection, not to the database file, so every newly opened connection has
 * to do this. The pragma is then read back and checked, because a silent
 * failure here would leave the schema's REFERENCES clauses doing nothing.
 *
 * @param {DatabaseSync} db
 * @throws {Error} if the pragma does not report 1.
 */
function enableForeignKeys(db) {
  db.exec("PRAGMA foreign_keys = ON");

  const row = db.prepare("PRAGMA foreign_keys").get();
  const enabled = row ? row.foreign_keys : undefined;

  if (enabled !== 1) {
    throw new Error(
      "failed to enable SQLite foreign keys: PRAGMA foreign_keys reports " +
        describe(enabled),
    );
  }
}

/**
 * Small helper so error messages can say what they actually received.
 *
 * @param {unknown} value
 * @returns {string}
 */
function describe(value) {
  if (value === undefined) {
    return "undefined";
  }
  if (value === null) {
    return "null";
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  return typeof value + " " + String(value);
}
