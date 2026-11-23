process.env.LOG_LEVEL = "silent";

import assert from "node:assert/strict";
import test from "node:test";
import { openDatabase } from "../src/database.js";
import {
  MAX_ATTEMPTS,
  RESEND_INTERVAL_SECONDS,
  VerificationError,
  VerificationService,
} from "../src/verification.js";
import { FakeMailSender } from "./fake-mail.js";

function createHarness(existing: string[] = []) {
  const db = openDatabase(":memory:");
  const mail = new FakeMailSender();
  const clock = { current: new Date("2026-01-01T00:00:00.000Z") };
  const registered = new Set(existing.map((email) => email.toLowerCase()));
  const verification = new VerificationService({
    db,
    mail,
    emailExists: (email) => registered.has(email.trim().toLowerCase()),
    now: () => clock.current,
  });
  return {
    verification,
    mail,
    clock,
    close() {
      db.close();
    },
  };
}

function expectError(code: string) {
  return (error: unknown) => {
    assert.ok(error instanceof VerificationError, String(error));
    assert.equal(error.code, code);
    return true;
  };
}

test("registration codes reject providers outside the whitelist", async (t) => {
  const harness = createHarness();
  t.after(() => harness.close());

  await assert.rejects(
    harness.verification.requestRegistrationCode({ email: "alice@example.org" }),
    expectError("email_not_allowed"),
  );
  assert.equal(harness.mail.sent.length, 0);
});

test("a code is delivered once, verified, and throttled on resend", async (t) => {
  const harness = createHarness();
  t.after(() => harness.close());

  const result = await harness.verification.requestRegistrationCode({
    email: "Alice@QQ.com",
  });
  assert.equal(result.ok, true);
  assert.equal(result.retryAfterSeconds, RESEND_INTERVAL_SECONDS);

  const code = harness.mail.lastCode("alice@qq.com");
  assert.match(code, /^\d{6}$/);
  assert.equal(
    harness.verification.assertCode("register", "ALICE@qq.com", code),
    "alice@qq.com",
  );

  await assert.rejects(
    harness.verification.requestRegistrationCode({ email: "alice@qq.com" }),
    expectError("code_throttled"),
  );
});

test("codes expire and wrong attempts are limited", async (t) => {
  const harness = createHarness();
  t.after(() => harness.close());

  await harness.verification.requestRegistrationCode({ email: "bob@163.com" });
  const code = harness.mail.lastCode("bob@163.com");
  const wrong = code === "000000" ? "000001" : "000000";

  for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt += 1) {
    assert.throws(
      () => harness.verification.assertCode("register", "bob@163.com", wrong),
      expectError("invalid_code"),
    );
  }
  assert.throws(
    () => harness.verification.assertCode("register", "bob@163.com", wrong),
    expectError("too_many_attempts"),
  );
  assert.throws(
    () => harness.verification.assertCode("register", "bob@163.com", code),
    expectError("code_not_found"),
  );

  await harness.verification.requestRegistrationCode({ email: "carol@163.com" });
  const carolCode = harness.mail.lastCode("carol@163.com");
  harness.clock.current = new Date("2026-01-01T00:11:00.000Z");
  assert.throws(
    () => harness.verification.assertCode("register", "carol@163.com", carolCode),
    expectError("code_expired"),
  );
});

test("password reset codes stay silent for unknown addresses", async (t) => {
  const harness = createHarness(["known@qq.com"]);
  t.after(() => harness.close());

  const unknown = await harness.verification.requestPasswordResetCode({
    email: "missing@qq.com",
  });
  assert.equal(unknown.ok, true);
  assert.equal(harness.mail.sent.length, 0);

  await harness.verification.requestPasswordResetCode({ email: "known@qq.com" });
  assert.equal(harness.mail.sent.length, 1);
  assert.equal(harness.mail.sent[0]?.purpose, "reset");
  assert.equal(harness.mail.sent[0]?.siteName, "LuoPulse Adornment Console");
});
