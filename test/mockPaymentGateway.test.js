// test/mockPaymentGateway.test.js
// Build 4 Step 2 — the mock gateway turns a token into a result.
//
// These tests also pin the safety rule: nothing that looks like a real card
// number is accepted, and a rejected value is never echoed in the error.

import assert from "node:assert";
import { test } from "node:test";
import { createMockPaymentGateway } from "../src/lib/mockPaymentGateway.js";
import { DomainError, ErrorCode } from "../src/domain/errors.js";

/**
 * Assert that a promise rejects with a VALIDATION DomainError, and that the
 * error message does not contain the value that was rejected.
 *
 * @param {Promise<unknown>} promise
 * @param {string} rejectedValue
 */
async function assertRejectedAsValidation(promise, rejectedValue) {
  let caught;

  await assert.rejects(promise, (error) => {
    caught = error;
    return error instanceof DomainError;
  });

  assert.strictEqual(caught.code, ErrorCode.VALIDATION);
  assert.strictEqual(
    caught.message.includes(rejectedValue),
    false,
    "the rejected value must never be echoed back",
  );
}

// ---------------------------------------------------------------------------
// The two artificial tokens
// ---------------------------------------------------------------------------

test("tok_success returns exactly { success: true }", async () => {
  const gateway = createMockPaymentGateway();

  const result = await gateway.charge({
    amountCents: 500000,
    cardToken: "tok_success",
  });

  assert.deepStrictEqual(result, { success: true });
});

test("tok_declined returns exactly { success: false }", async () => {
  const gateway = createMockPaymentGateway();

  const result = await gateway.charge({
    amountCents: 500000,
    cardToken: "tok_declined",
  });

  assert.deepStrictEqual(result, { success: false });
});

test("each gateway instance works on its own", async () => {
  const first = createMockPaymentGateway();
  const second = createMockPaymentGateway();

  assert.deepStrictEqual(await first.charge({ cardToken: "tok_success" }), {
    success: true,
  });
  assert.deepStrictEqual(await second.charge({ cardToken: "tok_declined" }), {
    success: false,
  });
});

// ---------------------------------------------------------------------------
// Anything else is refused
// ---------------------------------------------------------------------------

test("an unknown token is a VALIDATION error", async () => {
  const gateway = createMockPaymentGateway();

  await assertRejectedAsValidation(
    gateway.charge({ amountCents: 500000, cardToken: "tok_other" }),
    "tok_other",
  );
});

test("a digit-only card number is refused and never echoed", async () => {
  const gateway = createMockPaymentGateway();
  const cardNumber = "4242424242424242";

  await assertRejectedAsValidation(
    gateway.charge({ amountCents: 500000, cardToken: cardNumber }),
    cardNumber,
  );
});

test("a card number with spaces is refused and never echoed", async () => {
  const gateway = createMockPaymentGateway();
  const cardNumber = "4242 4242 4242 4242";

  await assertRejectedAsValidation(
    gateway.charge({ amountCents: 500000, cardToken: cardNumber }),
    cardNumber,
  );
});

test("a missing token is a VALIDATION error", async () => {
  const gateway = createMockPaymentGateway();

  await assertRejectedAsValidation(
    gateway.charge({ amountCents: 500000 }),
    "undefined",
  );
});

test("calling charge with no argument at all is a VALIDATION error", async () => {
  const gateway = createMockPaymentGateway();

  await assertRejectedAsValidation(gateway.charge(), "undefined");
});

test("a non-string token is a VALIDATION error", async () => {
  const gateway = createMockPaymentGateway();

  await assertRejectedAsValidation(
    gateway.charge({ amountCents: 500000, cardToken: 12345 }),
    "12345",
  );
});

// ---------------------------------------------------------------------------
// No side effects, no extra data
// ---------------------------------------------------------------------------

test("a successful result carries no token, amount or card data", async () => {
  const gateway = createMockPaymentGateway();

  const result = await gateway.charge({
    amountCents: 500000,
    cardToken: "tok_success",
  });

  assert.deepStrictEqual(Object.keys(result), ["success"]);
  assert.strictEqual(JSON.stringify(result).includes("tok_"), false);
  assert.strictEqual(JSON.stringify(result).includes("500000"), false);
});

test("the gateway does not need an amount to decide", async () => {
  const gateway = createMockPaymentGateway();

  assert.deepStrictEqual(await gateway.charge({ cardToken: "tok_success" }), {
    success: true,
  });
  assert.deepStrictEqual(await gateway.charge({ cardToken: "tok_declined" }), {
    success: false,
  });
});
