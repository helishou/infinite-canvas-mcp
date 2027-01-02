/** 手动逐段生成入口：服务端闸门校验（审阅/段匹配/预算）后才入队，不让前端直连画布绕过。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DRAMA_PIPELINE_DDL, DRAMA_OPERATION_RECEIPTS_DDL } from "../database-schema.js";
import { executeClaim } from "./pipeline/execution.js";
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

function fixture(modelsReady = false) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-gen-seg-"));
    const file = path.join(dir, "runtime.sqlite");
    const seed = new DatabaseSync(file);
    seed.exec(DRAMA_PIPELINE_DDL+DRAMA_OPERATION_RECEIPTS_DDL);
    seed.close();
    const store = new PipelineStore(file);
    const pipeline = new DramaPipeline({ store, token: "t", baseUrl: "http://127.0.0.1:9",
        ...(modelsReady ? { resolveTextModel: () => "test-text", resolveImageModel: () => "test-image" } : {}),
    });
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

function stubProduction(pipeline: DramaPipeline, segments: Array<Record<string, unknown>>, canvasIdOrOptions: string | { canvasId?: string; canvasSegments?: Array<Record<string, unknown>> } = "canvas-1") {
    const canvasId = typeof canvasIdOrOptions === "string" ? canvasIdOrOptions : (canvasIdOrOptions.canvasId ?? "canvas-1");
    // 默认画布段与制作稿段一一对应（prompt/bindings 同源、targetId 桥接），与既有用例入队前 resolve 同口径；
    // 需要「制作稿空、画布非空」等分岔时显式传 canvasSegments 覆盖。
    const canvasSegments = (typeof canvasIdOrOptions !== "string" && canvasIdOrOptions.canvasSegments)
        ? canvasIdOrOptions.canvasSegments
        : segments.map(segment => ({
            id: `canvas-${String(segment.id || "")}`,
            prompt: segment.prompt ?? "",
            referenceBindings: segment.referenceBindings ?? [],
            productionClipProjection: { targetId: segment.id },
        }));
    (pipeline as any).request = async (method: string, url: string) => {
        if (url.includes("/production")) return { production: { revision: 1, draft: { director: { source: { segments } } } } };
        if (url.includes(`/drama/episodes/`)) return { episode: { canvasId }, canvas: canvasId ? { id: canvasId, nodes: [] } : null };
        if (url.includes("/canvas/projects/")) return { project: { nodes: canvasId ? [{ id: "node-1", metadata: { segments: canvasSegments } }] : [] } };
        return { ok: true };
    };
}

async function executeVideo(f: ReturnType<typeof fixture>, key: string, pipeline = f.pipeline) {
    const job = f.store.claimById(key)!;
    assert.ok(job);
    await executeClaim(job, {
        store: f.store,
        execute: () => (pipeline as any).runSegmentVideo("ep1", job),
        ownsClaim: () => true,
        afterCommit: () => {},
    });
    return JSON.parse(f.store.job(key)!.attempts_json).at(-1)?.result;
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

/** 段视频作业 key 与 pipeline.segmentJobKey 同构：`${dramaId}:${episodeId}:${kind}:${index}`。 */
function segmentVideoKey(index = 0) {
    return `d1:ep1:segment_video:${index}`;
}

function targetKey(id: string) { return `d1:ep1:segment_video:target:${id}`; }

function snapshot(targetId: string, segmentId: string, idempotencyKey: string) {
    return { targetId, requestedMs: 0, storageKey: "", command: { operation: "h3-run", mode: "video",
        projectId: "canvas-1", nodeId: "node-1", segmentId, segmentIds: [segmentId], idempotencyKey } };
}

function h3Task(input: Record<string, any>, status = "succeeded", extra = {}) {
    return { id: input.idempotencyKey, kind: "canvas-h3-run", input, status, ...extra };
}

function seedSegmentVideoJob(store: PipelineStore, input: { status: "queued" | "succeeded"; canvasSegmentId?: string }) {
    const key = segmentVideoKey(0);
    store.enqueue({
        id: key, dramaId: "d1", episodeId: "ep1", kind: "segment_video", stage: "segment_video", priority: 0, dedupeKey: key,
        label: "第1集 · 段 1 · 视频",
        payload: { episodeId: "ep1", episodeNumber: 1, segmentIndex: 0, segmentId: "seg-a", canvasSegmentId: input.canvasSegmentId ?? "canvas-seg-a" },
    });
    if (input.status === "succeeded") store.succeed(key, {});
    return key;
}

test("已 succeeded 的段再次生成：requeue 重排队（created=1、reused=0、job 变 queued），不再误报已在队列中", async () => {
    const f = fixture();
    stubProduction(f.pipeline, segments);
    const key = seedSegmentVideoJob(f.store, { status: "succeeded" });
    f.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
    try {
        const result = await f.pipeline.generateSegments("d1", "ep1", ["seg-a"]);
        assert.equal(result.created, 1, "succeeded 段应计 created（走 requeue），不是 reused");
        assert.equal(result.reused, 0, "succeeded 段不应计 reused");
        const job = f.store.job(key);
        assert.ok(job);
        assert.equal(job!.status, "queued", "requeue 后作业应回到 queued 等调度");
        assert.equal(job!.attempt, 0, "requeueForRetry 应重置 attempt");
        // payload 不动：segmentIndex/segmentId/canvasSegmentId 保持原样（执行层凭此定位段）。
        const payload = f.store.jobPayload(job!);
        assert.equal(Number(payload.segmentIndex), 0);
        assert.equal(String(payload.segmentId), "seg-a");
        assert.equal(String(payload.canvasSegmentId), "canvas-seg-a");
    } finally { f.close(); }
});

test("queued 普通作业也重验当前画布，失效时给可操作原因且不重复提交", async () => {
    const f = fixture();
    stubProduction(f.pipeline, segments, { canvasId: "" });
    const key = seedSegmentVideoJob(f.store, { status: "queued" });
    f.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
    try {
        await assert.rejects(f.pipeline.generateSegments("d1", "ep1", ["seg-a"]), /NO_CANVAS/);
        assert.equal(f.store.listJobs("d1").filter(row => row.kind === "segment_video").length, 1);
        assert.equal(f.store.job(key)?.status, "queued");
    } finally { f.close(); }
});

test("制作稿段 prompt 为空、画布段 prompt 非空：入队预检读画布段，created=1 不误杀", async () => {
    const f = fixture();
    // 正式 Prompt 按设计不回写制作稿段（连 prompt 键都没有）；真值只在画布段 clip.prompt。
    stubProduction(f.pipeline, [{ id: "seg-a" }], {
        canvasSegments: [{
            id: "canvas-seg-a",
            prompt: "画布段正式提示词（数千字组装结果）",
            referenceBindings: [{ id: "r1", storageKey: "image:a" }],
            productionClipProjection: { targetId: "seg-a" },
        }],
    });
    const key = seedSegmentVideoJob(f.store, { status: "succeeded", canvasSegmentId: "canvas-seg-a" });
    f.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
    try {
        const result = await f.pipeline.generateSegments("d1", "ep1", ["seg-a"]);
        assert.equal(result.created, 1, "画布段 prompt 非空应走 requeue，不再 SEGMENT_PROMPT_EMPTY");
        assert.equal(result.reused, 0);
        assert.equal(f.store.job(key)?.status, "queued");
    } finally { f.close(); }
});

test("制作稿段 prompt 为空、画布段 prompt 也为空：仍报 SEGMENT_PROMPT_EMPTY（真空仍挡、不入队）", async () => {
    const f = fixture();
    stubProduction(f.pipeline, [{ id: "seg-a" }], {
        canvasSegments: [{
            id: "canvas-seg-a",
            prompt: "   ",
            referenceBindings: [],
            productionClipProjection: { targetId: "seg-a" },
        }],
    });
    const key = seedSegmentVideoJob(f.store, { status: "succeeded", canvasSegmentId: "canvas-seg-a" });
    f.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
    try {
        await assert.rejects(() => f.pipeline.generateSegments("d1", "ep1", ["seg-a"]), /GENERATE_SEGMENTS_SEGMENT_PROMPT_EMPTY/);
        assert.equal(f.store.job(key)?.status, "succeeded", "预检失败应不 requeue（顺序：先 resolve+preflight，后 requeue/enqueue）");
    } finally { f.close(); }
});

test("payload.canvasSegmentId 为空时 resolve 定位画布段（复用同一次 resolve 写回 payload），制作稿空不误杀", async () => {
    const f = fixture();
    stubProduction(f.pipeline, [{ id: "seg-a" }], {
        canvasSegments: [{
            id: "canvas-seg-a",
            prompt: "画布段正式提示词",
            referenceBindings: [{ id: "r1", storageKey: "image:a" }],
            productionClipProjection: { targetId: "seg-a" },
        }],
    });
    const key = seedSegmentVideoJob(f.store, { status: "succeeded", canvasSegmentId: "" });
    f.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
    try {
        const result = await f.pipeline.generateSegments("d1", "ep1", ["seg-a"]);
        assert.equal(result.created, 1);
        assert.equal(String(f.store.jobPayload(f.store.job(key)!).canvasSegmentId), "canvas-seg-a", "resolve 到的画布段 id 应写回 payload 再 requeue");
        assert.equal(f.store.job(key)?.status, "queued");
    } finally { f.close(); }
});

test("本集未绑画布时入队预检区分报错：GENERATE_SEGMENTS_NO_CANVAS，不回退制作稿段 prompt", async () => {
    const f = fixture();
    stubProduction(f.pipeline, segments, { canvasId: "" });
    f.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
    try {
        await assert.rejects(() => f.pipeline.generateSegments("d1", "ep1", ["seg-a"]), /GENERATE_SEGMENTS_NO_CANVAS/);
        assert.equal(f.store.listJobs("d1").filter(job => job.kind === "segment_video").length, 0, "未绑画布不应 enqueue");
    } finally { f.close(); }
});

test("画布找不到对应段时入队预检区分报错：GENERATE_SEGMENTS_CANVAS_SEGMENT_NOT_FOUND，不回退制作稿段 prompt", async () => {
    const f = fixture();
    stubProduction(f.pipeline, segments, { canvasSegments: [] });
    f.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
    try {
        await assert.rejects(() => f.pipeline.generateSegments("d1", "ep1", ["seg-a"]), /GENERATE_SEGMENTS_CANVAS_SEGMENT_NOT_FOUND/);
        assert.equal(f.store.listJobs("d1").filter(job => job.kind === "segment_video").length, 0, "画布无对应段时不应 enqueue");
    } finally { f.close(); }
});

test("succeeded 且 payload.canvasSegmentId 为空：重新 resolve 并写回 payload 后 requeue，避免 SEGMENT_VIDEO_NO_ID", async () => {
    const f = fixture();
    stubProduction(f.pipeline, segments, "canvas-1");
    const key = seedSegmentVideoJob(f.store, { status: "succeeded", canvasSegmentId: "" });
    // 入队预检现在读画布段真值（旧实现只对制作稿段预检）：补齐画布段投影（含 prompt）供 resolve 命中并过预检。
    const original = (f.pipeline as any).request as (method: string, url: string) => Promise<unknown>;
    (f.pipeline as any).request = async (method: string, url: string) => {
        if (url.includes("/canvas/projects/")) {
            return { project: { nodes: [{ id: "node-1", metadata: { segments: [{ id: "canvas-seg-a", prompt: "第一位侠客走过长廊", referenceBindings: [{ id: "r1", storageKey: "image:a" }], productionClipProjection: { targetId: "seg-a" } }] } }] } };
        }
        return original(method, url);
    };
    f.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
    try {
        const result = await f.pipeline.generateSegments("d1", "ep1", ["seg-a"]);
        assert.equal(result.created, 1);
        assert.equal(result.reused, 0);
        const job = f.store.job(key);
        assert.ok(job);
        assert.equal(job!.status, "queued");
        assert.equal(String(f.store.jobPayload(job!).canvasSegmentId), "canvas-seg-a", "空 canvasSegmentId 应 resolve 后写回 payload");
        assert.equal(String(f.store.jobPayload(job!).segmentId), "seg-a", "原 payload 其余字段保持不变");
    } finally { f.close(); }
});

// ── 回归：第4集 idx=2 段重拆后旧 segmentId 过期，复活行须同步 payload 映射，否则孤儿对账立刻作废 ──

const orphanCurrentSegments = [
    { id: "seg-0", prompt: "", referenceBindings: [] },
    { id: "seg-1", prompt: "", referenceBindings: [] },
    { id: "seg-new", prompt: "" },
];

