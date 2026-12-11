-- src/db/schema.sql
-- Build 5 Step 2 — the SQLite schema.
--
-- Four tables, in dependency order: users, events, ticket_tiers, bookings.
-- Every rule the database can enforce by itself is enforced here, so a bug in
-- JavaScript cannot store impossible data:
--   * a tier can never sell more seats than its capacity,
--   * money is a non-negative whole number of kobo/cents,
--   * a ticket quantity is a whole number from 1 to 10,
--   * a booking status is one of the five agreed states,
--   * a booking always belongs to a real user,
--   * a booking's tier always belongs to the booking's own event.
--
-- What is deliberately NOT here:
--   * no date-format CHECK. Event dates are validated in JavaScript
--     (isValidDate in src/domain/inventory.js) and stored exactly as the
--     caller sent them, including surrounding whitespace. A LIKE pattern
--     here would reject values the application accepts today.
--   * no indexes beyond the constraints below. Nothing needs one yet.
--
-- Every statement uses IF NOT EXISTS so opening an existing database is safe.
-- Foreign keys are OFF by default in SQLite and the setting is per connection,
-- so src/db/connection.js must also run PRAGMA foreign_keys = ON on every
-- connection it opens. It is repeated here so the file is safe to run alone.

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------------------
-- users
-- ---------------------------------------------------------------------------
--
-- Until Build 7 introduces sign-in, the caller identifies themselves with the
-- x-user-id header. A row is created on demand the first time that id books,
-- which is what lets bookings.user_id be a real foreign key without inventing
-- a login system early. name is nullable until Build 7 fills it in.

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT,
  email TEXT,
  password_hash TEXT,
  role TEXT NOT NULL DEFAULT 'attendee' CHECK (role IN ('attendee', 'organizer', 'staff')),
  created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ---------------------------------------------------------------------------
-- events
-- ---------------------------------------------------------------------------
--
-- published is stored as 0 or 1 because SQLite has no boolean type; the
-- repository maps it back to true/false so the API shape does not change.
-- date is raw TEXT: see the note at the top of this file.

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  city TEXT NOT NULL,
  venue TEXT NOT NULL,
  date TEXT NOT NULL,
  published INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1)),
  organizer_id TEXT REFERENCES users(id),
  image_path TEXT,
  image_alt TEXT
);

-- ---------------------------------------------------------------------------
-- ticket_tiers
-- ---------------------------------------------------------------------------
--
-- sold is the running count of seats taken. The capacity rule lives in the
-- CHECK below, which is the constraint the Build 5 oversell fix relies on.
--
-- typeof(...) = 'integer' is needed because SQLite's INTEGER affinity still
-- stores 2.5 as a REAL; without it a fractional price or capacity would be
-- accepted, which the JavaScript rules reject.
--
-- UNIQUE (event_id, name) is case-sensitive by default (BINARY collation),
-- matching the in-memory duplicate-name rule exactly: "Regular" and "regular"
-- are two different tiers.
--
-- UNIQUE (event_id, id) exists only so bookings can use a composite foreign
-- key that ties a booking's event and tier together.

CREATE TABLE IF NOT EXISTS ticket_tiers (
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

-- ---------------------------------------------------------------------------
-- bookings
-- ---------------------------------------------------------------------------
--
-- tier_name is stored on the booking as well as tier_id because that is the
-- shape the API already returns, and a booking should keep the name it was
-- sold under even if a tier is ever renamed.
--
-- The composite foreign key (event_id, tier_id) -> ticket_tiers(event_id, id)
-- makes it impossible to book a tier that belongs to a different event, which
-- a foreign key on tier_id alone would allow.
--
-- status allows the five states from src/domain/bookingStateMachine.js, not
-- only the three the in-memory build used, so Build 8 needs no migration.

CREATE TABLE IF NOT EXISTS bookings (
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
