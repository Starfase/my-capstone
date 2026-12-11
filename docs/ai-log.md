# AI log

Every time you give an AI tool a significant prompt, add an entry. Three lines each.
"Nothing was wrong" is allowed, but it is rarely true. Your instructor will read this.

## Build 1

### Prompt 1: Build 1 prompt (errors.js)
- **What I asked:** Plan and write src/domain/errors.js with a DomainError class that has a code.
- **What came back:** A DomainError class and a frozen ErrorCode object.
- **What was wrong (or "nothing"):** The plan had no code for cancelling twice, so I asked for INVALID_STATE. The AI also said Object.freeze catches typos, which is wrong. Freeze only stops changes to the object.

### Prompt 2: ids.js
- **What I asked:** Plan and write src/domain/ids.js with newId() and newReference().
- **What came back:** newId() using randomUUID and newReference() using randomInt on an 8-character alphabet.
- **What was wrong (or "nothing"):** The first plan's alphabet had 31 characters instead of 32, because Q was missing. It also used a pointless byte-rejection step, and I asked for randomInt instead. A later plan wrongly said Q was removed. The AI also edited a comment after I had told it to stop.

### Prompt 3: waitlistQueue.js and inventory.js
- **What I asked:** Write the FIFO queue (linked list) and the inventory
  rules, one file at a time.
- **What came back:** A Queue with private head, tail and size, and an
  inventory with event, tier, booking, cancel, lookup and waitlist functions.
- **What was wrong (or "nothing"):** The AI added things I did not ask for:
  extra error codes, a helper function inside ErrorCode, and a duplicate-person
  check on the waitlist. That check read queue.head, which is private, and
  crashed with a TypeError. The booking had no price field. Its first
  explanation of the failing check used the wrong scenario, and it claimed
  to have reverted a change that was still in the file. I removed the
  duplicate check, moved the helper out of ErrorCode, and added amountCents.

  ### Prompt 4: nextOnWaitlist and demo.js
- **What I asked:** A function to read who is next on a waitlist, and a demo
  script that tells the whole Build 1 story.
- **What came back:** nextOnWaitlist using the queue's peek, and a demo that
  prints OK/FAIL lines with seats left calculated from the tier.
- **What was wrong (or "nothing"):** The first plan called peek() on an empty
  queue, which throws NOT_FOUND, so it would have crashed instead of
  returning null. The plan also printed "seats left: 3" after Ada cancels;
  the right number is 2 because Bayo's ticket is still booked. I corrected
  both before saying go.

  ### Prompt 5: benchmark-lookup.js
- **What I asked:** A benchmark comparing Map.get with Array.find over many
  bookings, with timings and a Big O explanation.
- **What came back:** A script that builds 100000 bookings with unique
  references, times both lookups, and prints the results.
- **What was wrong (or "nothing"):** The first plan checked results inside the
  timed loop, which would have slowed both methods and hidden the difference.
  It chose lookups at random, which needed duplicate handling and gave
  different runs different results. It called a repeated reference "extremely
  unlikely" when it can happen about once in 200 runs at 100000 bookings. The
  report gave two different outputs as if they were one run. I fixed these by
  verifying after the timer stops, spacing the lookups evenly, and keeping the
  uniqueness check.

## Build 2

### Prompt 1: Inventory review and event publishing
- **What I asked:** Review the existing inventory behavior and verify event creation, ticket tiers, publishing, and public event summaries against the Build 2 requirements.
- **What came back:** An implementation review and manual verification steps for the existing inventory functions.
- **What was wrong (or "nothing"):** Date validation accepted an impossible date such as `2026-02-30` because JavaScript normalized it. I requested explicit calendar validation for ISO date strings.

### Prompt 2: Event search and handwritten merge sort
- **What I asked:** Implement event filtering, searching, and sorting using a handwritten merge sort, without changing the original list.
- **What came back:** `src/domain/eventSearch.js` and `src/domain/sorting.js`, with filtering, sorting, validation, and immutability checks.
- **What was wrong (or "nothing"):** The initial review and test corrections caught issues in the test setup and assertions. I corrected those before accepting the test results.