const orphanCanvasSegments = [
    { id: "canvas-old", prompt: "旧画布段提示词（非空）", referenceBindings: [{ id: "r-old", storageKey: "image:old" }], productionClipProjection: { targetId: "clip-old" } },
    { id: "canvas-seg-new", prompt: "当前画布段提示词（非空）", referenceBindings: [{ id: "r-new", storageKey: "image:new" }], productionClipProjection: { targetId: "seg-new" } },
];

function seedStaleSegmentVideoJob(store: PipelineStore, index: number, status: "succeeded" | "failed") {
    const key = `d1:ep1:segment_video:${index}`;
    store.enqueue({
        id: key, dramaId: "d1", episodeId: "ep1", kind: "segment_video", stage: "segment_video", priority: 0, dedupeKey: key,
        label: `第1集 · 段 ${index + 1} · 视频`,
        payload: { episodeId: "ep1", episodeNumber: 1, segmentIndex: index, segmentId: "clip-old", canvasSegmentId: "canvas-old" },
    });
    if (status === "succeeded") store.succeed(key, {});
    else store.fail(key, "stale failure");
    return key;
}

test("新 Clip 占用同一位置不会继承历史段作业，孤儿对账不取消新行", async () => {
    const f = fixture();
    stubProduction(f.pipeline, orphanCurrentSegments, { canvasSegments: orphanCanvasSegments });
    const key = seedStaleSegmentVideoJob(f.store, 2, "succeeded");
    f.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
    try {
        const old = f.store.job(key);
        assert.equal((await f.pipeline.generateSegments("d1", "ep1", ["seg-new"])).created, 1);
        const fresh = f.store.job(targetKey("seg-new"))!;
        assert.equal(fresh.status, "queued");
        assert.equal(f.store.jobPayload(fresh).canvasSegmentId, "canvas-seg-new");
        assert.equal(f.store.jobPayload(fresh).segmentIndex, 2);
        assert.deepEqual(f.store.job(key), old);
        const original = (f.pipeline as any).request;
        (f.pipeline as any).request = async (method: string, url: string) => url.includes("/drama/projects/d1/episodes")
            ? { episodes: [{ id: "ep1" }] } : original(method, url);
        await (f.pipeline as any).reconcileOrphanQueuedJobs("d1");
        assert.equal(f.store.job(fresh.id)?.status, "queued");
    } finally { f.close(); }
});

test("旧行 canvasSegmentId 过期指向相邻段：点段1按 targetId 精确命中段1画布段，不生成段2", async () => {
    const f = fixture();
    const canvasSegA = { id: "canvas-seg-a", prompt: "段1画布提示词", referenceBindings: [{ id: "r1", storageKey: "image:a" }], productionClipProjection: { targetId: "seg-a" } };
    const canvasSegB = { id: "canvas-seg-b", prompt: "段2画布提示词", referenceBindings: [{ id: "r2", storageKey: "image:b" }], productionClipProjection: { targetId: "seg-b" } };
    stubProduction(f.pipeline, segments, { canvasSegments: [canvasSegA, canvasSegB] });
    // index=0 的旧行 payload.segmentId/canvasSegmentId 都已过期指向 seg-b（模拟段重拆后错位一格）
    const key = segmentVideoKey(0);
    f.store.enqueue({ id: key, dramaId: "d1", episodeId: "ep1", kind: "segment_video", stage: "segment_video", priority: 0, dedupeKey: key, label: "第1集 · 段 2 · 视频", payload: { episodeId: "ep1", episodeNumber: 1, segmentIndex: 0, segmentId: "seg-b", canvasSegmentId: "canvas-seg-b" } });
    f.store.succeed(key, {});
    f.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
    let submitted: Record<string, any> = {};
    const original = (f.pipeline as any).request as (method: string, url: string, body?: unknown) => Promise<unknown>;
    (f.pipeline as any).request = async (method: string, url: string, body?: unknown) => {
        if (method === "POST" && url.includes("/canvas/generation")) { submitted = body as Record<string, any>; return { taskId: (body as any).idempotencyKey }; }
        if (url.startsWith("/tasks/")) return { task: h3Task(submitted, "succeeded", { result: { media: { storageKey: "video:seg1", durationMs: 3000 } } }) };
        if (url.includes("/production")) return original(method, url, body);
        if (url.includes(`/drama/episodes/`)) return { episode: { canvasId: "canvas-1" }, canvas: { id: "canvas-1", nodes: [{ id: "node-1", metadata: { segments: [canvasSegA, canvasSegB] } }] } };
        return original(method, url, body);
    };
    try {
        const result = await f.pipeline.generateSegments("d1", "ep1", ["seg-a"]);
        assert.equal(result.created, 1);
        assert.equal(f.store.jobPayload(f.store.job(key)!).segmentId, "seg-b");
        const payload = f.store.jobPayload(f.store.job(targetKey("seg-a"))!);
        assert.equal(String(payload.segmentId), "seg-a", "复活行 segmentId 应同步为本次请求的制作段");
        assert.equal(String(payload.canvasSegmentId), "canvas-seg-a", "canvasSegmentId 应按 targetId 精确命中段1，禁止残留段2旧映射");
        const exec = await executeVideo(f, targetKey("seg-a"));
        assert.equal(submitted.segmentId, "canvas-seg-a", "h3-run 应提交段1画布段，不是段2");
        assert.notEqual(exec.reused, true);
    } finally { f.close(); }
});

test("自动扇出不把旧槽位的失败任务及冻结命令嫁接给替换段", async () => {
    const f = fixture();
    stubProduction(f.pipeline, orphanCurrentSegments, { canvasSegments: orphanCanvasSegments });
    const key = seedStaleSegmentVideoJob(f.store, 2, "failed");
    const videoSubmission = snapshot("clip-old", "canvas-old", "frozen-old");
    f.store.setJobRecovery(key, { videoSubmission });
    try {
        const fanoutJob = { id: "ep1-video", drama_id: "d1", episode_id: "ep1", kind: "video", stage: "video" };
        const result = await (f.pipeline as any).fanoutSegmentJobs("ep1", "d1", fanoutJob, "segment_video");
        assert.equal(result.revived, 0);
        const fresh = f.store.job(targetKey("seg-new"))!;
        assert.equal(fresh.status, "queued");
        assert.equal(f.store.jobPayload(fresh).canvasSegmentId, "canvas-seg-new");
        assert.equal(f.store.jobPayload(fresh).videoSubmission, undefined);
        assert.equal(f.store.job(key)?.status, "failed");
        assert.deepEqual(f.store.jobPayload(f.store.job(key)!).videoSubmission, videoSubmission);
    } finally { f.close(); }
});

// ── 回归：第4集「需重新生成」手动重拍被执行层复用分支静默吞掉 ──
// 画布段已有成片且 inputOutdated!==true（旧调度复用形态）时，手动请求必须带
// payload.manualForceRegenerate=true 落行；runSegmentVideo 见标记跳过复用、真调 h3-run；
// 成功收口清标记；自动扇出复活清标记（自动重试仍受复用保护）；queued 已在队时补标记；running 不补。

test("手动重拍 succeeded 段（画布段已有成片且 inputOutdated 未标）：payload.manualForceRegenerate=true 落行，执行跳过复用真调 h3-run 并清标记", async () => {
    const f = fixture();
    const canvasSegment = {
        id: "canvas-seg-a", prompt: "第一位侠客走过长廊", referenceBindings: [{ id: "r1", storageKey: "image:a" }],
        productionClipProjection: { targetId: "seg-a" }, resultStorageKey: "video:old", inputOutdated: false,
    };
    const adjacent = { id: "canvas-seg-b", productionClipProjection: { targetId: "seg-b" }, megapixels: 0.4 };
    stubProduction(f.pipeline, segments, { canvasSegments: [canvasSegment, adjacent] });
    const key = seedSegmentVideoJob(f.store, { status: "succeeded", canvasSegmentId: "canvas-seg-a" });
    f.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
    let h3RunCalls = 0;
    let submitted: Record<string, any> = {};
    let scopedPatchCalls = 0;
    const original = (f.pipeline as any).request as (method: string, url: string, body?: unknown) => Promise<unknown>;
    (f.pipeline as any).request = async (method: string, url: string, body?: unknown) => {
        if (method === "POST" && url.endsWith("/ops")) scopedPatchCalls++;
        if (method === "POST" && url.includes("/canvas/generation")) {
            h3RunCalls += 1;
            submitted = body as Record<string, any>;
            const params = (body as { params: Record<string, unknown> }).params;
            assert.deepEqual([params.size, params.width, params.height], ["1600x896", 1600, 896]);
            assert.equal((body as Record<string, unknown>)?.forceRegenerate, true, "手动重拍应硬重拍（forceRegenerate:true）");
            assert.equal((body as Record<string, unknown>)?.skipCompleted, false);
            return { taskId: (body as any).idempotencyKey };
        }
        if (url.startsWith("/tasks/")) return { task: h3Task(submitted, "succeeded", { result: { media: { storageKey: "video:new", durationMs: 3000 } } }) };
        if (url.includes("/production")) return original(method, url, body);
        if (url.includes(`/drama/episodes/`)) return { episode: { canvasId: "canvas-1" }, canvas: { id: "canvas-1", nodes: [{ id: "node-1", metadata: { segments: [canvasSegment, adjacent] } }] } };
        return original(method, url, body);
    };
    try {
        await f.pipeline.updateOptions("d1", { videoResolution: "900p", videoAspectRatio: "16:9" });
        await assert.rejects(() => f.pipeline.updateOptions("d1", { videoAspectRatio: "9:16" }), /ASPECT_LOCKED/);
        const result = await f.pipeline.generateSegments("d1", "ep1", ["seg-a"]);
        assert.equal(result.created, 1);
        assert.equal(result.reused, 0);
        const job = f.store.job(key);
        assert.ok(job);
        assert.equal(job!.status, "queued");
        assert.equal(f.store.jobPayload(job!).manualForceRegenerate, true, "手动强制标记必须落 payload（manualForceRegenerate）");

        // 驱动执行层：带标记 → 不走 reused 分支，真调 /canvas/generation。
        const exec = await executeVideo(f, job!.id);
        assert.notEqual(exec.reused, true, "带 manualForceRegenerate 不得返回 reused");
        assert.equal(h3RunCalls, 1, "带标记应真调一次 h3-run");
        assert.equal(scopedPatchCalls, 0, "单段的剧目档位只用于此次任务，不覆盖 H3 保存值");
        assert.equal(f.store.jobPayload(f.store.job(key)!).manualForceRegenerate, false, "成功收口应清标记，防后续自动路径误当手动强制");
    } finally { f.close(); }
});

test("手动新建段作业（无既有行）：enqueue payload 带 manualForceRegenerate=true", async () => {
    const f = fixture();
    stubProduction(f.pipeline, segments);
    seedPromptJobs(f.store, segments.length);
    f.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
    try {
        const result = await f.pipeline.generateSegments("d1", "ep1", ["seg-a"]);
        assert.equal(result.created, 1);
        const job = f.store.listJobs("d1").find(item => item.kind === "segment_video");
        assert.ok(job);
        assert.equal(job!.status, "queued");
        assert.equal(f.store.jobPayload(job!).manualForceRegenerate, true, "新建行 payload 应带 manualForceRegenerate=true");
    } finally { f.close(); }
});

test("自动复用由 H3 确认指纹，空计划不计费、不登记新版本", async () => {
    const f = fixture();
    const canvasSegment = {
        id: "canvas-seg-a", prompt: "第一位侠客走过长廊", referenceBindings: [{ id: "r1", storageKey: "image:a" }],
        productionClipProjection: { targetId: "seg-a" }, resultStorageKey: "video:old", inputOutdated: false,
    };
    stubProduction(f.pipeline, segments, { canvasSegments: [canvasSegment] });
    const key = seedSegmentVideoJob(f.store, { status: "queued", canvasSegmentId: "canvas-seg-a" });
    let h3RunCalls = 0;
    let submitted: Record<string, any> = {};
    const original = (f.pipeline as any).request as (method: string, url: string, body?: unknown) => Promise<unknown>;
    (f.pipeline as any).request = async (method: string, url: string, body?: unknown) => {
        if (method === "POST" && url === "/canvas/generation") {
            h3RunCalls += 1;
            submitted = body as Record<string, any>;
            const command = body as Record<string, unknown>;
            assert.deepEqual(command.segmentIds, ["canvas-seg-a"]);
            assert.equal(command.skipCompleted, true);
            assert.equal(command.forceRegenerate, false);
            return { taskId: command.idempotencyKey };
        }
        if (url.startsWith("/tasks/")) return { task: h3Task(submitted, "succeeded", { result: { plans: [] } }) };
        if (url.includes("/takes/")) assert.fail("must not create a new take");
        if (url.includes(`/drama/episodes/`)) return { episode: { canvasId: "canvas-1" }, canvas: { id: "canvas-1", nodes: [{ id: "node-1", metadata: { segments: [canvasSegment] } }] } };
        return original(method, url, body);
    };
    try {
        const exec = await executeVideo(f, key);
        assert.equal(exec.reused, true, "无标记仍应命中复用分支");
        assert.equal(exec.storageKey, "video:old");
        assert.equal(h3RunCalls, 1, "必须用相同的 H3 规划口径确认可复用");
        assert.equal(f.pipeline.budgetOf("d1").spentMicrocredits, 0);
    } finally { f.close(); }
});

