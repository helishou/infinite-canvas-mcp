import assert from "node:assert/strict";
import test from "node:test";
import { orphanClipSegmentIds } from "./clip-inputs.js";

/**
 * 重拆镜时 syncClips 只 update/add 当前 Clip，旧段会留在画布 H3 节点变成孤儿。
 * 这段判据要从当前 published 的活跃 targetId 集合里找出该删的投影段。
 */
const seg = (id: string, targetId?: string, extra: Record<string, any> = {}) => ({
    id,
    status: "idle",
    ...(targetId ? { productionClipProjection: { targetId, fieldHashes: {} } } : {}),
    ...extra,
});

test("重拆后 targetId 不在当前时间线的投影段识别为孤儿", () => {
    const segments = [
        seg("clip-new-1", "seg-1"),
        seg("clip-new-2", "seg-2"),
        seg("clip-old-1", "seg-old-1"),
        seg("clip-old-2", "seg-old-2"),
    ];
    const orphans = orphanClipSegmentIds(segments, new Set(["seg-1", "seg-2"]));
    assert.deepEqual(orphans.sort(), ["clip-old-1", "clip-old-2"]);
});

test("当前时间线内的段、无投影的手动段都不算孤儿", () => {
    const segments = [
        seg("clip-new-1", "seg-1"),
        seg("clip-manual"), // 手动 H3 段，无 productionClipProjection
    ];
    assert.deepEqual(orphanClipSegmentIds(segments, new Set(["seg-1"])), []);
});

test("有在跑任务的旧段不算孤儿（任务结束前保留）", () => {
    const segments = [
        seg("clip-old-running", "seg-old", { status: "running", runtimeTaskId: "t-1" }),
        seg("clip-old-loading", "seg-old2", { status: "loading" }),
        seg("clip-old-idle", "seg-old3", { status: "idle" }),
    ];
    const orphans = orphanClipSegmentIds(segments, new Set());
    assert.deepEqual(orphans, ["clip-old-idle"]);
});

test("手动改过投影且未被当前 production 取代的旧段保留", () => {
    // fieldHashes 与实际字段不一致 = 手动改过；sourceShotId 不在活跃 shot 集合 = 未被取代
    const segments = [
        seg("clip-manual-edited", "seg-old", {
            prompt: "用户手改的提示词",
            productionClipProjection: { targetId: "seg-old", fieldHashes: { prompt: "stale-hash" } },
        }),
    ];
    assert.deepEqual(orphanClipSegmentIds(segments, new Set(), new Set()), []);
});

test("手动改过的段若其 shot 已被当前 production 重拆取代，仍判孤儿", () => {
    const segments = [
        seg("clip-superseded", "seg-old", {
            prompt: "用户手改过",
            sourceShotId: "shot-1",
            productionClipProjection: { targetId: "seg-old", fieldHashes: { prompt: "stale-hash" } },
        }),
    ];
    assert.deepEqual(orphanClipSegmentIds(segments, new Set(), new Set(["shot-1"])), ["clip-superseded"]);
});
