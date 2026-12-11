// src/config.js
// Build 3 Step 4 — shared configuration for the server.
// Build 5 Step 1 — the path of the SQLite database file.
// Build 7 Step 1 — authentication token settings.

import path from "node:path";
import { fileURLToPath } from "node:url";

// This file lives in <project root>/src, so the project root is its parent.
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Default database file: <project root>/data/events.db.
// Nothing here creates the data folder; the code that opens the database does.
const DEFAULT_DATABASE_PATH = path.join(projectRoot, "data", "events.db");

// An empty string or a whitespace-only value means "use the default".
const override = (process.env.DATABASE_PATH ?? "").trim();

// A relative override is resolved from the folder the command was run in
// (process.cwd()), not from this file.
export const DATABASE_PATH = override ? path.resolve(override) : DEFAULT_DATABASE_PATH;

// Uploaded event images are stored next to the database file, in
// <data folder>/uploads/events. This is outside public/, so an upload is only
// reachable through the route that serves it. Nothing here creates the folder;
// the server creates it at startup.
export const EVENT_UPLOADS_DIR = path.join(
  path.dirname(DATABASE_PATH),
  "uploads",
  "events",
);

/**
 * HTTP port for the server.
 * Defaults to 3000 unless the PORT environment variable is set.
 *
 * @type {number}
 */
export const PORT = Number.parseInt(process.env.PORT, 10) || 3000;

/**
 * Whether the server is running in a development-like local environment.
 * Not used yet; kept here so the server skeleton has a single place for
 * environment decisions.
 *
 * @type {boolean}
 */
export const IS_DEV = process.env.NODE_ENV !== "production";

// ---------------------------------------------------------------------------
// Authentication (Build 7)
// ---------------------------------------------------------------------------
//
// AUTH_TOKEN_SECRET signs and verifies HS256 tokens. It is read from the
// environment and exported as a (possibly empty) string, so importing this
// module never throws. src/server.js fails fast at startup when it is blank,
// which keeps the check at actual server startup rather than at import time.
//
// TOKEN_EXPIRY_SECONDS is the lifetime of a signed token: 24 hours.
export const AUTH_TOKEN_SECRET = (process.env.AUTH_TOKEN_SECRET ?? "").trim();

export const TOKEN_EXPIRY_SECONDS = 24 * 60 * 60;