test("手动点击已 queued 的段：补 manualForceRegenerate=true（不是 reused 跳过），仍计 reused=1", async () => {
    const f = fixture();
    stubProduction(f.pipeline, segments);
    const key = seedSegmentVideoJob(f.store, { status: "queued", canvasSegmentId: "canvas-seg-a" });
    f.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
    try {
        const result = await f.pipeline.generateSegments("d1", "ep1", ["seg-a"]);
        assert.equal(result.created, 0);
        assert.equal(result.reused, 1);
        const job = f.store.job(key);
        assert.ok(job);
        assert.equal(job!.status, "queued");
        assert.equal(f.store.jobPayload(job!).manualForceRegenerate, true, "queued 行应补上手动强制标记");
    } finally { f.close(); }
});

test("手动点击 running 的段：不补标记、reused=1 且 skippedRunning=1 可区分", async () => {
    const f = fixture();
    stubProduction(f.pipeline, segments);
    const key = seedSegmentVideoJob(f.store, { status: "queued", canvasSegmentId: "canvas-seg-a" });
    // markRunning 只在 status='running' 时更新（claim 路径）；测试直接置 running 模拟已派发占用。
    f.store.markRunning(key, "task-running-1");
    if (f.store.job(key)?.status !== "running") {
        const db = (f.store as any).db;
        db.prepare("UPDATE drama_pipeline_jobs SET status='running', task_id=? WHERE id=?").run("task-running-1", key);
    }
    assert.equal(f.store.job(key)?.status, "running");
    f.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
    try {
        const result = await f.pipeline.generateSegments("d1", "ep1", ["seg-a"]);
        assert.equal(result.created, 0);
        assert.equal(result.reused, 1);
        assert.equal(result.skippedRunning, 1, "running 无法补标记，须以 skippedRunning 与 queued 补标记区分");
        assert.ok(f.store.jobPayload(f.store.job(key)!).manualForceRegenerate !== true, "running 行不得补标记");
    } finally { f.close(); }
});

test("自动扇出复活带旧手动标记的 failed 行：清 manualForceRegenerate（自动重试仍受复用保护）", async () => {
    const f = fixture();
    stubProduction(f.pipeline, orphanCurrentSegments, { canvasSegments: orphanCanvasSegments });
    const key = "d1:ep1:segment_video:2";
    f.store.enqueue({
        id: key, dramaId: "d1", episodeId: "ep1", kind: "segment_video", stage: "segment_video", priority: 0, dedupeKey: key,
        label: "第1集 · 段 3 · 视频",
        payload: { episodeId: "ep1", episodeNumber: 1, segmentIndex: 2, segmentId: "seg-new", canvasSegmentId: "canvas-seg-new", manualForceRegenerate: true },
    });
    f.store.fail(key, "manual attempt failed");
    try {
        const fanoutJob = { id: "ep1-video", drama_id: "d1", episode_id: "ep1", kind: "video", stage: "video" };
        const result = await (f.pipeline as any).fanoutSegmentJobs("ep1", "d1", fanoutJob, "segment_video");
        assert.equal(result.revived, 1);
        const payload = f.store.jobPayload(f.store.job(key)!);
        assert.ok(payload.manualForceRegenerate !== true, "自动扇出复活必须清掉手动强制标记");
        assert.equal(payload.manualForceRegenerate, false, "setJobRecovery 按字段合并，须显式写 false");
        assert.equal(f.store.job(key)?.status, "queued");
    } finally { f.close(); }
});

test("多个 Clip 同时用剧目档位排队：真实请求各自绑定，不争抢画布保存 revision", async () => {
    const f = fixture();
    const canvasSegments = segments.map(segment => ({
        ...segment, id: `canvas-${segment.id}`, productionClipProjection: { targetId: segment.id },
        selectedVideoModelFieldValues: { fixture: { width: 864, height: 480 } },
    }));
    stubProduction(f.pipeline, segments, { canvasSegments });
    f.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
    const original = (f.pipeline as any).request as (method: string, url: string, body?: unknown) => Promise<unknown>;
    const submitted: Array<{ idempotencyKey: string; nodeId: string; segmentId: string; params: { size: string; width: number; height: number } }> = [];
    const canvas = { id: "canvas-1", nodes: [{ id: "node-1", metadata: { segments: canvasSegments } }] };
    (f.pipeline as any).request = async (method: string, url: string, body?: unknown) => {
        if (method === "POST" && url.endsWith("/ops")) throw new Error("不应为独立段的档位占用画布 revision");
        if (method === "POST" && url === "/canvas/generation") {
            submitted.push(body as typeof submitted[number]);
            return { taskId: (body as any).idempotencyKey };
        }
        if (url.startsWith("/tasks/")) return { task: h3Task(submitted.find(command => command.idempotencyKey === url.split("/").at(-1))!) };
        if (url === "/drama/episodes/ep1") return { episode: { canvasId: canvas.id }, canvas };
        return original(method, url, body);
    };
    try {
        await f.pipeline.updateOptions("d1", { videoResolution: "1080p" });
        (f.pipeline as any).runOptions.set("d1", { videoResolution: "1080p", videoAspectRatio: "9:16" });
        const enqueued = await f.pipeline.generateSegments("d1", "ep1", segments.map(segment => segment.id));
        assert.equal(enqueued.created, 2);
        const jobs = f.store.listJobs("d1").filter(job => job.kind === "segment_video");
        await Promise.all(jobs.map(job => executeVideo(f, job.id)));
        assert.deepEqual(submitted.map(({ nodeId, segmentId, params }) =>
            [nodeId, segmentId, params.size, params.width, params.height]).sort(), [
            ["node-1", "canvas-seg-a", "1088x1920", 1088, 1920],
            ["node-1", "canvas-seg-b", "1088x1920", 1088, 1920],
        ]);
        assert.deepEqual(canvasSegments.map(segment => segment.selectedVideoModelFieldValues.fixture), [{ width: 864, height: 480 }, { width: 864, height: 480 }]);
    } finally { f.close(); }
});

test("H3 已受理但响应断开：重领沿用原命令及任务号，即使分辨率已修改也不重复提交", async () => {
    const f = fixture();
    const target = { id: "canvas-seg-a", prompt: "test", productionClipProjection: { targetId: "seg-a" } };
    const key = seedSegmentVideoJob(f.store, { status: "queued", canvasSegmentId: target.id });
    f.store.setJobRecovery(key, { manualForceRegenerate: true });
    const accepted = new Map<string, unknown>();
    const commands: Array<Record<string, any>> = [];
    let disconnect = true;
    const handle = async (method: string, url: string, body?: unknown) => {
        if (url === "/drama/episodes/ep1") return { canvas: { id: "canvas-1", nodes: [{ id: "node-1", metadata: { segments: [target] } }] } };
        if (method === "POST" && url === "/canvas/generation") {
            const command = body as Record<string, any>;
            assert.deepEqual(f.store.jobPayload(f.store.job(key)!).videoSubmission, {
                targetId: "seg-a", command, requestedMs: 0, storageKey: "",
            });
            const id = command.idempotencyKey;
            assert.ok(id);
            commands.push(structuredClone(command));
            if (!accepted.has(id)) accepted.set(id, h3Task(command, "succeeded", { result: { plans: [{ segmentId: target.id }] } }));
            if (disconnect) throw new Error("fetch failed");
            return { taskId: id };
        }
        if (url.startsWith("/tasks/")) return { task: accepted.get(url.split("/").at(-1)!) };
        return { ok: true };
    };
    const restarted = new DramaPipeline({ store: f.store, token: "t", baseUrl: "http://127.0.0.1:9" });
    try {
        (f.pipeline as any).request = handle;
        (f.pipeline as any).runOptions.set("d1", { videoResolution: "900p" });
        assert.equal(await executeVideo(f, key), undefined);
        assert.equal(f.store.job(key)!.status, "queued");
        disconnect = false;
        (restarted as any).request = handle;
        (restarted as any).runOptions.set("d1", { videoResolution: "1080p" });
        assert.ok((await executeVideo(f, key, restarted)).taskId);
        assert.equal(commands.length, 1);
        assert.equal(accepted.size, 1);
        assert.equal(f.store.jobPayload(f.store.job(key)!).videoSubmission, undefined);
    } finally { restarted.stop(); f.close(); }
});

test("已核实 H3 任务失败后才退役提交键；下一次尝试使用新键", async () => {
    const f = fixture();
    const target = { id: "canvas-seg-a", prompt: "test", productionClipProjection: { targetId: "seg-a" } };
    const key = seedSegmentVideoJob(f.store, { status: "queued", canvasSegmentId: target.id });
    const accepted: Record<string, any>[] = [];
    (f.pipeline as any).request = async (method: string, url: string, body?: unknown) => {
        if (url === "/drama/episodes/ep1") return { canvas: { id: "canvas-1", nodes: [{ id: "node-1", metadata: { segments: [target] } }] } };
        if (method === "POST" && url === "/canvas/generation") {
            const id = String((body as any).idempotencyKey);
            accepted.push(body as Record<string, any>);
            return { taskId: id };
        }
        if (url.startsWith("/tasks/")) {
            const id = url.split("/").at(-1);
            return { task: h3Task(accepted.find(command => command.idempotencyKey === id)!, accepted.length === 1 ? "failed" : "succeeded", { error: "provider failure" }) };
        }
        return { ok: true };
    };
    try {
        assert.equal(await executeVideo(f, key), undefined);
        const readyForRetry = f.store.job(key)!;
        assert.equal(readyForRetry.status, "queued");
        assert.equal(readyForRetry.task_id, null);
        assert.equal(f.store.jobPayload(readyForRetry).videoSubmission, undefined);
        assert.ok((await executeVideo(f, key)).taskId);
        assert.equal(accepted.length, 2);
        assert.notEqual(accepted[0].idempotencyKey, accepted[1].idempotencyKey);
    } finally { f.close(); }
});

test("进程在接收回执前退出：恢复器直接按持久化提交键收敛，不 POST", async () => {
    const f = fixture();
    const key = seedSegmentVideoJob(f.store, { status: "queued", canvasSegmentId: "canvas-seg-a" });
    assert.ok(f.store.claimById(key));
    const videoSubmission = snapshot("seg-a", "canvas-seg-a", "original-h3-task");
    f.store.setJobRecovery(key, { videoSubmission });
    let status = "running";
    (f.pipeline as any).request = async (method: string, url: string) => {
        assert.equal(method, "GET");
        assert.equal(url, "/tasks/original-h3-task");
        return { task: h3Task(videoSubmission.command, status) };
    };
    try {
        await (f.pipeline as any).reconcileRunningJobs("d1");
        assert.equal(f.store.job(key)!.task_id, "original-h3-task");
        status = "succeeded";
        await (f.pipeline as any).reconcileRunningJobs("d1");
        assert.equal(f.store.job(key)!.status, "succeeded");
        assert.equal(f.store.jobPayload(f.store.job(key)!).videoSubmission, undefined);
    } finally { f.close(); }
});

