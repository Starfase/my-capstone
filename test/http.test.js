// test/http.test.js
// Build 3 Step 4 — HTTP tests for the router and app.
// Build 7 — uploaded event images are served from a temporary folder.

import assert from "node:assert";
import { after, before, test } from "node:test";
import { createServer, request as httpRequest } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";

// ---------------------------------------------------------------------------
// Temporary uploads folder
// ---------------------------------------------------------------------------
//
// src/config.js places EVENT_UPLOADS_DIR next to DATABASE_PATH, so pointing
// DATABASE_PATH at a throwaway folder keeps every test image out of the
// project's real data/uploads/events folder. This must happen BEFORE the
// project modules are imported, because config.js reads the environment when it
// is loaded. The three imports below are therefore dynamic, loaded after this
// block. Nothing ever opens this DATABASE_PATH: these tests use no database.
const TEMP_ROOT = mkdtempSync(path.join(tmpdir(), "capstone-http-images-"));
process.env.DATABASE_PATH = path.join(TEMP_ROOT, "test-events.db");
const { Router } = await import("../src/http/router.js");
const { createApp } = await import("../src/http/app.js");
const { EVENT_UPLOADS_DIR } = await import("../src/config.js");

// ---------------------------------------------------------------------------
// Router tests
// ---------------------------------------------------------------------------

test("router matches method and path", () => {
  const router = new Router();
  router.add("GET", "/health", () => "ok");

  const match = router.findRoute("GET", "/health");
  assert.ok(match);
  assert.deepStrictEqual(match.params, {});
});

test("router rejects the wrong method", () => {
  const router = new Router();
  router.add("GET", "/health", () => "ok");

  const match = router.findRoute("POST", "/health");
  assert.strictEqual(match, null);
});

test("router captures one :param", () => {
  const router = new Router();
  router.add("GET", "/api/events/:id", (req, params) => params);

  const match = router.findRoute("GET", "/api/events/42");
  assert.ok(match);
  assert.strictEqual(match.params.id, "42");
});

test("router captures multiple parameters", () => {
  const router = new Router();
  router.add(
    "GET",
    "/api/bookings/:bookingId/items/:itemId",
    (req, params) => params,
  );

  const match = router.findRoute("GET", "/api/bookings/b-1/items/i-2");
  assert.ok(match);
  assert.strictEqual(match.params.bookingId, "b-1");
  assert.strictEqual(match.params.itemId, "i-2");
});

// ---------------------------------------------------------------------------
// HTTP integration tests
// ---------------------------------------------------------------------------

async function startServer(handler) {
  const server = createServer(handler);

  await new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, () => resolve(server));
  });

  return server;
}

