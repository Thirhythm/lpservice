import assert from "node:assert/strict";
import test from "node:test";
import { RateLimiter } from "../src/rate-limit.js";

test("rate limiter blocks past maxRequests and resets after the window", () => {
  let current = new Date("2026-01-01T00:00:00.000Z");
  const limiter = new RateLimiter({
    windowMs: 60_000,
    maxRequests: 2,
    now: () => current,
  });

  assert.deepEqual(limiter.check("a"), { allowed: true, retryAfterSeconds: 0 });
  assert.deepEqual(limiter.check("a"), { allowed: true, retryAfterSeconds: 0 });
  assert.deepEqual(limiter.check("a"), { allowed: false, retryAfterSeconds: 60 });
  assert.deepEqual(limiter.check("b"), { allowed: true, retryAfterSeconds: 0 });

  current = new Date("2026-01-01T00:00:30.000Z");
  assert.deepEqual(limiter.check("a"), { allowed: false, retryAfterSeconds: 30 });

  current = new Date("2026-01-01T00:01:00.000Z");
  assert.deepEqual(limiter.check("a"), { allowed: true, retryAfterSeconds: 0 });
});