for (const flavor of ["new output", "empty plan", "late reuse receipt"] as const) {
    test("原任务恢复按回执补写单段 take 和预算，缓存不计费：" + flavor, async () => {
        const f = fixture();
        try {
            const key = seedSegmentVideoJob(f.store, { status: "queued", canvasSegmentId: "canvas-seg-a" });
            const owned = f.store.claimById(key)!;
            const videoSubmission = { ...snapshot("seg-a", "canvas-seg-a", "original-h3-task"), storageKey: "video:old" };
            f.store.setJobRecovery(key, { videoSubmission });
            f.store.markRunning(key, "original-h3-task");

            const isNew = flavor === "new output";
            let takeAttempts = 0, spendReads = 0, submits = 0;
            const takes: unknown[] = [];
            (f.pipeline as any).request = async (method: string, url: string, body?: Record<string, unknown>) => {
                if (method === "POST" && url === "/canvas/generation") {
                    submits++;
                    assert.fail("must recover the original receipt, never regenerate");
                }
                if (url === "/tasks/original-h3-task") {
                    assert.equal(method, "GET");
                    return {
                        task: h3Task(videoSubmission.command, "succeeded", {
                            result: { plans: flavor === "empty plan" ? [] : [{ segmentId: "canvas-seg-a" }],
                                media: [{ storageKey: "video:irrelevant-positional-result" }], usage: { costMicrocredits: 900 } },
                        }),
                        events: flavor === "empty plan" ? [] : [
                            { type: "clip_completed", payload: { nodeId: "node-foreign", segmentId: "canvas-seg-a",
                                output: { storageKey: "video:foreign" } } },
                            { type: isNew ? "clip_completed" : "clip_reused", payload: {
                                nodeId: "node-1", segmentId: "canvas-seg-a", output: { storageKey: "video:matching", durationMs: 3272 },
                            } },
                        ],
                    };
                }
                if (url === "/drama/pipeline/takes/record") {
                    assert.equal(method, "POST");
                    if (++takeAttempts === 1) throw new TypeError("temporary take write failure");
                    takes.push(body);
                    return { ok: true };
                }
                if (url.startsWith("/generation-logs?")) {
                    spendReads++;
                    return { logs: [] };
                }
                assert.fail("unexpected recovery request: " + method + " " + url);
            };
            await (f.pipeline as any).reconcileRunningJobs("d1");
            if (isNew) {
                assert.equal(f.store.job(key)?.status, "running", "take failure must retain the original claim");
                assert.equal(f.store.job(key)?.task_id, "original-h3-task");
                assert.deepEqual(takes, []);
                assert.equal(f.pipeline.budgetOf("d1").spentMicrocredits, 0);
            }
            await (f.pipeline as any).reconcileRunningJobs("d1");
            await (f.pipeline as any).reconcileRunningJobs("d1");
            const completed = f.store.job(key)!;
            assert.equal(completed.status, "succeeded");
            assert.equal(completed.task_id, "original-h3-task");
            assert.equal(completed.attempt, owned.attempt);
            assert.equal(submits, 0);
            assert.equal(takeAttempts, isNew ? 2 : 0);
            assert.deepEqual(takes, isNew ? [{
                episodeId: "ep1", ownerId: "seg-a", kind: "video",
                storageKey: "video:matching", taskId: "original-h3-task", durationMs: 3272,
            }] : []);
            assert.equal(f.pipeline.budgetOf("d1").spentMicrocredits, isNew ? 900 : 0);
            assert.equal(spendReads, isNew ? 1 : 0);
        } finally { f.close(); }
    });
}

test("同一个 Clip 重排后复用当前队列，不因序号变动重复建任务", async () => {
    const f = fixture();
    stubProduction(f.pipeline, [...segments].reverse());
    const key = seedSegmentVideoJob(f.store, { status: "queued" });
    f.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
    try {
        assert.deepEqual(await f.pipeline.generateSegments("d1", "ep1", ["seg-a"]), { requested: 1, created: 0, reused: 1 });
        assert.equal(f.store.jobPayload(f.store.job(key)!).segmentIndex, 1);
        assert.equal(f.store.listJobs("d1").filter(row => row.kind === "segment_video").length, 1);
    } finally { f.close(); }
});

test("批量预检失败不留下半批作业", async () => {
    const f = fixture();
    stubProduction(f.pipeline, [segments[0], { id: "seg-b", prompt: "" }]);
    f.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
    try {
        await assert.rejects(f.pipeline.generateSegments("d1", "ep1", ["seg-a", "seg-b"]), /SEGMENT_PROMPT_EMPTY/);
        assert.equal(f.store.listJobs("d1").filter(row => row.kind === "segment_video").length, 0);
    } finally { f.close(); }
});

for (const reload of [false, true]) for (const variant of ["ordinary", "runner", "archived"]) {
    const correction = variant === "runner", archived = variant === "archived";
    test(`潜空间连续组局部失败按真实 Clip 回执收敛，不重派成功成员（reload=${reload}, verdict=${variant}）`, async () => {
        const f = fixture();
        const canvasSegments = ["a", "b", "c", "out"].map((suffix, index) => ({
            id: `canvas-seg-${suffix}`, prompt: "test", motionContextEnabled: index < 2,
            selectedVideoModelEnabled: false, selectedVideoModel: "fixture::legacy",
            productionClipProjection: { targetId: `seg-${suffix}` },
        }));
        const canvas = { id: "canvas-1", nodes: [{ id: "node-1", metadata: { segments: canvasSegments } }] };
        const key = seedSegmentVideoJob(f.store, { status: "queued" });
        for (const [i, clip] of canvasSegments.entries()) {
            if (!i) continue;
            const id = targetKey(clip.productionClipProjection.targetId);
            f.store.enqueue({ id, dramaId: "d1", episodeId: "ep1", kind: "segment_video", stage: "segment_video", dedupeKey: id,
                payload: { episodeId: "ep1", segmentIndex: i, segmentId: clip.productionClipProjection.targetId, canvasSegmentId: clip.id } });
        }
        let submissions = 0;
        let command = snapshot("seg-a", "canvas-seg-a", "prior-group-task").command;
        const takes: Array<Record<string, unknown>> = [];
        const event = (id: string, nodeId = "node-1") => ({
            type: "clip_completed", payload: { nodeId, segmentId: `canvas-seg-${id}`, childTaskId: `child-${id}`,
                output: { storageKey: `video:${id}`, durationMs: 3200 } },
        });
        (f.pipeline as any).request = async (method: string, url: string, body?: Record<string, unknown>) => {
            if (method === "GET" && url === "/drama/episodes/ep1") return { canvas };
            if (method === "POST" && url === "/canvas/generation") {
                submissions++;
                command = body as typeof command;
                assert.deepEqual(command.segmentIds, ["canvas-seg-a", "canvas-seg-b", "canvas-seg-c"]);
                return { taskId: command.idempotencyKey };
            }
            if (method === "GET" && url === `/tasks/${command.idempotencyKey}`) return {
                task: h3Task(command, "failed", { error: "last member failed", result: { media: [{ storageKey: "video:b" }],
                    ...(archived ? { phase: "submission_archived_unverified", submissionReviewArchivedClip: { nodeId: "node-1", segmentId: "canvas-seg-c" } } : {}),
                    clipFailures: [{ nodeId: correction ? "node-1" : "wrong-node", segmentId: "canvas-seg-c",
                        code: "comfy_missing_required_node", message: "missing Foo" }] } }),
                events: [event("b"), event("c", "foreign-node"), event("out"), event("a")],
            };
            if (method === "POST" && url === "/drama/pipeline/takes/record") { takes.push(body!); return { ok: true }; }
            return { ok: true };
        };
        try {
            if (reload) {
                assert.ok(f.store.claimById(key));
                command.segmentIds = canvasSegments.slice(0, 3).map(clip => clip.id);
                const videoSubmission = {
                    ...snapshot("seg-a", "canvas-seg-a", command.idempotencyKey), command,
                    groupMembers: canvasSegments.slice(0, 3).map(clip => ({ targetId: clip.productionClipProjection.targetId, canvasSegmentId: clip.id })),
                };
                f.store.setJobRecovery(key, { videoSubmission });
                await (f.pipeline as any).reconcileRunningJobs("d1");
                await (f.pipeline as any).reconcileRunningJobs("d1");
            } else {
                const result = await executeVideo(f, key);
                assert.equal(result?.groupStatus, "failed", JSON.stringify(f.store.job(key)));
            }
            assert.equal(submissions, reload ? 0 : 1);
            assert.equal(f.pipeline.budgetOf("d1").spentMicrocredits, 5_000, "record the original partially successful group exactly once");
            assert.equal(f.store.job(key)?.status, "succeeded");
            assert.equal(f.store.job(targetKey("seg-b"))?.status, "succeeded");
            const peer = f.store.job(targetKey("seg-c"))!;
            assert.equal(peer.status, correction || archived ? "failed" : "queued");
            if (archived) {
                assert.match(peer.error!, /ENGINE_VIDEO_RECEIPT_ARCHIVED/);
                assert.ok(peer.attempts_json.includes(command.idempotencyKey));
                // Even a new automatically queued group head must exclude this archived member.
                const archivedJob = f.store.job(peer.id)!;
                assert.ok(f.store.requeueForRetry(key));
                let allowed: string[] = [];
                (f.pipeline as any).request = async (method: string, url: string, body?: typeof command) => {
                    if (url === "/drama/episodes/ep1") return { canvas };
                    if (method === "POST" && url === "/canvas/generation") { allowed = body!.segmentIds; return { taskId: body!.idempotencyKey }; }
                    throw new Error("fixture stops at the engine boundary");
                };
                await executeVideo(f, key);
                assert.deepEqual(allowed, ["canvas-seg-a", "canvas-seg-b"]);
                assert.deepEqual(f.store.job(peer.id), archivedJob);
            }
            assert.equal(f.store.jobPayload(peer).runnerCorrection, correction ? "comfy_missing_required_node" : undefined);
            assert.equal(f.store.job(targetKey("seg-out"))?.status, "queued");
            assert.deepEqual(takes.map(({ ownerId, storageKey, taskId }) => [ownerId, storageKey, taskId]), [
                ["seg-a", "video:a", "child-a"], ["seg-b", "video:b", "child-b"],
            ]);
        } finally { f.close(); }
    });
}

test("恢复时拒绝串段回执，不能据此报成功或重派", async () => {
    const f = fixture();
    const key = seedSegmentVideoJob(f.store, { status: "queued" });
    try {
        assert.ok(f.store.claimById(key));
        const videoSubmission = snapshot("seg-a", "canvas-seg-a", "original-h3-task");
        f.store.setJobRecovery(key, { videoSubmission });
        (f.pipeline as any).request = async (method: string) => {
            assert.equal(method, "GET");
            return { task: h3Task({ ...videoSubmission.command, segmentId: "canvas-seg-b" }) };
        };
        await (f.pipeline as any).reconcileRunningJobs("d1");
        assert.equal(f.store.job(key)!.status, "running");
        assert.deepEqual(f.store.jobPayload(f.store.job(key)!).videoSubmission, videoSubmission);
    } finally { f.close(); }
});

test("自动扇出：历史成功不免检；只保留当前同目标且输入精确匹配的作业，复活不沿用旧回执", async () => {
    const f = fixture();
    const clips = segments.map(seg => ({ ...seg, id: `canvas-${seg.id}`, productionClipProjection: { targetId: seg.id },
        resultStorageKey: `video:${seg.id}`, cacheFingerprint: `recorded:${seg.id}` }));
    stubProduction(f.pipeline, segments, { canvasSegments: clips });
    const a = seedSegmentVideoJob(f.store, { status: "succeeded" });
    const b = targetKey("seg-b");
    f.store.enqueue({ id: b, dramaId: "d1", episodeId: "ep1", kind: "segment_video", stage: "segment_video", dedupeKey: b,
        payload: { segmentId: "seg-b", canvasSegmentId: "canvas-seg-b", segmentIndex: 1 } });
    f.store.succeed(b, {});
    f.store.setJobRecovery(b, { videoSubmission: snapshot("seg-b", "canvas-seg-b", "previous-task") });
    const original = f.store.job(a);
    try {
        await f.pipeline.updateOptions("d1", { videoResolution: "1080p" });
        (f.pipeline as any).segmentQueueReader = { reusableScheduledVideos(projectId: string, candidates: any[], params: Record<string, unknown>) {
            assert.equal(projectId, "canvas-1");
            assert.deepEqual(candidates.map(c => [c.targetId,c.nodeId,c.clipId]).sort(), [["seg-a","node-1","canvas-seg-a"],["seg-b","node-1","canvas-seg-b"]]);
            assert.deepEqual([params.resolution, params.height], ["1088", 1088]);
            return { reusable: new Set(["seg-a"]), legacy: new Set(), held: new Set(), rerunPins: new Map() };
        } };
        const result = await (f.pipeline as any).fanoutSegmentJobs("ep1", "d1", { payload_json: "{}" }, "segment_video");
        assert.deepEqual(result, { segments: 2, created: 0, revived: 1, skipped: 1 });
        assert.deepEqual(f.store.job(a), original);
        assert.equal(f.store.job(b)?.status, "queued");
        const next = f.store.jobPayload(f.store.job(b)!);
        assert.equal(next.manualForceRegenerate, false);
        assert.equal(next.videoSubmission, undefined);
        assert.equal(next.canvasSegmentId, "canvas-seg-b");
    } finally { f.close(); }
});

