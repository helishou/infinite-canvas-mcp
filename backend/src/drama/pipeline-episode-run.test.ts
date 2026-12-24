/** 整集后台生成：一次登记全部段与合成作业，沿用流水线原有作业/依赖/恢复调度。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { DRAMA_OPERATION_RECEIPTS_DDL, DRAMA_PIPELINE_DDL } from "../database-schema.js";
import { BackendEventBus } from "../events.js";
import { DramaPipeline } from "./pipeline.js";
import { PipelineStore, type JobRow } from "./pipeline-store.js";

const DRAMA = "d1";
const EPISODE = "ep4";
const OP = "11111111-1111-4111-8111-111111111111";
const OP2 = "22222222-2222-4222-8222-222222222222";

function fixture(options: { status?: "running" | "paused" | "completed" | "draft" } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-episode-run-"));
    const file = path.join(dir, "runtime.sqlite");
    const seed = new DatabaseSync(file);
    seed.exec(DRAMA_PIPELINE_DDL);
    seed.exec(DRAMA_OPERATION_RECEIPTS_DDL);
    seed.exec("CREATE TABLE drama_episodes (id TEXT PRIMARY KEY, drama_id TEXT NOT NULL, episode_number INTEGER NOT NULL, canvas_id TEXT)");
    seed.prepare("INSERT INTO drama_episodes (id, drama_id, episode_number, canvas_id) VALUES (?,?,?,?)").run(EPISODE, DRAMA, 4, "canvas-1");
    seed.close();
    const store = new PipelineStore(file);
    const events = new BackendEventBus();
    const published: Array<{ type: string; entityId?: string; payload?: unknown }> = [];
    events.subscribe(event => { if (String(event.type).startsWith("production.run.")) published.push(event as any); });
    const pipeline = new DramaPipeline({ store, token: "t", baseUrl: "http://127.0.0.1:9", events });
    if (options.status !== "draft") store.upsert({ dramaId: DRAMA, status: options.status ?? "running", reviewMode: "auto", mediaMode: "auto" });
    return { dir, file, store, pipeline, events, published, close: () => { pipeline.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

const segments = [
    { id: "seg-a", prompt: "第一位侠客走过长廊", referenceBindings: [{ id: "r1", storageKey: "image:a" }] },
    { id: "seg-b", prompt: "第二位侠客继续前行", referenceBindings: [{ id: "r2", storageKey: "image:b" }] },
    { id: "seg-c", prompt: "第三位侠客停在门前", referenceBindings: [{ id: "r3", storageKey: "image:c" }] },
];

function stubProduction(pipeline: DramaPipeline, source = segments, settings: Record<string, unknown> = {}) {
    const canvasSegments = source.map(segment => ({
        id: `canvas-${segment.id}`, prompt: segment.prompt, referenceBindings: segment.referenceBindings,
        productionClipProjection: { targetId: segment.id },
    }));
    (pipeline as any).request = async (_method: string, url: string) => {
        if (url.includes("/production")) return { production: { revision: 1, draft: { settings, director: { sourceHash: "hash-1", source: { segments: source } } } } };
        if (url.includes("/drama/episodes/")) return { episode: { canvasId: "canvas-1" }, canvas: { id: "canvas-1", nodes: [] } };
        if (url.includes("/canvas/projects/")) return { project: { nodes: [{ id: "node-1", metadata: { segments: canvasSegments } }] } };
        return { ok: true };
    };
}

function delivery(extra: Record<string, unknown> = {}) {
    return { operationId: OP, resolution: "1080p" as const, forceRegenerate: true, ...extra };
}

function videoJobs(store: PipelineStore) {
    return store.listJobs(DRAMA).filter(job => job.kind === "segment_video").sort((a, b) => Number(store.jobPayload(a).segmentIndex) - Number(store.jobPayload(b).segmentIndex));
}

test("整集生成一次登记全部段与合成作业，参数冻结在作业里", async () => {
    const f = fixture();
    stubProduction(f.pipeline);
    try {
        const result = await f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        assert.equal(result.requested, 3);
        assert.equal(result.renderJobId, `${DRAMA}:${EPISODE}:render`);
        assert.equal(result.replayed, undefined);
        const jobs = videoJobs(f.store);
        assert.deepEqual(jobs.map(job => job.status), ["queued", "queued", "queued"]);
        jobs.forEach((job, index) => {
            const payload = f.store.jobPayload(job);
            assert.equal(payload.segmentId, segments[index].id);
            assert.equal(payload.canvasSegmentId, `canvas-${segments[index].id}`);
            assert.equal(payload.segmentIndex, index);
            assert.equal(payload.manualForceRegenerate, true);
            assert.equal(payload.episodeRun.operationId, OP);
            assert.equal(payload.episodeRun.resolution, "1080p");
            assert.equal(payload.episodeRun.canvasId, "canvas-1");
            assert.equal(payload.episodeRun.sourceHash, "hash-1");
        });
        const render = f.store.job(`${DRAMA}:${EPISODE}:render`)!;
        const payload = f.store.jobPayload(render);
        assert.deepEqual(payload.renderTargets, ["seg-a", "seg-b", "seg-c"]);
        assert.equal(payload.episodeRun.operationId, OP);
        assert.equal(payload.episodeOnly, false, "剧目本来就在跑，不改写整体状态");
        assert.equal(f.store.get(DRAMA)?.status, "running");
    } finally { f.close(); }
});

test("同一 operationId 重放返回原回执，不重复登记；换参数复用编号被拒绝", async () => {
    const f = fixture();
    stubProduction(f.pipeline);
    try {
        const first = await f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        const before = f.store.listJobs(DRAMA).length;
        const replay = await f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        assert.equal(replay.replayed, true);
        assert.equal(replay.requested, first.requested);
        assert.equal(f.store.listJobs(DRAMA).length, before);
        await assert.rejects(() => f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery({ resolution: "720p" })), /已用于其他请求/);
    } finally { f.close(); }
});

test("本集已有在途的整集生成或合成：新的一次登记被拒绝，不混入同一队列", async () => {
    const f = fixture();
    stubProduction(f.pipeline);
    try {
        await f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        await assert.rejects(() => f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery({ operationId: OP2 })), /本集已有生成或合成任务/);
        assert.equal(videoJobs(f.store).length, 3);
        assert.equal(f.store.jobPayload(f.store.job(`${DRAMA}:${EPISODE}:render`)!).episodeRun.operationId, OP);
    } finally { f.close(); }
});

test("暂停中的剧目只跑这次登记的整集，结束后恢复原暂停状态", async () => {
    const f = fixture({ status: "paused" });
    stubProduction(f.pipeline);
    try {
        await f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        assert.equal(f.store.get(DRAMA)?.status, "running", "入队后临时放行调度");
        const renderId = `${DRAMA}:${EPISODE}:render`;
        const payload = f.store.jobPayload(f.store.job(renderId)!);
        assert.equal(payload.episodeOnly, true);
        assert.equal(payload.previousStatus, "paused");
        for (const job of videoJobs(f.store)) f.store.succeed(job.id, {});
        f.store.succeed(renderId, {});
        f.store.finishEpisodeScope(DRAMA);
        assert.equal(f.store.get(DRAMA)?.status, "paused");
        assert.equal(f.store.jobPayload(f.store.job(renderId)!).episodeOnly, undefined);
    } finally { f.close(); }
});

test("从未起过流水线的剧目：整集跑完后回到未开始，不冒充整部已完成", async () => {
    const f = fixture({ status: "draft" });
    stubProduction(f.pipeline);
    try {
        await f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        assert.equal(f.store.get(DRAMA)?.status, "running", "入队后临时建立调度行");
        const renderId = `${DRAMA}:${EPISODE}:render`;
        assert.equal(f.store.jobPayload(f.store.job(renderId)!).episodeOnly, true);
        for (const job of videoJobs(f.store)) f.store.succeed(job.id, {});
        f.store.succeed(renderId, {});
        f.store.finishEpisodeScope(DRAMA);
        assert.equal(f.store.get(DRAMA), undefined);
    } finally { f.close(); }
});

test("依赖与合成闸门：前段未完成时后续段等待，合成等本轮全部段", async () => {
    const f = fixture();
    stubProduction(f.pipeline);
    const store = f.store;
    const jobOf = (targetId: string) => videoJobs(store).find(job => store.jobPayload(job).segmentId === targetId)!;
    (f.pipeline as any).segmentQueueReader = {
        readPromptInputs: () => new Map(segments.map(segment => [segment.id, { clipId: `canvas-${segment.id}` }])),
        readVideoDependencies: () => new Map<string, any>([
            ["seg-a", null],
            ["seg-b", { previousSegmentId: "seg-a", previousCanvasSegmentId: "canvas-seg-a",
                previousActive: ["queued", "running"].includes(jobOf("seg-a")?.status ?? ""), previousReady: jobOf("seg-a")?.status === "succeeded" }],
            ["seg-c", { previousSegmentId: "seg-b", previousCanvasSegmentId: "canvas-seg-b",
                previousActive: ["queued", "running"].includes(jobOf("seg-b")?.status ?? ""), previousReady: jobOf("seg-b")?.status === "succeeded" }],
        ]),
    };
    try {
        await f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        const status = () => JSON.stringify(f.pipeline.status(DRAMA));
        assert.match(status(), /等待本轮 3 段视频完成/);
        assert.match(status(), /等待第 1 段视频完成/);
        assert.match(status(), /等待第 2 段视频完成/);
        store.succeed(jobOf("seg-a").id, {});
        assert.doesNotMatch(status(), /等待第 1 段视频完成/);
        assert.match(status(), /等待第 2 段视频完成/, "第 3 段仍等第 2 段");
        store.succeed(jobOf("seg-b").id, {});
        store.succeed(jobOf("seg-c").id, {});
        assert.doesNotMatch(status(), /等待本轮/);
        assert.doesNotMatch(status(), /等待第 \d 段视频完成/);
    } finally { f.close(); }
});

test("派发范围：暂停剧目登记的整集只领取本轮 operationId 的作业", async () => {
    const f = fixture({ status: "paused" });
    stubProduction(f.pipeline);
    const launched: string[] = [];
    (f.pipeline as any).launchJob = (_row: unknown, job: JobRow) => { launched.push(job.id); };
    (f.pipeline as any).segmentQueueReader = {
        readPromptInputs: () => new Map(segments.map(segment => [segment.id, { clipId: `canvas-${segment.id}` }])),
        readVideoDependencies: () => new Map<string, any>([
            ["seg-a", null], ["seg-b", null], ["seg-c", null],
        ]),
    };
    try {
        await f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        // 别的作业就算就绪也不在本次派发范围里。
        f.store.enqueue({ id: "unrelated", dramaId: DRAMA, episodeId: EPISODE, kind: "segment_video", stage: "segment_video", dedupeKey: "unrelated",
            payload: { episodeId: EPISODE, segmentIndex: 9, segmentId: "seg-z", canvasSegmentId: "canvas-seg-z" } });
        const pipelineRow = f.store.get(DRAMA)!;
        (f.pipeline as any).dispatch(pipelineRow, new Set([OP]));
        assert.ok(launched.includes(videoJobs(f.store)[0].id));
        assert.ok(!launched.includes("unrelated"), "不带本轮 operationId 的作业不领取");
        assert.ok(launched.every(id => id !== `${DRAMA}:${EPISODE}:render`), "合成在上游未完成前不领取");
    } finally { f.close(); }
});

test("整集进度：返回本轮计数与首个失败", async () => {
    const f = fixture();
    stubProduction(f.pipeline);
    try {
        await f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        const before = (await f.pipeline.episodeProgress(DRAMA, EPISODE))!;
        assert.equal(before.operationId, OP);
        assert.equal(before.total, 3);
        assert.deepEqual(before.counts, { queued: 3 });
        assert.equal(before.render, "queued");
        const jobs = videoJobs(f.store);
        f.store.succeed(jobs[0].id, {});
        f.store.fail(jobs[1].id, "EXAMPLE_FAIL");
        const after = (await f.pipeline.episodeProgress(DRAMA, EPISODE))!;
        assert.deepEqual(after.counts, { succeeded: 1, failed: 1, queued: 1 });
        assert.equal(after.firstFailure?.segmentId, "seg-b");
        assert.match(String(after.firstFailure?.message), /EXAMPLE_FAIL/);
        assert.equal(await f.pipeline.episodeProgress("other-drama", EPISODE), null);
    } finally { f.close(); }
});

test("整集事件：段失败发 blocked，合成成功发 completed", async () => {
    const f = fixture();
    stubProduction(f.pipeline);
    try {
        await f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        const jobs = videoJobs(f.store);
        f.store.fail(jobs[0].id, "EXAMPLE_FAIL");
        (f.pipeline as any).notifyEpisodeJob(f.store.job(jobs[0].id));
        const blocked = f.published.at(-1)!;
        assert.equal(blocked.type, "production.run.blocked");
        assert.equal(blocked.entityId, EPISODE);
        assert.equal((blocked.payload as any).operationId ?? (blocked as any).operationId, OP);
        assert.equal((blocked.payload as any).segmentId, "seg-a");

        const renderId = `${DRAMA}:${EPISODE}:render`;
        f.store.succeed(renderId, {});
        (f.pipeline as any).notifyEpisodeJob(f.store.job(renderId));
        const completed = f.published.at(-1)!;
        assert.equal(completed.type, "production.run.completed");
        assert.equal(completed.entityId, EPISODE);
        f.store.succeed(jobs[0].id, {});
        const count = f.published.length;
        (f.pipeline as any).notifyEpisodeJob(f.store.job(jobs[0].id));
        assert.equal(f.published.length, count, "段成功本身不触发整集事件");
    } finally { f.close(); }
});

const RESTART_SEGMENTS = [
    { id: "seg-1", prompt: "第一段：侠客推门", referenceBindings: [{ id: "r1", storageKey: "image:1" }] },
    { id: "seg-2", prompt: "第二段：侠客走进长廊", referenceBindings: [{ id: "r2", storageKey: "image:2" }] },
    { id: "seg-3", prompt: "第三段：侠客拔剑", referenceBindings: [{ id: "r3", storageKey: "image:3" }] },
    { id: "seg-4", prompt: "第四段：对手回头", referenceBindings: [{ id: "r4", storageKey: "image:4" }] },
];

/** 依赖真值从当前作业行实时读：seg-1 → seg-2 → seg-3 尾帧串联，seg-4 独立。 */
function restartQueueReader(store: PipelineStore) {
    const previous = (segmentId: string) => store.listJobs(DRAMA)
        .find(job => job.kind === "segment_video" && store.jobPayload(job).segmentId === segmentId);
    const edge = (segmentId: string) => {
        const row = previous(segmentId);
        return { previousSegmentId: segmentId, previousCanvasSegmentId: `canvas-${segmentId}`,
            previousActive: ["queued", "running"].includes(row?.status ?? ""), previousReady: row?.status === "succeeded" };
    };
    return {
        readPromptInputs: () => new Map(RESTART_SEGMENTS.map(segment => [segment.id, { clipId: `canvas-${segment.id}` }])),
        readVideoDependencies: () => new Map<string, any>([
            ["seg-1", null], ["seg-2", edge("seg-1")], ["seg-3", edge("seg-2")], ["seg-4", null],
        ]),
    };
}

