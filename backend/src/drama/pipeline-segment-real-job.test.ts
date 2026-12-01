/** 段级队列以 drama_pipeline_jobs 真作业为第一真值，state 派生只在没有 job 时兜底。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DRAMA_PIPELINE_DDL } from "../database-schema.js";
import { DramaPipeline, segmentVideoPreflight } from "./pipeline.js";
import { PipelineStore } from "./pipeline-store.js";

type TestFn = (name: string, fn: () => void | Promise<void>) => void;
let test: TestFn;
if ((process.env as Record<string, string | undefined>).VITEST) {
    // @ts-ignore vitest 由 npx 临时提供，项目自身不需要该依赖
    test = (await import("vitest")).test as unknown as TestFn;
} else {
    test = (await import("node:test")).default as unknown as TestFn;
}

test("出片前预检：提示词为空与无效参考绑定要挡住，正常段放行", () => {
    assert.equal(segmentVideoPreflight(null)?.code, "SEGMENT_PROMPT_EMPTY");
    assert.equal(segmentVideoPreflight({ prompt: "  " })?.code, "SEGMENT_PROMPT_EMPTY");
    assert.equal(segmentVideoPreflight({
        prompt: "一位侠客走过长廊",
        referenceBindings: [{ id: "ref-1", enabled: true, storageKey: "", assetId: "", url: "" }],
    })?.code, "SEGMENT_UNKNOWN_REFERENCES");
    assert.equal(segmentVideoPreflight({
        prompt: "一位侠客走过长廊",
        referenceBindings: [{ id: "ref-1", enabled: true, storageKey: "image:real" }, { id: "off", enabled: false }],
    }), null);
});

test("segmentQueue 优先真实段作业：succeeded + taskId 不被派生空状态覆盖", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "segment-real-job-"));
    const file = path.join(dir, "runtime.sqlite");
    const seed = new DatabaseSync(file);
    seed.exec(DRAMA_PIPELINE_DDL);
    seed.close();
    const store = new PipelineStore(file);
    const pipeline = new DramaPipeline({ store, token: "t", baseUrl: "http://127.0.0.1:9" });
    store.upsert({ dramaId: "d1", status: "running", reviewMode: "auto", mediaMode: "auto" });
    try {
        (pipeline as any).request = async (method: string, url: string) => {
            if (url === "/drama/projects/d1/episodes") return { ok: true, episodes: [{ id: "ep1", episodeNumber: 1, canvasId: "" }] };
            if (url === "/drama/episodes/ep1/production") return { ok: true, production: { draft: { director: { source: {
                segments: [{ id: "seg-a", state: {} }],
            } } } } };
            return { ok: true };
        };
        const before = await pipeline.segmentQueue("d1");
        assert.equal(before.length, 0, "从未提交过、没有状态的段不占队列");

        (pipeline as any).upsertSegmentJob({ dramaId: "d1", episodeId: "ep1", episodeNumber: 1, index: 0,
            segmentId: "seg-a", kind: "segment_video", status: "succeeded", runtimeTaskId: "task-real" });
        (pipeline as any).segmentQueueCache.clear(); // 5s 只读缓存：真作业落地后必须让下一轮重新派生
        const after = await pipeline.segmentQueue("d1");
        const video = after.find(row => row.kind === "video");
        assert.ok(video, "真实段作业出现后段行应可见");
        assert.equal(video.status, "succeeded");
        assert.equal(video.runtimeTaskId, "task-real");
        assert.equal(video.segmentId, "seg-a");
    } finally { pipeline.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
