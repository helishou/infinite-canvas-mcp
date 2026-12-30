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

test("budget pause during an isolated run retains original manual pause", async()=>{
    const f=fixture({status:"paused"}); stubProduction(f.pipeline);
    try {
        f.store.setStatus(DRAMA,"paused","manual");
        await f.pipeline.generateSegments(DRAMA,EPISODE,[],delivery());
        assert.equal(f.store.get(DRAMA)?.status,"running");
        await f.pipeline.pause(DRAMA,"budget_exceeded:reconciled");
        await f.pipeline.updateOptions(DRAMA,{budgetMicrocredits:100000});
        assert.equal(f.store.get(DRAMA)?.status,"paused");
        assert.equal(f.store.get(DRAMA)?.pause_reason,"manual");
    } finally {f.close();}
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

test("episode_progress reports pause and review-gated queued work", async () => {
    const f = fixture({ status: "paused" });
    stubProduction(f.pipeline, segments);
    try {
        f.store.upsert({ dramaId: DRAMA, status: "paused", reviewMode: "every", mediaMode: "auto", pauseReason: "manual" });
        const id = `${DRAMA}:${EPISODE}:segment_video:target:seg-a`;
        f.store.enqueue({ id, dramaId: DRAMA, episodeId: EPISODE, kind: "segment_video", stage: "segment_video", dedupeKey: id,
            payload: { episodeId: EPISODE, episodeNumber: 4, segmentIndex: 0, segmentId: "seg-a", canvasSegmentId: "canvas-seg-a" } });
        f.store.listJobs = () => { throw new Error("episode progress must not scan the full drama queue"); };
        const progress = (await f.pipeline.episodeProgress(DRAMA, EPISODE))!;
        assert.equal(progress.pipelineState, "paused");
        assert.equal(progress.paused, true);
        assert.equal(progress.pauseReason, "manual");
        assert.equal(progress.waitingForReview, 1);
        assert.deepEqual(progress.counts, { queued: 1 });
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

test("已暂停整集换为单段：重启后真实 HTTP 仅派发单段一次，旧批次不混片、不重拍其他段", async () => {
    const f = fixture({ status: "paused" });
    const http = await import("node:http");
    const external = { id: "seg-external", prompt: "第四位侠客独立路径", referenceBindings: [{ id: "r4", storageKey: "image:d" }] };
    let currentSegments = segments;
    const clipNodes = [{ id: "node-1", metadata: { segments: [...segments, external].map(s => ({
        id: `canvas-${s.id}`, prompt: s.prompt, duration: 5, referenceBindings: s.referenceBindings,
        productionClipProjection: { targetId: s.id }
    })) } }];
    const canvas = { id: "canvas-1", nodes: clipNodes };
    const writes: Array<any> = [];
    const tasks = new Map<string, any>();
    let sourceHash = "hash-1";
    const server = http.createServer(async (req, res) => {
        const url = req.url || "";
        let answer: any = {};
        if (url === `/drama/projects/${DRAMA}/episodes`) answer = { episodes: [{ id: EPISODE, episodeNumber: 4 }] };
        else if (url === `/drama/episodes/${EPISODE}/production`) answer = { production: { revision: 1, draft: { director: { sourceHash, source: { segments: currentSegments } }, settings: {} } } };
        else if (url === `/drama/episodes/${EPISODE}`) answer = { episode: { canvasId: canvas.id }, canvas };
        else if (url === `/canvas/projects/${canvas.id}`) answer = { project: canvas };
        else if (req.method === "POST" && url === "/canvas/generation") {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(Buffer.from(chunk));
            const cmd = JSON.parse(Buffer.concat(chunks).toString());
            writes.push(cmd);
            tasks.set(cmd.idempotencyKey, { task: { id: cmd.idempotencyKey, kind: "canvas-h3-run", projectId: canvas.id,
                nodeId: cmd.nodeId, segmentId: cmd.segmentId, status: "succeeded", input: cmd,
                result: { media: [{ storageKey: "video:standalone", durationMs: 5000 }] } },
                events: [{ type: "clip_completed", payload: { nodeId: cmd.nodeId, segmentId: cmd.segmentId, childTaskId: "child-only",
                    output: { storageKey: "video:standalone", durationMs: 5000 } } }] });
            answer = { taskId: cmd.idempotencyKey };
        } else if (url.startsWith("/tasks/")) {
            const found = tasks.get(url.slice(7));
            if (!found) { res.writeHead(404); res.end("{}"); return; }
            answer = found;
        }
        res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(answer));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    f.pipeline.stop();
    const make = () => new DramaPipeline({ store: f.store, token: "t", baseUrl, resolveTextModel: () => "test-text", resolveImageModel: () => "test-image",
        segmentQueueReader: {
            readPromptInputs: () => new Map(currentSegments.map(s => [s.id, { nodeId: "node-1", projectId: canvas.id, clipId: `canvas-${s.id}` }])),
            readVideoDependencies: () => new Map(currentSegments.map(s => [s.id, null])),
        } });
    let pipeline = make();
    // Deterministic lifecycle: use the actual tick, SQLite claim and execution paths.
    (pipeline as any).wake = () => {};
    try {
        await pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        const [a, b, c] = videoJobs(f.store);
        f.store.succeed(a.id, { storageKey: "video:old-a" });
        f.store.fail(b.id, "SEGMENT_VIDEO_SNAPSHOT_MISMATCH: 整集入队后制作输入已变化，未提交");
        f.store.enqueue({ id: "unrelated", dramaId: DRAMA, episodeId: EPISODE, kind: "segment_video", stage: "segment_video", dedupeKey: "unrelated",
            payload: { episodeId: EPISODE, segmentId: "seg-external", episodeNumber: 4 } });
        sourceHash = "hash-2";
        currentSegments = [...segments, external];
        await pipeline.generateSegments(DRAMA, EPISODE, ["seg-b"]);
        assert.equal(f.store.jobPayload(f.store.job(b.id)!).episodeRun, undefined);
        assert.ok(f.store.jobPayload(f.store.job(b.id)!).standaloneRequestedAt);
        await pipeline.pause(DRAMA);
        await (pipeline as any).tick();
        assert.equal(writes.length, 0);
        pipeline.stop();
        pipeline = make();
        (pipeline as any).wake = () => {};
        pipeline.resume(DRAMA);
        await (pipeline as any).tick();
        const deadline = Date.now() + 5000;
        while (f.store.job(b.id)!.status === "running" && Date.now() < deadline)
            await new Promise(resolve => setTimeout(resolve, 25));
        assert.equal(f.store.job(b.id)!.status, "succeeded", JSON.stringify(f.store.job(b.id)));
        assert.equal(writes.length, 1);
        assert.deepEqual(writes[0].segmentIds, ["canvas-seg-b"]);
        assert.equal(f.store.job(a.id)!.status, "succeeded");
        assert.equal(f.store.job(c.id)!.status, "failed");
        assert.match(f.store.job(c.id)!.error!, /EPISODE_RUN_INVALIDATED/);
        assert.equal(f.store.job("unrelated")!.status, "queued");
        const render = f.store.job(`${DRAMA}:${EPISODE}:render`)!;
        assert.match(render.error!, /EPISODE_RUN_INVALIDATED/);
        assert.equal(f.store.jobPayload(render).episodeRun.operationId, OP);
        await (pipeline as any).tick();
        assert.equal(f.store.get(DRAMA)?.status, "paused");
        assert.equal(writes.length, 1);
    } finally {
        pipeline.stop();
        await new Promise<void>(resolve => server.close(() => resolve()));
        f.close();
    }
});

test("旧版已卡住的单段行按原范围与时间恢复；另一个已在途片段仍按原回执收尾", async () => {
    const f = fixture({ status: "paused" });
    stubProduction(f.pipeline);
    (f.pipeline as any).segmentQueueReader = {
        readPromptInputs: () => new Map(segments.map(s => [s.id, { clipId: `canvas-${s.id}` }])),
        readVideoDependencies: () => new Map(segments.map(s => [s.id, null])),
    };
    (f.pipeline as any).wake = () => {};
    const launched: string[] = [];
    (f.pipeline as any).launchJob = (_row: unknown, job: JobRow) => { launched.push(job.id); };
    try {
        await f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        const [a, b, c] = videoJobs(f.store);
        f.store.markRunning(f.store.claimById(a.id)!.id, "original-task");
        await f.pipeline.generateSegments(DRAMA, EPISODE, ["seg-b"]);
        // Behave exactly like a persisted row written by the previous release.
        f.store.setJobRecovery(b.id, { standaloneRequestedAt: undefined });
        (f.pipeline as any).reconcileEpisodeRuns(DRAMA);
        f.store.finishEpisodeScope(DRAMA);
        assert.equal(f.store.get(DRAMA)?.status, "running");
        assert.equal(f.store.job(a.id)?.task_id, "original-task");
        assert.equal(f.store.job(a.id)?.status, "running");
        assert.equal(f.store.job(c.id)?.status, "failed");
        (f.pipeline as any).dispatch(f.store.get(DRAMA));
        assert.deepEqual(launched, [b.id]);
        assert.equal(f.store.jobPayload(f.store.job(a.id)!).episodeRun.operationId, OP);
        f.store.succeed(b.id, {});
        f.store.finishEpisodeScope(DRAMA);
        assert.equal(f.store.get(DRAMA)?.status, "running");
        f.store.succeed(a.id, {});
        f.store.finishEpisodeScope(DRAMA);
        assert.equal(f.store.get(DRAMA)?.status, "paused");
    } finally { f.close(); }
});

test("编排节流或编排异常不饿死已登记的队列，领取失败也继续检查下一条", async () => {
    const f = fixture();
    const p = f.pipeline as any;
    p.wake = () => {};
    p.reconcileReviewApprovals = async () => {};
    p.reconcileExternalBudget = async () => {};
    p.reconcileRunningJobs = async () => {};
    let plans = 0;
    p.plan = async () => { plans++; throw new Error("fixture listing offline"); };
    const launched: string[] = [];
    p.launchJob = (_row: unknown, job: JobRow) => launched.push(job.id);
    try {
        for (const id of ["first", "second"]) f.store.enqueue({ id, dramaId: DRAMA, kind: "bible", stage: "bible", dedupeKey: id });
        const claim = f.store.claimById.bind(f.store);
        let contested = true;
        f.store.claimById = (...args: Parameters<typeof claim>) => {
            if (args[0] === "first" && contested) { contested = false; return undefined; }
            return claim(...args);
        };
        await p.tick();
        assert.deepEqual(launched, ["second"], "the failed planner and a competing SQLite claim cannot stop other ready jobs");
        assert.equal(plans, 1);
        await p.tick();
        assert.deepEqual(launched, ["second", "first"], "normal poll drains ready durable jobs before the two minute planning throttle");
        assert.equal(plans, 1);
        await p.tick();
        assert.deepEqual(launched, ["second", "first"], "already claimed jobs do not spin or resubmit");
        assert.equal(plans, 1);
    } finally { f.close(); }
});

test("整集源快照失配后，不再领取其它未派发段，活任务和原合成结果保留", async () => {
    const f = fixture({ status: "paused" });
    stubProduction(f.pipeline);
    (f.pipeline as any).wake = () => {};
    try {
        await f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        const [a, b, c] = videoJobs(f.store);
        f.store.markRunning(f.store.claimById(a.id)!.id, "original-active");
        const renderId = `${DRAMA}:${EPISODE}:render`;
        f.store.fail(b.id, "SEGMENT_VIDEO_SNAPSHOT_MISMATCH: 输入已变化");
        (f.pipeline as any).reconcileEpisodeRuns(DRAMA);
        assert.equal(f.store.job(a.id)!.status, "running");
        assert.equal(f.store.job(a.id)!.task_id, "original-active");
        assert.equal(f.store.job(c.id)!.status, "failed");
        assert.match(f.store.job(renderId)!.error!, /EPISODE_RUN_INVALIDATED/);
        assert.throws(() => f.pipeline.retryJobManually(DRAMA, renderId), /重新登记整集/);
        f.store.finishEpisodeScope(DRAMA);
        assert.equal(f.store.get(DRAMA)?.status, "running");
        f.store.succeed(a.id, {});
        f.store.finishEpisodeScope(DRAMA);
        assert.equal(f.store.get(DRAMA)?.status, "paused");
    } finally { f.close(); }
});

test("对账与恢复不得回收本地仍在执行的无taskId作业", async () => {
    const f = fixture();
    try {
        f.store.enqueue({ id: "live", dramaId: DRAMA, kind: "bible", stage: "bible", dedupeKey: "live" });
        f.store.enqueue({ id: "abandoned", dramaId: DRAMA, kind: "bible", stage: "bible", dedupeKey: "abandoned" });
        f.store.claimById("live"); f.store.claimById("abandoned");
        assert.equal(f.store.recoverStaleRunning(DRAMA, -1, new Set(["live"])), 1);
        assert.equal(f.store.job("live")!.status, "running");
        assert.equal(f.store.job("abandoned")!.status, "queued");
    } finally { f.close(); }
});

test("排空、预算、分集窗口和范围限制说明真实等待原因", async () => {
    const f = fixture({ status: "paused" });
    stubProduction(f.pipeline);
    (f.pipeline as any).wake = () => {};
    (f.pipeline as any).segmentQueueReader = {
        readPromptInputs: () => new Map(segments.map(s => [s.id, { clipId: `canvas-${s.id}` }])),
        readVideoDependencies: () => new Map(segments.map(s => [s.id, null])),
    };
    try {
        await f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        const first = videoJobs(f.store)[0];
        const wait = (id: string) => ((f.pipeline.status(DRAMA).segmentJobs as any[]).find(row => row.jobId === id)?.waitReason as string);
        f.store.enqueue({ id: "unrelated", dramaId: DRAMA, episodeId: EPISODE, kind: "segment_video", stage: "segment_video", dedupeKey: "unrelated",
            payload: { segmentId: "external", episodeNumber: 4 } });
        assert.match(wait("unrelated"), /不在本轮授权范围/);
        await f.pipeline.updateOptions(DRAMA, { acceptingWork: false });
        assert.match(wait(first.id), /正在排空/);
        await f.pipeline.updateOptions(DRAMA, { acceptingWork: true, episodeWindow: 1, budgetMicrocredits: 4500 });
        f.store.enqueue({ id: "busy-ep2", dramaId: DRAMA, episodeId: "ep2", kind: "bible", stage: "bible", dedupeKey: "busy" });
        f.store.claimById("busy-ep2");
        assert.match(wait(first.id), /等待分集空位/);
        f.store.cancelById("busy-ep2");
        assert.match(wait(first.id), /预算不足/);
    } finally { f.close(); }
});

test("执行中唤醒在退出后再次调度，不遗失新入队请求也不自旋", async () => {
    const f = fixture();
    const p = f.pipeline as any;
    p.reconcileReviewApprovals = async () => {};
    p.reconcileExternalBudget = async () => {};
    p.reconcileRunningJobs = async () => {};
    const plans: number[] = [];
    let entered!: () => void, release!: () => void;
    const inPlan = new Promise<void>(r => { entered = r; });
    const blocked = new Promise<void>(r => { release = r; });
    p.plan = async () => { plans.push(plans.length); if (plans.length === 1) { entered(); await blocked; } };
    p.dispatch = () => {};
    try {
        const running = p.tick();
        await inPlan;
        // Previously this timer fired while ticking=true and was simply lost.
        f.pipeline.wake(DRAMA);
        await new Promise(resolve => setTimeout(resolve, 10));
        release();
        await running;
        const deadline = Date.now() + 1000;
        while (plans.length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
        assert.equal(plans.length, 2);
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(plans.length, 2);
    } finally { release(); f.close(); }
});


test("known failed frozen render releases only temporary scope; uncertain and outstanding members retain admission", async () => {
    const f = fixture({ status: "paused" });
    stubProduction(f.pipeline);
    try {
        await f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        const renderId = `${DRAMA}:${EPISODE}:render`;
        const [a,b,c] = videoJobs(f.store);
        f.store.fail(a.id, "ENGINE_VIDEO_STATUS_UNVERIFIED: old receipt");
        f.store.succeed(b.id, { storageKey: "video:existing" });
        (f.pipeline as any).reconcileEpisodeRuns(DRAMA);
        assert.equal(f.store.job(renderId)?.status, "queued");
        f.store.succeed(c.id, {});
        (f.pipeline as any).reconcileEpisodeRuns(DRAMA);
        assert.equal(f.store.job(renderId)?.status, "queued");
        f.store.fail(a.id, "known engine failure");
        (f.pipeline as any).reconcileEpisodeRuns(DRAMA);
        assert.equal(f.store.job(renderId)?.status, "failed");
        assert.match(f.store.job(renderId)?.error || "", /^EPISODE_RUN_BLOCKED:/);
        f.store.finishEpisodeScope(DRAMA);
        assert.equal(f.store.get(DRAMA)?.status, "paused");
        assert.equal(f.store.job(b.id)?.status, "succeeded");
    } finally { f.close(); }
});

test("explicit whole drama resume releases only temporary scope flag, retaining frozen run and historical attempts", async () => {
    const f = fixture({ status: "paused" });
    stubProduction(f.pipeline);
    try {
        await f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        const renderId = `${DRAMA}:${EPISODE}:render`;
        const before = f.store.jobPayload(f.store.job(renderId)!);
        f.store.resumeWholeDrama(DRAMA);
        const after = f.store.jobPayload(f.store.job(renderId)!);
        const { episodeOnly, ...expected } = before;
        assert.equal(episodeOnly, true);
        assert.deepEqual(after, expected);
        assert.equal(f.store.get(DRAMA)?.status, "running");
        assert.equal(f.store.scopedRenders(DRAMA).length, 0);
    } finally { f.close(); }
});

test("terminal predecessor closes a frozen dependent-only scope but preserves queued members and newer pause", async () => {
    const f = fixture({ status: "paused" }); stubProduction(f.pipeline);
    try {
        await f.pipeline.generateSegments(DRAMA, EPISODE, [], delivery());
        const [a,b,c] = videoJobs(f.store);
        const render = `${DRAMA}:${EPISODE}:render`;
        let independent = true, oldArchive = false;
        (f.pipeline as any).segmentQueueReader = { readVideoDependencies: () => new Map([
            ["seg-a",null], ["seg-b",{ previousSegmentId:"seg-a", previousCanvasSegmentId:"canvas-seg-a", previousReady:oldArchive, previousActive:false }],
            ["seg-c",independent ? null : { previousSegmentId:"seg-b", previousCanvasSegmentId:"canvas-seg-b", previousReady:false, previousActive:false }],
        ]) };
        f.store.fail(a.id, "known terminal failed");
        const reconcile = () => (f.pipeline as any).reconcileEpisodeRuns(DRAMA);
        reconcile(); assert.equal(f.store.job(render)?.status,"queued", "independent work remains");
        independent = false; oldArchive = true;
        reconcile(); assert.equal(f.store.job(render)?.status,"queued", "archive is usable by dependent");
        oldArchive = false;
        f.store.setStatus(DRAMA,"paused","new-manual-pause");
        reconcile(); assert.equal(f.store.job(render)?.status,"queued");
        f.store.finishEpisodeScope(DRAMA); assert.equal(f.store.get(DRAMA)?.pause_reason,"new-manual-pause");
        f.store.resumeWholeDrama(DRAMA);
        reconcile(); assert.equal(f.store.job(render)?.status,"failed");
        assert.equal(f.store.job(b.id)?.status,"queued"); assert.equal(f.store.job(c.id)?.status,"queued");
        assert.match(f.store.job(render)?.error || "", /2 段等待其成片/);
        assert.equal(f.store.scopedRenders(DRAMA).length,0);
    } finally { f.close(); }
});

test("40 historical workflow failures reconcile 30 exact selected takes without new provider submit, leave 10 for verification", async () => {
    const f = fixture();
    const entries = Array.from({length:40},(_,i)=>({id:"historic-"+i,prompt:"shot "+i}));
    let probes=0, posts=0, pauseDuringProbe=false, selectedChanged=false;
    const records=entries.map(s=>({...s,id:"canvas-"+s.id,productionClipProjection:{targetId:s.id},resultStorageKey:"video:"+s.id}));
    const nodeId="node-1", canvasId="canvas-1";
    (f.pipeline as any).request=async (method:string,path:string)=>{
        if(method==="POST")posts++;
        if(path.includes("/canvas/projects/"))return {project:{nodes:[{id:nodeId,metadata:{segments:records}}]}};
        return {ok:true};
    };
    (f.pipeline as any).segmentQueueReader={
        readEpisode:()=>({segments:entries,canvasSegmentIds:new Map(entries.map(s=>[s.id,"canvas-"+s.id])),canvasNodeIds:new Map(entries.map(s=>[s.id,nodeId]))}),
        reusableScheduledVideos: async (_project:string, candidates:any[])=>{
            probes++;
            assert.equal(candidates.length,40);
            if(pauseDuringProbe)f.store.setStatus(DRAMA,"paused","new pause");
            return {reusable:new Set(entries.slice(0,20).map(s=>s.id)),
                legacy:new Set(entries.slice(20,30).map(s=>s.id)),held:new Set(entries.slice(30,35).map(s=>s.id)),
                rerunPins:new Map(entries.slice(35).map(s=>[s.id,{}])),
                verifiedReceipts:new Map(entries.slice(0,30).map((s,i)=>[s.id,{targetId:s.id,projectId:canvasId,nodeId,clipId:"canvas-"+s.id,
                    taskId:"child-"+s.id,storageKey:"video:"+s.id,version:i<20?"fixed":"dynamic",stillSelected:()=>!selectedChanged}]))};
        }
    };
    try{
        for(const [i,s] of entries.entries()){
            f.store.enqueue({id:s.id,dramaId:DRAMA,episodeId:EPISODE,kind:"segment_video",stage:"segment_video",dedupeKey:s.id,
                payload:{segmentId:s.id,canvasSegmentId:"canvas-"+s.id,segmentIndex:i,episodeNumber:4}});
            assert.ok(f.store.claimById(s.id));
            f.store.fail(s.id,"VIDEO_WORKFLOW_UNVERIFIED: old model lookup");
        }
        const reconcile=()=>(f.pipeline as any).reconcileHistoricalWorkflowFailures(DRAMA);
        f.store.setStatus(DRAMA,"paused","manual"); assert.equal(await reconcile(),0);assert.equal(probes,0);
        f.store.setStatus(DRAMA,"running",null);pauseDuringProbe=true; assert.equal(await reconcile(),0);
        assert.equal(f.store.get(DRAMA)?.pause_reason,"new pause");
        pauseDuringProbe=false;f.store.setStatus(DRAMA,"running",null);
        selectedChanged=true;assert.equal(await reconcile(),0);selectedChanged=false;
        assert.equal(await reconcile(),30);
        assert.equal(await reconcile(),0,"second pass idempotent");
        const rows=f.store.listEpisodeSegmentJobs(DRAMA,EPISODE);
        assert.equal(rows.filter(j=>j.status==="succeeded").length,30);
        assert.equal(rows.filter(j=>j.status==="failed").length,10);
        for(const j of rows){
            assert.equal(j.attempt,1);
            const attempts=JSON.parse(j.attempts_json);
            assert.match(attempts[0].error,/VIDEO_WORKFLOW_UNVERIFIED/);
            if(j.status==="succeeded"){
                assert.equal(j.task_id,"child-"+j.id);
                assert.equal(attempts.at(-1).result.storageKey,"video:"+j.id);
                assert.equal(attempts.at(-1).result.reused,true);
            }
        }
        assert.equal(posts,0);
        // Even if the selected files exist, automatic composition cannot bypass
        // the ten historical verification holds.
        f.store.enqueue({id:"render-ordinary",dramaId:DRAMA,episodeId:EPISODE,kind:"render",stage:"render",dedupeKey:"render-ordinary",payload:{}});
        (f.pipeline as any).commitRender={selectedRenderReady:()=>true};
        const gate=(f.pipeline as any).queueIndex(f.store.listJobs(DRAMA)).dependencyBlock(f.store.job("render-ordinary"));
        assert.equal(gate?.waitKind,"verification");
        assert.match(gate.waitReason,/10 段旧成片/);
        const state=f.pipeline.status(DRAMA) as any;
        const waiting=state.segmentJobs.filter((j:any)=>j.status==="failed");
        assert.equal(waiting.length,10);
        assert.ok(waiting.every((j:any)=>j.waitKind==="verification" && j.retryBlockReason));
        assert.equal(state.inboxFailureCount,0,"no duplicate red failure for verification");
        assert.equal(state.jobCounts.historicalVerificationFailures,10);
        assert.equal(state.episodeExecution[EPISODE].failed,0);
        assert.equal(state.episodeExecution[EPISODE].needsVerification,11);
    }finally{f.close();}
});

test("62-member isolated scope with 46 successes, archived failed attempts and live unknown closes only when local attempts terminal", async () => {
    const f=fixture({status:"paused"});
    const source=Array.from({length:62},(_,i)=>({id:"s"+i,prompt:"shot "+i,referenceBindings:[{id:"r",storageKey:"image:a"}]}));
    stubProduction(f.pipeline,source);
    try {
        await f.pipeline.generateSegments(DRAMA,EPISODE,[],delivery());
        const jobs=videoJobs(f.store);const renderId=`${DRAMA}:${EPISODE}:render`;
        for(const [i,row] of jobs.entries()){
            if(i<46)f.store.succeed(row.id,{storageKey:"video:s"+i});
            else if(i<55)f.store.fail(row.id,"VIDEO_WORKFLOW_UNVERIFIED: prior take, no submission");
            else if(i<61)f.store.fail(row.id,i%2===0?"ENGINE_VIDEO_RECEIPT_ARCHIVED: local attempt closed":"definitive task failure");
            else f.store.fail(row.id,"ENGINE_VIDEO_STATUS_UNVERIFIED: still unknown");
        }
        for(const [id,kind] of [["ep1-render","render"],["ep3-prompts","segment_prompt"],["ep4-assets","assets"]]){
            f.store.enqueue({id,dramaId:DRAMA,episodeId:id.split("-")[0],kind,stage:kind,dedupeKey:id,payload:{segmentId:id}});
        }
        const p=f.pipeline as any;
        p.reconcileEpisodeRuns(DRAMA);f.store.finishEpisodeScope(DRAMA);
        assert.equal(f.store.job(renderId)?.status,"queued");
        assert.equal(f.store.get(DRAMA)?.status,"running");
        f.store.fail(jobs[61].id,"ENGINE_VIDEO_RECEIPT_ARCHIVED: local attempt closed");
        const original=jobs.slice(46).map(j=>f.store.job(j.id));
        p.reconcileEpisodeRuns(DRAMA);f.store.finishEpisodeScope(DRAMA);
        assert.equal(f.store.job(renderId)?.status,"failed");
        assert.match(f.store.job(renderId)?.error||"",/EPISODE_RUN_BLOCKED:.*原引擎回执未核实/);
        assert.equal(f.store.get(DRAMA)?.status,"paused","restore original authorization, not auto-resume whole drama");
        assert.equal(f.store.scopedRenders(DRAMA).length,0);
        assert.deepEqual(jobs.slice(46).map(j=>f.store.job(j.id)),original,"preserve exact attempts and error history");
        assert.ok(["ep1-render","ep3-prompts","ep4-assets"].every(id=>f.store.job(id)?.status==="queued"));
    }finally{f.close();}
});

test("archived frozen scope restores previously-running authorization; a newer pause wins", async () => {
    const f=fixture({status:"paused"});stubProduction(f.pipeline);
    try{
        await f.pipeline.generateSegments(DRAMA,EPISODE,[],delivery());
        const renderId=`${DRAMA}:${EPISODE}:render`;
        // Legacy isolated admission with persisted previous running intent.
        f.store.setJobRecovery(renderId,{previousStatus:"running",previousPause:null});
        for(const row of videoJobs(f.store)) f.store.fail(row.id,"ENGINE_VIDEO_RECEIPT_ARCHIVED: locally terminal");
        const p=f.pipeline as any;
        f.store.setStatus(DRAMA,"paused","user latest pause");
        p.reconcileEpisodeRuns(DRAMA);f.store.finishEpisodeScope(DRAMA);
        assert.equal(f.store.get(DRAMA)?.pause_reason,"user latest pause");
        assert.equal(f.store.job(renderId)?.status,"queued");
        // Explicit current-scope resume restores the persisted previous
        // authorization after the terminal isolated attempt settles.
        f.store.setStatus(DRAMA,"running",null);
        p.reconcileEpisodeRuns(DRAMA);f.store.finishEpisodeScope(DRAMA);
        assert.equal(f.store.get(DRAMA)?.status,"running");
        assert.equal(f.store.scopedRenders(DRAMA).length,0);
        const launched:string[]=[];
        p.launchJob=(_row:unknown,job:JobRow)=>launched.push(job.id);
        f.store.enqueue({id:"authorized-other",dramaId:DRAMA,episodeId:"ep3",kind:"segment_prompt",stage:"segment_prompt",dedupeKey:"authorized-other",payload:{segmentId:"s"}});
        // Tests dispatch admission, independent of paid work.
        p.jobAllowed=()=>true;
        p.dispatch(f.store.get(DRAMA));
        assert.ok(launched.includes("authorized-other"));
    }finally{f.close();}
});

test("installed CLI delivers once, reuses the original receipt after process exit, and reads exact run progress", async t=>{
    const f=fixture({status:"paused"});stubProduction(f.pipeline);
    const {default:express}=await import("express");
    const {registerDramaPipelineRoutes}=await import("../server/drama-pipeline-routes.js");
    const {once}=await import("node:events");
    const {execFile}=await import("node:child_process");
    const {promisify}=await import("node:util");
    const {fileURLToPath}=await import("node:url");
    const app=express();app.use(express.json());
    registerDramaPipelineRoutes(app,f.pipeline);
    const {registerEventStreamHttpRoutes}=await import("../server/event-stream-http-routes.js");
    registerEventStreamHttpRoutes(app,{events:f.events,comfy:undefined});
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");
    t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));f.close();});
    const cli=fileURLToPath(new URL("../../../canvas-agent/dist/canvas-cli.js",import.meta.url));
    const invoke=async(args:string[])=>JSON.parse((await promisify(execFile)(process.execPath,[cli,"episode",...args,"--drama",DRAMA,"--episode",EPISODE],{env:{...process.env,INFINITE_CANVAS_BACKEND_URL:"http://127.0.0.1:"+(server.address() as any).port,INFINITE_CANVAS_BACKEND_TOKEN:"fixture"}})).stdout);
    const args=["deliver","--operation-id",OP,"--resolution","1080p"];
    const admitted=await invoke(args);assert.equal(admitted.operationId,OP);assert.equal(admitted.requested,3);
    const replay=await invoke(args);assert.equal(replay.replayed,true);
    assert.equal(videoJobs(f.store).length,3);
    assert.equal(videoJobs(f.store).every(job=>f.store.jobPayload(job).episodeRun.forceRegenerate===false),true);
    assert.equal(f.store.job(`${DRAMA}:${EPISODE}:render`)?.status,"queued");
    const result=await invoke(["progress","--operation-id",OP]);assert.equal(result.progress.operationId,OP);assert.equal(result.progress.total,3);
    await assert.rejects(()=>invoke(["progress","--operation-id",OP2]),/no longer the current episode run/);
    const {BackendClient}=await import("../../../canvas-agent/dist/runtime/backend-client.js");
    const {watchDelivery}=await import("../../../canvas-agent/dist/canvas-cli.js");
    const watcher=new BackendClient("http://127.0.0.1:"+(server.address() as any).port,"fixture");
    let notices=0;
    const resultAfterPause=await watchDelivery(watcher,{dramaId:DRAMA,episodeId:EPISODE,operationId:OP},()=>{
        if(++notices===1)void f.pipeline.pause(DRAMA,"manual");
    });
    assert.equal(resultAfterPause.progress?.paused,true);assert.equal(notices,2);
    assert.equal(videoJobs(f.store).length,3,"watch never creates another job");
});


test("successful historical jobs and changed selected inputs are reported independently", async () => {
    const f = fixture();
    try {
        stubProduction(f.pipeline, segments.map((row, index) => ({ ...row, state: {
            videoStatus: "stale", selectedVideo: { storageKey:`video:${index}`, state:index===2 ? "unverified" : "outdated" },
        } })));
        for (const [index,row] of segments.entries()) {
            const id=`${DRAMA}:${EPISODE}:segment_video:target:${row.id}`;
            f.store.enqueue({id,dramaId:DRAMA,episodeId:EPISODE,kind:"segment_video",stage:"segment_video",dedupeKey:id,payload:{episodeId:EPISODE,segmentIndex:index,segmentId:row.id}});
            f.store.succeed(id,{});
        }
        const progress=(await f.pipeline.episodeProgress(DRAMA,EPISODE))!;
        assert.deepEqual(progress.counts,{succeeded:3});
        assert.deepEqual(progress.selectedInputs,{selected:3,outdated:2,unverified:1});
    } finally {f.close();}
});

test("execution-only HTTP delivery blocks missing author inputs, fences old work across restart and replays unchanged ledger",async t=>{
    const f=fixture({status:"paused"});
    const {default:express}=await import("express");
    const {once}=await import("node:events");
    const {registerDramaPipelineRoutes}=await import("../server/drama-pipeline-routes.js");
    const {pipelineRoute}=await import("@basketikun/canvas-agent/drama/pipeline-api");
    const db=new DatabaseSync(f.file); db.exec("CREATE TABLE runtime_settings(key TEXT PRIMARY KEY,value_json TEXT NOT NULL,updated_at TEXT NOT NULL)");
    db.prepare("INSERT INTO drama_episodes(id,drama_id,episode_number,canvas_id) VALUES(?,?,?,?)").run("other",DRAMA,5,"othercanvas"); db.close();
    f.store.enqueue({id:"old-writer",dramaId:DRAMA,episodeId:EPISODE,kind:"segment_prompt",stage:"segment_prompt",dedupeKey:"old-writer",payload:{segmentId:"seg-a"}});
    f.store.enqueue({id:"other-script",dramaId:DRAMA,episodeId:"other",kind:"script",stage:"script",dedupeKey:"other-script",payload:{}});
    stubProduction(f.pipeline,segments,{videoAspectRatio:"16:9"});
    const baseRequest=(f.pipeline as any).request, calls: Array<[string,string,any]>=[];
    let missing=true;
    (f.pipeline as any).segmentQueueReader={readPromptInputs:()=>new Map(segments.map(row=>[row.id,{
        projectId:"canvas-1",nodeId:"node-1",clipId:"canvas-"+row.id,contentFingerprint:"content:"+row.id,executionFingerprint:"strict:"+row.id,
        activeWriter:false,issue:missing&&row.id==="seg-b"?{code:"SEGMENT_PROMPT_EMPTY",message:"Missing authored prompt"}:null
    }]))};
    (f.pipeline as any).request=async(method:string,url:string,body:any)=>{
        calls.push([method,url,body]);
        return url.endsWith("/prerun")?{ok:true,items:[]}:baseRequest(method,url,body);
    };
    const app=express();app.use(express.json());registerDramaPipelineRoutes(app,f.pipeline);
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");
    t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));f.close();});
    const url="http://127.0.0.1:"+(server.address() as any).port+pipelineRoute("generate_segments",DRAMA);
    const request={episodeId:EPISODE,delivery:{operationId:OP,model:"fixed",executionOnly:true,forceRegenerate:true}};
    const submit=async(body:any=request)=>(await fetch(url,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)})).json() as any;
    const blocked=await submit();assert.equal(blocked.ok,false,JSON.stringify(blocked));assert.equal(blocked.blocked[0].targetId,"seg-b");
    assert.equal(videoJobs(f.store).length,0); assert.equal(calls.some(([method])=>method==="POST"),false);
    missing=false;
    const accepted=await submit();assert.equal(accepted.ok,true,JSON.stringify(accepted));
    assert.equal(accepted.executionOnly,true);assert.equal(accepted.textCalls,0);
    assert.equal(calls.filter(([method])=>method==="POST").length,1);
    const prerun=calls.find(([,url])=>url.endsWith("/prerun"))![2];
    assert.equal(prerun.execution.executionOnly,true);assert.deepEqual(prerun.targets.map((row:any)=>row.segmentId),["canvas-seg-a","canvas-seg-b","canvas-seg-c"]);
    const restart=new PipelineStore(f.file);try {
        assert.equal(restart.agentEpisodeHeld(EPISODE),true);
        assert.equal(restart.claimById("old-writer"),undefined);
        assert.equal(restart.claimById("other-script"),undefined);
        assert.equal(restart.scopedRenders(DRAMA).length,1);
        assert.equal(restart.jobPayload(videoJobs(restart)[0]).episodeRun.executionOnly,true);
        assert.equal(restart.jobPayload(videoJobs(restart)[0]).episodeRun.fingerprints["seg-a"],"strict:seg-a");
        const replay=await submit();assert.equal(replay.replayed,true);
        assert.equal(calls.filter(([method])=>method==="POST").length,1);
        assert.equal(videoJobs(restart).length,3);
    } finally {restart.close();}
});