function baseUrl(server) {
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

test("real HTTP GET /health returns status 200 and { status: 'ok' }", async () => {
  const router = new Router();
  const app = createApp(router);

  const server = await startServer(app);
  try {
    const response = await fetch(baseUrl(server) + "/health");
    const responseText = await response.text();
    const body = responseText ? JSON.parse(responseText) : null;

    assert.strictEqual(response.status, 200);
    assert.ok(
      response.headers.get("content-type").includes("application/json"),
      "expected a JSON content-type",
    );
    assert.deepStrictEqual(body, { status: "ok" });
  } finally {
    server.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
});

test("unknown /api paths return JSON 404", async () => {
  const router = new Router();
  const app = createApp(router);

  const server = await startServer(app);
  try {
    const response = await fetch(baseUrl(server) + "/api/unknown");

    assert.strictEqual(response.status, 404);
    assert.ok(
      response.headers.get("content-type").includes("application/json"),
      "expected a JSON content-type",
    );
    const body = await response.json();
    assert.ok(typeof body.error.code === "string");
    assert.ok(typeof body.error.message === "string");
  } finally {
    server.close();
  }
});

test("malformed JSON on /api/bookings returns JSON 400", async () => {
  const router = new Router();
  const app = createApp(router);

  const server = await startServer(app);
  try {
    const response = await fetch(baseUrl(server) + "/api/bookings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not-json",
    });

    assert.strictEqual(response.status, 400);
    assert.ok(
      response.headers.get("content-type").includes("application/json"),
      "expected a JSON content-type",
    );
    const body = await response.json();
    assert.ok(typeof body.error.code === "string");
    assert.ok(typeof body.error.message === "string");
  } finally {
    server.close();
  }
});

test("error responses contain string code and message fields", async () => {
  const router = new Router();
  const app = createApp(router);

  const server = await startServer(app);
  try {
    const response = await fetch(baseUrl(server) + "/api/missing");

    assert.strictEqual(response.status, 404);
    const body = await response.json();
    assert.strictEqual(typeof body.error, "object");
    assert.ok(body.error !== null);
    assert.strictEqual(typeof body.error.code, "string");
    assert.strictEqual(typeof body.error.message, "string");
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------------------
// Static file serving tests
//
// GET / and GET /<file> pin static serving: they prove a real file is served
// with the right content type and body, which is what a separator-sensitive
// containment check used to break on Windows.
//
// The traversal test below pins the containment check itself. It requests
// literal ".." paths whose targets exist outside public/, so a 200 or a body
// containing those files means the check failed. Encoded and backslash cases
// are covered too, but they are refused for different reasons - see the
// comments in the test.
// ---------------------------------------------------------------------------

// Read the expectations from the real files so the tests cannot drift from
// what is actually on disk. import.meta.url keeps the paths independent of the
// directory the test runner is started from, and works on Windows.
const PUBLIC_INDEX_PATH = fileURLToPath(
  new URL("../public/index.html", import.meta.url),
);
const PROJECT_PACKAGE_PATH = fileURLToPath(
  new URL("../package.json", import.meta.url),
);
const PROJECT_SERVER_PATH = fileURLToPath(
  new URL("../src/server.js", import.meta.url),
);

const EXPECTED_INDEX_HTML = readFileSync(PUBLIC_INDEX_PATH, "utf8");

// The project name lives in package.json, which is outside public/. If any
// traversal response contains it, a file from outside public/ was served.
const OUTSIDE_PUBLIC_MARKER = JSON.parse(
  readFileSync(PROJECT_PACKAGE_PATH, "utf8"),
).name;

/**
 * Close a server and any keep-alive sockets it still holds, so the test run
 * does not hang waiting for idle connections.
 *
 * @param {import("node:http").Server} server
 * @returns {Promise<void>}
 */
async function stopServer(server) {
  if (typeof server.closeAllConnections === "function") {
    server.closeAllConnections();
  }
  await new Promise((resolve) => server.close(resolve));
}

/**
 * Send a GET request with the path exactly as written, bypassing the URL
 * normalisation that fetch() performs. Path traversal tests need the raw
 * "../" segments to reach the server, which fetch() would remove first.
 *
 * @param {import("node:http").Server} server
 * @param {string} rawPath
 * @returns {Promise<{ status: number, headers: object, body: string }>}
 */
function rawGet(server, rawPath) {
  const { port } = server.address();

  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        path: rawPath,
        // A fresh agent per request means the socket is closed by the client
        // instead of being kept alive for later requests.
        agent: false,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          resolve({ status: res.statusCode, headers: res.headers, body });
        });
      },
    );

    req.on("error", reject);
    req.end();
  });
}

test("GET / serves public/index.html as HTML", async () => {
  const router = new Router();
  const app = createApp(router);

  const server = await startServer(app);
  try {
    const response = await fetch(baseUrl(server) + "/");
    const body = await response.text();

    assert.strictEqual(response.status, 200);
    assert.ok(
      response.headers.get("content-type").includes("text/html"),
      "expected an HTML content-type",
    );
    assert.strictEqual(body, EXPECTED_INDEX_HTML);
    assert.ok(
      body.includes("<h1 id=\"hero-heading\">Browse events</h1>"),
      "expected the index page heading in the body",
    );
  } finally {
    await stopServer(server);
  }
});

test("GET /index.html serves the same HTML as GET /", async () => {
  const router = new Router();
  const app = createApp(router);

  const server = await startServer(app);
  try {
    const response = await fetch(baseUrl(server) + "/index.html");
    const body = await response.text();

    assert.strictEqual(response.status, 200);
    assert.ok(
      response.headers.get("content-type").includes("text/html"),
      "expected an HTML content-type",
    );
    assert.strictEqual(body, EXPECTED_INDEX_HTML);
  } finally {
    await stopServer(server);
  }
});