test("automatic fanout reports a runner correction separately from reuse, while explicit generation can retry it", async () => {
    const f = fixture();
    const clips = segments.map(segment => ({ ...segment, id: `canvas-${segment.id}`,
        productionClipProjection: { targetId: segment.id }, resultStorageKey: `old-video:${segment.id}` }));
    stubProduction(f.pipeline, segments, { canvasSegments: clips });
    const key = seedSegmentVideoJob(f.store, { status: "queued" });
    f.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
    assert.ok(f.store.claimById(key));
    f.store.markRunning(key, "rejected-h3-task");
    f.store.fail(key, "执行实例缺少 Foo，请安装后重试");
    f.store.setJobRecovery(key, { runnerCorrection: "comfy_missing_required_node" });
    const original = f.store.job(key);
    try {
        let candidates: string[] = [];
        (f.pipeline as any).segmentQueueReader = { reusableScheduledVideos(_projectId: string, inputs: { targetId: string }[]) {
            candidates = inputs.map(input => input.targetId);
            return { reusable: new Set(), legacy: new Set(), held: new Set(), rerunPins: new Map() };
        } };
        const result = await (f.pipeline as any).fanoutSegmentJobs("ep1", "d1", { payload_json: "{}" }, "segment_video");
        assert.deepEqual(candidates, ["seg-b"], "old footage must not put the held Clip back in workflow reuse checks");
        assert.deepEqual(result, { segments: 2, created: 1, revived: 0, skipped: 0, blockedCorrection: 1 });
        assert.deepEqual(f.store.job(key), original);
        assert.equal(f.store.job(targetKey("seg-b"))?.status, "queued");
        assert.deepEqual(await f.pipeline.generateSegments("d1", "ep1", ["seg-a"]), { requested: 1, created: 1, reused: 0 });
        assert.equal(f.store.job(key)?.status, "queued");
        assert.equal(f.store.jobPayload(f.store.job(key)!).runnerCorrection, undefined);
    } finally { f.close(); }
});

test("automatic fanout keeps missing and ambiguous mappings visible as queued targets", async () => {
    const f = fixture();
    const duplicates = ["canvas-b1", "canvas-b2"].map(id => ({ id, productionClipProjection: { targetId: "seg-b" } }));
    stubProduction(f.pipeline, segments, { canvasSegments: duplicates });
    (f.pipeline as any).segmentQueueReader = { readVideoDependencies: () => new Map(), readPromptInputs: () => new Map() };
    try {
        for (const [index, segment] of segments.entries()) {
            const id = `prompt-${segment.id}`;
            f.store.enqueue({ id, dramaId: "d1", episodeId: "ep1", kind: "segment_prompt", stage: "segment_prompt", dedupeKey: id,
                payload: { segmentId: segment.id, segmentIndex: index } });
            f.store.succeed(id, {});
        }
        const run = () => (f.pipeline as any).fanoutSegmentJobs("ep1", "d1", { payload_json: "{}" }, "segment_video");
        assert.deepEqual(await run(), { segments: 2, created: 2, revived: 0, skipped: 0 });
        const a = f.store.job(targetKey("seg-a"))!;
        const b = f.store.job(targetKey("seg-b"))!;
        assert.equal(a.status, "queued");
        assert.equal(b.status, "queued");
        assert.equal(f.store.jobPayload(a).canvasSegmentId, "");
        assert.equal(f.store.jobPayload(b).canvasSegmentId, "");
        const queue = (f.pipeline as any).queueIndex(f.store.listJobs("d1"));
        assert.match(queue.videoDependency(a), /唯一的正式画布 Clip/);
        assert.match(queue.videoDependency(b), /唯一的正式画布 Clip/);
        // A stale dispatch pick can reach a now-ambiguous Clip. Recover without a paid submit or failed attempt.
        const originalRequest = (f.pipeline as any).request;
        const posts: string[] = [];
        (f.pipeline as any).request = async (method: string, url: string, ...args: unknown[]) => {
            if (method === "POST") posts.push(url);
            return originalRequest(method, url, ...args);
        };
        await executeVideo(f, b.id);
        assert.deepEqual(posts, []);
        assert.equal(f.store.job(b.id)?.status, "queued");
        assert.equal(f.store.job(b.id)?.attempt, 0);
        stubProduction(f.pipeline, segments);
        assert.deepEqual(await run(), { segments: 2, created: 0, revived: 0, skipped: 2 });
        assert.equal(f.store.jobPayload(f.store.job(a.id)!).canvasSegmentId, "canvas-seg-a");
        assert.equal(f.store.jobPayload(f.store.job(b.id)!).canvasSegmentId, "canvas-seg-b");
    } finally { f.close(); }
});

test("workflow comparison includes manual takes with no row, queues independent and held targets separately, and leaves frozen rows unchanged", async () => {
    const f = fixture();
    try {
        const clips = segments.map(seg => ({ ...seg, id: `canvas-${seg.id}`, productionClipProjection: { targetId: seg.id }, resultStorageKey: "archived-" + seg.id }));
        stubProduction(f.pipeline, segments, { canvasSegments: clips });
        let hold = true;
        const pin = { model: "engine::film", baseUrl: "http://127.0.0.1:9", revision: "v1:" + "a".repeat(64) };
        let seen: string[] = [];
        (f.pipeline as any).segmentQueueReader = { reusableScheduledVideos(_: string, candidates: any[]) {
            seen = candidates.map(c => c.targetId);
            return { reusable: new Set(), legacy: new Set(["seg-b"]), held: new Set(hold ? ["seg-a"] : []),
                rerunPins: new Map([["seg-a", { "canvas-seg-a": pin }]]) };
        } };
        const run = () => (f.pipeline as any).fanoutSegmentJobs("ep1","d1",{ payload_json: "{}" },"segment_video");
        assert.deepEqual(await run(), { segments: 2, created: 2, revived: 0, skipped: 0, legacyWorkflowUnverified: ["seg-b"], workflowVerificationHeld: ["seg-a"] });
        assert.deepEqual(seen, ["seg-a","seg-b"]); assert.equal(f.store.listEpisodeSegmentJobs("d1", "ep1").length, 2);
        hold = false;
        assert.deepEqual(await run(), { segments: 2, created: 0, revived: 0, skipped: 2, legacyWorkflowUnverified: ["seg-b"] });
        const a = targetKey("seg-a"), b = targetKey("seg-b");
        assert.deepEqual(f.store.jobPayload(f.store.job(a)!).expectedWorkflowRevisions, { "canvas-seg-a": pin });
        f.store.setJobRecovery(b, { videoSubmission: snapshot("seg-b","canvas-seg-b","frozen-b") });
        const originalA = f.store.jobPayload(f.store.job(a)!), originalB = f.store.jobPayload(f.store.job(b)!);
        seen = [];
        await run(); assert.deepEqual(seen, []);
        assert.deepEqual(f.store.jobPayload(f.store.job(a)!), originalA);
        assert.deepEqual(f.store.jobPayload(f.store.job(b)!), originalB);
    } finally { f.close(); }
});

const archivedWorkflowPin = { model: "ch::same-model", baseUrl: "http://127.0.0.1:9", revision: "v1:" + "a".repeat(64) };
const pinCanvas = { id: "canvas-1", nodes: [{ id: "node-1", metadata: { segments: [
    { id: "canvas-seg-a", prompt: "第一位侠客走过长廊", productionClipProjection: { targetId: "seg-a" },
        resultStorageKey: "video:archived", cacheFingerprint: "same-prompt-and-params" },
] } }] };

test("a new automatic claim without fanout verifies the archived take, forces a pinned task, and clears pending pin on success", async () => {
    const f = fixture();
    const key = seedSegmentVideoJob(f.store, { status: "queued" });
    const pins = { "canvas-seg-a": archivedWorkflowPin };
    let runnerCalls = 0, checks = 0;
    let submitted: Record<string, any> = {};
    (f.pipeline as any).segmentQueueReader = { reusableScheduledVideos: async (projectId: string, candidates: unknown[]) => {
        checks++;
        assert.equal(projectId, "canvas-1");
        assert.deepEqual(candidates, [{ targetId: "seg-a", nodeId: "node-1", clipId: "canvas-seg-a" }]);
        return { reusable: new Set(), legacy: new Set(), held: new Set(), rerunPins: new Map([["seg-a", pins]]) };
    } };
    (f.pipeline as any).startPinnedSegmentVideo = async (command: Record<string, any>, expected: unknown, targets: unknown) => {
        runnerCalls++;
        assert.deepEqual(expected, pins);
        assert.deepEqual(targets, { "canvas-seg-a": "seg-a" });
        assert.equal(command.forceRegenerate, true);
        assert.equal(command.skipCompleted, false);
        assert.equal(command.expectedWorkflowRevisions, undefined);
        assert.equal(command.params?.expectedWorkflowRevisions, undefined);
        const payload = f.store.jobPayload(f.store.job(key)!);
        assert.deepEqual((payload.videoSubmission as { command: Record<string, unknown> }).command.expectedWorkflowRevisions, pins);
        assert.deepEqual(payload.expectedWorkflowRevisions, pins);
        submitted = { ...command, expectedWorkflowRevisions: expected };
        return { taskId: command.idempotencyKey };
    };
    (f.pipeline as any).request = async (method: string, path: string) => {
        if (method === "POST" && path === "/canvas/generation") assert.fail("pinned job must not use public command");
        if (path === "/drama/episodes/ep1") return { canvas: pinCanvas };
        if (path.startsWith("/tasks/")) return { task: h3Task(submitted, "succeeded", { result: { plans: [{ segmentId: "canvas-seg-a" }], media: { storageKey: "video:new" } } }) };
        return { ok: true };
    };
    try {
        const result = await executeVideo(f, key);
        const job = f.store.job(key)!;
        assert.equal(job.status, "succeeded", job.error || "");
        assert.equal(result.taskId, submitted.idempotencyKey);
        assert.equal(checks, 1);
        assert.equal(runnerCalls, 1);
        assert.equal(f.store.jobPayload(job).expectedWorkflowRevisions, undefined);
    } finally { f.close(); }
});

test("an explicitly rejected workflow pin is retired and manual retry uses the current revision", async () => {
    const f = fixture();
    const key = seedSegmentVideoJob(f.store, { status: "queued" });
    const oldPins = { "canvas-seg-a": archivedWorkflowPin };
    const newPins = { "canvas-seg-a": { ...archivedWorkflowPin, revision: "v1:" + "b".repeat(64) } };
    f.store.setJobRecovery(key, { expectedWorkflowRevisions: oldPins });
    const observed: unknown[] = [];
    let verified = 0, submitted: Record<string, any> = {};
    (f.pipeline as any).requestDramaWork = () => {};
    (f.pipeline as any).segmentQueueReader = { reusableScheduledVideos: async () => {
        verified++;
        return { reusable: new Set(), legacy: new Set(), held: new Set(), rerunPins: new Map([["seg-a", newPins]]) };
    } };
    (f.pipeline as any).startPinnedSegmentVideo = async (command: Record<string, any>, expected: unknown) => {
        observed.push(expected);
        if (observed.length === 1) throw new Error("WORKFLOW_REVISION_CHANGED: workflow was edited");
        submitted = { ...command, expectedWorkflowRevisions: expected };
        return { taskId: command.idempotencyKey };
    };
    (f.pipeline as any).request = async (method: string, path: string) => {
        if (path === "/drama/episodes/ep1") return { canvas: pinCanvas };
        if (path.startsWith("/tasks/")) return { task: h3Task(submitted, "succeeded", { result: { plans: [{ segmentId: "canvas-seg-a" }], media: { storageKey: "video:new" } } }) };
        assert.ok(path === "/drama/pipeline/takes/record", `unexpected ${method} ${path}`);
        return { ok: true };
    };
    try {
        await executeVideo(f, key);
        const rejected = f.store.job(key)!;
        assert.equal(rejected.status, "failed");
        assert.match(rejected.error || "", /WORKFLOW_REVISION_CHANGED/);
        assert.equal(f.store.jobPayload(rejected).videoSubmission, undefined);
        assert.equal(f.store.jobPayload(rejected).expectedWorkflowRevisions, undefined);
        assert.equal(f.pipeline.retryJobManually("d1", key).ok, true);
        assert.equal((await executeVideo(f, key)).taskId, submitted.idempotencyKey);
        assert.deepEqual(observed, [oldPins, newPins]);
        assert.equal(verified, 1);
    } finally { f.close(); }
});