test("带任务重启：已完成段不重复生成，在途任务按原任务收敛，重启后只继续下一段与合成", async () => {
    const f = fixture();
    stubProduction(f.pipeline, RESTART_SEGMENTS);
    let store = f.store;
    let pipeline = f.pipeline;
    const cleanup = () => { pipeline.stop(); try { store.close(); } catch { /* 旧连接已关闭 */ } fs.rmSync(f.dir, { recursive: true, force: true }); };
    try {
        (pipeline as any).segmentQueueReader = restartQueueReader(store);
        await pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        const renderId = `${DRAMA}:${EPISODE}:render`;
        const jobOf = (segmentId: string) => store.listJobs(DRAMA)
            .filter(job => job.kind === "segment_video")
            .find(job => store.jobPayload(job).segmentId === segmentId)!;
        const claim = (segmentId: string, taskId: string) => {
            const job = jobOf(segmentId);
            store.markRunning(store.claimById(job.id)!.id, taskId);
        };
        // 崩溃前的现场：第 1 段已完成并记账；第 2 段的原任务仍在引擎运行；
        // 第 4 段已派发、引擎在进程不在时已完成但本地还没收敛；第 3 段等第 2 段，没派发。
        claim("seg-1", "task-1");
        store.succeed(jobOf("seg-1").id, { storageKey: "video:seg-1" });
        claim("seg-2", "task-2");
        claim("seg-4", "task-4");
        const completedBeforeRestart = store.job(jobOf("seg-1").id)!;
        assert.deepEqual(["seg-1", "seg-2", "seg-3", "seg-4"].map(segmentId => store.job(jobOf(segmentId).id)!.status),
            ["succeeded", "running", "queued", "running"]);
        assert.equal(store.job(renderId)!.status, "queued");

        // ── 进程重启：同一 SQLite 重新打开 + 新的 DramaPipeline 实例（内存全空） ──
        pipeline.stop();
        store.close();
        store = new PipelineStore(f.file);
        pipeline = new DramaPipeline({ store, token: "restarted", baseUrl: "http://127.0.0.1:9", events: f.events });

        const tasks: Record<string, { id: string; status: string; kind: string }> = {
            "task-1": { id: "task-1", status: "succeeded", kind: "canvas-h3-run" },
            "task-2": { id: "task-2", status: "running", kind: "canvas-h3-run" },
            "task-4": { id: "task-4", status: "succeeded", kind: "canvas-h3-run" },
        };
        const reads: Array<{ method: string; path: string }> = [];
        (pipeline as any).request = async (method: string, path: string) => {
            reads.push({ method, path });
            if (path.startsWith("/tasks/")) return { task: tasks[decodeURIComponent(path.slice("/tasks/".length))] };
            if (path === `/drama/projects/${DRAMA}/episodes`) return { episodes: [{ id: EPISODE }] };
            if (path === `/drama/episodes/${EPISODE}/production`)
                return { production: { revision: 1, draft: { settings: {}, director: { sourceHash: "hash-1", source: { segments: RESTART_SEGMENTS } } } } };
            return { ok: true };
        };
        // 测试手动按 tick 的顺序驱动：不让 wake 的延时 tick 抢跑，也不真正领取执行任务。
        (pipeline as any).wake = () => {};
        (pipeline as any).segmentQueueReader = restartQueueReader(store);
        const launched: string[] = [];
        (pipeline as any).launchJob = (_row: unknown, job: JobRow) => { launched.push(job.id); };
        const dispatch = () => { launched.length = 0; (pipeline as any).dispatch(store.get(DRAMA)!); return [...launched]; };

        await (pipeline as any).rebuildRuntimeState();
        await (pipeline as any).reconcileRunningJobs(DRAMA);

        // 对账：已完成段原样保留；仍在跑的任务保持等待；停机期间完成的任务按原回执收敛。
        assert.deepEqual(store.job(jobOf("seg-1").id), completedBeforeRestart, "重启前已完成段的行一个字段都不动");
        assert.equal(store.job(jobOf("seg-2").id)!.status, "running", "原任务仍在引擎运行 → 保持等待，不回队");
        assert.equal(store.job(jobOf("seg-2").id)!.task_id, "task-2");
        assert.equal(store.job(jobOf("seg-2").id)!.attempt, 1);
        const adopted = store.job(jobOf("seg-4").id)!;
        assert.equal(adopted.status, "succeeded", "停机期间引擎已完成 → 按原任务回执收敛，不重提");
        assert.equal(adopted.task_id, "task-4");
        assert.equal(adopted.attempt, 1, "回收不重新领取、不重复生成");
        assert.match(adopted.attempts_json, /recoveredFromTask/);
        assert.equal((store.jobPayload(adopted).episodeRun as any).operationId, OP, "回收后仍归属本轮整集");
        assert.equal(store.job(jobOf("seg-3").id)!.status, "queued");
        assert.equal(store.job(jobOf("seg-3").id)!.attempt, 0);
        assert.ok(reads.every(call => call.method === "GET"), "重启对账只读原任务，不提交、不改派");
        assert.ok(!reads.some(call => call.path.includes("task-1")), "已完成段的任务不再被观察");
        assert.ok(reads.some(call => call.path === "/tasks/task-2") && reads.some(call => call.path === "/tasks/task-4"));
        assert.equal(store.listJobs(DRAMA).length, 5, "重启对账不新建作业");
        // 模拟 tick 的下一步：只有连任务号都没有的僵尸才会被超时回收，带任务号的在途作业不能被改派。
        // 带任务号的在途作业即使已远超僵尸回收 TTL，也不能被改派成第二次生成。
        store.db.prepare("UPDATE drama_pipeline_jobs SET started_at=? WHERE id=?").run(new Date(Date.now() - 3 * 3600_000).toISOString(), jobOf("seg-2").id);
        assert.equal(store.recoverStaleRunning(DRAMA, 45 * 60 * 1000), 0, "带任务号的在途作业不被超时回收改派");
        assert.equal(store.job(jobOf("seg-2").id)!.status, "running");
        const waiting = JSON.stringify(pipeline.status(DRAMA));
        assert.match(waiting, /等待第 2 段视频完成/, "第 3 段在等第 2 段的原任务");
        assert.match(waiting, /等待本轮 2 段视频完成/, "合成还在等第 2、3 段");

        // 重启后第一次派发：第 3 段等第 2 段、合成等全部段 → 没有可领取的作业，已完成段不会被再领一次。
        assert.deepEqual(dispatch(), []);
        assert.equal(store.listJobs(DRAMA).filter(job => job.kind === "segment_video").length, 4, "不为已完成段新建作业");

        // 第 2 段的原任务在引擎里跑完：按原任务收敛，不回队重跑。
        tasks["task-2"].status = "succeeded";
        await (pipeline as any).reconcileRunningJobs(DRAMA);
        assert.equal(store.job(jobOf("seg-2").id)!.status, "succeeded");
        assert.equal(store.job(jobOf("seg-2").id)!.attempt, 1, "沿用原任务，不重新领取");
        assert.equal(store.job(jobOf("seg-2").id)!.task_id, "task-2");
        assert.deepEqual(dispatch(), [jobOf("seg-3").id], "只领取依赖已就绪的第 3 段；已完成的 1/2/4 段不再出现");
        assert.equal(store.job(jobOf("seg-3").id)!.attempt, 1);

        // 第 3 段的任务：还在跑不回队；跑完后按原任务收敛；随后只领取合成。
        store.markRunning(jobOf("seg-3").id, "task-3");
        tasks["task-3"] = { id: "task-3", status: "running", kind: "canvas-h3-run" };
        await (pipeline as any).reconcileRunningJobs(DRAMA);
        assert.equal(store.job(jobOf("seg-3").id)!.status, "running");
        tasks["task-3"].status = "succeeded";
        await (pipeline as any).reconcileRunningJobs(DRAMA);
        assert.equal(store.job(jobOf("seg-3").id)!.status, "succeeded");
        assert.deepEqual(dispatch(), [renderId], "全部段收敛后才领取合成，已完成的段不会再领");
        assert.equal(store.job(renderId)!.status, "running");

        const progress = (await pipeline.episodeProgress(DRAMA, EPISODE))!;
        assert.deepEqual(progress.counts, { succeeded: 4 });
        assert.equal(progress.render, "running");
        // 每段自始至终只领取过一次，任务号仍是重启前后的那几个。
        for (const [segmentId, taskId] of [["seg-1", "task-1"], ["seg-2", "task-2"], ["seg-3", "task-3"], ["seg-4", "task-4"]]) {
            const row = store.job(jobOf(segmentId).id)!;
            assert.equal(row.status, "succeeded");
            assert.equal(row.attempt, 1, `${segmentId} 只生成过一次`);
            assert.equal(row.task_id, taskId, `${segmentId} 沿用原任务号`);
        }
        assert.equal(store.listJobs(DRAMA).filter(job => job.kind === "segment_video").length, 4);
    } finally { cleanup(); }
});

