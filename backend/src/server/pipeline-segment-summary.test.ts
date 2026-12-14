import assert from "node:assert/strict";
import test from "node:test";
import { summarizeSegmentJobs } from "./drama-pipeline-routes.js";

// 动机：段级明细实测 182 条 / 1.08 MB，占 /pipeline/status 响应 94%，是 MCP 单次返回超限的主因。
// 摘要必须保留「有多少段、各状态几个」，并给出下一步读取入口，不能只回一个总数让人无从下手。
test("段级明细摘要保留总数、状态分布与读取入口", () => {
    const summary = summarizeSegmentJobs([
        { segmentId: "s1", status: "succeeded" },
        { segmentId: "s2", status: "succeeded" },
        { segmentId: "s3", status: "queued" },
        { segmentId: "s4", status: "FAILED" },
        { segmentId: "s5" },
    ]);
    assert.equal(summary.total, 5);
    assert.deepEqual(summary.byStatus, { succeeded: 2, queued: 1, failed: 1 });
    assert.equal(summary.nextRead.tool, "canvas_next");
    assert.ok(summary.nextRead.note.length > 0);
});

test("空段级明细给出零值摘要而不是抛错", () => {
    const summary = summarizeSegmentJobs([]);
    assert.equal(summary.total, 0);
    assert.deepEqual(summary.byStatus, {});
});
