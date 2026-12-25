import assert from "node:assert/strict";
import test from "node:test";
import { emptyStoryboardNeedsRequeue, EMPTY_STORYBOARD_REQUEUE_CAP } from "./empty-storyboard.js";

const base = {
    scriptStatus: "succeeded",
    activeScript: false,
    draftShots: 0,
    draftSegments: 0,
    publishedShots: 0,
    publishedSegments: 0,
    hasSourceMaterial: true,
    autoRequeues: 0,
    cap: EMPTY_STORYBOARD_REQUEUE_CAP,
};

test("succeeded script + empty draft/published + source + no active job -> auto requeue", () => {
    assert.equal(emptyStoryboardNeedsRequeue({ ...base }), true);
});

test("active queued/running script suppresses requeue (dedup + in-progress intermediate state)", () => {
    assert.equal(emptyStoryboardNeedsRequeue({ ...base, activeScript: true }), false);
});

test("any non-empty shot/segment count suppresses requeue", () => {
    assert.equal(emptyStoryboardNeedsRequeue({ ...base, draftShots: 34 }), false);
    assert.equal(emptyStoryboardNeedsRequeue({ ...base, draftSegments: 13 }), false);
    assert.equal(emptyStoryboardNeedsRequeue({ ...base, publishedShots: 3 }), false);
    assert.equal(emptyStoryboardNeedsRequeue({ ...base, publishedSegments: 2 }), false);
});

test("missing source material suppresses requeue (empty/abandoned episode, no content decision)", () => {
    assert.equal(emptyStoryboardNeedsRequeue({ ...base, hasSourceMaterial: false }), false);
});

test("archived episode is never auto-requeued", () => {
    assert.equal(emptyStoryboardNeedsRequeue({ ...base, archived: true }), false);
});

test("in-process cap prevents infinite requeue loop", () => {
    assert.equal(emptyStoryboardNeedsRequeue({ ...base, autoRequeues: EMPTY_STORYBOARD_REQUEUE_CAP }), false);
    assert.equal(emptyStoryboardNeedsRequeue({ ...base, autoRequeues: EMPTY_STORYBOARD_REQUEUE_CAP - 1 }), true);
});

test("failed script without assets-loop signal is not auto-requeued (existing retry/manual path)", () => {
    assert.equal(emptyStoryboardNeedsRequeue({ ...base, scriptStatus: "failed" }), false);
});

test("assets repeatedly hitting empty-published sync failure is an alternative trigger", () => {
    // script 不是 succeeded（例如 failed），但 assets 反复撞空镜头表 400：备选信号成立且其余为空+源 -> 补排。
    assert.equal(
        emptyStoryboardNeedsRequeue({ ...base, scriptStatus: "failed", assetsFailedEmptySync: true }),
        true,
    );
    // 没有 assets 空同步信号时，非 succeeded script 不自动补排。
    assert.equal(
        emptyStoryboardNeedsRequeue({ ...base, scriptStatus: "failed", assetsFailedEmptySync: false }),
        false,
    );
});

test("succeeded script but published already has shots is not requeued even if assets failed", () => {
    assert.equal(
        emptyStoryboardNeedsRequeue({ ...base, publishedShots: 5, assetsFailedEmptySync: true }),
        false,
    );
});
