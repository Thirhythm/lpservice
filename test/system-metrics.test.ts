import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import test from "node:test";
import { SystemMetricsService } from "../src/system-metrics.js";

test("SystemMetricsService caches samples for the TTL and resamples after expiry", async () => {
  let clock = Date.parse("2026-01-01T00:00:00.000Z");
  const metrics = new SystemMetricsService({
    diskRoot: tmpdir(),
    cpuSampleMs: 1,
    cacheTtlMs: 500,
    now: () => new Date(clock),
  });

  const first = await metrics.get();
  assert.equal(first.sampledAt, "2026-01-01T00:00:00.000Z");

  clock += 100;
  const second = await metrics.get();
  assert.equal(second.sampledAt, first.sampledAt);

  clock = Date.parse("2026-01-01T00:00:00.000Z") + 501;
  const third = await metrics.get();
  assert.equal(third.sampledAt, new Date(clock).toISOString());
});

test("SystemMetricsService dedupes concurrent get calls", async () => {
  const metrics = new SystemMetricsService({
    diskRoot: tmpdir(),
    cpuSampleMs: 20,
  });

  const [first, second] = await Promise.all([metrics.get(), metrics.get()]);
  assert.equal(first.sampledAt, second.sampledAt);
});