test("an immutable pinned command resumes its exact receipt without re-verifying or dispatching after a queue edit", async () => {
    const f = fixture();
    const key = seedSegmentVideoJob(f.store, { status: "queued" });
    const frozen = snapshot("seg-a", "canvas-seg-a", "already-accepted");
    const expectedWorkflowRevisions = { "canvas-seg-a": archivedWorkflowPin };
    const command = { ...frozen.command, expectedWorkflowRevisions, forceRegenerate: true, skipCompleted: false };
    f.store.setJobRecovery(key, { videoSubmission: { ...frozen, command }, expectedWorkflowRevisions: {
        "canvas-seg-a": { ...archivedWorkflowPin, revision: "v1:" + "b".repeat(64) },
    } });
    (f.pipeline as any).segmentQueueReader = { reusableScheduledVideos: () => assert.fail("do not recheck old commands") };
    (f.pipeline as any).startPinnedSegmentVideo = async () => assert.fail("already attached");
    (f.pipeline as any).request = async (method: string, path: string) => {
        if (path === "/tasks/already-accepted") return { task: h3Task(command, "succeeded", { result: { plans: [{ segmentId: "canvas-seg-a" }], media: { storageKey: "video:new" } } }) };
        assert.ok(path === "/drama/pipeline/takes/record", `unexpected ${method} ${path}`);
        return { ok: true };
    };
    try {
        assert.equal((await executeVideo(f, key)).taskId, command.idempotencyKey);
        assert.equal(f.store.jobPayload(f.store.job(key)!).expectedWorkflowRevisions, undefined);
    } finally { f.close(); }
});

test("a later queue Clip replacement fails closed; manual regeneration never inherits an old automatic pin", async () => {
    for (const manual of [false, true]) {
        const f = fixture(), key = seedSegmentVideoJob(f.store, { status: "queued" });
        f.store.setJobRecovery(key, { manualForceRegenerate: manual, expectedWorkflowRevisions: { "replaced-clip": archivedWorkflowPin } });
        let publicPosts = 0;
        let submitted: Record<string, any> = {};
        (f.pipeline as any).segmentQueueReader = { reusableScheduledVideos: () => assert.fail("neither case should probe") };
        (f.pipeline as any).startPinnedSegmentVideo = async () => assert.fail("stale pin cannot bind to replacement");
        (f.pipeline as any).request = async (method: string, path: string, command: Record<string, any>) => {
            if (path === "/drama/episodes/ep1") return { canvas: pinCanvas };
            if (method === "POST" && path === "/canvas/generation") {
                publicPosts++; submitted = command;
                assert.equal(command.forceRegenerate, true);
                assert.equal(command.expectedWorkflowRevisions, undefined);
                return { taskId: command.idempotencyKey };
            }
            if (path.startsWith("/tasks/")) return { task: h3Task(submitted, "succeeded", { result: { plans: [{ segmentId: "canvas-seg-a" }], media: { storageKey: "video:new" } } }) };
            return { ok: true };
        };
        try {
            const result = await executeVideo(f, key);
            const job = f.store.job(key)!;
            if (manual) {
                assert.equal(publicPosts, 1);
                assert.equal(job.status, "succeeded", job.error || "");
                assert.equal(result.taskId, submitted.idempotencyKey);
            } else {
                assert.equal(publicPosts, 0);
                assert.equal(job.status, "failed");
                assert.match(job.error || "", /SEGMENT_VIDEO_SNAPSHOT_MISMATCH/);
            }
        } finally { f.close(); }
    }
});

test("显式逐段生成可从 completed 恢复且实际被调度领取", async () => {
    const f = fixture(true);
    stubProduction(f.pipeline, segments);
    (f.pipeline as any).segmentQueueReader = {
        readPromptInputs: () => new Map([["seg-a", { projectId: "canvas-1", nodeId: "node-1", clipId: "canvas-seg-a", issue: null }]]),
        readVideoDependencies: () => new Map([["seg-a", null]]),
    };
    seedPromptJobs(f.store, 1);
    f.store.enqueue({ id: "prompts", dramaId: "d1", episodeId: "ep1", kind: "prompts", stage: "prompts", dedupeKey: "prompts" });
    f.store.succeed("prompts", {});
    f.store.upsert({ dramaId: "d1", status: "completed", reviewMode: "auto" });
    try {
        assert.equal((await f.pipeline.generateSegments("d1", "ep1", ["seg-a"])).created, 1);
        const row = f.store.get("d1")!;
        assert.equal(row.status, "running");
        const launched: string[] = [];
        (f.pipeline as any).launchJob = (_pipeline: unknown, job: { id: string }) => launched.push(job.id);
        (f.pipeline as any).dispatch(row);
        assert.deepEqual(launched, [targetKey("seg-a")]);
        assert.equal(f.store.job(targetKey("seg-a"))!.status, "running");
    } finally { f.close(); }
});

test("completed 剧目预检或恢复失败时不留下新任务，也不会重排旧任务", async () => {
    for (const problem of ["preflight", "resume"]) {
        const f = fixture(problem === "preflight");
        const key = seedSegmentVideoJob(f.store, { status: "succeeded", canvasSegmentId: "canvas-seg-a" });
        stubProduction(f.pipeline, problem === "preflight" ? [{ ...segments[0], prompt: "" }] : segments);
        f.store.upsert({ dramaId: "d1", status: "completed", reviewMode: "auto" });
        const oldJob = f.store.job(key);
        try {
            await assert.rejects(f.pipeline.generateSegments("d1", "ep1", ["seg-a"]),
                problem === "preflight" ? /GENERATE_SEGMENTS_SEGMENT_PROMPT_EMPTY/ : /PIPELINE_MODEL_MISSING/);
            assert.equal(f.store.get("d1")!.status, "completed");
            assert.deepEqual(f.store.job(key), oldJob);
            assert.deepEqual(f.store.listJobs("d1").map(job => job.id), [key]);
        } finally { f.close(); }
    }
});

test("逐段预检期间用户主动暂停：不覆盖暂停状态、不建作业", async () => {
    const f = fixture(true);
    stubProduction(f.pipeline, segments);
    f.store.upsert({ dramaId: "d1", status: "completed", reviewMode: "auto" });
    const request = (f.pipeline as any).request;
    (f.pipeline as any).request = async (method: string, url: string, body?: unknown) => {
        if (url.startsWith("/canvas/projects/")) await f.pipeline.pause("d1", "manual");
        return request(method, url, body);
    };
    try {
        await assert.rejects(f.pipeline.generateSegments("d1", "ep1", ["seg-a"]), /GENERATE_SEGMENTS_PIPELINE_PAUSED/);
        assert.equal(f.store.get("d1")!.status, "paused");
        assert.equal(f.store.get("d1")!.pause_reason, "manual");
        assert.deepEqual(f.store.listJobs("d1"), []);
    } finally { f.close(); }
});

test("already-paused preflight cannot override a later manual pause", async () => {
    const f=fixture(true); stubProduction(f.pipeline,segments);
    f.store.upsert({dramaId:"d1",status:"paused",reviewMode:"auto",pauseReason:"manual"});
    const request=(f.pipeline as any).request;
    (f.pipeline as any).request=async(method:string,url:string,body?:unknown)=>{
        if(url.startsWith("/canvas/projects/")) await f.pipeline.pause("d1","manual");
        return request(method,url,body);
    };
    try {
        await assert.rejects(f.pipeline.generateSegments("d1","ep1",["seg-a"]),/GENERATE_SEGMENTS_PIPELINE_PAUSED/);
        assert.equal(f.store.get("d1")?.status,"paused");
        assert.deepEqual(f.store.listJobs("d1"),[]);
    } finally { f.close(); }
});

test("用户在暂停的流水线只生成选中段，保留暂停及未选作业", async () => {
    for (const modelsReady of [true, false]) {
        const f = fixture(modelsReady);
        stubProduction(f.pipeline, segments);
        f.store.upsert({ dramaId: "d1", status: "running", reviewMode: "auto" });
        await f.pipeline.pause("d1", "manual");
        try {
            if (modelsReady) {
                assert.equal((await f.pipeline.generateSegments("d1", "ep1", ["seg-a"])).created, 1);
                assert.equal(f.store.get("d1")!.status, "paused");
                (f.pipeline as any).segmentQueueReader = {readPromptInputs:()=>new Map([["seg-a",{projectId:"canvas-1",nodeId:"node-1",clipId:"canvas-seg-a",issue:null}]]),readVideoDependencies:()=>new Map([["seg-a",null]])};
                seedPromptJobs(f.store,1);
                f.store.enqueue({id:"prompts",dramaId:"d1",episodeId:"ep1",kind:"prompts",stage:"prompts",dedupeKey:"prompts"});
                f.store.succeed("prompts",{});
                const unrelated = targetKey("seg-b");
                f.store.enqueue({id:unrelated,dramaId:"d1",episodeId:"ep1",kind:"segment_video",stage:"segment_video",dedupeKey:unrelated,payload:{episodeId:"ep1",segmentId:"seg-b",segmentIndex:1,canvasSegmentId:"canvas-seg-b"}});
                const launched: string[] = [];
                (f.pipeline as any).launchJob = (_: unknown, job: {id:string}) => launched.push(job.id);
                (f.pipeline as any).dispatch(f.store.get("d1"));
                assert.deepEqual(launched, [targetKey("seg-a")]);
                assert.equal(f.store.job(unrelated)?.status,"queued");
            } else {
                // A manual video does not require unrelated text/image models.
                assert.equal((await f.pipeline.generateSegments("d1", "ep1", ["seg-a"])).created,1);
                assert.equal(f.store.get("d1")!.status, "paused");
            }
        } finally { f.close(); }
    }
});

test("预算暂停时出片请求拒绝且不建作业", async () => {
    const f = fixture(true);
    stubProduction(f.pipeline, segments);
    f.store.upsert({ dramaId: "d1", status: "running", reviewMode: "auto" });
    await f.pipeline.updateOptions("d1", { budgetMicrocredits: 1 });
    f.pipeline.chargeGeneration("d1", "video");
    try {
        await assert.rejects(f.pipeline.generateSegments("d1", "ep1", ["seg-a"]), /GENERATE_SEGMENTS_BUDGET_EXCEEDED/);
        assert.equal(f.store.get("d1")!.status, "paused");
        assert.deepEqual(f.store.listJobs("d1"), []);
    } finally { f.close(); }
});

test("budget reconciliation adds external spend and releases only the external reservation", async () => {
    const f = fixture();
    try {
        const pipeline = f.pipeline as any;
        pipeline.runOptions.set("d1", { budgetMicrocredits: 10_000 });
        const state = { spent: 2_000, held: 1_000, exceeded: false };
        pipeline.budgetState.set("d1", state);
        let running = true;
        let externalSpend = 0;
        const pauses: string[] = [];
        pipeline.pause = async (_id: string, reason: string) => { pauses.push(reason); };
        pipeline.request = async (_method: string, url: string) => {
            if (url.startsWith("/generation-logs?")) return { logs: [{ runtimeTaskId: "external", params: { costMicrocredits: externalSpend } }] };
            if (url.includes("/episodes")) return { episodes: [{ canvasId: "canvas" }] };
            if (url.startsWith("/tasks?")) return { tasks: running ? [{ id: "external", kind: "video", status: "running" }] : [] };
            throw new Error(url);
        };
        const reconcile = () => pipeline.reconcileExternalBudget("d1", true);
        await reconcile();
        assert.equal(f.pipeline.budgetOf("d1").heldMicrocredits, 6_000);
        assert.equal(pipeline.reserveBudget("d1", "segment_video"), false);
        running = false;
        await reconcile();
        assert.equal(f.pipeline.budgetOf("d1").heldMicrocredits, 1_000);
        assert.ok(pipeline.reserveBudget("d1", "segment_video"));
        state.spent = 5_000;
        externalSpend = 6_000;
        await reconcile();
        assert.equal(f.pipeline.budgetOf("d1").spentMicrocredits, 11_000);
        assert.equal(pauses.length, 1);
    } finally { f.close(); }
});

