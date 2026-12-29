#!/usr/bin/env node
/** Read-only summary of MCP observability for a before/after episode run. */
import { pathToFileURL } from "node:url";

export function summarizeEpisodeBaseline(report, range = {}) {
  if (!report || typeof report !== "object") throw new TypeError("observability report is required");
  const calls = report.calls || {};
  const payload = report.payload || {};
  const latency = report.latency || {};
  return {
    range: { from: range.from || null, to: range.to || null },
    calls: {
      started: Number(calls.started || 0),
      completed: Number(calls.completed || 0),
      incomplete: Number(calls.incomplete || 0),
      succeeded: Number(calls.succeeded || 0),
      failed: Number(calls.failed || 0),
      successRate: calls.successRate ?? null,
    },
    failures: {
      byCode: report.errors || [],
      byTool: report.failuresByTool || [],
    },
    tools: (report.byTool || []).map((tool) => ({
      tool: tool.tool,
      calls: Number(tool.calls || 0),
      succeeded: Number(tool.succeeded || 0),
      failed: Number(tool.failed || 0),
      averageDurationMs: tool.averageDurationMs ?? null,
      p95DurationMs: tool.p95DurationMs ?? null,
    })),
    taskStatuses: report.taskStatuses || [],
    latency: {
      ordinary: latency.ordinary || null,
      waiting: latency.waiting || null,
    },
    payload: {
      inputBytes: payload.totalInputBytes ?? null,
      outputBytes: payload.totalOutputBytes ?? null,
      inputByteSizedCalls: Number(payload.inputByteSizedCalls || 0),
      outputByteSizedCalls: Number(payload.outputByteSizedCalls || 0),
      inputChars: Number(payload.totalInputChars || 0),
      outputChars: Number(payload.totalOutputChars || 0),
      maxInputChars: payload.maxInputChars ?? null,
      maxOutputChars: payload.maxOutputChars ?? null,
      oversizedCalls: Number(payload.oversizedCalls || 0),
    },
  };
}

export async function fetchEpisodeBaseline(request, from, to) {
  for (const [name, value] of [["from", from], ["to", to]]) {
    const parsed = new Date(`${value}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "") || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
      throw new TypeError(`${name} must be a YYYY-MM-DD date`);
    }
  }
  if (from > to) throw new RangeError("from must be on or before to");
  const query = new URLSearchParams({ from, to });
  const response = await request(`/mcp/observability/report?${query}`);
  const report = response?.report;
  if (!report) throw new Error("observability report response is missing report");
  return summarizeEpisodeBaseline(report, { from, to });
}

async function main() {
  const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, item, index, list) => {
    if (item.startsWith("--")) pairs.push([item.slice(2), list[index + 1] && !list[index + 1].startsWith("--") ? list[index + 1] : true]);
    return pairs;
  }, []));
  if (args.help || !args.from || !args.to) {
    process.stdout.write("Usage: node scripts/episode-baseline.mjs --from YYYY-MM-DD --to YYYY-MM-DD\n");
    return;
  }
  const { request } = await import("./canvas-episode.mjs");
  const result = await fetchEpisodeBaseline(request, String(args.from), String(args.to));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