test("a missing static file returns a JSON 404", async () => {
  const router = new Router();
  const app = createApp(router);

  const server = await startServer(app);
  try {
    const response = await fetch(baseUrl(server) + "/does-not-exist.html");

    assert.strictEqual(response.status, 404);
    assert.ok(
      response.headers.get("content-type").includes("application/json"),
      "expected a JSON content-type",
    );
    const body = await response.json();
    assert.strictEqual(body.error.code, "NOT_FOUND");
    assert.strictEqual(typeof body.error.message, "string");
  } finally {
    await stopServer(server);
  }
});

test("path traversal cannot serve a file outside public/", async () => {
  const router = new Router();
  const app = createApp(router);

  const server = await startServer(app);

  // Preconditions: the targets below are real files outside public/. Without
  // this, a 404 would prove nothing, because a missing file 404s anyway.
  assert.ok(
    existsSync(PROJECT_PACKAGE_PATH),
    "package.json must exist outside public/",
  );
  assert.ok(
    existsSync(PROJECT_SERVER_PATH),
    "src/server.js must exist outside public/",
  );

  const attempts = [
    // Literal traversal: ".." climbs out of public/, so these reach the
    // containment check on both Windows and POSIX and must be refused there.
    "/../package.json",
    "/../../package.json",
    "/../src/server.js",
    // Encoded traversal: the app never decodes these, so they stay literal
    // file names inside public/ and are refused as missing files, not by the
    // containment check. They pin that no decoding is introduced silently.
    "/..%2fpackage.json",
    "/%2e%2e/package.json",
    // Backslash traversal: a separator on Windows, where the check refuses it;
    // an ordinary filename character on POSIX, where it is simply missing.
    "/..\\package.json",
  ];

  try {
    for (const attempt of attempts) {
      const response = await rawGet(server, attempt);

      assert.strictEqual(response.status, 404, `expected 404 for ${attempt}`);
      assert.ok(
        !response.body.includes(OUTSIDE_PUBLIC_MARKER),
        `traversal leaked package.json contents for ${attempt}`,
      );
      assert.ok(
        !response.body.includes("createApp"),
        `traversal leaked src/server.js contents for ${attempt}`,
      );
    }
  } finally {
    await stopServer(server);
  }
});

// ---------------------------------------------------------------------------
// Uploaded image serving tests — GET /uploads/events/<name>
// ---------------------------------------------------------------------------
//
// The route reads from EVENT_UPLOADS_DIR, which points into a temporary folder
// for this file (see the top of the file). No fixture is written into the
// project's data/uploads/events folder.
//
// Every request below travels through createApp(), so it is the real handler
// that decides the status, the headers and the bytes.
// ---------------------------------------------------------------------------

// One run-unique id, made of hex digits only, so every fixture name also passes
// the route's own filename pattern.
const FIXTURE_ID = randomBytes(6).toString("hex");

const JPEG_NAME = `serving-jpeg-${FIXTURE_ID}.jpg`;
const PNG_NAME = `serving-png-${FIXTURE_ID}.png`;
const WEBP_NAME = `serving-webp-${FIXTURE_ID}.webp`;
const SVG_NAME = `serving-svg-${FIXTURE_ID}.svg`;
const TXT_NAME = `serving-txt-${FIXTURE_ID}.txt`;
const DIR_NAME = `serving-dir-${FIXTURE_ID}.png`;
const OUTSIDE_NAME = `serving-outside-${FIXTURE_ID}.jpg`;

// The bytes carry a readable marker on purpose: a response that matches them
// proves the right file was sent, and a leak is easy to spot by text.
const JPEG_BYTES = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.from("JPEG-FIXTURE", "latin1"),
  Buffer.alloc(24, 0x11),
]);
const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("PNG-FIXTURE", "latin1"),
  Buffer.alloc(24, 0x22),
]);
const WEBP_BYTES = Buffer.concat([
  Buffer.from("RIFF", "latin1"),
  Buffer.alloc(4, 0),
  Buffer.from("WEBP", "latin1"),
  Buffer.from("WEBP-FIXTURE", "latin1"),
  Buffer.alloc(24, 0x33),
]);

// A real file OUTSIDE the uploads folder. Its name would pass the route's
// allowlist if it were inside, so a 404 proves the folder is the boundary and
// not the name.
const OUTSIDE_BYTES = Buffer.from("OUTSIDE-UPLOADS-SECRET", "latin1");
const OUTSIDE_UPLOADS_PATH = path.join(TEMP_ROOT, OUTSIDE_NAME);