test("Studio selected Generate HTTP admits only authored strict target and preserves paused drama", async t => {
    const f=fixture({status:"paused"});
    const {default:express}=await import("express");
    const {once}=await import("node:events");
    const {registerDramaPipelineRoutes}=await import("../server/drama-pipeline-routes.js");
    const {pipelineRoute}=await import("@basketikun/canvas-agent/drama/pipeline-api");
    const db=new DatabaseSync(f.file); db.exec("CREATE TABLE runtime_settings(key TEXT PRIMARY KEY,value_json TEXT NOT NULL,updated_at TEXT NOT NULL)"); db.close();
    f.store.holdAgentEpisode(EPISODE);
    stubProduction(f.pipeline);
    const baseRequest=(f.pipeline as any).request, calls: Array<[string,string,any]>=[];
    let missing=true;
    (f.pipeline as any).segmentQueueReader={readPromptInputs:()=>new Map(segments.map(row=>[row.id,{
        projectId:"canvas-1",nodeId:"node-1",clipId:"canvas-"+row.id,contentFingerprint:"content:"+row.id,executionFingerprint:"strict:"+row.id,
        activeWriter:false,issue:missing&&row.id==="seg-b"?{code:"SEGMENT_PROMPT_EMPTY",message:"Missing authored prompt"}:null
    }]))};
    (f.pipeline as any).request=async(method:string,url:string,body:any)=>{
        calls.push([method,url,body]);return url.endsWith("/prerun")?{ok:true,items:[]}:baseRequest(method,url,body);
    };
    const app=express();app.use(express.json());registerDramaPipelineRoutes(app,f.pipeline);
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");
    t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));f.close();});
    const url="http://127.0.0.1:"+(server.address() as any).port+pipelineRoute("generate_segments",DRAMA);
    const submit=async(body:any)=>(await fetch(url,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)})).json() as any;
    assert.equal((await submit({episodeId:EPISODE,segmentIds:["seg-b"]})).blocked[0].code,"EXECUTION_ONLY_MODE_REQUIRED");
    const selected={episodeId:EPISODE,segmentIds:["seg-b"],manualSavedInput:true};
    assert.equal((await submit(selected)).blocked[0].code,"SEGMENT_PROMPT_EMPTY");
    assert.equal(videoJobs(f.store).length,0);
    missing=false;
    const accepted=await submit(selected);assert.equal(accepted.ok,true,JSON.stringify(accepted));assert.equal(accepted.executionOnly,true);
    assert.equal(accepted.textCalls,0);assert.equal(accepted.created,1);
    assert.deepEqual(calls.filter(([,url])=>url.endsWith("/prerun")).map(([, ,body])=>body), [{
        targets:[{nodeId:"node-1",segmentId:"canvas-seg-b"}],
        execution:{skipCompleted:false,forceRegenerate:true,params:{},executionOnly:true},
    }]);
    const restart=new PipelineStore(f.file);try {
        const rows=videoJobs(restart);assert.equal(rows.length,1);
        assert.equal(restart.get(DRAMA)?.status,"paused");
        const payload=restart.jobPayload(rows[0]);
        assert.equal(payload.segmentId,"seg-b");assert.equal(payload.episodeRun.executionOnly,true);
        assert.deepEqual(payload.episodeRun.fingerprints,{"seg-b":"strict:seg-b"});
        assert.equal(payload.episodeRun.operationId,undefined);
        assert.equal(restart.scopedRenders(DRAMA).length,0);
        assert.equal(restart.claimById(rows[0].id)?.id,rows[0].id);
    } finally {restart.close();}
});