for (const reload of [false, true]) for (const marker of ["error", "phase"]) {
    test(`archived engine receipt closes one attempt without automatic retry (restart=${reload}, marker=${marker})`, async () => {
        const f = fixture(), key = seedSegmentVideoJob(f.store, { status: "queued" });
        const old = snapshot("seg-a", "canvas-seg-a", "original-archived-parent");
        const id = old.command.idempotencyKey;
        const parent = h3Task(old.command, "failed", marker === "error"
            ? { error: "ENGINE_VIDEO_RECEIPT_ARCHIVED: fetch failed" }
            : { error: "ENGINE_VIDEO_STATUS_UNVERIFIED", result: { phase: "submission_archived_unverified" } });
        let posts = 0;
        try {
            f.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
            f.store.setJobRecovery(key, { videoSubmission: old });
            stubProduction(f.pipeline, segments);
            const service = f.pipeline as any;
            const original = service.request;
            service.request = async (method: string, url: string) => {
                if (method === "POST" && url === "/canvas/generation") { posts++; assert.fail("old paid submission was replayed"); }
                if (url === "/tasks/" + id) return { task: parent };
                return original(method, url);
            };
            if (reload) {
                assert.ok(f.store.claimById(key));
                f.store.markRunning(key, id);
                f.store.setJobRecovery(key, { submissionReviewForTaskId: id });
                await service.reconcileRunningJobs("d1");
                await service.reconcileRunningJobs("d1");
            } else await executeVideo(f, key);
            const archived = f.store.job(key)!;
            assert.equal(archived.status, "failed", JSON.stringify(archived));
            assert.equal(archived.task_id, id);
            assert.match(archived.error!, /ENGINE_VIDEO_RECEIPT_ARCHIVED/);
            assert.match(archived.attempts_json, /original-archived-parent/);
            assert.equal(f.store.jobPayload(archived).videoSubmission, undefined);
            assert.equal(f.store.jobPayload(archived).submissionReviewForTaskId, undefined);
            assert.deepEqual(f.store.pendingRetries(), []);
            assert.equal(f.store.claimById(key), undefined);
            assert.equal(f.pipeline.retryFailed("d1").requeued, 0);
            assert.equal(f.pipeline.recoverStaleBlockers({ olderThanMs: 0 }), 0);
            assert.equal((f.pipeline.status("d1").jobCounts as any).retryableFailed, 0);
            assert.equal((await service.fanoutSegmentJobs("ep1", "d1", { payload_json: "{}" }, "segment_video")).archived, 1);
            assert.deepEqual(f.store.job(key), archived, "repeat fanout must not revive the archived attempt");
            assert.equal(f.store.job(targetKey("seg-b"))?.status, "queued", "independent Clip can still be scheduled");
            if (reload) assert.equal(f.pipeline.retryJobManually("d1", key).ok, true);
            else assert.equal((await f.pipeline.generateSegments("d1", "ep1", ["seg-a"])).created, 1);
            const next = f.store.job(key)!;
            assert.equal(next.status, "queued");
            assert.equal(next.task_id, null, "explicit generation starts a fresh attempt");
            assert.equal(next.attempts_json, archived.attempts_json, "history retains the original task id");
            assert.equal(posts, 0);
        } finally { f.close(); }
    });
}

for (const reload of [false, true]) {
    test(`runner verdict: an exact Clip missing a node stays failed until explicit retry (restart=${reload})`, async () => {
        const f = fixture(), key = seedSegmentVideoJob(f.store, { status: "queued" });
        const code = "comfy_missing_required_node", message = "执行实例缺少 Foo，请安装后重试";
        const frozen = snapshot("seg-a", "canvas-seg-a", "original-parent");
        f.store.setJobRecovery(key, { videoSubmission: frozen });
        let creates = 0;
        const parent = h3Task(frozen.command, "failed", { error: message, result: { clipFailures: [
            { nodeId: "node-1", segmentId: "canvas-seg-a", code, message },
        ] } });
        (f.pipeline as any).requestDramaWork = () => {};
        (f.pipeline as any).request = async (method: string, route: string) => {
            if (method === "POST" && route === "/canvas/generation") { creates++; return { taskId: frozen.command.idempotencyKey }; }
            if (route === "/tasks/original-parent") {
                if (!reload && !creates) throw new Error("HTTP 404");
                return { task: parent };
            }
            if (route === "/drama/episodes/ep1") return { canvas: pinCanvas };
            assert.fail("unexpected " + route);
        };
        try {
            if (reload) {
                assert.ok(f.store.claimById(key));
                f.store.markRunning(key, "original-parent");
                await (f.pipeline as any).reconcileRunningJobs("d1");
            } else await executeVideo(f, key);
            const job = f.store.job(key)!;
            assert.equal(job.status, "failed", JSON.stringify(job));
            assert.equal(job.error, message);
            assert.equal(job.task_id, "original-parent");
            assert.equal(f.store.jobPayload(job).runnerCorrection, code);
            assert.equal(f.store.claimById(key), undefined);
            assert.equal((f.pipeline.status("d1").jobCounts as { retryableFailed: number }).retryableFailed, 0);
            const bulk = f.pipeline.retryFailed("d1");
            assert.equal(bulk.requeued, 0); assert.equal(bulk.skippedCorrection, 1);
            assert.equal(f.pipeline.recoverStaleBlockers({ olderThanMs: 0 }), 0);
            assert.equal(creates, reload ? 0 : 1);
            assert.equal(f.pipeline.retryJobManually("d1", key).ok, true);
            assert.equal(f.store.job(key)?.status, "queued");
            assert.equal(f.store.jobPayload(f.store.job(key)!).runnerCorrection, undefined);
        } finally { f.close(); }
    });
}

test("运行回执已明确取消：并发点重新生成只放行一次，并且用新任务号提交", async () => {
    const f = fixture();
    stubProduction(f.pipeline, segments);
    const key = seedSegmentVideoJob(f.store, { status: "queued" });
    const old = snapshot("seg-a", "canvas-seg-a", "cancelled-original");
    f.store.setJobRecovery(key, { videoSubmission: old });
    f.store.claimById(key);
    f.store.markRunning(key, old.command.idempotencyKey);
    f.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
    const originalRequest = (f.pipeline as any).request;
    const submitted: string[] = [];
    let newCommand: Record<string, any>;
    (f.pipeline as any).request = async (method: string, url: string, body: Record<string, any>) => {
        if (url === "/drama/episodes/ep1") {
            const response = await originalRequest(method, url, body);
            response.canvas.nodes = (await originalRequest("GET", "/canvas/projects/canvas-1")).project.nodes;
            return response;
        }
        if (url.endsWith("/tasks/cancelled-original")) return { task: h3Task(old.command, "cancelled") };
        if (method === "POST" && url === "/canvas/generation") {
            newCommand = body;
            submitted.push(body.idempotencyKey);
            return { taskId: body.idempotencyKey };
        }
        if (newCommand && url.endsWith(`/tasks/${newCommand.idempotencyKey}`)) {
            return { task: h3Task(newCommand, "succeeded") };
        }
        return originalRequest(method, url, body);
    };
    try {
        const results = await Promise.all([1, 2].map(() => f.pipeline.generateSegments("d1", "ep1", ["seg-a"])));
        assert.equal(results.reduce((sum, result) => sum + Number(result.created), 0), 1);
        assert.equal(f.store.job(key)?.status, "queued");
        assert.equal(f.store.job(key)?.task_id, null);
        assert.equal(f.store.jobPayload(f.store.job(key)!).videoSubmission, undefined);
        assert.ok(JSON.parse(f.store.job(key)!.attempts_json).some((event: any) => event.taskId === "cancelled-original" && event.status === "canceled"));
        await executeVideo(f, key);
        assert.equal(submitted.length, 1, f.store.job(key)?.error || "expected one submission");
        assert.notEqual(submitted[0], old.command.idempotencyKey);
        assert.equal(f.store.job(key)?.status, "succeeded");
    } finally { f.close(); }
});

test("无法证实取消回执的归属：保持原任务，不重复入队", async () => {
    const f = fixture();
    stubProduction(f.pipeline, segments);
    const key = seedSegmentVideoJob(f.store, { status: "queued" });
    const original = snapshot("seg-a", "canvas-seg-a", "lookup");
    f.store.setJobRecovery(key, { videoSubmission: original });
    f.store.claimById(key);
    f.store.markRunning(key, original.command.idempotencyKey);
    f.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
    const fallback = (f.pipeline as any).request;
    try {
        for (const wrong of ["missing", "foreign", "active"]) {
            (f.pipeline as any).request = async (method: string, url: string) => {
                if (!url.endsWith("/tasks/lookup")) return fallback(method, url);
                if (wrong === "missing") throw new Error("HTTP 404 not found");
                return { task: h3Task(wrong === "foreign" ? { ...original.command, projectId: "another-canvas" } : original.command,
                    wrong === "active" ? "running" : "cancelled") };
            };
            const result = await f.pipeline.generateSegments("d1", "ep1", ["seg-a"]);
            assert.equal(result.created, 0, wrong);
            assert.equal(f.store.job(key)?.task_id, "lookup", wrong);
        }
    } finally { f.close(); }
});

test("repeated clicks recheck an unsubmitted Clip and never force a second take if the first finishes during preflight", async () => {
    const f = fixture();
    try {
        stubProduction(f.pipeline, [{ id: "seg-a", prompt: "" }]);
        const key = seedSegmentVideoJob(f.store, { status: "queued" });
        f.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
        const before = f.store.job(key);
        await assert.rejects(f.pipeline.generateSegments("d1", "ep1", ["seg-a"]), /SEGMENT_PROMPT_EMPTY/);
        assert.deepEqual(f.store.job(key), before);
        stubProduction(f.pipeline, segments);
        const original = (f.pipeline as any).request;
        (f.pipeline as any).request = async (method: string, path: string) => {
            assert.equal(method, "GET");
            if (path.includes("/canvas/projects/")) f.store.succeed(key, { taskId: "first-take" });
            return original(method, path);
        };
        assert.deepEqual(await f.pipeline.generateSegments("d1", "ep1", ["seg-a"]), { requested: 1, created: 0, reused: 1 });
        assert.equal(f.store.job(key)?.status, "succeeded");
        assert.equal(f.store.listEpisodeSegmentJobs("d1", "ep1").filter(job => job.kind === "segment_video").length, 1);
        // Explicitly canceled, never-submitted work may be scheduled anew, once.
        f.store.requeueForRetry(key);
        f.store.cancelQueuedById(key);
        stubProduction(f.pipeline, segments);
        assert.equal((await f.pipeline.generateSegments("d1", "ep1", ["seg-a"])).created, 1);
        assert.equal((await f.pipeline.generateSegments("d1", "ep1", ["seg-a"])).created, 0);
        assert.equal(f.store.job(key)?.status, "queued");
    } finally { f.close(); }
});

test("a newer formal prompt preflight can stop an otherwise ready HTTP snapshot before the first submission", async () => {
    const f = fixture();
    const key = seedSegmentVideoJob(f.store, { status: "queued" });
    const issue = { code: "SEGMENT_PROMPT_EMPTY", message: "提示词已被清空" };
    (f.pipeline as any).segmentQueueReader = {
        readPromptInputs: () => new Map([["seg-a", { projectId: pinCanvas.id, nodeId: "node-1",
            clipId: "canvas-seg-a", issue, activeWriter: false }]]),
    };
    const requests: string[] = [];
    (f.pipeline as any).request = async (method: string, url: string) => {
        requests.push(method + " " + url);
        if (url === "/drama/episodes/ep1") return { canvas: pinCanvas };
        assert.fail("must stop before submission");
    };
    try {
        const job = f.store.claimById(key)!;
        await assert.rejects((f.pipeline as any).runSegmentVideo("ep1", job), /SEGMENT_PROMPT_EMPTY/);
        assert.deepEqual(requests, ["GET /drama/episodes/ep1"]);
        assert.equal(f.store.jobPayload(f.store.job(key)!).videoSubmission, undefined);
    } finally { f.close(); }
});