### Prompt 3: Inventory acceptance tests
- **What I asked:** Add automated tests for event creation (S02), ticket tiers (S03), and ticket booking (S06), including error codes and checks that failed operations change nothing.
- **What came back:** `test/inventory.test.js` with tests for successful operations, validation failures, missing records, and sold-out bookings.
- **What was wrong (or "nothing"):** The impossible-date test exposed the date-validation bug. I required the validator to check real calendar dates without changing unrelated date parsing behavior.

### Prompt 4: S04 publish and unpublish
- **What I asked:** Plan and implement publishing and unpublishing an event, including public-list behavior and missing-event errors.
- **What came back:** An exported `unpublishEvent()` function and S04 tests in `test/inventory.test.js`.
- **What was wrong (or "nothing"):** The three S04 acceptance criteria were drafted with AI and accepted by the user because class-written criteria were not available. The initial inventory code had no `unpublishEvent()` function. I reviewed the plan before approving the implementation.

### Prompt 5: Date validator cleanup against years 0–99
- **What I asked:** Correct `isValidDate()` in `src/domain/inventory.js` so calendar-only `YYYY-MM-DD` validation does not rely on a `Date` constructor path that remaps years 0–99.
- **What came back:** A revised validator that uses a month-length table and explicit Gregorian leap-year logic for exact ISO date strings, while preserving the existing non-ISO parseability fallback.
- **What was wrong (or "nothing"):** The first corrected version still used `new Date(year, month, 0)`, so it had not actually avoided the year 0–99 special case. I pointed out the mismatch between the explanation and the code and required the stricter explicit calendar check.

### Prompt 6: Full test verification
- **What I asked:** Run the inventory tests and the complete automated test suite after the approved changes.
- **What came back:** The inventory tests passed, followed by a complete test run with 76 tests passing and zero failures.
- **What was wrong (or "nothing"):** No failures remained in the final test run. The passing tests do not by themselves confirm that every Build 2 requirement is complete.

## Build 3

### Prompt 1: Build 3 architecture, state machine and server skeleton
- **What I asked:** Build 3 from docs/build-3.md: an architecture document with three Mermaid diagrams, the booking state machine as data with `canTransition` and `assertTransition`, a router and a `node:http` app serving `/health` and `public/`, `src/server.js` with `src/config.js`, and tests for every booking move, the router and one real `/health` request.
- **What came back:** `docs/architecture.md`, `src/domain/bookingStateMachine.js`, `src/http/router.js`, `src/http/app.js`, `src/server.js`, `src/config.js`, and the matching test files. The server started, `/health` answered `{"status":"ok"}`, and the suite ran 101 tests with no failures.
- **What was wrong (or "nothing"):** Static-file serving was broken on Windows. The containment check compared paths as strings against `publicRoot + "/"`, so a real path like `C:\...\public\index.html` could never match; `GET /index.html` returned 404 while `GET /` only worked because of a separate "equals the root" clause. My suite had no static-file test at all, so 101 green tests hid a failed Build 3 requirement. The AI also left two statements on one line when it inserted the `/health` route — cosmetic, still on my cleanup list.

### Prompt 2: Windows containment fix and static-file regression tests
- **What I asked:** Replace the separator-sensitive string check with a `path.relative()` check in `resolveSafePublicPath` only, then add regression tests for `GET /`, `GET /index.html`, a missing file and a path-traversal attempt.
- **What came back:** A one-function change using `path.relative`, `path.sep` and `path.isAbsolute`, plus four tests in `test/http.test.js` that read the expected HTML and the leak marker from the real files. I verified `/index.html` and `/` return 200 `text/html`, a missing file returns the JSON 404, and traversal probes return 404 without exposing `package.json`: 12/12 in the file, 105/105 across the suite.
- **What was wrong (or "nothing"):** Nothing in the fix. But the traversal test I accepted did not do what its own comment claimed, which I only found on review in Prompt 3.