const UPLOADS_JPEG_PATH = path.join(EVENT_UPLOADS_DIR, JPEG_NAME);

before(() => {
  mkdirSync(EVENT_UPLOADS_DIR, { recursive: true });

  writeFileSync(UPLOADS_JPEG_PATH, JPEG_BYTES);
  writeFileSync(path.join(EVENT_UPLOADS_DIR, PNG_NAME), PNG_BYTES);
  writeFileSync(path.join(EVENT_UPLOADS_DIR, WEBP_NAME), WEBP_BYTES);

  // Files that exist but have an extension the route refuses.
  writeFileSync(
    path.join(EVENT_UPLOADS_DIR, SVG_NAME),
    Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>", "utf8"),
  );
  writeFileSync(
    path.join(EVENT_UPLOADS_DIR, TXT_NAME),
    Buffer.from("plain text fixture", "utf8"),
  );

  // A folder whose name looks exactly like an image file.
  mkdirSync(path.join(EVENT_UPLOADS_DIR, DIR_NAME), { recursive: true });

  // The file that must stay unreachable through /uploads/events/.
  writeFileSync(OUTSIDE_UPLOADS_PATH, OUTSIDE_BYTES);
});

// The whole temporary folder goes when this file's tests are done. Only that
// folder is removed; nothing in data/ is touched.
after(() => {
  rmSync(TEMP_ROOT, { recursive: true, force: true });
});

/**
 * Start the real app on a free port.
 *
 * @returns {Promise<import("node:http").Server>}
 */
async function startApp() {
  return startServer(createApp(new Router()));
}

/**
 * Send a GET with the path exactly as written and collect the raw bytes.
 *
 * fetch() would normalise "../" and reject some malformed paths, so the raw
 * node:http client is used instead. The body is kept as a Buffer, because an
 * image is not text.
 *
 * @param {import("node:http").Server} server
 * @param {string} rawPath
 * @returns {Promise<{ status: number, headers: object, body: Buffer }>}
 */
function rawGetBytes(server, rawPath) {
  const { port } = server.address();

  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, method: "GET", path: rawPath, agent: false },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );

    req.on("error", reject);
    req.end();
  });
}

/**
 * Assert the standard JSON 404 shape for one rejected path.
 *
 * @param {{ status: number, headers: object, body: Buffer }} response
 * @param {string} label
 */
function assertJson404(response, label) {
  assert.strictEqual(response.status, 404, `expected 404 for ${label}`);
  assert.ok(
    String(response.headers["content-type"]).includes("application/json"),
    `expected a JSON content-type for ${label}`,
  );

  const body = JSON.parse(response.body.toString("utf8"));
  assert.strictEqual(body.error.code, "NOT_FOUND", `expected NOT_FOUND for ${label}`);
  assert.strictEqual(typeof body.error.message, "string");
}

/**
 * Try to create a symbolic link.
 *
 * Windows refuses this unless the account may create links. That is an
 * operating-system restriction, not a failure of the route, so the caller skips
 * its test only for the codes listed here. Any other error is rethrown.
 *
 * @param {string} targetPath
 * @param {string} linkPath
 * @returns {string | null} the unsupported-platform error code, or null on success
 */
function tryCreateSymlink(targetPath, linkPath) {
  try {
    symlinkSync(targetPath, linkPath, "file");
    return null;
  } catch (error) {
    const unsupported = ["EPERM", "EACCES", "UNKNOWN", "ENOSYS", "EINVAL"];
    if (unsupported.includes(error.code)) {
      return error.code;
    }
    throw error;
  }
}

test("GET /uploads/events/<jpg> serves the file as image/jpeg with nosniff", async () => {
  const server = await startApp();
  try {
    const response = await rawGetBytes(server, `/uploads/events/${JPEG_NAME}`);

    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.headers["content-type"], "image/jpeg");
    assert.strictEqual(response.headers["x-content-type-options"], "nosniff");
    assert.deepStrictEqual(response.body, JPEG_BYTES);
  } finally {
    await stopServer(server);
  }
});

test("GET /uploads/events/<png> serves the file as image/png with nosniff", async () => {
  const server = await startApp();
  try {
    const response = await rawGetBytes(server, `/uploads/events/${PNG_NAME}`);

    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.headers["content-type"], "image/png");
    assert.strictEqual(response.headers["x-content-type-options"], "nosniff");
    assert.deepStrictEqual(response.body, PNG_BYTES);
  } finally {
    await stopServer(server);
  }
});

