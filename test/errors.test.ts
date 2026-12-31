import assert from "node:assert/strict";
import test from "node:test";
import { AccountError } from "../src/accounts.js";
import { ChartError } from "../src/charts.js";
import { CloudError } from "../src/cloud.js";
import { AppError } from "../src/errors.js";
import { MailError } from "../src/mails.js";
import { VerificationError } from "../src/verification.js";

test("domain errors extend AppError and keep their fields", () => {
  const account = new AccountError(409, "account_exists", "taken", { field: "email" });
  assert.ok(account instanceof AppError);
  assert.ok(account instanceof AccountError);
  assert.equal(account.name, "AccountError");
  assert.equal(account.statusCode, 409);
  assert.equal(account.code, "account_exists");
  assert.equal(account.message, "taken");
  assert.deepEqual(account.details, { field: "email" });

  const others = [
    new VerificationError(400, "invalid_code", "bad"),
    new MailError(400, "invalid_input", "bad"),
    new CloudError(403, "forbidden", "bad"),
    new ChartError(403, "forbidden", "bad"),
  ];
  for (const error of others) {
    assert.ok(error instanceof AppError);
    assert.equal(error.details, undefined);
  }
});
