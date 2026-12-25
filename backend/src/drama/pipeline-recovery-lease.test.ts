/**
 * P1 调度恢复/租约测试（临时 SQLite + 本地 HTTP stub，不触发真实生成）：
 * - 行级租约：同 drama 只有一个实例拿到；过期可接管；token 不匹配不释放别人的。
 * - 付费结果回收：非段视频作业 task 已 succeeded 且有凭证 → 直接收敛，不再重跑。
 * - 取消：只取消排队作业；已派发作业不写假 canceled。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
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

const DRAMA = "drama-recovery-lease";

function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-recovery-"));
    const file = path.join(dir, "runtime.sqlite");
    const seed = new DatabaseSync(file);
    seed.exec(DRAMA_PIPELINE_DDL);
    seed.close();
    const store = new PipelineStore(file);
    const raw = new DatabaseSync(file);
    raw.exec("PRAGMA busy_timeout = 5000;");
    const pipeline = new DramaPipeline({ store, token: "t", baseUrl: "http://127.0.0.1:9" });
    store.upsert({ dramaId: DRAMA, status: "running", reviewMode: "auto", mediaMode: "auto" });
    return { dir, file, store, raw, pipeline, close: () => { pipeline.stop(); raw.close(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test("行级租约：单实例持有、过期接管、token 不匹配不释放", () => {
    const f = fixture();
    try {
        const a = f.store.tryAcquireLease(DRAMA, "proc-A", 60_000);
        assert.ok(a, "A 应拿到租约");
        assert.equal(f.store.tryAcquireLease(DRAMA, "proc-B", 60_000), null, "B 在 TTL 内拿不到");
        const row = f.store.get(DRAMA)!;
        assert.equal(row.lease_owner, "proc-A");

        // B 用自己的 token 释放不应影响 A
        f.store.releaseLease(DRAMA, "proc-B", "b-token");
        assert.equal(f.store.get(DRAMA)!.lease_owner, "proc-A");

        // 过期后 B 可接管（模拟崩溃后 TTL 自然到期）
        f.raw.prepare("UPDATE drama_pipelines SET lease_until=? WHERE drama_id=?").run(new Date(Date.now() - 1000).toISOString(), DRAMA);
        assert.equal(f.store.renewLease(DRAMA, "proc-A", a!, 60_000), false, "过期租约不能复活");
        const b = f.store.tryAcquireLease(DRAMA, "proc-B", 60_000);
        assert.ok(b, "租约过期后 B 可接管");
        assert.equal(f.store.get(DRAMA)!.lease_owner, "proc-B");

        // A 用旧 token 释放不应影响 B
        f.store.releaseLease(DRAMA, "proc-A", a!);
        assert.equal(f.store.get(DRAMA)!.lease_owner, "proc-B");
        f.store.releaseLease(DRAMA, "proc-B", b!);
        assert.equal(f.store.get(DRAMA)!.lease_owner, null);
    } finally { f.close(); }
});

test("付费结果回收：script 作业 task 成功且有凭证 → 直接收敛，不重复调用", async () => {
    const f = fixture();
    let taskCalls = 0;
    const server = http.createServer((req, res) => {
        res.setHeader("Content-Type", "application/json");
        if (req.url === `/tasks/t-script`) {
            taskCalls += 1;
            res.end(JSON.stringify({ ok: true, task: { status: "succeeded", result_json: "{}" } }));
            return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, error: "not found" }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const p = new DramaPipeline({ store: f.store, token: "t", baseUrl: `http://127.0.0.1:${port}` });
    f.pipeline.stop();
    try {
        f.store.enqueue({ id: "j-script", dramaId: DRAMA, episodeId: "ep1", kind: "script", stage: "script", dedupeKey: "ks", payload: { episodeNumber: 1 } });
        const job = f.store.claimById("j-script")!;
        f.store.markRunning(job.id, "t-script");
        assert.equal(String(f.store.jobPayload(f.store.job(job.id)!).recoveryTaskId || ""), "t-script", "markRunning 应落恢复凭证");

        await (p as any).reconcileRunningJobs(DRAMA);
        assert.equal(f.store.job("j-script")!.status, "succeeded", "task 成功且凭证匹配 → 直接收敛");
        assert.equal(taskCalls, 1);
        assert.ok((f.store.logs(DRAMA, 10) as Array<Record<string, any>>).some(row => String(row.message).includes("付费结果回收")));
        // Manual rewrites defer invalidation until confirmed split+projection; raw model success is insufficient.
        f.store.enqueue({ id: "j-manual", dramaId: DRAMA, episodeId: "ep2", kind: "script", stage: "script", dedupeKey: "km",
            payload: { episodeNumber: 2, manualRescriptId: "manual-op" } });
        const manual = f.store.claimById("j-manual")!;
        f.store.markRunning(manual.id, "t-script");
        await (p as any).reconcileRunningJobs(DRAMA);
        const recovered = f.store.job(manual.id)!;
        assert.equal(recovered.task_id, "t-script");
        assert.equal(recovered.status, "failed");
        assert.match(recovered.error || "", /SCRIPT_PROJECTION_UNVERIFIED/);
        assert.equal(f.store.jobPayload(recovered).retryAfter, undefined);
        assert.equal(taskCalls, 2);
    } finally { p.stop(); await new Promise<void>(resolve => server.close(() => resolve())); f.close(); }
});

test("任务终态即时唤醒：按 taskId 反查剧目并清掉节流，无关任务不唤醒", () => {
    const f = fixture();
    try {
        f.store.enqueue({ id: "j", dramaId: DRAMA, episodeId: "ep1", kind: "video", stage: "video", dedupeKey: "k" });
        f.store.markRunning(f.store.claimById("j")!.id, "task-wake");
        const lease = f.store.tryAcquireLease(DRAMA, "other-worker", 60_000);
        assert.ok(lease);
        // 先让内存节流生效，模拟刚 tick 完
        (f.pipeline as any).leases.set(DRAMA, Date.now());
        assert.equal(f.pipeline.wakeForTask("task-wake"), true);
        assert.equal((f.pipeline as any).leases.has(DRAMA), false, "唤醒应清掉该剧目的节流");
        assert.equal(f.store.get(DRAMA)?.lease_token, lease, "唤醒不能释放其他进程的租约");
        assert.equal(f.pipeline.wakeForTask("unrelated-task"), false);
    } finally { f.close(); }
});

test("推进中唤醒不会释放租约，失去租约后旧实例不派发", async () => {
    const f = fixture();
    const p = f.pipeline as any;
    let enter!: () => void;
    let unblock!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const blocked = new Promise<void>(resolve => { unblock = resolve; });
    let dispatches = 0;
    p.reconcileReviewApprovals = async () => {};
    p.reconcileExternalBudget = async () => {};
    p.reconcileRunningJobs = async () => {};
    p.plan = async () => { enter(); await blocked; };
    p.dispatch = () => { dispatches++; };
    const tick = p.tick();
    try {
        await entered;
        const original = f.store.get(DRAMA)?.lease_token;
        assert.ok(original);
        p.wake(DRAMA);
        assert.equal(f.store.get(DRAMA)?.lease_token, original);
        assert.equal(f.store.tryAcquireLease(DRAMA, "other-worker", 60_000), null);
        f.raw.prepare("UPDATE drama_pipelines SET lease_until=? WHERE drama_id=?")
            .run("2020-01-01T00:00:00.000Z", DRAMA);
        const replacement = f.store.tryAcquireLease(DRAMA, "other-worker", 60_000);
        assert.ok(replacement);
        unblock();
        await tick;
        assert.equal(dispatches, 0);
        assert.equal(f.store.get(DRAMA)?.lease_token, replacement);
    } finally {
        unblock();
        await tick;
        f.close();
    }
});

const H3_PROMPT = "subject_definitions:\n<Subject 1> is the scene 雨夜 in <Picture 1>.\nsummary:\n[Ref2VA] A quiet night.\nretention_analysis:\n<Picture 1> (shots): fully_preserved\ndetailed_description:\n[Shot 1] 00:00-00:01 A quiet night.\noverall_soundscape:\nrain\nnon_diegetic_music:\nN/A\n";

function promptRecoveryFixture(promptText: string) {
    const f = fixture();
    const ops: Array<Record<string, any>> = [];
    (f.pipeline as any).request = async (method: string, url: string, body?: Record<string, any>) => {
        if (method === "GET" && url === "/tasks/t-prompt") return { task: { status: "succeeded", result_json: JSON.stringify({ texts: [{ content: promptText }] }) } };
        if (method === "GET" && url.startsWith("/drama/projects/")) return { drama: {} };
        if (method === "GET" && url.startsWith("/api/skill-market/detail")) return { data: { content: "" } };
        if (method === "GET" && url === "/drama/episodes/ep1") return {
            episode: { dramaId: DRAMA, episodeNumber: 4 },
            canvas: { id: "canvas1", nodes: [{
                id: "h3-1", type: "minimax-h3:video", metadata: { segments: [{
                    id: "canvas-seg-0", prompt: "", referenceBindings: [],
                    productionClipProjection: { targetId: "clip-0" },
                }] },
            }] },
        };
        if (method === "GET" && url === "/drama/episodes/ep1/production") return {
            production: { revision: 1, draft: { director: { source: {
                fps_num: 24, fps_den: 1, segments: [{ id: "clip-0", shot_ids: ["shot-1"] }],
                shots: [{ id: "shot-1", duration_frames: 24, visual: "雨夜", dialogues: [] }],
                asset_plan: [], utterances: [],
            }, assets: {} } } },
        };
        if (method === "GET" && url === "/canvas/projects/canvas1") return {
            project: { revision: 1, nodes: [{
                id: "h3-1", type: "minimax-h3:video", metadata: { segments: [{
                    id: "canvas-seg-0", prompt: "", referenceBindings: [],
                    productionClipProjection: { targetId: "clip-0" },
                }] },
            }] },
        };
        if (method === "POST" && url === "/canvas/projects/canvas1/ops") { ops.push(body || {}); return { ok: true }; }
        return { ok: true };
    };
    f.store.enqueue({ id: "j-prompt", dramaId: DRAMA, episodeId: "ep1", kind: "segment_prompt", stage: "segment_prompt",
        dedupeKey: "kp", payload: { episodeId: "ep1", episodeNumber: 4, segmentIndex: 0, segmentId: "clip-0" } });
    const job = f.store.claimById("j-prompt")!;
    f.store.markRunning(job.id, "t-prompt");
    return { ...f, ops };
}

test("付费结果回收：段提示词任务成功后必须用原文本补写画布，不重复调用 LLM", async () => {
    const f = promptRecoveryFixture(H3_PROMPT);
    let llmCalls = 0;
    (f.pipeline as any).generateText = async () => { llmCalls += 1; throw new Error("不应重复调用 LLM"); };
    const current = () => (f.pipeline.status(DRAMA) as any).segmentJobs.find((row: any) => row.jobId === "j-prompt");
    assert.equal(current().waitKind, null, "a saved receipt alone does not mean recovery is executing");
    const request = (f.pipeline as any).request;
    (f.pipeline as any).request = async (method: string, url: string, body?: Record<string, any>) => {
        if (method === "POST" && url.endsWith("/ops")) {
            assert.equal(current().status, "running", "display classification cannot alter lifecycle");
            assert.equal(current().waitKind, "restoring", "the observed result is being applied to Canvas");
        }
        return request(method, url, body);
    };
    try {
        await (f.pipeline as any).reconcileRunningJobs(DRAMA);
        assert.equal(f.store.job("j-prompt")!.status, "succeeded", "补写成功后作业才收敛");
        assert.equal(current().waitKind, null, "completed repair has no active wait");
        assert.equal(llmCalls, 0, "回收文本必须原样复用，不得再次付费");
        const patch = f.ops.find(op => Array.isArray(op.operations) && op.operations.some((o: any) => o.type === "update_h3_segment")) as any;
        assert.ok(patch, "必须向画布写 update_h3_segment");
        assert.equal(patch.operations[0].patch.prompt, H3_PROMPT.trim(), "写回的必须是已付费文本");
        assert.ok((f.store.logs(DRAMA, 20) as Array<Record<string, any>>).some(row => String(row.message).includes("复用已完成文本任务结果补写画布")));
    } finally { f.close(); }
});

test("recovery refuses an otherwise complete model result for a different cut without asking the model again", async () => {
    const f = promptRecoveryFixture(H3_PROMPT.replace("00:00-00:01", "00:00-00:02"));
    let calls = 0;
    (f.pipeline as any).generateText = async () => { calls++; throw new Error("unexpected extra request"); };
    try {
        await (f.pipeline as any).reconcileRunningJobs(DRAMA);
        assert.equal(f.store.job("j-prompt")!.status, "failed");
        assert.match(String(f.store.job("j-prompt")!.error), /CLIP_SHOT_SCHEDULE_MISMATCH/);
        assert.equal(calls, 0);
        assert.deepEqual(f.ops, []);
    } finally { f.close(); }
});

test("付费结果回收：非 H3 六段式文本拒绝写回并把作业显式失败", async () => {
    const f = promptRecoveryFixture("不是六段式提示词");
    try {
        await (f.pipeline as any).reconcileRunningJobs(DRAMA);
        assert.equal(f.store.job("j-prompt")!.status, "failed");
        assert.equal(f.ops.length, 0, "非法文本不得污染画布");
        assert.match(String(f.store.job("j-prompt")!.error), /PROMPT_RECOVERY_INVALID|PROMPT_RECOVERY_WRITEBACK_FAILED/);
    } finally { f.close(); }
});

test("取消：排队作业可取消；已派发作业不写假 canceled", () => {
    const f = fixture();
    try {
        f.store.enqueue({ id: "j-q", dramaId: DRAMA, episodeId: "ep1", kind: "video", stage: "video", dedupeKey: "kq" });
        f.store.enqueue({ id: "j-r", dramaId: DRAMA, episodeId: "ep1", kind: "video", stage: "video", dedupeKey: "kr" });
        f.store.markRunning(f.store.claimById("j-r")!.id, "t-r");

        const q = f.pipeline.cancelJobManually(DRAMA, "j-q");
        assert.equal(q.canceled, true);
        assert.equal(f.store.job("j-q")!.status, "canceled");

        const tokens: Map<string, string> = (f.pipeline as any).runTokens;
        tokens.set("j-r", "active-execution");
        const r = f.pipeline.cancelJobManually(DRAMA, "j-r");
        assert.equal(tokens.get("j-r"), "active-execution", "未取消就不能丢弃原作业的终态");
        assert.equal(r.canceled, false);
        assert.equal(f.store.job("j-r")!.status, "running", "已派发作业状态不能被流水线改成 canceled");
    } finally { f.close(); }
});

test("property: direct-write takeover before the final canvas CAS suppresses both local and recovered prompt writes", async () => {
    for (const mode of ["local", "recovery"]) {
        const f = promptRecoveryFixture(H3_PROMPT);
        try {
            const p = f.pipeline as unknown as {
                request(method: string, url: string, body?: unknown): Promise<unknown>;
                reconcileRunningJobs(dramaId: string): Promise<void>;
                runSegmentPrompt(episodeId: string, dramaId: string, job: ReturnType<PipelineStore["job"]>): Promise<unknown>;
                generateText(): Promise<string>;
                deriveUtterancesForPrompts(): Promise<never[]>;
            };
            p.deriveUtterancesForPrompts = async () => [];
            p.generateText = async () => H3_PROMPT;
            const request = p.request;
            let taken = false;
            p.request = async (method, url, body) => {
                const response = await request(method, url, body);
                if (method === "GET" && url === "/canvas/projects/canvas1") {
                    f.store.setJobRecovery("j-prompt", { directWrite: true, recoveryTaskId: "new" });
                    taken = true;
                }
                return response;
            };
            if (mode === "local") {
                (f.pipeline as any).runTokens.set("j-prompt", "local-claim");
                await assert.rejects(() => p.runSegmentPrompt("ep1", DRAMA, f.store.job("j-prompt")), /SUPERSEDED/);
            } else {
                await p.reconcileRunningJobs(DRAMA);
            }
            assert.ok(taken, mode);
            assert.deepEqual(f.ops, [], mode);
            assert.equal(f.store.job("j-prompt")!.status, "running", mode);
            assert.equal(f.store.job("j-prompt")!.attempts_json, "[]", mode);
        } finally { f.close(); }
    }
});

test("生产作业查询断线不会终态、重新排队或丢失 taskId；恢复后按原 taskId 成功", async () => {
    const f = fixture();
    const { executeClaim } = await import("./pipeline/execution.js");
    try {
        f.store.enqueue({ id: "j-observe", dramaId: DRAMA, episodeId: "ep1", kind: "segment_video",
            stage: "segment_video", dedupeKey: "observe", payload: { segmentId: "clip" } });
        const job = f.store.claimById("j-observe")!;
        f.store.markRunning(job.id, "t-original");
        const calls: string[] = [];
        (f.pipeline as any).request = async (method: string, url: string) => {
            assert.equal(method, "GET");
            calls.push(url);
            if (calls.length === 1) throw new TypeError("fetch failed");
            return { task: { id: "t-original", status: "succeeded", result: { media: [{ storageKey: "test-video" }] } } };
        };
        await executeClaim(job, { store: f.store, execute: () => (f.pipeline as any).waitTask("t-original", false, DRAMA, job),
            ownsClaim: () => true, afterCommit() {} });
        const pending = f.store.job(job.id)!;
        assert.equal(pending.status, "running");
        assert.equal(pending.task_id, "t-original");
        assert.equal(pending.attempt, job.attempt);
        assert.deepEqual(JSON.parse(pending.attempts_json || "[]"), []);
        assert.equal((f.pipeline.status(DRAMA) as any).segmentJobs[0].waitReason, "原任务状态暂不可核验，等待重新查询");
        assert.equal(f.store.recoverStaleRunning(DRAMA, 0), 0);
        await (f.pipeline as any).reconcileRunningJobs(DRAMA);
        const done = f.store.job(job.id)!;
        assert.equal(done.status, "succeeded");
        assert.equal(done.task_id, "t-original");
        assert.equal(done.attempt, job.attempt);
        assert.deepEqual(calls, ["/tasks/t-original", "/tasks/t-original"]);
    } finally { f.close(); }
});

test("重启后的 TTL 只回收确实无 taskId 的作业，保留活的及暂时不可查的正式任务", async () => {
    const f = fixture();
    try {
        for (const id of ["bound", "unbound"]) {
            f.store.enqueue({ id, dramaId: DRAMA, episodeId: "ep1", kind: "segment_video", stage: "segment_video", dedupeKey: id });
            f.store.claimById(id);
        }
        f.store.markRunning("bound", "t-owned");
        f.raw.prepare("UPDATE drama_pipeline_jobs SET started_at=? WHERE drama_id=?").run("2020-01-01T00:00:00.000Z", DRAMA);
        (f.pipeline as any).request = async () => { throw new Error("HTTP 404"); };
        await (f.pipeline as any).reconcileRunningJobs(DRAMA);
        assert.equal(f.store.recoverStaleRunning(DRAMA, 0), 1);
        assert.equal(f.store.job("bound")?.status, "running");
        assert.equal(f.store.job("bound")?.task_id, "t-owned");
        assert.equal(f.store.job("unbound")?.status, "queued");
    } finally { f.close(); }
});

test("制作台仍接受原任务的确定失败，但不采信其他 ID 的终态", async () => {
    const f = fixture();
    try {
        const job = { kind: "segment_video" };
        const wait = (f.pipeline as any).waitTask.bind(f.pipeline, "t-owned", false, DRAMA, job);
        (f.pipeline as any).request = async () => ({ task: { id: "t-owned", status: "failed", error: "任务参数确实非法" } });
        await assert.rejects(wait(), /TASK_FAILED: 任务参数确实非法/);
        (f.pipeline as any).request = async () => ({ task: { id: "t-other", status: "succeeded" } });
        await assert.rejects(wait(), /TASK_OBSERVATION_PENDING/);
        (f.pipeline as any).request = async () => ({ task: { id: "t-owned", status: "cancelled" } });
        await assert.rejects(wait(), /TASK_CANCELLED/);
    } finally { f.close(); }
});
