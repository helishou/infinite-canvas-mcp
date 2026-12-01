/** 手动逐段生成入口：服务端闸门校验（审阅/段匹配/预算）后才入队，不让前端直连画布绕过。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DRAMA_PIPELINE_DDL } from "../database-schema.js";
import { DramaPipeline } from "./pipeline.js";
import { PipelineStore } from "./pipeline-store.js";

type TestFn = (name: string, fn: () => void | Promise<void>) => void;
let test: TestFn;
if ((process.env as Record<string, string | undefined>).VITEST) {
    // @ts-ignore vitest 由 npx 临时提供，项目自身不需要该依赖
    test = (await import("vitest")).test as unknown as TestFn;
} else {
    test = (await import("node:test")).default as unknown as TestFn;
}

function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-gen-seg-"));
    const file = path.join(dir, "runtime.sqlite");
    const seed = new DatabaseSync(file);
    seed.exec(DRAMA_PIPELINE_DDL);
    seed.close();
    const store = new PipelineStore(file);
    const pipeline = new DramaPipeline({ store, token: "t", baseUrl: "http://127.0.0.1:9" });
    store.upsert({ dramaId: "d1", status: "running", reviewMode: "every", mediaMode: "auto" });
    return { dir, store, pipeline, close: () => { pipeline.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

function seedPromptJobs(store: PipelineStore, count: number) {
    for (let i = 0; i < count; i += 1) {
        const id = `sp-${i}`;
        store.enqueue({ id, dramaId: "d1", episodeId: "ep1", kind: "segment_prompt", stage: "segment_prompt", dedupeKey: `k-${id}`, payload: { episodeNumber: 1, segmentIndex: i } });
        store.succeed(id, {});
    }
}

function stubProduction(pipeline: DramaPipeline, segments: Array<Record<string, unknown>>, canvasId = "") {
    (pipeline as any).request = async (method: string, url: string) => {
        if (url.includes("/production")) return { production: { revision: 1, draft: { director: { source: { segments } } } } };
        if (url.includes(`/drama/episodes/`)) return { episode: { canvasId }, canvas: canvasId ? { id: canvasId, nodes: [] } : null };
        if (url.includes("/canvas/projects/")) return { nodes: [] };
        return { ok: true };
    };
}

const segments = [
    { id: "seg-a", prompt: "第一位侠客走过长廊", referenceBindings: [{ id: "r1", storageKey: "image:a" }] },
    { id: "seg-b", prompt: "第二位侠客继续前行", referenceBindings: [{ id: "r2", storageKey: "image:b" }] },
];

test("every 模式未 approve：拒绝逐段生成，不建段作业", async () => {
    const f = fixture();
    stubProduction(f.pipeline, segments);
    try {
        await assert.rejects(() => f.pipeline.generateSegments("d1", "ep1", ["seg-a"]), /NEEDS_REVIEW/);
        assert.equal(f.store.listJobs("d1").filter(job => job.kind === "segment_video").length, 0);
    } finally { f.close(); }
});

test("审阅放行后：按段 ID 建作业、跳过无效 ID、提示词为空的段拒绝", async () => {
    const f = fixture();
    stubProduction(f.pipeline, segments);
    seedPromptJobs(f.store, segments.length);
    f.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
    try {
        const result = await f.pipeline.generateSegments("d1", "ep1", ["seg-a", "not-exist"]);
        assert.equal(result.created, 1, "无效段 ID 被忽略");
        const job = f.store.listJobs("d1").find(item => item.kind === "segment_video");
        assert.ok(job);
        assert.equal(Number((f.store.jobPayload(job!).segmentIndex as number)), 0);

        const empty = fixture();
        stubProduction(empty.pipeline, [{ id: "seg-x", prompt: "" }]);
        empty.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
        try {
            await assert.rejects(() => empty.pipeline.generateSegments("d1", "ep1", ["seg-x"]), /SEGMENT_PROMPT_EMPTY/);
        } finally { empty.close(); }
    } finally { f.close(); }
});