test("GET /uploads/events/<webp> serves the file as image/webp with nosniff", async () => {
  const server = await startApp();
  try {
    const response = await rawGetBytes(server, `/uploads/events/${WEBP_NAME}`);

    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.headers["content-type"], "image/webp");
    assert.strictEqual(response.headers["x-content-type-options"], "nosniff");
    assert.deepStrictEqual(response.body, WEBP_BYTES);
  } finally {
    await stopServer(server);
  }
});

test("a missing uploaded image returns a JSON 404", async () => {
  const server = await startApp();
  try {
    const response = await rawGetBytes(
      server,
      `/uploads/events/missing-${FIXTURE_ID}.png`,
    );

    assertJson404(response, "a missing image");
  } finally {
    await stopServer(server);
  }
});

test("an existing file with a refused extension (.svg, .txt) returns 404", async () => {
  const server = await startApp();

  // Preconditions: both files really exist, so the 404 comes from the
  // extension allowlist and not from a missing file.
  assert.ok(existsSync(path.join(EVENT_UPLOADS_DIR, SVG_NAME)));
  assert.ok(existsSync(path.join(EVENT_UPLOADS_DIR, TXT_NAME)));

  try {
    for (const name of [SVG_NAME, TXT_NAME]) {
      const response = await rawGetBytes(server, `/uploads/events/${name}`);

      assertJson404(response, name);
      const text = response.body.toString("utf8");
      assert.ok(!text.includes("<svg"), `the SVG file was served for ${name}`);
      assert.ok(!text.includes("plain text fixture"), `the TXT file was served for ${name}`);
    }
  } finally {
    await stopServer(server);
  }
});

test("an empty file name and a folder path return 404", async () => {
  const server = await startApp();

  // Precondition: the folder named like an image really exists.
  assert.ok(existsSync(path.join(EVENT_UPLOADS_DIR, DIR_NAME)));

  const attempts = [
    "/uploads/events/", // empty file name
    "/uploads/events", // the prefix without its trailing slash
    "/uploads/", // the uploads folder itself
    `/uploads/events/${DIR_NAME}`, // a folder that looks like a .png file
  ];

  try {
    for (const attempt of attempts) {
      const response = await rawGetBytes(server, attempt);
      assertJson404(response, attempt);
    }
  } finally {
    await stopServer(server);
  }
});

test("literal traversal cannot reach a file outside the uploads folder", async () => {
  const server = await startApp();

  // Preconditions: the targets are real files outside the uploads folder.
  assert.ok(existsSync(PROJECT_PACKAGE_PATH));
  assert.ok(existsSync(PROJECT_SERVER_PATH));
  assert.ok(existsSync(OUTSIDE_UPLOADS_PATH));

  const attempts = [
    "/uploads/events/../package.json",
    "/uploads/events/../../package.json",
    "/uploads/events/../src/server.js",
    // The fixture that sits two levels above the uploads folder.
    `/uploads/events/../../${OUTSIDE_NAME}`,
  ];

  try {
    for (const attempt of attempts) {
      const response = await rawGetBytes(server, attempt);
      assertJson404(response, attempt);

      const text = response.body.toString("utf8");
      assert.ok(
        !text.includes(OUTSIDE_PUBLIC_MARKER),
        `traversal leaked package.json for ${attempt}`,
      );
      assert.ok(
        !text.includes("createApp"),
        `traversal leaked src/server.js for ${attempt}`,
      );
      assert.ok(
        !text.includes("OUTSIDE-UPLOADS-SECRET"),
        `traversal leaked the outside fixture for ${attempt}`,
      );
    }
  } finally {
    await stopServer(server);
  }
});

test("encoded traversal and encoded separators return 404", async () => {
  const server = await startApp();

  const attempts = [
    "/uploads/events/%2e%2e/package.json",
    "/uploads/events/..%2fpackage.json",
    "/uploads/events/%2e%2e%2fpackage.json",
    "/uploads/events/..%5cpackage.json",
    `/uploads/events/..%2f..%2f${OUTSIDE_NAME}`,
  ];

  try {
    for (const attempt of attempts) {
      const response = await rawGetBytes(server, attempt);
      assertJson404(response, attempt);

      const text = response.body.toString("utf8");
      assert.ok(!text.includes(OUTSIDE_PUBLIC_MARKER));
      assert.ok(!text.includes("OUTSIDE-UPLOADS-SECRET"));
    }
  } finally {
    await stopServer(server);
  }
});

