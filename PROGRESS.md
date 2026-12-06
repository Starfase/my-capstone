# PROGRESS

## Current build
Build 6 is complete on branch `build-6`. Its changes have not yet been committed or merged.

## Current task
Final review of the Build 6 changes and preparation of the GitHub Pull Request.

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
- Build 5 was completed and merged through PR #4. Build 5 commit: `a0cc498`. Main was last confirmed at `ad0bc96`, the Build 5 merge.
- Build 5 verified: `node --test test/oversell.test.js` passes; full `npm test` 270 passed and 0 failed across 51 suites; `API_REPOSITORY=sqlite node --test test/api.test.js` 44 passed and 0 failed; `npm run oversell` gives 1 successful booking, 49 `SOLD_OUT` and 0 unexpected errors.
- Build 6: plain HTML, CSS and browser ES modules without a framework or build step.
- Build 6: homepage search, filtering, sorting and featured event.
- Build 6: event detail pages, ticket tiers, booking and mock checkout.
- Build 6: safe DOM helper.
- Build 6: session-storage persistence, inventory restoration and pending checkout restoration.
- Build 6: informational countdown without automatic booking expiry.
- Build 6: declined-payment retry and successful payment.
- Build 6: responsive Editorial Marketplace redesign.
- Build 6: eight original event artworks, PNG backups and WebP production assets.
- Build 6: WebP MIME support in the static server and an HTTP regression test.
- Build 6: WebP artwork reduced from 13,059,712 bytes to 1,284,610 bytes (90.16% reduction).
- Build 6 verified: `npm test` 271 tests passed, 51 suites, zero failures; `git diff --check` passed; browser testing completed at desktop 1280px and mobile 375px; all seven published event artworks loaded; booking persistence, navigation, refresh, pending checkout restoration, declined payment and successful retry verified; search, featured event updates, empty results and reset verified.
- `package.json` has test, demo, benchmark, seed, oversell and start scripts.

## In progress
- Build 6 final review and GitHub Pull Request preparation. No changes staged or committed yet.
- `tmp/` contains untracked diagnostic files and must remain excluded.

## Next
- After Build 6 is merged into `main`, start Build 7 by reviewing its authoritative specification (`docs/build-7.md`).

## Open questions
- None.

## Last tool used
FreeBuff