test("重启后重放同一整集登记：返回持久化原回执，不重复建作业、不重派", async () => {
    const f = fixture();
    stubProduction(f.pipeline);
    let store = f.store;
    let pipeline = f.pipeline;
    const cleanup = () => { pipeline.stop(); try { store.close(); } catch { /* 旧连接已关闭 */ } fs.rmSync(f.dir, { recursive: true, force: true }); };
    try {
        const first = await pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        const jobs = store.listJobs(DRAMA);
        assert.equal(jobs.length, 4);

        pipeline.stop();
        store.close();
        store = new PipelineStore(f.file);
        pipeline = new DramaPipeline({ store, token: "restarted", baseUrl: "http://127.0.0.1:9", events: f.events });
        (pipeline as any).wake = () => {};
        const launched: string[] = [];
        (pipeline as any).launchJob = (_row: unknown, job: JobRow) => { launched.push(job.id); };

        // 重启后的客户端重发（同一 operationId）：直接读数据库里的原回执，不再预检、不再登记。
        const replay = await pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        assert.equal(replay.replayed, true);
        assert.equal(replay.requested, first.requested);
        assert.equal(replay.renderJobId, first.renderJobId);
        assert.deepEqual(store.listJobs(DRAMA), jobs, "重启重放不新建、不改动任何作业");
        assert.deepEqual(launched, []);
        await assert.rejects(() => pipeline.generateSegments(DRAMA, EPISODE, [], delivery({ resolution: "720p" })), /已用于其他请求/);
        assert.deepEqual(store.listJobs(DRAMA), jobs);
    } finally { cleanup(); }
});

