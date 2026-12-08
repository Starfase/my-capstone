// test/authService.test.js
// Build 7 — authentication use cases.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createStore } from "../src/domain/inventory.js";
import { DomainError, ErrorCode } from "../src/domain/errors.js";

const TEST_SECRET = "test-secret-for-auth-service-tests";
const previousSecret = process.env.AUTH_TOKEN_SECRET;
process.env.AUTH_TOKEN_SECRET = TEST_SECRET;

const { createAuthService } = await import("../src/services/authService.js");
const { createMemoryRepository } = await import("../src/repositories/memory.js");
const { verifyToken } = await import("../src/lib/token.js");

if (previousSecret === undefined) {
  delete process.env.AUTH_TOKEN_SECRET;
} else {
  process.env.AUTH_TOKEN_SECRET = previousSecret;
}

const PASSWORD = "password123";

function makeFixture() {
  const store = createStore();
  const repository = createMemoryRepository(store);
  const service = createAuthService(repository);
  return { store, repository, service };
}

function signupInput(overrides = {}) {
  return {
    name: "Alice",
    email: "alice@example.com",
    password: PASSWORD,
    ...overrides,
  };
}

async function expectDomainError(promise, code) {
  const error = await promise.then(
    () => null,
    (caught) => caught,
  );

  assert.ok(error instanceof DomainError, "expected a DomainError to be thrown");
  assert.equal(error.code, code);
  return error;
}

