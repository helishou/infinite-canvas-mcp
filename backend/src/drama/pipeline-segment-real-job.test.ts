import { compressStoredJsonText } from "../json-storage.js";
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

test("segmentQueue：直写行按 payload.segmentId 命中本段，不按生产 index 猜键（重拆后 index 漂移）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "segment-direct-index-"));
    const file = path.join(dir, "runtime.sqlite");
    const seed = new DatabaseSync(file);
    seed.exec(DRAMA_PIPELINE_DDL);
    seed.close();
    // 插入占位表 episode_segment_prompt_states 最小结构，避免 getProduction 路径外的状态表读取干扰（本测只查 jobs 表）。
    const store = new PipelineStore(file);
    const pipeline = new DramaPipeline({ store, token: "t", baseUrl: "http://127.0.0.1:9" });
    store.upsert({ dramaId: "d1", status: "running", reviewMode: "auto", mediaMode: "auto" });
    try {
        // 生产当前有 3 段：seg-a(index0,state 无提示词进行态) / seg-b / seg-c(直写中)。
        // 直写行建于旧段序：落在 :7（payload.segmentId=seg-c, directWrite, running）。
        // 按 index 猜键查 :2 必然 miss -> 回落 state.promptStatus(none) -> 进行中为空，与底部计数 running=1 打架。
        // 用 seed 连接插入测试行（PipelineStore.db 为私有，不经它写）。
    const rawDb = new DatabaseSync(file);
    const now = new Date().toISOString();
    rawDb.prepare("INSERT INTO drama_pipeline_jobs(id,drama_id,episode_id,kind,stage,status,priority,attempt,dedupe_key,label,payload_json,attempts_json,created_at,updated_at,task_id) VALUES(?,?,?,?,?,'running',0,0,?,?,?, '[]',?,?,?)")
        .run("d1:ep1:segment_prompt:7", "d1", "ep1", "segment_prompt", "segment_prompt", "d1:ep1:segment_prompt:7", "第1集 · 段 8 · 视频提示词",
            JSON.stringify({ episodeId: "ep1", episodeNumber: 1, segmentIndex: 7, segmentId: "seg-c", directWrite: true }), now, now, "canvas-text-direct");
    rawDb.close();
        (pipeline as any).request = async (method: string, url: string) => {
            if (url === "/drama/projects/d1/episodes") return { ok: true, episodes: [{ id: "ep1", episodeNumber: 1, canvasId: "" }] };
            if (url === "/drama/episodes/ep1/production") return { ok: true, production: { draft: { director: { source: {
                segments: [
                    { id: "seg-a", state: {} },
                    { id: "seg-b", state: {} },
                    { id: "seg-c", state: {} },
                ],
            } } } } };
            return { ok: true };
        };
        let reads = 0;
        const listEpisodeSegmentJobs = store.listEpisodeSegmentJobs.bind(store);
        store.listEpisodeSegmentJobs = (dramaId, episodeId) => {
            reads++;
            assert.equal(episodeId, "ep1");
            return listEpisodeSegmentJobs(dramaId, episodeId);
        };
        store.listJobs = () => { throw new Error("队列段详情不应扫描整个剧目的作业"); };
        const rows = await pipeline.segmentQueue("d1");
        assert.equal(reads, 1, "命中旧索引、回退段 ID 与孤儿行共用一个分集快照");
        const promptRows = rows.filter(row => row.kind === "prompts");
        assert.equal(promptRows.length, 1, `直写进行中的段必须出现在段队列，实际 ${JSON.stringify(rows.map(r => [r.kind, r.status, r.segmentId]))}`);
        assert.equal(promptRows[0].segmentId, "seg-c");
        assert.equal(promptRows[0].status, "running");
        assert.equal(promptRows[0].runtimeTaskId, "canvas-text-direct");
    } finally { pipeline.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("segmentQueue 补出已重拆孤儿真作业行：计数有的 running/failed 必须在列表可见", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "segment-orphan-"));
    const file = path.join(dir, "runtime.sqlite");
    const seed = new DatabaseSync(file);
    seed.exec(DRAMA_PIPELINE_DDL);
    seed.close();
    const store = new PipelineStore(file);
    const pipeline = new DramaPipeline({ store, token: "t", baseUrl: "http://127.0.0.1:9" });
    store.upsert({ dramaId: "d1", status: "running", reviewMode: "auto", mediaMode: "auto" });
    try {
        // 当前制作稿只剩 seg-new（重拆后）。旧段 seg-old 的真作业行仍在表里：
        // segment_video:0 running、segment_prompt:0 failed —— status.jobCounts 按 jobs 聚合会数到它们，
        // 只按当前 segments 迭代则列表永远看不到（2026-12-12 第4集截图实证：running=1 但进行中为空）。
        const rawDb = new DatabaseSync(file);
        const now = new Date().toISOString();
        const ins = rawDb.prepare("INSERT INTO drama_pipeline_jobs(id,drama_id,episode_id,kind,stage,status,priority,attempt,dedupe_key,label,payload_json,attempts_json,created_at,updated_at,task_id,error) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
        ins.run("d1:ep1:segment_video:0", "d1", "ep1", "segment_video", "segment_video", "running", 0, 3, "d1:ep1:segment_video:0", "第1集 · 段 1 · 视频",
            JSON.stringify({ episodeId: "ep1", episodeNumber: 1, segmentIndex: 0, segmentId: "seg-old" }), "[]", now, now, "task-old-1", null);
        ins.run("d1:ep1:segment_prompt:0", "d1", "ep1", "segment_prompt", "segment_prompt", "failed", 0, 1, "d1:ep1:segment_prompt:0", "第1集 · 段 1 · 视频提示词",
            JSON.stringify({ episodeId: "ep1", episodeNumber: 1, segmentIndex: 0, segmentId: "seg-old" }), "[]", now, now, null, "boom");
        rawDb.close();
        (pipeline as any).request = async (method: string, url: string) => {
            if (url === "/drama/projects/d1/episodes") return { ok: true, episodes: [{ id: "ep1", episodeNumber: 1, canvasId: "" }] };
            if (url === "/drama/episodes/ep1/production") return { ok: true, production: { draft: { director: { source: {
                segments: [{ id: "seg-new", state: {} }],
            } } } } };
            return { ok: true };
        };
        const rows = await pipeline.segmentQueue("d1");
        const byKind = (k: string) => rows.filter(r => r.kind === k);
        assert.equal(byKind("video").length, 1, `孤儿 running 段视频行必须补出，实际 ${JSON.stringify(rows.map(r=>[r.kind,r.status,r.segmentId]))}`);
        assert.equal(byKind("video")[0].status, "running");
        assert.equal(byKind("video")[0].segmentId, "seg-old");
        assert.equal(byKind("prompts").length, 1, "孤儿 failed 段提示词行必须补出（失败页签与待重试同口径）");
        assert.equal(byKind("prompts")[0].status, "failed");
        // status.jobCounts 与列表同口径：计数中的 running/failed 必须能在段队列找到对应真行
        const status = pipeline.status("d1");
        const jc = status.jobCounts as { running: number; failed: number };
        assert.equal(jc.running, 1);
        assert.equal(rows.filter(r => r.status === "running").length, jc.running, "进行中列表行数须与 jobCounts.running 一致");
        assert.equal(rows.filter(r => r.status === "failed").length, jc.failed, "失败列表行数须与 jobCounts.failed 一致");
    } finally { pipeline.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("直写 queued 僵尸经 tick 对账收敛：文本 task 成功但无写回凭证 → 作业失败", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "segment-direct-reconcile-"));
    const file = path.join(dir, "runtime.sqlite");
    const seed = new DatabaseSync(file);
    seed.exec(DRAMA_PIPELINE_DDL);
    seed.close();
    const store = new PipelineStore(file);
    const pipeline = new DramaPipeline({ store, token: "t", baseUrl: "http://127.0.0.1:9" });
    store.upsert({ dramaId: "d1", status: "running", reviewMode: "auto", mediaMode: "auto" });
    try {
        // 复刻实证行：directWrite + queued + task_id=NULL，payload.recoveryTaskId 指向已 succeeded 的 canvas-text。
        const rawDb = new DatabaseSync(file);
        const now = new Date().toISOString();
        rawDb.prepare("INSERT INTO drama_pipeline_jobs(id,drama_id,episode_id,kind,stage,status,priority,attempt,dedupe_key,label,payload_json,attempts_json,created_at,updated_at,task_id) VALUES(?,?,?,?,?,'queued',0,1,?,?,?, '[]',?,?,NULL)")
            .run("d1:ep1:segment_prompt:0", "d1", "ep1", "segment_prompt", "segment_prompt", "d1:ep1:segment_prompt:0", "第1集 · 段 1 · 视频提示词",
                JSON.stringify({ episodeId: "ep1", episodeNumber: 1, segmentIndex: 0, segmentId: "seg-a", directWrite: true, recoveryTaskId: "canvas-text-done" }), now, now);
        rawDb.close();
        (pipeline as any).request = async (method: string, url: string) => {
            if (url === "/tasks/canvas-text-done") return { ok: true, task: { status: "succeeded" } };
            return { ok: true };
        };
        assert.equal(store.job("d1:ep1:segment_prompt:0")!.status, "queued");
        await (pipeline as any).reconcileRunningJobs("d1");
        assert.equal(store.job("d1:ep1:segment_prompt:0")!.status, "failed");
        assert.match(store.job("d1:ep1:segment_prompt:0")!.error || "", /没有返回提示词/);
        const status = pipeline.status("d1");
        assert.equal((status.jobCounts as any).queued, 0, "收敛后 queued 计数同步下降");
        assert.equal((status.jobCounts as any).succeeded, 0);
    } finally { pipeline.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("孤儿 queued 经对账作废：段已重拆且任务终态 → canceled 不计排队；段仍在的 queued 不误伤；新行接管时旧行本轮跳过", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "segment-orphan-reconcile-"));
    const file = path.join(dir, "runtime.sqlite");
    const seed = new DatabaseSync(file);
    seed.exec(DRAMA_PIPELINE_DDL);
    seed.close();
    const store = new PipelineStore(file);
    const pipeline = new DramaPipeline({ store, token: "t", baseUrl: "http://127.0.0.1:9" });
    store.upsert({ dramaId: "d1", status: "running", reviewMode: "auto", mediaMode: "every" });
    try {
        const rawDb = new DatabaseSync(file);
        const now = new Date().toISOString();
        const earlier = new Date(Date.now() - 1000).toISOString();
        const ins = rawDb.prepare("INSERT INTO drama_pipeline_jobs(id,drama_id,episode_id,kind,stage,status,priority,attempt,dedupe_key,label,payload_json,attempts_json,created_at,updated_at,task_id,error) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
        ins.run("d1:ep1:segment_video:0", "d1", "ep1", "segment_video", "segment_video", "queued", 0, 1, "d1:ep1:segment_video:0", "第1集 · 段 1 · 视频",
            JSON.stringify({ episodeId: "ep1", episodeNumber: 1, segmentIndex: 0, segmentId: "seg-old", canvasSegmentId: "clip-old", recoveryTaskId: "task-failed" }), "[]", earlier, earlier, "task-failed", null);
        ins.run("d1:ep1:segment_video:1", "d1", "ep1", "segment_video", "segment_video", "queued", 0, 0, "d1:ep1:segment_video:1", "第1集 · 段 2 · 视频",
            JSON.stringify({ episodeId: "ep1", episodeNumber: 1, segmentIndex: 1, segmentId: "seg-live" }), "[]", now, now, null, null);
        ins.run("d1:ep1:segment_video:9", "d1", "ep1", "segment_video", "segment_video", "queued", 0, 1, "d1:ep1:segment_video:9", "第1集 · 段 10 · 视频",
            JSON.stringify({ episodeId: "ep1", episodeNumber: 1, segmentIndex: 9, segmentId: "seg-gone-but-retaken" }), "[]", earlier, earlier, "task-failed", null);
        ins.run("d1:ep1:segment_video:2", "d1", "ep1", "segment_video", "segment_video", "queued", 0, 1, "d1:ep1:segment_video:2", "第1集 · 段 3 · 视频",
            JSON.stringify({ episodeId: "ep1", episodeNumber: 1, segmentIndex: 2, segmentId: "seg-gone-but-retaken" }), "[]", now, now, "task-live", null);
        rawDb.close();
        (pipeline as any).request = async (method: string, url: string) => {
            if (url.startsWith("/drama/projects/d1/episodes")) return { ok: true, episodes: [{ id: "ep1", episodeNumber: 1, canvasId: "" }] };
            if (url.startsWith("/drama/episodes/ep1/production")) return { ok: true, production: { draft: { director: { source: {
                segments: [{ id: "seg-new", state: {} }, { id: "seg-live", state: {} }],
            } } } } };
            if (url === "/tasks/task-failed") return { ok: true, task: { status: "failed", error: "ComfyUI 未启动" } };
            if (url === "/tasks/task-live") return { ok: true, task: { status: "running" } };
            return { ok: true };
        };
        await (pipeline as any).reconcileRunningJobs("d1");
        assert.equal(store.job("d1:ep1:segment_video:0")!.status, "canceled", "孤儿 queued（段已重拆+任务终态）须对账作废");
        assert.ok(String(store.job("d1:ep1:segment_video:0")!.attempts_json).includes("ORPHAN_SEGMENT_CANCELED"), "作废须留痕可查");
        assert.equal(store.job("d1:ep1:segment_video:1")!.status, "queued", "段仍在的 queued 不得误作废");
        assert.equal(store.job("d1:ep1:segment_video:9")!.status, "queued", "同 segmentId 新行在途接管时旧行本轮跳过");
        assert.equal(store.job("d1:ep1:segment_video:2")!.status, "queued", "新行任务仍在跑须保留");
        const status = pipeline.status("d1");
        assert.equal((status.jobCounts as any).queued, 3, "作废行不计排队，计数与列表同源");
        assert.equal((status.jobCounts as any).byStatus?.canceled, 1, "作废行在 byStatus 留痕可查");
        (pipeline as any).segmentQueueCache.clear();
        const rows = await pipeline.segmentQueue("d1");
        const orphan = rows.find(r => r.segmentId === "seg-old")!;
        assert.ok(orphan, "已作废孤儿行须在全部列表可见（不删行）");
        assert.equal(orphan.status, "canceled");
        assert.match(String(orphan.waitReason), /已作废/, "孤儿行状态须与终态文案一致");
        assert.doesNotMatch(String(orphan.label), /段 1 ·/, "孤儿行不得冒充当前段序号");
    } finally { pipeline.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("segmentQueue 进程内直查 generation_logs：HTTP 自调用失败时模型/taskId/时间仍下发", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "segment-log-direct-"));
    const file = path.join(dir, "runtime.sqlite");
    const seed = new DatabaseSync(file);
    seed.exec(DRAMA_PIPELINE_DDL);
    // generation_logs 最小列（与 database-schema 同名子集）：latestGenerationLogsBySegment 只读这些列。
    seed.exec(`CREATE TABLE IF NOT EXISTS generation_logs (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, node_id TEXT, segment_id TEXT,
        status TEXT NOT NULL, platform TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'pipeline',
        workflow TEXT, model TEXT, task_mode TEXT, prompt TEXT,
        references_json TEXT NOT NULL DEFAULT '[]', input_counts_json TEXT NOT NULL DEFAULT '{}',
        runtime_task_id TEXT, prompt_id TEXT,
        started_at TEXT NOT NULL, finished_at TEXT, duration_ms INTEGER NOT NULL DEFAULT 0,
        outputs_json TEXT NOT NULL DEFAULT '[]', error TEXT, params_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    seed.prepare(`INSERT INTO generation_logs
        (id,project_id,node_id,segment_id,status,platform,workflow,model,task_mode,prompt,runtime_task_id,
         started_at,finished_at,duration_ms,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run("log-1", "canvas-ep1", "node-1", "clip-seg-a", "success", "selected-video-model",
            "engine-local::全能视频模型V", "engine-local::全能视频模型V", "ref2va", "一段真实提示词",
            "h3-task-1", "2026-12-12T05:13:02.000Z", "2026-12-12T05:14:19.000Z", 77061,
            "2026-12-12T05:13:02.000Z", "2026-12-12T05:14:19.000Z");
    seed.close();
    const store = new PipelineStore(file);
    const pipeline = new DramaPipeline({ store, token: "t", baseUrl: "http://127.0.0.1:9" });
    store.upsert({ dramaId: "d1", status: "running", reviewMode: "auto", mediaMode: "auto" });
    try {
        (pipeline as any).request = async (method: string, url: string) => {
            if (url.startsWith("/drama/projects/d1/episodes")) return { ok: true, episodes: [{ id: "ep1", episodeNumber: 1, canvasId: "canvas-ep1" }] };
            if (url.startsWith("/drama/episodes/ep1/production")) return { ok: true, production: { draft: { director: { source: {
                segments: [{ id: "seg-a", state: { videoStatus: "ready" } }],
            } } } } };
            if (url.startsWith("/canvas/projects/canvas-ep1")) return { ok: true, project: { nodes: [
                { id: "node-1", metadata: { segments: [{ id: "clip-seg-a", productionClipProjection: { targetId: "seg-a" } }] } },
            ] } };
            // HTTP 自调用模拟 terminated：旧实现整段失败时本测试必红；直查路径不应触达这里。
            throw new Error("terminated");
        };
        const rows = await pipeline.segmentQueue("d1");
        const video = rows.find(row => row.kind === "video");
        assert.ok(video, "段视频行须可见");
        assert.equal(video.model, "engine-local::全能视频模型V");
        assert.equal(video.workflow, "engine-local::全能视频模型V");
        assert.equal(video.runtimeTaskId, "h3-task-1");
        assert.equal(video.startedAt, "2026-12-12T05:13:02.000Z");
        assert.equal(video.finishedAt, "2026-12-12T05:14:19.000Z");
        assert.equal(video.prompt, "一段真实提示词");
    } finally { pipeline.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("segmentQueue：成功真行 + 同段后来无关失败日志 → 行 error 为空且下发精确输入/产物", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "segment-exact-log-"));
    const file = path.join(dir, "runtime.sqlite");
    const seed = new DatabaseSync(file);
    seed.exec(DRAMA_PIPELINE_DDL);
    seed.exec(`CREATE TABLE IF NOT EXISTS generation_logs (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, node_id TEXT, segment_id TEXT,
        status TEXT NOT NULL, platform TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'pipeline',
        workflow TEXT, model TEXT, task_mode TEXT, prompt TEXT,
        references_json TEXT NOT NULL DEFAULT '[]', input_counts_json TEXT NOT NULL DEFAULT '{}',
        runtime_task_id TEXT, prompt_id TEXT,
        started_at TEXT NOT NULL, finished_at TEXT, duration_ms INTEGER NOT NULL DEFAULT 0,
        outputs_json TEXT NOT NULL DEFAULT '[]', error TEXT, params_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    seed.exec(`CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, kind TEXT, status TEXT, params_json TEXT NOT NULL DEFAULT '{}', error TEXT)`);
    const insLog = seed.prepare(`INSERT INTO generation_logs
        (id,project_id,node_id,segment_id,status,platform,workflow,model,task_mode,prompt,runtime_task_id,
         started_at,finished_at,duration_ms,created_at,updated_at,references_json,outputs_json,input_counts_json,params_json,error)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    // 本作业成功子日志（父=parent-1）：带 1 张参考图 + 1 个视频产物。
    insLog.run("log-ok", "canvas-ep1", "node-1", "clip-seg-a", "success", "selected-video-model",
        "engine-local::全能视频模型V", "engine-local::全能视频模型V", "ref2va", "成功的那次提示词",
        "child-ok", "2026-12-08T17:33:03.000Z", "2026-12-08T17:33:39.000Z", 36000,
        "2026-12-08T17:33:03.000Z", "2026-12-08T17:33:39.000Z",
        JSON.stringify([{ label: "<Picture 1>", role: "scene", storageKey: "image:ref1", mimeType: "image/png", url: "/media/image%3Aref1" }]),
        JSON.stringify([{ url: "/media/video%3Av1", storageKey: "video:v1", type: "video", mimeType: "video/mp4" }]),
        JSON.stringify({ image: 1 }), JSON.stringify({}), null);
    // 同画布段后来无关失败日志（父=另一任务）：旧“按段最新”会错认成当前错误——本测必须绿。
    insLog.run("log-fail-later", "canvas-ep1", "node-1", "clip-seg-a", "failed", "selected-video-model",
        "engine-local::全能视频模型V", "engine-local::全能视频模型V", "ref2va", "后来失败那次的提示词",
        "child-fail", "2026-12-12T04:49:30.000Z", "2026-12-12T04:49:31.000Z", 1000,
        "2026-12-12T04:49:30.000Z", "2026-12-12T04:49:31.000Z",
        JSON.stringify([{ label: "<Picture 1>", storageKey: "image:other" }]), JSON.stringify([]),
        JSON.stringify({ image: 1 }), JSON.stringify({}), "提交 ComfyUI 工作流失败：http://127.0.0.1:8188/prompt（TypeError: fetch failed）");
    seed.prepare("INSERT INTO tasks(id,kind,status,params_json,error) VALUES(?,?,?,?,?)")
        .run("child-ok", "canvas-video", "succeeded", compressStoredJsonText(JSON.stringify({ parentTaskId: "parent-1" })), null);
    seed.prepare("INSERT INTO tasks(id,kind,status,params_json,error) VALUES(?,?,?,?,?)")
        .run("child-fail", "canvas-video", "failed", JSON.stringify({ parentTaskId: "parent-other" }), "提交 ComfyUI 工作流失败");
    // Same parent run, but belongs to a different Clip on the same node.
    insLog.run("sibling", "canvas-ep1", "node-1", "clip-other", "success", "selected-video-model",
        "other", "other", "ref2va", "sibling prompt", "child-sibling", "2026-12-13T05:00:00.000Z", "2026-12-13T05:00:01.000Z", 1000,
        "2026-12-13T05:00:00.000Z", "2026-12-13T05:00:01.000Z", "[]", "[]", "{}", "{}", null);
    seed.prepare("INSERT INTO tasks(id,kind,status,params_json) VALUES(?,?,?,?)")
        .run("child-sibling", "canvas-video", "succeeded", JSON.stringify({ parentTaskId: "parent-1" }));
    // Duplicated physical ID on a different carrier must not win by recency.
    insLog.run("shadow-node", "canvas-ep1", "other-node", "clip-seg-a", "success", "selected-video-model",
        "shadow", "shadow", "ref2va", "wrong carrier", "child-ok", "2026-12-14T05:00:00.000Z", "2026-12-14T05:00:01.000Z", 1000,
        "2026-12-14T05:00:00.000Z", "2026-12-14T05:00:01.000Z", "[]", "[]", "{}", "{}", null);
    seed.close();
    const store = new PipelineStore(file);
    const pipeline = new DramaPipeline({ store, token: "t", baseUrl: "http://127.0.0.1:9" });
    store.upsert({ dramaId: "d1", status: "running", reviewMode: "auto", mediaMode: "auto" });
    try {
        const rawDb = new DatabaseSync(file);
        const now = new Date().toISOString();
        rawDb.prepare("INSERT INTO drama_pipeline_jobs(id,drama_id,episode_id,kind,stage,status,priority,attempt,dedupe_key,label,payload_json,attempts_json,created_at,updated_at,task_id,error,started_at,finished_at) VALUES(?,?,?,?,?,'succeeded',0,1,?,?,?, ?,?,?,?,NULL,?,?)")
            .run("d1:ep1:segment_video:0", "d1", "ep1", "segment_video", "segment_video", "d1:ep1:segment_video:0", "第1集 · 段 1 · 视频",
                JSON.stringify({ episodeId: "ep1", episodeNumber: 1, segmentIndex: 0, segmentId: "seg-a" }),
                JSON.stringify([{ at: now, attempt: 0, error: "历史失败" }]), now, now, "parent-1", now, now);
        rawDb.close();
        (pipeline as any).request = async (method: string, url: string) => {
            if (url.startsWith("/drama/projects/d1/episodes")) return { ok: true, episodes: [{ id: "ep1", episodeNumber: 1, canvasId: "canvas-ep1" }] };
            if (url.startsWith("/drama/episodes/ep1/production")) return { ok: true, production: { draft: { director: { source: {
                segments: [{ id: "seg-a", state: { videoStatus: "ready" } }],
            } } } } };
            if (url.startsWith("/canvas/projects/canvas-ep1")) return { ok: true, project: { nodes: [
                { id: "node-1", metadata: { segments: [{ id: "clip-seg-a", productionClipProjection: { targetId: "seg-a" } }] } },
            ] } };
            throw new Error("terminated");
        };
        const rows = await pipeline.segmentQueue("d1");
        const video = rows.find(row => row.kind === "video");
        assert.ok(video, "段视频行须可见");
        assert.equal(video.status, "succeeded");
        assert.equal(video.error, null, "终态成功不得显示历史/无关失败为当前错误");
        assert.equal(video.prompt, "成功的那次提示词", "提示词须取本作业精确日志，不是同段最新日志");
        assert.equal(video.generationLogId, "log-ok");
        assert.equal((video.inputs as any[]).length, 1);
        assert.equal((video.inputs as any[])[0].storageKey, "image:ref1");
        assert.equal((video.outputs as any[])[0].storageKey, "video:v1");
        // A real new attempt with no admission receipt must not borrow the
        // previous selected video's log or the unrelated later failed log.
        const raw = new DatabaseSync(file);
        raw.prepare("UPDATE drama_pipeline_jobs SET status='failed',task_id=NULL,error='preflight rejected' WHERE id=?")
            .run("d1:ep1:segment_video:0");
        raw.close();
        const rejected = (await (pipeline as any).computeSegmentQueue("d1")).find(row => row.kind === "video")!;
        assert.equal(rejected.error, "preflight rejected");
        assert.equal(rejected.generationLogId, null);
        assert.equal(rejected.runtimeTaskId, null);
        assert.equal(rejected.prompt, null);

    } finally { pipeline.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
