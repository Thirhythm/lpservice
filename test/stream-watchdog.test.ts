import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { IdleTimeoutError, withIdleTimeout } from "../src/stream-watchdog.js";

test("withIdleTimeout resets on data and destroys after an idle gap", async () => {
  const source = new Readable({ read() {} });
  let timedOut = 0;
  const wrapped = withIdleTimeout(source, {
    timeoutMs: 40,
    onTimeout: () => {
      timedOut += 1;
    },
  });

  const received: Buffer[] = [];
  const consuming = (async () => {
    for await (const chunk of wrapped) {
      received.push(Buffer.from(chunk as Buffer));
    }
  })();

  source.push(Buffer.from("a"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  source.push(Buffer.from("b"));
  await new Promise((resolve) => setTimeout(resolve, 20));

  await assert.rejects(
    consuming,
    (error: unknown) => error instanceof IdleTimeoutError,
  );
  assert.equal(Buffer.concat(received).toString("utf8"), "ab");
  assert.equal(timedOut, 1);
});

test("withIdleTimeout is disabled for non-positive timeouts", async () => {
  const source = Readable.from([Buffer.from("hello")]);
  const wrapped = withIdleTimeout(source, { timeoutMs: 0 });
  assert.equal(wrapped, source);
  const chunks: Buffer[] = [];
  for await (const chunk of wrapped) chunks.push(Buffer.from(chunk as Buffer));
  assert.equal(Buffer.concat(chunks).toString("utf8"), "hello");
});

test("destroying the wrapper clears the watchdog timer", async () => {
  const source = new Readable({ read() {} });
  let timedOut = 0;
  const wrapped = withIdleTimeout(source, {
    timeoutMs: 30,
    onTimeout: () => {
      timedOut += 1;
    },
  });

  wrapped.destroy();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(timedOut, 0);
});