### Prompt 3: Review of the traversal test, and the premature normalization
- **What I asked:** A focused review of whether the six traversal requests really reach the containment check, and whether the test would fail if that check were broken.
- **What came back:** They do not. `pathNormalize` ran on the request path before it was joined to `public/`, and normalizing `/../package.json` alone clamps `..` at `/`, so all six requests resolved inside `public/` and 404'd because the file was missing — the guard was never consulted, and the test would pass with the guard deleted. The old Windows check had also failed closed, so no traversal assertion could ever have caught the original bug.
- **What was wrong (or "nothing"):** My test gave false confidence, and the review code had a redundant normalization step. I had the early normalization removed so `path.join` normalizes the combined path, and strengthened the test with existence checks for the outside targets and comments separating literal, encoded and backslash cases. Verified: `/../package.json` and `/../src/server.js` return 404 while those files do exist outside `public/`; `/` and `/index.html` still serve; `GET /..` now returns 404 instead of the index page; 12/12 and 105/105 still pass.
## Build 6

### Prompt 1: Frontend implementation on mock data
- **What I asked:** Build the Build 6 website in plain HTML, CSS and browser ES modules: homepage browse/filter/sort, event detail page, ticket tiers, quantity picker, booking, mock checkout with countdown, safe `el()` DOM helper, `mockData.js` and `api.js` with the same promise shapes as the real API, and `home.js`/`event.js` pages.
- **What came back:** The requested files and screens, with prices formatted in one function, sold-out tiers disabled, a declined mock card showing an error and retry, and labels on form controls.
- **What was wrong (or "nothing"):** The browser later exposed persistence and navigation issues the automated checks had not caught (see Prompt 2). Not every AI response was correct; the browser testing found problems that needed correction.

### Prompt 2: Browser testing and persistence fixes
- **What I asked:** Test the booking and payment flow in the browser and fix issues found: page navigation lost mock inventory because state was not persistent; the second booking's payment button misbehaved; pending checkout was not restored after navigation.
- **What came back:** Fixes using `sessionStorage` for inventory and pending checkout restoration, plus correction of the payment button behaviour on a second booking.
- **What was wrong (or "nothing"):** The browser exposed issues that the automated tests alone had not caught. The browser preview initially failed to attach in one environment, so later testing was completed using the actual Chrome preview.

### Prompt 3: Search, date-filter and validation checks
- **What I asked:** Verify search, filtering, sorting, date handling and validation on the homepage and event pages, and update any stale assertions.
- **What came back:** Verification of search, featured-event updates, empty results and reset, plus an updated homepage heading assertion.
- **What was wrong (or "nothing"):** The homepage heading test became stale after the HTML redesign and had to be updated to match the new heading.

### Prompt 4: Premium Editorial Marketplace redesign
- **What I asked:** Redesign the site with a responsive Editorial Marketplace layout: hero/featured event, event cards, event artwork and checkout presentation.
- **What came back:** Responsive CSS and structural/rendering changes across the homepage and event pages while keeping booking and payment logic untouched.
- **What was wrong (or "nothing"):** The redesign was structural/CSS/rendering only; no booking or payment behaviour was changed. No full accessibility or Lighthouse audit was performed.

### Prompt 5: WebP optimisation and migration
- **What I asked:** Create eight original event artworks as PNG backups and WebP production assets, add WebP MIME support to the static server, migrate artwork paths to WebP, and add an HTTP regression test.
- **What came back:** Eight 1600x900 PNG originals and eight WebP Q85 assets; total artwork reduced from 13,059,712 bytes to 1,284,610 bytes (90.16%); `.webp` served as `image/webp`; HTTP regression test added.
- **What was wrong (or "nothing"):** WebP initially failed through the application server because `.webp` MIME support was missing; this was corrected and tested. Automated and browser checks then passed.

## Build 7