test("没登记整集批次也报本集进度：按当前正式段汇总段作业与已保存的视频状态", async () => {
    const f = fixture();
    stubProduction(f.pipeline, segments.map((segment, index) => ({ ...segment, state: { videoStatus: index === 2 ? "stale" : "ready" } })));
    try {
        // 普通流水线 / 手动逐段建的段作业：没有 episodeRun 的 operationId。
        const enqueue = (segmentId: string, index: number) => {
            const id = `${DRAMA}:${EPISODE}:segment_video:target:${encodeURIComponent(segmentId)}`;
            assert.equal(f.store.enqueue({ id, dramaId: DRAMA, episodeId: EPISODE, kind: "segment_video", stage: "segment_video", dedupeKey: id,
                payload: { episodeId: EPISODE, segmentIndex: index, segmentId, canvasSegmentId: `canvas-${segmentId}` } }), true);
            return id;
        };
        const a = enqueue("seg-a", 0), b = enqueue("seg-b", 1);
        f.store.succeed(a, {});
        f.store.fail(b, "ENGINE_VIDEO_STATUS_UNVERIFIED");
        const progress = (await f.pipeline.episodeProgress(DRAMA, EPISODE))!;
        assert.equal(progress.source, "episode", "没有整集登记批次");
        assert.equal(progress.operationId, undefined, "不冒充任何整集批次编号");
        assert.equal(progress.total, 3);
        assert.deepEqual(progress.counts, { succeeded: 1, failed: 1, stale: 1 });
        assert.equal(progress.render, "none");
        assert.equal(progress.taskId, null);
        assert.equal(progress.firstFailure?.segmentId, "seg-b");
        assert.match(String(progress.firstFailure?.message), /ENGINE_VIDEO_STATUS_UNVERIFIED/);
        assert.equal(await f.pipeline.episodeProgress(DRAMA, "unknown-episode"), null);
    } finally { f.close(); }
});