describe("auth service", () => {
  describe("signup", () => {
    it("trims the name and normalizes the email", async () => {
      const { repository, service } = makeFixture();

      const { token } = await service.signup(
        signupInput({ name: "  Alice  ", email: "  ALICE@Example.COM " }),
      );

      assert.equal(typeof token, "string");
      assert.ok(verifyToken(token));

      const user = await repository.getUserByEmail("alice@example.com");
      assert.ok(user);
      assert.equal(user.name, "Alice");
      assert.equal(user.email, "alice@example.com");
      assert.equal(user.role, "attendee");
    });

    it("stores a password hash, never the plaintext password", async () => {
      const { repository, service } = makeFixture();

      await service.signup(signupInput());
      const user = await repository.getUserByEmail("alice@example.com");

      assert.ok(user);
      assert.notEqual(user.passwordHash, PASSWORD);
      assert.equal(user.passwordHash.startsWith("scrypt$"), true);
      assert.equal(JSON.stringify(user).includes(PASSWORD), false);
    });

    it("returns a token that identifies the created user", async () => {
      const { repository, service } = makeFixture();

      const { token } = await service.signup(signupInput());
      const payload = verifyToken(token);
      const user = await repository.getUserByEmail("alice@example.com");

      assert.ok(payload);
      assert.ok(user);
      assert.equal(payload.sub, user.id);
    });

    it("defaults an omitted role to attendee", async () => {
      const { repository, service } = makeFixture();

      await service.signup(signupInput());
      const user = await repository.getUserByEmail("alice@example.com");

      assert.ok(user);
      assert.equal(user.role, "attendee");
    });

    it("accepts organizer and staff roles", async () => {
      const { repository, service } = makeFixture();

      for (const role of ["organizer", "staff"]) {
        const email = `${role}@example.com`;
        const { token } = await service.signup(signupInput({ email, role }));
        const user = await repository.getUserByEmail(email);

        assert.ok(verifyToken(token));
        assert.ok(user);
        assert.equal(user.role, role);
      }
    });

    it("rejects invalid input and unsupported roles without creating users", async () => {
      const { store, service } = makeFixture();
      const before = store.users.size;

      const invalidInputs = [
        null,
        [],
        "signup",
        42,
        undefined,
        {},
        signupInput({ name: "" }),
        signupInput({ name: "   " }),
        signupInput({ email: "not-an-email" }),
        signupInput({ password: "short" }),
        signupInput({ password: 12345678 }),
        signupInput({ role: "admin" }),
        signupInput({ role: 123 }),
      ];

      for (const input of invalidInputs) {
        await expectDomainError(service.signup(input), ErrorCode.VALIDATION);
      }

      assert.equal(store.users.size, before);
    });

    it("propagates EMAIL_TAKEN for a duplicate email", async () => {
      const { store, service } = makeFixture();

      await service.signup(signupInput());
      const error = await expectDomainError(
        service.signup(
          signupInput({ name: "Another Alice", email: "ALICE@EXAMPLE.COM" }),
        ),
        ErrorCode.EMAIL_TAKEN,
      );

      assert.equal(error.message, "email is already in use");
      assert.equal(store.users.size, 1);
    });
  });

  describe("login", () => {
    it("returns a valid token for correct credentials", async () => {
      const { repository, service } = makeFixture();
      await service.signup(signupInput());

      const { token } = await service.login({
        email: "alice@example.com",
        password: PASSWORD,
      });
      const payload = verifyToken(token);
      const user = await repository.getUserByEmail("alice@example.com");

      assert.ok(payload);
      assert.ok(user);
      assert.equal(payload.sub, user.id);
    });

    it("normalizes the email before lookup", async () => {
      const { service } = makeFixture();
      await service.signup(signupInput());

      const { token } = await service.login({
        email: "  ALICE@Example.COM ",
        password: PASSWORD,
      });

      assert.ok(verifyToken(token));
    });

    it("uses the same INVALID_CREDENTIALS code and message for all credential failures", async () => {
      const { repository, service } = makeFixture();
      await service.signup(signupInput());
      await repository.createUser({
        id: "user-without-password",
        name: "No Password",
        email: "nopassword@example.com",
        passwordHash: null,
        role: "attendee",
      });

      const wrongPassword = await expectDomainError(
        service.login({
          email: "alice@example.com",
          password: "wrong-password",
        }),
        ErrorCode.INVALID_CREDENTIALS,
      );
      const unknownEmail = await expectDomainError(
        service.login({
          email: "missing@example.com",
          password: PASSWORD,
        }),
        ErrorCode.INVALID_CREDENTIALS,
      );
      const noPasswordHash = await expectDomainError(
        service.login({
          email: "nopassword@example.com",
          password: PASSWORD,
        }),
        ErrorCode.INVALID_CREDENTIALS,
      );

      assert.equal(wrongPassword.message, "invalid credentials");
      assert.equal(unknownEmail.message, wrongPassword.message);
      assert.equal(noPasswordHash.message, wrongPassword.message);
    });

    it("rejects invalid input with VALIDATION", async () => {
      const { store, service } = makeFixture();
      const before = store.users.size;

      const invalidInputs = [
        null,
        [],
        "login",
        42,
        undefined,
        {},
        { email: 123, password: PASSWORD },
        { email: "not-an-email", password: PASSWORD },
        { email: "alice@example.com" },
        { email: "alice@example.com", password: 123 },
      ];

      for (const input of invalidInputs) {
        await expectDomainError(service.login(input), ErrorCode.VALIDATION);
      }

      assert.equal(store.users.size, before);
    });
  });

  describe("getCurrentUser", () => {
    it("returns only the public user fields and never the password hash", async () => {
      const { repository, service } = makeFixture();
      const { token } = await service.signup(
        signupInput({ name: "  Alice  ", email: "  ALICE@Example.COM " }),
      );
      const payload = verifyToken(token);
      assert.ok(payload);

      const stored = await repository.getUserById(payload.sub);
      const user = await service.getCurrentUser(payload.sub);

      assert.ok(stored);
      assert.ok(user);
      assert.deepEqual(Object.keys(user).sort(), [
        "created",
        "email",
        "id",
        "name",
        "role",
      ]);
      assert.equal(user.id, stored.id);
      assert.equal(user.name, "Alice");
      assert.equal(user.email, "alice@example.com");
      assert.equal(user.role, "attendee");
      assert.equal(user.created, stored.created);
      assert.equal("passwordHash" in user, false);
      assert.equal(JSON.stringify(user).includes("passwordHash"), false);
    });

    it("returns null for an unknown user", async () => {
      const { service } = makeFixture();

      assert.equal(await service.getCurrentUser("missing-user"), null);
    });
  });
});