### Prompt 1: Registration, login and role-based authorization
- **What I asked:** Build 7 authentication: register and log in users with hashed passwords, give each user an attendee, organizer or staff role, and check every role on the server instead of hiding buttons in the page.
- **What came back:** `src/lib/password.js`, `src/lib/token.js`, `src/services/authService.js` and `src/http/routes/auth.js`, plus `public/login.html`, `public/js/session.js` and `public/js/pages/login.js`. Tokens are signed with a secret from the environment, and a missing secret fails at startup.
- **What was wrong (or "nothing"):** A line of leaked tool text was left at the end of the committed `public/css/styles.css`; I removed it. `readUserId()` in `src/http/routes/requestHelpers.js` still reads the old temporary `x-user-id` header, and no route uses it now, so it needs deleting.

### Prompt 2: Organizer event creation, publishing and management
- **What I asked:** An organizer page where an organizer creates an event, adds ticket tiers, publishes it, unpublishes it, and sees only their own events.
- **What came back:** `public/organizer.html`, `public/js/pages/organizer.js` and the organizer routes in `src/http/routes/events.js`, with the ownership check in `src/services/eventService.js`.
- **What was wrong (or "nothing"):** The header comment in `public/js/pages/organizer.js` says the page never reads `sessionStorage`, but it does, so the comment is stale. A draft event must not appear in the public list, and that rule is now covered by a test.

### Prompt 3: Attendee booking, payment, tickets and ownership
- **What I asked:** An attendee books seats, pays, and sees a ticket list, and one attendee must not be able to read another attendee's booking.
- **What came back:** `src/services/bookingService.js` booking and payment paths, `public/tickets.html`, `public/js/pages/tickets.js`, and ownership checks that return 403 for another attendee's booking or another organizer's event.
- **What was wrong (or "nothing"):** A failed payment must not leave a half-made booking, so the paid and pending paths are tested for "nothing changed". The mock gateway only had `charge()`; a refund path is still missing and belongs to Build 8, not here.

### Prompt 4: Event-image upload, validation, storage and serving
- **What I asked:** Organizers upload a cover image, and the server accepts only JPEG, PNG or WebP, stores it outside `public/`, and serves it back safely.
- **What came back:** `POST /api/events/:id/image` in `src/http/routes/events.js`, `src/config.js` with `EVENT_UPLOADS_DIR`, the `image_path` and `image_alt` columns in `src/db/schema.sql` and `src/db/connection.js`, and `GET /uploads/events/<name>` in `src/http/app.js` with an extension allowlist, `lstat`, `nosniff` and exact content types.
- **What was wrong (or "nothing"):** The feature shipped before any test covered it, so I added 18 upload tests, 12 serving tests and 7 migration tests afterwards. `fetch` normalises `../` in a URL, so the traversal tests use a raw `node:http` client instead. The two symbolic-link tests skip on this Windows account because creating a link returns `EPERM`. `docs/build-7.md` does not describe the image endpoint, so the code is ahead of the document.

### Prompt 5: Image preview, display and retry after a reload
- **What I asked:** Show the chosen image before upload, show the saved image on the public list, the event details page and the organizer dashboard, and keep a retry that survives a page reload without creating the event twice.
- **What came back:** A preview, a pending-upload record in `sessionStorage`, and image markup on the public and organizer pages. Responsive layouts were checked at 360px, 768px and 1280px, with no horizontal overflow observed.
- **What was wrong (or "nothing"):** The retry first risked a second event when the upload failed after the event was created, so the pending record stores the event id and the retry only uploads the image. A stale comment in `public/js/api.js` still describes the old no-image-upload behavior and remains a separate documentation cleanup item.

### Prompt 6: Final verification
- **What I asked:** Run the full suite and check the Build 7 flows in the browser before the commit and pull request.
- **What came back:** `npm test` ran 441 tests: 439 passed, 0 failed and 2 skipped. The skips are the Windows symbolic-link tests where link creation was not available. `API_REPOSITORY=sqlite node --test test/api.test.js` passed 102 of 102. Browser testing confirmed image upload, persistence, public display and retry without a duplicate event.
- **What was wrong (or "nothing"):** The two skipped tests mean the symlink rule is unverified on this machine. The passing suite does not show that Build 8 or Build 9 requirements are met; that work has not started.