test("整集跑完后再有段过期：进度按当前段状态报过期，不假装全成功", async () => {
    const f = fixture();
    stubProduction(f.pipeline, segments);
    try {
        await f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        for (const job of videoJobs(f.store)) f.store.succeed(job.id, {});
        f.store.succeed(`${DRAMA}:${EPISODE}:render`, {});
        // 重拆后第 1 段换了新段 id、旧成片在制作稿里已过期：总段数仍按当前正式段。
        const replaced = [
            { ...segments[0], id: "seg-new", state: { videoStatus: "stale" } },
            { ...segments[1], state: { videoStatus: "ready" } },
            { ...segments[2], state: { videoStatus: "ready" } },
        ];
        stubProduction(f.pipeline, replaced);
        const progress = (await f.pipeline.episodeProgress(DRAMA, EPISODE))!;
        assert.equal(progress.source, "episode_run");
        assert.equal(progress.operationId, OP);
        assert.equal(progress.total, 3);
        assert.deepEqual(progress.counts, { succeeded: 2, stale: 1 });
        assert.equal(progress.render, "succeeded");
    } finally { f.close(); }
});

test("上一轮整集有段终态失败且没有段在跑：新登记接管原队列，失败段复活、合成重置", async () => {
    const f = fixture();
    stubProduction(f.pipeline);
    try {
        await f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        const first = videoJobs(f.store);
        f.store.fail(first[0].id, "TASK_FAILED: boom");
        f.store.markRunning(f.store.claimById(first[1].id)!.id, "task-running");
        f.store.succeed(first[1].id, {}); // 模拟唯一在途段已经跑完
        const second = await f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery({ operationId: OP2 }));
        assert.equal(second.requested, 3, "上一轮死局被新登记接管");
        const jobs = videoJobs(f.store);
        assert.deepEqual(jobs.map(job => job.status), ["queued", "queued", "queued"], "终态失败的段被复活，其余复用队列行");
        for (const job of jobs) {
            const payload = f.store.jobPayload(job);
            assert.equal(payload.episodeRun.operationId, OP2);
            assert.equal(job.attempt, 0, "重试次数清零");
            assert.equal(job.error, null);
            assert.equal(job.task_id, null);
        }
        const render = f.store.job(`${DRAMA}:${EPISODE}:render`)!;
        assert.equal(render.status, "queued");
        const renderPayload = f.store.jobPayload(render);
        assert.equal(renderPayload.episodeRun.operationId, OP2);
        assert.deepEqual(renderPayload.renderTargets, ["seg-a", "seg-b", "seg-c"]);
    } finally { f.close(); }
});

