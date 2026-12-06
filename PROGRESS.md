# PROGRESS

## Current build
Build 5 is complete. Its changes are not committed yet; they sit in the working tree for review.

## Current task
Review the Build 5 changes, commit them, and merge them into `main` with a pull request from a `build-5` branch.

## Done
- Build 1: domain errors, IDs, inventory, booking references, waitlist queue, demo and benchmark scripts.
- Build 2: merge sort, event search, filtering, sorting and tests.
- Build 3: architecture diagrams, booking state machine, HTTP router and server skeleton, `/health`, static file serving and tests.
- Build 4: memory-backed REST API for event creation, ticket tiers, publishing, unpublishing, event search, booking, mock payment and cancellation.
- Build 4: event and booking services, memory repository, and mock payment gateway.
- Build 4: route modules, query parameter validation, identity header handling, JSON request handling and consistent error mapping.
- Build 4: `docs/api-examples.md` with PowerShell examples for the API routes.
- Build 4: API, service, repository, payment gateway and error-mapping tests.
- Build 4 committed on `main` as `23dcb09` — `Complete Build 4 REST API and API tests`. No pull request is pending because the work was committed directly to `main`.
- Build 5: `src/db/schema.sql` and `src/db/connection.js` — users, events, ticket tiers and bookings tables with PRIMARY KEY, FOREIGN KEY, UNIQUE and CHECK constraints; foreign keys are enabled on every connection and WAL is enabled for file databases.
- Build 5: `src/repositories/sqlite.js` with the same methods as the memory repository, dynamic SQL values passed as bound parameters using `?` placeholders, without interpolating values into SQL strings.
- Build 5: server wiring — `src/server.js` opens the SQLite repository, `src/config.js` reads `DATABASE_PATH`, and `.gitignore` excludes `/data/`.
- Build 5: conditional atomic seat reservation to prevent overselling — `createBooking` reserves seats with one `UPDATE ticket_tiers SET sold = sold + ? WHERE id = ? AND event_id = ? AND sold + ? <= capacity` and treats `changes === 0` as `SOLD_OUT`, so no JavaScript check decides availability.
- Build 5: `test/oversell.test.js` — the regression test proves 50 simultaneous attempts for the final seat produce exactly 1 successful booking, 49 `SOLD_OUT`, `sold = 1` and 1 booking row; removing the fix makes it fail.
- Build 5: SQLite persistence — the server keeps its data across a restart.
- Build 5: `scripts/seed.js` with a `seed` script in `package.json`, and `scripts/oversell-demo.js` with an `oversell` script.
- Build 5 verified: `node --test test/oversell.test.js` passes; full `npm test` 270 passed and 0 failed across 51 suites; `API_REPOSITORY=sqlite node --test test/api.test.js` 44 passed and 0 failed; `npm run oversell` gives 1 successful booking, 49 `SOLD_OUT` and 0 unexpected errors.
- Last reported `npm test`: 270 tests passed across 51 suites, 0 failures.
- `package.json` has test, demo, benchmark, seed, oversell and start scripts.

## In progress
- None. Build 5 is finished and its changes are uncommitted, waiting for the commit and the pull request.
- `tmp/` contains untracked diagnostic files and must remain excluded.

## Next
- Build 6: branch `build-6`, then review `docs/build-6.md` — the website on mock data, in plain HTML, CSS and ES modules in the browser (`public/index.html`, `public/event.html`), with no framework and no build step.

## Open questions
- None.

## Last tool used
FreeBuff