test("backslashes and malformed encoded names return 404", async () => {
  const server = await startApp();

  const attempts = [
    "/uploads/events/..\\package.json",
    "/uploads/events/a\\b.png",
    "/uploads/events/%ZZ.jpg",
    "/uploads/events/%E0%A4%A.jpg",
    "/uploads/events/%00.jpg",
    `/uploads/events/${PNG_NAME}%00.png`,
  ];

  try {
    for (const attempt of attempts) {
      const response = await rawGetBytes(server, attempt);
      assertJson404(response, attempt);
      assert.ok(!response.body.toString("utf8").includes("PNG-FIXTURE"));
    }
  } finally {
    await stopServer(server);
  }
});

test("a real file outside the uploads folder cannot be reached by its name", async () => {
  const server = await startApp();

  // Preconditions: the file exists outside the uploads folder, and its name
  // would pass the route's own allowlist if it were inside.
  assert.ok(existsSync(OUTSIDE_UPLOADS_PATH));
  assert.ok(
    /^[A-Za-z0-9_-]+\.(jpg|jpeg|png|webp)$/.test(OUTSIDE_NAME),
    "the outside fixture name must look like an allowed image name",
  );

  try {
    const response = await rawGetBytes(server, `/uploads/events/${OUTSIDE_NAME}`);

    assertJson404(response, OUTSIDE_NAME);
    assert.ok(!response.body.toString("utf8").includes("OUTSIDE-UPLOADS-SECRET"));
  } finally {
    await stopServer(server);
  }
});

test("a symbolic link to a file inside the uploads folder is refused", async (t) => {
  const linkName = `serving-link-inside-${FIXTURE_ID}.jpg`;
  const linkPath = path.join(EVENT_UPLOADS_DIR, linkName);

  const unsupported = tryCreateSymlink(UPLOADS_JPEG_PATH, linkPath);
  if (unsupported !== null) {
    t.skip(`this operating system refused to create a symbolic link (${unsupported})`);
    return;
  }

  const server = await startApp();
  try {
    const response = await rawGetBytes(server, `/uploads/events/${linkName}`);

    // The name is allowed and the target is readable, so only the "a link is
    // never served" rule can produce this 404.
    assertJson404(response, linkName);
    assert.ok(!response.body.toString("utf8").includes("JPEG-FIXTURE"));
  } finally {
    await stopServer(server);
  }
});

test("a symbolic link to a file outside the uploads folder is refused", async (t) => {
  const linkName = `serving-link-outside-${FIXTURE_ID}.jpg`;
  const linkPath = path.join(EVENT_UPLOADS_DIR, linkName);

  const unsupported = tryCreateSymlink(OUTSIDE_UPLOADS_PATH, linkPath);
  if (unsupported !== null) {
    t.skip(`this operating system refused to create a symbolic link (${unsupported})`);
    return;
  }

  const server = await startApp();
  try {
    const response = await rawGetBytes(server, `/uploads/events/${linkName}`);

    assertJson404(response, linkName);
    assert.ok(!response.body.toString("utf8").includes("OUTSIDE-UPLOADS-SECRET"));
  } finally {
    await stopServer(server);
  }
});

test("GET a .webp static file is served with content-type image/webp", async () => {
  const router = new Router();
  const app = createApp(router);

  const server = await startServer(app);
  const fixtureName = `webp-mime-test-${randomBytes(8).toString("hex")}.webp`;
  const fixturePath = fileURLToPath(
    new URL(`../public/${fixtureName}`, import.meta.url),
  );
  const fixtureBytes = Buffer.from(
    "UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAQAcJaQAA3AA/v3AgAA=",
    "base64",
  );

  writeFileSync(fixturePath, fixtureBytes);

  try {
    const response = await fetch(baseUrl(server) + `/${fixtureName}`);
    assert.strictEqual(response.status, 200);
    assert.strictEqual(
      response.headers.get("content-type"),
      "image/webp",
      "expected a WebP content-type",
    );
    await response.arrayBuffer();
  } finally {
    await stopServer(server);
    try {
      unlinkSync(fixturePath);
    } catch {
      // The fixture may already be gone; cleanup is best-effort.
    }
  }
});
