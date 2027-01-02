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

test("空稿显示当前撰写失败，已补写的正文不再受旧失败影响", () => {
    const failed = job("writer", "segment_prompt", "failed", "2026-01-01", "clip");
    const video = job("video", "segment_video", "queued", "2026-01-02", "clip");
    const input = { projectId: "canvas", clipId: "clip", activeWriter: false };
    const index = (ready: boolean) => new QueueIndex([failed, video], row => JSON.parse(row.payload_json),
        () => new Map([["clip", null]]), () => new Map([["clip", { ...input, issue: ready ? null :
            { code: "SEGMENT_PROMPT_EMPTY", message: "未写正文" } }]]));
    assert.match(index(false).dependency(video) || "", /提示词撰写失败/);
    assert.equal(index(true).dependency(video), undefined);
    assert.equal(index(false).waitsForFailedJob(video, failed), false);
});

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

test("saved old text cannot approve or auto-submit while a newer rewrite is queued, active, stale, or uncertain", () => {
    const video = job("video", "segment_video", "queued", "2026-01-03", "clip");
    const writer = job("writer", "segment_prompt", "queued", "2026-01-02", "clip");
    const oldTerminal = job("old", "segment_prompt", "succeeded", "2026-01-04", "clip");
    const base = { projectId: "canvas", clipId: "clip", activeWriter: false, hasSavedPrompt: true, issue: null, contentFingerprint: "saved", promptStatus: "ready" };
    const index = (writers: JobRow[], data = base) => new QueueIndex([video,...writers], row => JSON.parse(row.payload_json),
        () => new Map([["clip",null]]), () => new Map([["clip",data]]));
    const queued = index([writer,oldTerminal]);
    assert.equal(queued.episodeReadiness("episode").counts.queued,1);
    assert.match(queued.dependency(video) || "", /等待本段视频提示词完成/);
    const running = {...writer,status:"running" as const,task_id:"task"};
    assert.equal(index([running,oldTerminal]).episodeReadiness("episode").counts.writing,1);
    const parked = {...running,payload_json:JSON.stringify({segmentId:"clip",receiptMissingForTaskId:"task"})};
    const uncertain = index([parked]);
    assert.equal(uncertain.episodeReadiness("episode").counts.unverifiable,1);
    assert.match(uncertain.dependency(video) || "", /核对/);
    assert.match(index([], {...base,promptStatus:"stale"}).dependency(video) || "", /内容已变化/);
    assert.equal(index([oldTerminal]).dependency(video),undefined);
});

test("ordinary render uses selected archives even if old video jobs failed, but waits for live jobs and preserves frozen batch gates", () => {
    const failed = job("failed", "segment_video", "failed", "2026-01-01", "clip");
    const render = job("render", "render", "queued", "2026-01-02");
    const index = (rows: JobRow[], ready = true) => new QueueIndex(rows, row => JSON.parse(row.payload_json), undefined, undefined, () => ready);
    assert.equal(index([failed, render]).dependency(render), undefined);
    assert.equal(index([failed, render]).waitsForFailedJob(render, failed), false);
    assert.ok(index([{...failed, status: "running"}, render]).dependency(render));
    assert.ok(index([failed, render], false).dependency(render));
    const hosted = {...render, payload_json: JSON.stringify({episodeRun: {operationId:"one"}, renderTargets:["clip"]})};
    assert.match(index([failed, hosted]).dependency(hosted) || "", /等待本轮/);
});