test("上一轮还有段在生成中：即便已有段终态失败也不接管，直接点名在跑的段", async () => {
    const f = fixture();
    stubProduction(f.pipeline);
    try {
        await f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        const jobs = videoJobs(f.store);
        f.store.fail(jobs[0].id, "TASK_FAILED: boom");
        f.store.markRunning(f.store.claimById(jobs[1].id)!.id, "task-2");
        await assert.rejects(() => f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery({ operationId: OP2 })), /上一轮整集还有 1 段在生成中（第 2 段）/);
        assert.equal(f.store.jobPayload(f.store.job(jobs[1].id)!).episodeRun.operationId, OP, "不接管在跑的段");
        assert.equal(f.store.job(jobs[1].id)!.status, "running");
        assert.equal(f.store.jobPayload(f.store.job(`${DRAMA}:${EPISODE}:render`)!).episodeRun.operationId, OP);
    } finally { f.close(); }
});

test("手动逐段重试旧整集段作业：清掉过期整集计划，按当前制作输入重新提交", async () => {
    const f = fixture();
    stubProduction(f.pipeline);
    try {
        await f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        const job = videoJobs(f.store)[0];
        f.store.fail(job.id, "SEGMENT_VIDEO_SNAPSHOT_MISMATCH: 整集入队后制作输入已变化，未提交");
        const revived = await f.pipeline.generateSegments(DRAMA, EPISODE, ["seg-a"]);
        assert.equal(revived.created, 1);
        const row = f.store.job(job.id)!;
        const payload = f.store.jobPayload(row);
        assert.equal(row.status, "queued");
        assert.equal(payload.manualForceRegenerate, true);
        assert.equal(payload.episodeRun, undefined, "旧的整集入队快照不得继续约束手动重拍");
        assert.equal(payload.retryAfter, undefined);
    } finally { f.close(); }
});

test("人工重试失败的整集段作业也清掉过期整集计划", async () => {
    const f = fixture();
    stubProduction(f.pipeline);
    try {
        await f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        const job = videoJobs(f.store)[0];
        f.store.fail(job.id, "SEGMENT_VIDEO_SNAPSHOT_MISMATCH: 整集入队后制作输入已变化，未提交");
        f.pipeline.retryJobManually(DRAMA, job.id);
        const payload = f.store.jobPayload(f.store.job(job.id)!);
        assert.equal(payload.episodeRun, undefined);
        assert.equal(payload.retryAfter, undefined);
    } finally { f.close(); }
});
