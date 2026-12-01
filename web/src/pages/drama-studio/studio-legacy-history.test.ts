import assert from "node:assert/strict";
import { test } from "node:test";

import { deriveLegacyClipHistory } from "./studio-legacy-history";

const current = new Set(["seg-now"]);
const url = (key: string) => `/media/${key}`;
const h3Segments = [
    {
        nodeId: "h3-1",
        // 当前段：即使有日志也不能出现在遗留列表里。
        segment: { id: "clip-current", productionClipProjection: { targetId: "seg-now" } },
    },
    {
        nodeId: "h3-1",
        segment: {
            id: "clip-old",
            title: "改编前标题",
            productionClipProjection: { targetId: "seg-old" },
            results: [{ storageKey: "video:canvas-kept" }],
        },
    },
    { nodeId: "h3-1", segment: { id: "clip-empty", productionClipProjection: { targetId: "seg-empty" } } },
];
const logs = [
    { id: "log-fail", segmentId: "clip-old", status: "failed", startedAt: "2026-01-01T00:00:00Z", model: "m", outputs: [] },
    { id: "log-ok-1", segmentId: "clip-old", status: "success", startedAt: "2026-01-02T00:00:00Z", model: "m", outputs: [{ storageKey: "video:v1", mimeType: "video/mp4" }] },
    { id: "log-ok-2", segmentId: "clip-old", status: "success", startedAt: "2026-01-03T00:00:00Z", model: "m", outputs: [{ storageKey: "video:v2", mimeType: "video/mp4" }] },
    { id: "log-current", segmentId: "clip-current", status: "success", startedAt: "2026-01-04T00:00:00Z", outputs: [{ storageKey: "video:cur", mimeType: "video/mp4" }] },
];

test("改编前历史只列未绑定当前段且有产物的 H3 Clip", () => {
    const rows = deriveLegacyClipHistory(h3Segments as never, current, logs as never, url);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].clipId, "clip-old");
    assert.equal(rows[0].title, "改编前标题");
    assert.equal(rows[0].targetId, "seg-old");
    assert.deepEqual(rows[0].versions.map((v) => v.version), [2, 1, null, null]);
    assert.deepEqual(rows[0].versions.map((v) => v.storageKey), ["video:v2", "video:v1", "", "video:canvas-kept"]);
    assert.equal(rows[0].versions[3].canvasKept, true);
    assert.equal(rows[0].versions[1].url, "/media/video:v1");
});

test("当前段 id 尚未加载时不把任何 Clip 误判为遗留", () => {
    assert.deepEqual(deriveLegacyClipHistory(h3Segments as never, new Set(), logs as never, url), []);
});

test("没有日志也没有画布留存结果的 Clip 不展示", () => {
    const rows = deriveLegacyClipHistory([h3Segments[2]] as never, current, logs as never, url);
    assert.deepEqual(rows, []);
});
