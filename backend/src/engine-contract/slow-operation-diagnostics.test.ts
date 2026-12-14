import assert from "node:assert/strict";
import test from "node:test";
import { recentSlowOperations, withSlowDiagnostics } from "./slow-operation-diagnostics.js";

test("诊断环只收慢操作告警，保留数值字段且不记录载荷", () => {
    const warnings: string[] = [];
    const logger = withSlowDiagnostics({ warn: (message) => { warnings.push(message); } });
    logger.warn("ordinary", { operation: "GET /health", durationMs: 9000 });
    logger.warn("slow-operation-finished", { operation: "POST /canvas/projects/:id/ops", durationMs: 1500, outcome: "http-200", payload: "must not be recorded" });
    const records = recentSlowOperations();
    const last = records.at(-1)!;
    assert.equal(last.message, "slow-operation-finished");
    assert.equal(last.operation, "POST /canvas/projects/:id/ops");
    assert.equal(last.durationMs, 1500);
    assert.equal(last.outcome, "http-200");
    assert.ok(!("payload" in last));
    assert.equal(records.find((record) => record.message === "ordinary"), undefined);
    assert.deepEqual(warnings, ["ordinary", "slow-operation-finished"]);
});
