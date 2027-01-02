import assert from "node:assert/strict";
import test from "node:test";
import { fetchEpisodeBaseline, summarizeEpisodeBaseline } from "./episode-baseline.mjs";

test("baseline summarizes calls, failures, task statuses, wait latency and byte sizes", () => {
  const summary = summarizeEpisodeBaseline({
    calls: { started: 12, completed: 10, incomplete: 2, succeeded: 8, failed: 2, successRate: 0.8 },
    errors: [{ code: "INVALID_INPUT", count: 2 }],
    failuresByTool: [{ tool: "generate_episode", code: "INVALID_INPUT", count: 2 }],
    byTool: [{ tool: "generate_episode", calls: 4, succeeded: 2, failed: 2, averageDurationMs: 80, p95DurationMs: 120 }],
    taskStatuses: [{ status: "running", count: 3 }, { status: "failed", count: 1 }],
    latency: { ordinary: { calls: 7, averageMs: 20 }, waiting: { calls: 3, averageMs: 800 } },
    payload: {
      totalInputBytes: 1200, totalOutputBytes: 8400, inputByteSizedCalls: 9, outputByteSizedCalls: 10,
      totalInputChars: 1000, totalOutputChars: 7000, maxInputChars: 500, maxOutputChars: 4000, oversizedCalls: 1,
      estimatedTotalOutputTokens: 1750, maxOutputTokens: 1000,
    },
  }, { from: "2026-12-01", to: "2026-12-03" });

  assert.deepEqual(summary.range, { from: "2026-12-01", to: "2026-12-03" });
  assert.deepEqual(summary.calls, { started: 12, completed: 10, incomplete: 2, succeeded: 8, failed: 2, successRate: 0.8 });
  assert.deepEqual(summary.failures.byCode, [{ code: "INVALID_INPUT", count: 2 }]);
  assert.deepEqual(summary.failures.byTool, [{ tool: "generate_episode", code: "INVALID_INPUT", count: 2 }]);
  assert.deepEqual(summary.tools, [{ tool: "generate_episode", calls: 4, succeeded: 2, failed: 2, averageDurationMs: 80, p95DurationMs: 120 }]);
  assert.deepEqual(summary.taskStatuses, [{ status: "running", count: 3 }, { status: "failed", count: 1 }]);
  assert.deepEqual(summary.latency, { ordinary: { calls: 7, averageMs: 20 }, waiting: { calls: 3, averageMs: 800 } });
  assert.deepEqual(summary.payload, {
    inputBytes: 1200, outputBytes: 8400, inputByteSizedCalls: 9, outputByteSizedCalls: 10,
    inputChars: 1000, outputChars: 7000, maxInputChars: 500, maxOutputChars: 4000, oversizedCalls: 1,
  });
  assert.doesNotMatch(JSON.stringify(summary), /tokens/i);
});

test("fetch uses only the read-only report endpoint with the requested inclusive range", async () => {
  const calls = [];
  const result = await fetchEpisodeBaseline(async (route, body) => {
    calls.push({ route, body });
    return { ok: true, report: { calls: { completed: 1, succeeded: 1 }, payload: {} } };
  }, "2026-12-01", "2026-12-02");
  assert.deepEqual(calls, [{ route: "/mcp/observability/report?from=2026-12-01&to=2026-12-02", body: undefined }]);
  assert.equal(result.calls.completed, 1);
  assert.deepEqual(result.payload, {
    inputBytes: null, outputBytes: null, inputByteSizedCalls: 0, outputByteSizedCalls: 0,
    inputChars: 0, outputChars: 0, maxInputChars: null, maxOutputChars: null, oversizedCalls: 0,
  });
});

test("fetch rejects malformed or reversed ranges before requesting", async () => {
  let requests = 0;
  const request = async () => { requests++; return { report: {} }; };
  await assert.rejects(fetchEpisodeBaseline(request, "2026-02-31", "2026-03-01"), /YYYY-MM-DD/);
  await assert.rejects(fetchEpisodeBaseline(request, "2026-03-02", "2026-03-01"), /on or before/);
  assert.equal(requests, 0);
});
