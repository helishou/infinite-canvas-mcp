import assert from "node:assert/strict";
import test from "node:test";
import type { JobRow } from "../pipeline-store.js";
import { QueueIndex } from "./gates.js";

function job(id: string, stage: string, status: JobRow["status"], updated_at: string, segmentId?: string): JobRow {
    return {
        id, drama_id: "drama", episode_id: "episode", kind: stage, stage, status, updated_at,
        dedupe_key: id, task_id: null, label: id, priority: 0, attempt: 1, attempts_json: "[]",
        payload_json: JSON.stringify(segmentId ? { segmentId, segmentIndex: 0 } : {}),
        created_at: updated_at, started_at: null, finished_at: null, error: null,
    };
}

test("render and recovery agree on the current Clip, ignoring superseded failures", () => {
    const old = job("legacy", "segment_video", "failed", "2026-01-01", "clip");
    const current = job("current", "segment_video", "succeeded", "2026-01-02", "clip");
    const video = job("video", "video", "succeeded", "2026-01-01");
    const render = job("render", "render", "queued", "2026-01-02");
    const index = (jobs: JobRow[]) => new QueueIndex(jobs, row => JSON.parse(row.payload_json));
    for (const versions of [[old, current], [current, old]]) {
        const ready = index([...versions, video, render]);
        assert.equal(ready.dependency(render), undefined);
        assert.equal(ready.waitsForFailedJob(render, old), false);
    }
    const replacement = { ...current, status: "failed" as const };
    const blocked = index([old, replacement, video, render]);
    assert.match(blocked.dependency(render) || "", /还有 1 段未完成/);
    assert.equal(blocked.waitsForFailedJob(render, old), false);
    assert.equal(blocked.waitsForFailedJob(render, replacement), true);
});
