// test/errorMapping.test.js
// Build 4 Step 1 — every error answers with the one agreed JSON shape.
//
// These tests pin the central mapping in src/http/app.js:
//   - each domain error code gets its agreed HTTP status,
//   - an unknown domain code never reaches the client as itself,
//   - an HttpError keeps its status and code,
//   - an unexpected error is a generic 500 with no leak.

import assert from "node:assert";
import { test } from "node:test";
import { createServer } from "node:http";
import { Router } from "../src/http/router.js";
import { createApp } from "../src/http/app.js";
import { DomainError, ErrorCode } from "../src/domain/errors.js";
import { HttpError } from "../src/http/routes/requestHelpers.js";

async function startServer(router) {
  const server = createServer(createApp(router));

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

async function stopServer(server) {
  if (typeof server.closeAllConnections === "function") {
    server.closeAllConnections();
  }
  await new Promise((resolve) => server.close(resolve));
}

// ---------------------------------------------------------------------------
// Domain errors -> agreed status codes
// ---------------------------------------------------------------------------

const MAPPED_CASES = [
  [ErrorCode.VALIDATION, 400],
  [ErrorCode.NOT_FOUND, 404],
  [ErrorCode.SOLD_OUT, 409],
  [ErrorCode.INVALID_STATE, 409],
  [ErrorCode.INVALID_TRANSITION, 409],
  [ErrorCode.PAYMENT_DECLINED, 402],
  [ErrorCode.FORBIDDEN, 403],
];

test("every domain error code maps to its agreed status and keeps its code", async () => {
  const router = new Router();

  router.add("GET", "/api/errors/:code", (req, params) => {
    throw new DomainError(`message for ${params.code}`, params.code);
  });

  const server = await startServer(router);
  try {
    for (const [code, expectedStatus] of MAPPED_CASES) {
      const response = await fetch(`${baseUrl(server)}/api/errors/${code}`);
      const body = await response.json();

      assert.strictEqual(
        response.status,
        expectedStatus,
        `${code} should answer ${expectedStatus}`,
      );
      assert.deepStrictEqual(
        body,
        { error: { code, message: `message for ${code}` } },
        `${code} should keep its code and message`,
      );
    }
  } finally {
    await stopServer(server);
  }
});

test("an unmapped domain error code becomes a generic 500 with no leak", async () => {
  const router = new Router();

  router.add("GET", "/api/unmapped", () => {
    throw new DomainError("internal detail that must not leak", "SOMETHING_ELSE");
  });

  const server = await startServer(router);
  try {
    const response = await fetch(`${baseUrl(server)}/api/unmapped`);
    const body = await response.json();
    const serialised = JSON.stringify(body);

    assert.strictEqual(response.status, 500);
    assert.deepStrictEqual(body, {
      error: { code: "INTERNAL_ERROR", message: "internal server error" },
    });
    assert.ok(!serialised.includes("SOMETHING_ELSE"));
    assert.ok(!serialised.includes("internal detail that must not leak"));
  } finally {
    await stopServer(server);
  }
});

// ---------------------------------------------------------------------------
// HttpError and unexpected errors
// ---------------------------------------------------------------------------

test("an HttpError keeps its own status and client-safe code", async () => {
  const router = new Router();

  router.add("GET", "/api/identity", () => {
    throw new HttpError(
      401,
      "UNAUTHENTICATED",
      "x-user-id header is required",
    );
  });

  const server = await startServer(router);
  try {
    const response = await fetch(`${baseUrl(server)}/api/identity`);
    const body = await response.json();

    assert.strictEqual(response.status, 401);
    assert.deepStrictEqual(body, {
      error: {
        code: "UNAUTHENTICATED",
        message: "x-user-id header is required",
      },
    });
  } finally {
    await stopServer(server);
  }
});

test("an unexpected error is a generic 500 without stack or message", async () => {
  const router = new Router();

  router.add("GET", "/api/bug", () => {
    throw new Error("secret implementation detail");
  });

  const server = await startServer(router);
  try {
    const response = await fetch(`${baseUrl(server)}/api/bug`);
    const body = await response.json();

    assert.strictEqual(response.status, 500);
    assert.deepStrictEqual(body, {
      error: { code: "INTERNAL_ERROR", message: "internal server error" },
    });
    assert.ok(!("stack" in body.error));
    assert.ok(!JSON.stringify(body).includes("secret implementation detail"));
  } finally {
    await stopServer(server);
  }
});

// ---------------------------------------------------------------------------
// Behaviour that must not change
// ---------------------------------------------------------------------------

test("unknown API paths and healthy requests behave as before", async () => {
  const server = await startServer(new Router());
  try {
    const missing = await fetch(`${baseUrl(server)}/api/does-not-exist`);
    assert.strictEqual(missing.status, 404);
    assert.deepStrictEqual(await missing.json(), {
      error: { code: "NOT_FOUND", message: "not found" },
    });

    const health = await fetch(`${baseUrl(server)}/health`);
    assert.strictEqual(health.status, 200);
    assert.deepStrictEqual(await health.json(), { status: "ok" });
  } finally {
    await stopServer(server);
  }
});