test("40 historical Clips: 30 verified scheduler rows retained, 10 held without consuming attempt, other episode admitted", async () => {
    const f = fixture();
    const clips = Array.from({ length: 40 }, (_, i) => ({ id: "target-" + i, prompt: "shot " + i }));
    const canvas = clips.map(s => ({ ...s, id: "canvas-" + s.id, productionClipProjection: { targetId: s.id }, resultStorageKey: "video:" + s.id }));
    stubProduction(f.pipeline, clips, { canvasSegments: canvas });
    try {
        for (const [index, clip] of clips.entries()) {
            const id = targetKey(clip.id);
            f.store.enqueue({ id, dramaId: "d1", episodeId: "ep1", kind: "segment_video", stage: "segment_video", dedupeKey: id, payload: { segmentId: clip.id, canvasSegmentId: canvas[index].id } });
            f.store.succeed(id, { storageKey: canvas[index].resultStorageKey });
        }
        let freshSubmissions = 0;
        (f.pipeline as any).request = new Proxy((f.pipeline as any).request, { apply: (fn, receiver, args) => {
            if (args[0] === "POST" && String(args[1]).includes("/canvas/generation")) freshSubmissions++;
            return Reflect.apply(fn, receiver, args);
        } });
        (f.pipeline as any).segmentQueueReader = {
            reusableScheduledVideos: () => ({ reusable: new Set(clips.slice(0,30).map(s=>s.id)), legacy: new Set(), held: new Set(clips.slice(30).map(s=>s.id)), rerunPins: new Map() }),
            readPromptInputs: () => new Map(clips.map((s,i)=>[s.id,{ clipId: canvas[i].id }])),
            readVideoDependencies: () => new Map(clips.map(s=>[s.id,null])),
        };
        const outcome = await (f.pipeline as any).fanoutSegmentJobs("ep1","d1",{ payload_json: "{}" },"segment_video");
        assert.equal(outcome.skipped,30); assert.equal(outcome.revived,10); assert.equal(outcome.workflowVerificationHeld.length,10);
        const jobs = f.store.listEpisodeSegmentJobs("d1","ep1");
        assert.equal(jobs.filter(j=>j.status==="succeeded").length,30);
        assert.equal(jobs.filter(j=>j.status==="queued" && String(f.store.jobPayload(j).lastDependencyWait).startsWith("VIDEO_WORKFLOW_UNVERIFIED:")).length,10);
        const other = await (f.pipeline as any).fanoutSegmentJobs("ep2","d1",{ payload_json: "{}" },"segment_video");
        assert.equal(other.created,40);
        assert.equal(freshSubmissions,0,"fanout reuses/probes local result without any new provider request");
    } finally { f.close(); }
});

test("held verification attempt does not submit, retains selected archive, and restores queued state without spending attempt", async () => {
    const f = fixture();
    const key = seedSegmentVideoJob(f.store, { status: "queued" });
    (f.pipeline as any).segmentQueueReader = { reusableScheduledVideos: () => ({ reusable: new Set(), legacy: new Set(), held: new Set(["seg-a"]), rerunPins: new Map() }) };
    let posts = 0;
    (f.pipeline as any).request = async (method: string, path: string) => {
        if (path === "/drama/episodes/ep1") return { canvas: pinCanvas };
        if (method === "POST" && path === "/canvas/generation") posts++;
        return { ok: true };
    };
    try {
        await executeVideo(f, key);
        const row = f.store.job(key)!;
        assert.equal(posts, 0);
        assert.equal(row.status, "queued");
        assert.equal(row.attempt, 0);
        assert.match(String(f.store.jobPayload(row).lastDependencyWait), /^VIDEO_WORKFLOW_UNVERIFIED:/);
        assert.equal(f.store.jobPayload(row).videoSubmission, undefined);
    } finally { f.close(); }
});

test("latent group freeze rechecks sibling ownership in the same SQLite transaction after asynchronous planning", async () => {
    const f = fixture();
    const peer = new PipelineStore(path.join(f.dir,"runtime.sqlite"));
    const key = seedSegmentVideoJob(f.store,{status:"queued"});
    const tail = targetKey("seg-b");
    f.store.enqueue({id:tail, dramaId:"d1", episodeId:"ep1", kind:"segment_video", stage:"segment_video", dedupeKey:tail,
        payload:{episodeId:"ep1", segmentId:"seg-b", canvasSegmentId:"canvas-seg-b"}});
    const canvas = { id:"canvas-1", nodes:[{ id:"node-1", metadata:{segments:[
        {id:"canvas-seg-a", prompt:"test", motionContextEnabled:true, selectedVideoModelEnabled:false, selectedVideoModel:"fixture::legacy", productionClipProjection:{targetId:"seg-a"}},
        {id:"canvas-seg-b", prompt:"test", selectedVideoModelEnabled:false, selectedVideoModel:"fixture::legacy", productionClipProjection:{targetId:"seg-b"}},
    ]}}]};
    let submitted = 0;
    const original = f.store.commitCurrentJob.bind(f.store);
    let competed = false;
    f.store.commitCurrentJob = (observed, apply) => {
        if (!competed && observed.id === key) {
            competed = true;
            assert.ok(peer.claimById(tail), "tail independently claimed after head's initial planning");
            peer.markRunning(tail,"already-submitted-tail");
        }
        return original(observed,apply);
    };
    (f.pipeline as any).request = async (method:string,url:string) => {
        if (url === "/drama/episodes/ep1" && method === "GET") return {canvas};
        if (url === "/canvas/generation" && method === "POST") { submitted++; assert.fail("duplicate group submitted"); }
        return {ok:true};
    };
    try {
        const job = f.store.claimById(key)!;
        await assert.rejects((f.pipeline as any).runSegmentVideo("ep1",job),/连续组成员已有独立作业或原生成凭证/);
        assert.equal(submitted,0);
        assert.equal(f.store.jobPayload(f.store.job(key)!).videoSubmission,undefined,"group freeze rolled back");
        assert.equal(peer.job(tail)?.task_id,"already-submitted-tail","tail receipt preserved");
        assert.equal(peer.job(tail)?.status,"running");
    } finally { peer.close(); f.close(); }
});


test("dialogue repair guard runs before any job mutation and a confirmed isolated repair retains manual pause", async()=>{
    const f=fixture(true);
    stubProduction(f.pipeline,segments);
    f.store.upsert({dramaId:"d1",status:"running",reviewMode:"auto"});
    await f.pipeline.pause("d1","manual");
    try {
        await assert.rejects(f.pipeline.generateSegments("d1","ep1",["seg-b"],undefined,()=>{throw new Error("stale evidence")}),/stale evidence/);
        assert.deepEqual(f.store.listJobs("d1"),[]);
        assert.equal(f.store.get("d1")?.status,"paused");
        let checked=0;
        const result=await f.pipeline.generateSegments("d1","ep1",["seg-b"],undefined,()=>{checked++});
        assert.equal(result.created,1);
        assert.equal(checked,1);
        assert.equal(f.store.get("d1")?.status,"paused");
        assert.deepEqual(f.store.listJobs("d1").map(job=>f.store.jobPayload(job).segmentId),["seg-b"]);
    } finally {f.close();}
});

test("reviewed segment repair admission and receipt commit together, replay never regenerates a completed segment", async()=>{
    const f=fixture(true);
    stubProduction(f.pipeline,segments);
    f.store.upsert({dramaId:"d1",status:"running",reviewMode:"auto"});
    await f.pipeline.pause("d1","manual");
    const intent={operationId:"visual-repair-fixture",basis:"a".repeat(64)};
    try {
        let checks=0;
        const generate=()=>f.pipeline.generateSegments("d1","ep1",["seg-b"],undefined,()=>{checks++;},intent);
        await assert.rejects(f.pipeline.generateSegments("d1","ep1",["seg-b"],undefined,()=>{throw new Error("stale");},intent),/stale/);
        assert.deepEqual(f.store.listJobs("d1"),[]);
        const originalEnqueue=f.store.enqueue.bind(f.store);
        f.store.enqueue=((...args:Parameters<typeof f.store.enqueue>)=>{
            originalEnqueue(...args);throw new Error("admission interrupted");
        }) as typeof f.store.enqueue;
        await assert.rejects(generate(),/admission interrupted/);
        assert.deepEqual(f.store.listJobs("d1"),[],"job and idempotency receipt both rolled back");
        f.store.enqueue=originalEnqueue;
        const [first,duplicate]=await Promise.all([generate(),generate()]);
        assert.equal(first.created,1);assert.equal(duplicate.replayed,true);
        const job=f.store.listJobs("d1").find(job=>job.kind==="segment_video")!;
        f.store.succeed(job.id,{});
        const before=f.store.job(job.id);
        const peer=new PipelineStore(path.join(f.dir,"runtime.sqlite"));
        const restarted=new DramaPipeline({store:peer,token:"t",baseUrl:"http://127.0.0.1:9"});
        try {
            const replay=await restarted.generateSegments("d1","ep1",["seg-b"],undefined,()=>{throw new Error("stale now");},intent);
            assert.equal(replay.replayed,true);
            assert.deepEqual(peer.job(job.id),before);
            assert.equal(peer.get("d1")?.status,"paused");
        }finally{restarted.stop();peer.close();}
        assert.equal(checks,2,"only attempted and accepted admissions validate the evidence");
    }finally{f.close();}
});

test("visual repair queued intent rejects changed contents or selected take before any media submission",async()=>{
    for(const change of ["prompt","selection","group"]){
        const f=fixture(true);
        const canvasSegments=segments.map(s=>({id:"canvas-"+s.id,prompt:s.prompt,referenceBindings:s.referenceBindings,
            productionClipProjection:{targetId:s.id},selectedVideoModelEnabled:false,selectedVideoModel:"fixture::legacy",...(change==="group"&&s.id==="seg-a"?{motionContextEnabled:true}: {})}));
        stubProduction(f.pipeline,segments,{canvasSegments});
        const request=(f.pipeline as any).request;
        (f.pipeline as any).request=async(method:string,url:string)=>{
            if(method==="GET"&&url==="/drama/episodes/ep1")
                return {canvas:{id:"canvas-1",nodes:[{id:"node-1",metadata:{segments:canvasSegments}}]}};
            if(method==="POST"&&url==="/canvas/generation")assert.fail("repair submitted unexpectedly");
            return request(method,url);
        };
        f.store.upsert({dramaId:"d1",status:"running",reviewMode:"auto"});
        await f.pipeline.pause("d1","manual");
        let fingerprint="a".repeat(64),valid=true;
        const reader={
            versionedReview:true,listEpisodes:()=>[{id:"ep1",episodeNumber:1,canvasId:"canvas-1"}],
            readEpisode:()=>({segments:[],canvasSegmentIds:new Map()}),
            readPromptInputs:()=>new Map(segments.map(s=>[s.id,{projectId:"canvas-1",nodeId:"node-1",clipId:"canvas-"+s.id,
                issue:null,activeWriter:false,hasSavedPrompt:true,promptStatus:"ready",contentFingerprint:fingerprint}])),
            verifyVisualRepair:()=>{if(!valid)throw new Error("selected take changed");},
        };
        (f.pipeline as any).segmentQueueReader=reader;
        const intent={operationId:"repair-"+change,basis:"b".repeat(64),editOperationId:"edit-"+change};
        try{
            const result=await f.pipeline.generateSegments("d1","ep1",["seg-a"],undefined,()=>{},intent);
            assert.equal(result.created,1);
            const key=targetKey("seg-a"),row=f.store.job(key)!;
            assert.equal(f.store.jobPayload(row).standaloneRepairFingerprint,fingerprint);
            assert.deepEqual(f.store.jobPayload(row).standaloneRepairIntent,intent);
            assert.equal(f.store.get("d1")?.status,"paused");
            if(change==="prompt") fingerprint="c".repeat(64);
            if(change==="selection") valid=false;
            const claimed=f.store.claimById(key)!;
            assert.ok(claimed);
            await assert.rejects((f.pipeline as any).runSegmentVideo("ep1",claimed),change==="selection"?/selected take changed/:change==="group"?/连续组/:/返修输入已变化/);
            assert.equal(f.store.jobPayload(f.store.job(key)!).videoSubmission,undefined);
            assert.equal(f.store.job(targetKey("seg-b")),undefined);
        }finally{f.close();}
    }
});

test("selected repair cohort is persisted atomically on its actual segment jobs, and individual retry retains its scope", async () => {
    const f = fixture();
    stubProduction(f.pipeline, segments);
    seedPromptJobs(f.store, segments.length);
    f.pipeline.approve("d1", "ep1", { skipReadinessCheck: true });
    try {
        const receipt = await f.pipeline.generateSegments("d1", "ep1", ["seg-a", "seg-b"]);
        assert.equal(receipt.created, 2);
        const rows = f.store.listEpisodeSegmentJobs("d1", "ep1").filter(row => row.kind === "segment_video");
        const tags = rows.map(row => f.store.jobPayload(row).standaloneRepairBatchId);
        assert.ok(typeof tags[0] === "string");
        assert.equal(tags[0], tags[1]);
        const secondConnection = new PipelineStore(path.join(f.dir, "runtime.sqlite"));
        try {
            const persisted = secondConnection.listEpisodeSegmentJobs("d1", "ep1").filter(row => row.kind === "segment_video");
            assert.deepEqual(persisted.map(row => secondConnection.jobPayload(row).standaloneRepairBatchId), tags);
            f.store.fail(rows[0].id, "repair rejected");
            assert.ok(f.store.requeueForRetry(rows[0].id));
            assert.equal(f.store.jobPayload(f.store.job(rows[0].id)!).standaloneRepairBatchId, tags[0]);
        } finally { secondConnection.close(); }
    } finally { f.close(); }
});
