import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { BackendDatabase } from "../db.js";
import { BackendEventBus } from "../events.js";
import { createStores } from "../stores/index.js";
import { CanvasH3Runner, boundH3ParentTaskIds } from "./h3-runner.js";
import { legacyProfile } from "../../tests/h3-video-dispatcher.js";
import { writeBackH3Task } from "./h3-task-writeback.js";

/**
 * 后端在写回窗口内重启（dev watch 热重载）会杀掉父任务的执行循环，遗留 status=running
 * 的父任务与其 loading 段；此时子任务可能已 failed。启动时必须收敛这类僵尸父任务，
 * 否则画布段永远 loading、界面永远「生成中」，即便引擎侧早已失败。
 */
function fixture(t: TestContext) {
    const directory = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "h3-orphan-"));
    const file = join(directory, "tasks.sqlite");
    const db = new BackendDatabase(file);
    const stores = createStores(db);
    const events = new BackendEventBus();
    stores.projects.create({ id: "p", nodes: [{ id: "n", type: "minimax-h3", metadata: { segments: [
        { id: "clip-a", prompt: "A bell.", mode: "t2v", duration: 4 },
        { id: "clip-b", prompt: "Another bell.", mode: "t2v", duration: 4 },
    ] } }], connections: [] });
    const calls: string[] = [];
    const dispatcher = { start() { calls.push("start"); throw new Error("engine offline"); },
        resume() { calls.push("resume"); throw new Error("engine offline"); } };
    const runner = () => new CanvasH3Runner(stores, events, dispatcher as never);
    t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
    return { stores, events, runner, db, calls };
}

function seedOrphan(stores: ReturnType<typeof createStores>, childStatus: string, childError: string, parentExtras: Record<string, unknown> = {}) {
    const parent = stores.tasks.create("orphan-parent", "canvas-h3-run", { projectId: "p", nodeId: "n", ...parentExtras } as never, {});
    stores.tasks.update(parent.id, { status: "running", result: { plans: [{ nodeId: "n", segmentId: "clip-a" }], currentChildTaskId: "orphan-child", currentChildKind: "canvas-video" } });
    const child = stores.tasks.create("orphan-child", "canvas-video", { projectId: "p", nodeId: "n", parentTaskId: parent.id } as never, {});
    stores.tasks.update(child.id, { status: childStatus as never, error: childError });
    stores.projects.applyOperations("p", undefined, [
        { type: "update_node", id: "n", metadata: { runtimeTaskId: parent.id, status: "loading" } },
        { type: "update_h3_segment", nodeId: "n", segmentId: "clip-a", patch: { runtimeTaskId: "orphan-child", parentTaskId: parent.id, status: "loading" } },
    ], { runtimeWrite: true });
    return { parent, child };
}

test("启动恢复：running 父任务的子任务已 failed 时收敛父任务并释放段绑定", async (t) => {
    const f = fixture(t);
    const { parent } = seedOrphan(f.stores, "failed", "查询 ComfyUI 任务状态失败");
    // 方法尚不存在，预期红灯；实现后父任务转 failed、段不再 loading。
    await (f.runner() as any).reconcileOrphanedRunning(f.stores.tasks.get(parent.id));
    assert.equal(f.stores.tasks.get(parent.id)!.status, "failed");
    const seg = (f.stores.projects.get("p")!.nodes[0] as any).metadata.segments[0];
    assert.equal(seg.status, "error");
    assert.equal(String(seg.parentTaskId || ""), "");
    assert.equal(String(seg.runtimeTaskId || ""), "");
});

test("终态父任务但段卡 loading 时，reconcileTerminal 收敛段绑定", async (t) => {
    const f = fixture(t);
    const parent = f.stores.tasks.create("terminal-parent", "canvas-h3-run", { projectId: "p", nodeId: "n" } as never, {});
    f.stores.tasks.update(parent.id, { status: "failed", error: "boom", result: { plans: [{ nodeId: "n", segmentId: "clip-a" }] } });
    f.stores.projects.applyOperations("p", undefined, [
        { type: "update_node", id: "n", metadata: { runtimeTaskId: parent.id, status: "loading" } },
        { type: "update_h3_segment", nodeId: "n", segmentId: "clip-a", patch: { runtimeTaskId: "child-x", parentTaskId: parent.id, status: "loading" } },
    ], { runtimeWrite: true });
    // 绑定集合能让启动恢复选中这个终态父任务
    const ids = [...boundH3ParentTaskIds([f.stores.projects.get("p")!])];
    assert.ok(ids.includes(parent.id), "卡住段的父任务 id 应进入绑定集合");
    await f.runner().reconcileTerminal(f.stores.tasks.get(parent.id)!);
    const seg = (f.stores.projects.get("p")!.nodes[0] as any).metadata.segments[0];
    assert.equal(String(seg.parentTaskId || ""), "", "终态收敛后段不应再绑定父任务");
    assert.notEqual(seg.status, "loading");
});

test("启动恢复：running 但没有当前子任务的父任务也必须收敛（否则永远 loading 并阻塞热重载）", async (t) => {
    const f = fixture(t);
    const parent = f.stores.tasks.create("orphan-no-child", "canvas-h3-run", { projectId: "p", nodeId: "n" } as never, {});
    f.stores.tasks.update(parent.id, { status: "running", result: { plans: [{ nodeId: "n", segmentId: "clip-a" }] } });
    f.stores.projects.applyOperations("p", undefined, [
        { type: "update_h3_segment", nodeId: "n", segmentId: "clip-a", patch: { runtimeTaskId: parent.id, parentTaskId: parent.id, status: "loading" } },
    ], { runtimeWrite: true });
    const runner = f.runner();
    assert.equal(await runner.reconcileOrphanedRunning(f.stores.tasks.get(parent.id)!), false, "既有规则不处理无子任务的僵尸");
    assert.equal(runner.reconcileOrphanedOnStartup(f.stores.tasks.get(parent.id)!), true);
    assert.equal(f.stores.tasks.get(parent.id)!.status, "failed");
    const seg = (f.stores.projects.get("p")!.nodes[0] as any).metadata.segments[0];
    assert.notEqual(seg.status, "loading", "收敛后段不应继续 loading");
});

test("启动恢复：真正在跑的子任务（running）不得被误收敛", async (t) => {
    const f = fixture(t);
    const { parent } = seedOrphan(f.stores, "running", "");
    await (f.runner() as any).reconcileOrphanedRunning(f.stores.tasks.get(parent.id));
    assert.equal(f.stores.tasks.get(parent.id)!.status, "running", "活跃子任务不能被收敛");
});

test("运行期巡检：子任务在启动收敛之后才超时失败，父任务仍被收敛", async (t) => {
    const f = fixture(t);
    const { parent } = seedOrphan(f.stores, "running", "");
    // 启动时子任务还 running → 收敛跳过；随后 waitVideo 超时，子任务转 failed。
    const runner = f.runner() as any;
    runner.reconcileOrphanedRunning(f.stores.tasks.get(parent.id));
    assert.equal(f.stores.tasks.get(parent.id)!.status, "running", "子任务仍在跑时不收敛");
    f.stores.tasks.update("orphan-child", { status: "failed", error: "等待视频任务超时" });

    const stop = runner.startOrphanSweep(20);
    await new Promise((resolve) => setTimeout(resolve, 80));
    stop();
    assert.equal(f.stores.tasks.get(parent.id)!.status, "failed", "运行期巡检收敛僵尸父任务");
    const seg = (f.stores.projects.get("p")!.nodes[0] as any).metadata.segments[0];
    assert.notEqual(seg.status, "loading", "段不再永久卡生成中");
});

function archivedOrphan(t: TestContext, batch = false, confirm = false) {
    const f = fixture(t);
    const frozen = structuredClone(f.stores.projects.get("p")!.nodes) as any[];
    if (confirm) Object.assign(frozen[0].metadata.segments[0], { faceRefineEnabled: true, confirmationMode: true, autoAcceptConfirmation: true });
    const plans = [{ nodeId: "n", segmentId: "clip-a", segmentIndex: 0 }];
    if (batch) plans.push({ nodeId: "n", segmentId: "clip-b", segmentIndex: 1 });
    const { parent, child } = seedOrphan(f.stores, "succeeded", "", { runPlan: { version: 1, plans, project: { nodes: frozen, referenceCatalog: [] }, defaults: confirm ? legacyProfile : {} } });
    const log = f.stores.logs.create({ projectId: "p", nodeId: "n", segmentId: "clip-a",
        platform: "selected-video-model", workflow: "offline", status: "running", runtimeTaskId: child.id });
    const { storageKey } = f.stores.media.store(Buffer.from("offline-video"), { mimeType: "video/mp4", category: "output" });
    f.stores.tasks.update(child.id, { status: "succeeded", progress: 1,
        params: { parentTaskId: parent.id, canvasBinding: { projectId: "p", nodeId: "n", segmentId: "clip-a", generationLogId: log.id } },
        result: { media: [{ storageKey, mimeType: "video/mp4", url: `/media/${encodeURIComponent(storageKey)}` }] } });
    const current = f.stores.tasks.get(parent.id)!;
    f.stores.tasks.update(parent.id, { result: { ...current.result, plans,
        ...(confirm ? { phase: "first_pass", confirmation: { revision: 1, prepared: {}, pending: [], cursor: 0 } } : {}) } });
    const project = () => f.stores.projects.get("p")!;
    const clips = () => (project().nodes[0] as any).metadata.segments;
    return { ...f, parent, child, log, storageKey, project, clips };
}

for (const crash of ["before Clip writeback", "after Clip writeback", "after clip_completed"] as const) {
    test(`offline archive recovery: ${crash}; repeated sweeps are no-ops`, async t => {
        const f = archivedOrphan(t);
        const { parent, child, storageKey } = f;
        if (crash !== "before Clip writeback")
            assert.equal(await writeBackH3Task(f.stores, f.events, f.stores.tasks.get(child.id)!), true);
        if (crash === "after clip_completed") {
            const output = (f.stores.tasks.get(child.id)!.result!.media as any[])[0];
            const old = f.stores.tasks.get(parent.id)!;
            f.stores.tasks.transitionH3(parent.id, "running", 0, { status: "running",
                result: { ...old.result, media: [output], confirmation: { revision: 1, pending: [], cursor: 1 } } },
                { type: "clip_completed", payload: { nodeId: "n", segmentId: "clip-a", childTaskId: child.id, output } });
        }
        const runner = f.runner();
        const selected = f.db.listStartupRecoveryTasks([], 100).find(x => x.id === parent.id)!;
        assert.equal(await runner.reconcileOrphanedRunning(selected), true);
        const read = () => f.stores.tasks.get(parent.id)!;
        assert.equal(read().status, "succeeded");
        assert.equal((read().result!.media as any[])[0].storageKey, storageKey);
        assert.equal(f.clips()[0].resultStorageKey, storageKey);
        assert.equal(f.clips()[0].runtimeTaskId, "");
        assert.equal(f.clips()[0].status, "success");
        assert.equal(f.stores.logs.get(f.log.id)!.status, "success");
        const revision = f.project().revision;
        assert.equal(await runner.reconcileOrphanedRunning(selected), false);
        await runner.reconcileTerminal(read());
        assert.equal(f.project().revision, revision);
        assert.equal(f.clips()[0].results.length, 1);
        assert.equal(f.stores.tasks.events(parent.id).filter(x => x.type === "clip_completed").length, 1);
        assert.equal(f.stores.tasks.events(parent.id).filter(x => x.type === "h3_completed").length, 1);
        assert.equal(f.stores.tasks.list().length, 2);
        assert.deepEqual(f.calls, []);
    });
}

test("receipt-only recovery preserves the completed Clip and does not dispatch unstarted work", async t => {
    const f = archivedOrphan(t, true);
    const before = structuredClone(f.clips()[1]);
    const parent = () => f.stores.tasks.get(f.parent.id)!;
    await f.runner().reconcileOrphanedRunning(parent());
    assert.equal(parent().status, "failed");
    assert.match(parent().error!, /剩余 1 段未自动提交/);
    assert.equal((parent().result?.remainingClips as unknown[])?.length, 1);
    assert.equal(f.clips()[0].resultStorageKey, f.storageKey);
    assert.deepEqual(f.clips()[1], before);
    assert.equal(f.stores.tasks.list().length, 2);
    assert.deepEqual(f.calls, []);
});

test("recovery respects a newer Clip owner and does not accept a same-byte older take as this child's receipt", async t => {
    const f = archivedOrphan(t);
    f.stores.projects.applyOperations("p", undefined, [{ type: "update_h3_segment", nodeId: "n", segmentId: "clip-a",
        patch: { runtimeTaskId: "new-child", parentTaskId: "new-parent", status: "success",
            resultStorageKey: f.storageKey, results: [{ taskId: "old-child", storageKey: f.storageKey }], cacheFingerprint: "new-proof" } }], { runtimeWrite: true });
    const before = structuredClone(f.clips()[0]);
    await f.runner().reconcileOrphanedRunning(f.stores.tasks.get(f.parent.id)!);
    assert.equal(f.stores.tasks.get(f.parent.id)!.status, "failed");
    assert.deepEqual(f.clips()[0], before);
    assert.deepEqual(f.calls, []);
});

test("sweep leaves the live owner alone even if its child just finished", async t => {
    const f = archivedOrphan(t);
    const runner = f.runner();
    (runner as any).executing.add(f.parent.id);
    const before = f.project().revision;
    assert.equal(await runner.reconcileOrphanedRunning(f.stores.tasks.get(f.parent.id)!), false);
    assert.equal(f.stores.tasks.get(f.parent.id)!.status, "running");
    assert.equal(f.project().revision, before);
    assert.deepEqual(f.calls, []);
});

test("offline first pass restores the confirmation instead of silently auto-submitting a second pass", async t => {
    const f = archivedOrphan(t, false, true);
    const runner = f.runner();
    await runner.reconcileOrphanedRunning(f.stores.tasks.get(f.parent.id)!);
    const saved = f.stores.tasks.get(f.parent.id)!;
    assert.equal(saved.status, "awaiting_confirmation", saved.error || "");
    assert.equal(f.clips()[0].firstPassStorageKey, f.storageKey);
    assert.equal(f.stores.tasks.list().length, 2);
    assert.deepEqual(f.calls, []);
});

test("no local archived video cannot be claimed as a successful parent", async t => {
    const f = archivedOrphan(t);
    f.stores.tasks.update(f.child.id, { result: { media: [{ storageKey: "missing", mimeType: "video/mp4", url: "https://example.invalid/expired" }] } });
    await f.runner().reconcileOrphanedRunning(f.stores.tasks.get(f.parent.id)!);
    assert.equal(f.stores.tasks.get(f.parent.id)!.status, "failed");
    assert.equal(f.clips()[0].status, "error");
    assert.deepEqual(f.calls, []);
});

test("sweep catches an archived video that completed after startup without engine calls", async t => {
    const f = archivedOrphan(t);
    const runner = f.runner();
    f.stores.tasks.update(f.child.id, { status: "running" });
    assert.equal(await runner.reconcileOrphanedRunning(f.stores.tasks.get(f.parent.id)!), false);
    f.stores.tasks.update(f.child.id, { status: "succeeded" });
    const stop = runner.startOrphanSweep(5);
    try {
        for (let i = 0; i < 50 && f.stores.tasks.get(f.parent.id)!.status === "running"; i++)
            await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(f.stores.tasks.get(f.parent.id)!.status, "succeeded");
        assert.deepEqual(f.calls, []);
    } finally { stop(); }
});

test("startup recovers an archived child after child creation but before its parent pointer was saved", async t => {
    const f = archivedOrphan(t);
    const parent = () => f.stores.tasks.get(f.parent.id)!;
    f.stores.tasks.addEvent(f.parent.id, "child_intent", { nodeId: "n", segmentId: "clip-a", childTaskId: f.child.id });
    f.stores.tasks.update(f.parent.id, { result: { ...parent().result, currentChildTaskId: "" } });
    f.stores.tasks.update(f.child.id, { status: "running" });
    const runner = f.runner();
    const selected = f.db.listStartupRecoveryTasks([], 100).find(x => x.id === f.parent.id)!;
    if (!await runner.reconcileOrphanedRunning(selected)) runner.reconcileOrphanedOnStartup(selected);
    assert.equal(parent().status, "running");
    assert.equal(parent().result?.currentChildTaskId, f.child.id);
    f.stores.tasks.update(f.child.id, { status: "succeeded" });
    assert.equal(await runner.reconcileOrphanedRunning(parent()), true);
    assert.equal(parent().status, "succeeded");
    assert.equal(f.clips()[0].resultStorageKey, f.storageKey);
    assert.deepEqual(f.calls, []);
});

test("a missing or foreign parent pointer cannot keep the queue running or import someone else's failure", async t => {
    for (const problem of ["missing", "other-parent", "other-project", "other-clip", "foreign-failure"]) {
        const f = archivedOrphan(t);
        const read = () => f.stores.tasks.get(f.parent.id)!;
        const id = "unrelated";
        if (problem !== "missing") {
            f.stores.tasks.create(id, "canvas-video", {}, { parentTaskId: problem === "other-parent" || problem === "foreign-failure" ? "another" : f.parent.id,
                canvasBinding: { projectId: problem === "other-project" ? "another" : "p", nodeId: "n", segmentId: problem === "other-clip" ? "clip-b" : "clip-a" } });
            f.stores.tasks.update(id, { status: problem === "foreign-failure" ? "failed" : "running", error: "must not be copied" });
        }
        f.stores.tasks.update(f.parent.id, { result: { ...read().result, currentChildTaskId: id } });
        const before = f.stores.tasks.get(id);
        assert.equal(await f.runner().reconcileOrphanedRunning(read()), true, problem);
        assert.equal(read().status, "failed", problem);
        assert.match(read().error!, /ENGINE_VIDEO_STATUS_UNVERIFIED/);
        assert.doesNotMatch(read().error!, /must not be copied/);
        assert.deepEqual(f.stores.tasks.get(id), before);
        assert.deepEqual(f.calls, []);
    }
});

test("a newer intended child wins over an unrelated active pointer; a genuine legacy Comfy child stays active", async t => {
    const f = archivedOrphan(t);
    const read = () => f.stores.tasks.get(f.parent.id)!;
    const other = f.stores.tasks.create("other", "canvas-video", {}, { parentTaskId: "foreign" });
    f.stores.tasks.update(other.id, { status: "running" });
    f.stores.tasks.update(f.parent.id, { result: { ...read().result, currentChildTaskId: other.id } });
    f.stores.tasks.addEvent(f.parent.id, "child_intent", { nodeId: "n", segmentId: "clip-a", childTaskId: f.child.id });
    assert.equal(await f.runner().reconcileOrphanedRunning(read()), true);
    assert.equal(read().status, "succeeded");
    assert.equal(f.stores.tasks.get(other.id)?.status, "running");
    const legacy = f.stores.tasks.create("legacy", "canvas-h3-run", { projectId: "p", nodeId: "n" }, {});
    const old = f.stores.tasks.create("legacy-child", "comfyui:minimax-h3", {},
        { parentTaskId: legacy.id, canvasBinding: { projectId: "p", nodeId: "n", segmentId: "clip-b" } });
    f.stores.tasks.update(old.id, { status: "running" });
    f.stores.tasks.update(legacy.id, { status: "running", result: { plans: [{ nodeId: "n", segmentId: "clip-b" }], currentChildTaskId: old.id } });
    assert.equal(await f.runner().reconcileOrphanedRunning(f.stores.tasks.get(legacy.id)!), false);
    assert.equal(f.stores.tasks.get(legacy.id)?.status, "running");
    assert.deepEqual(f.calls, []);
});

test("a cancelled H3 Clip has no active pointer and explicit reclaim adopts only its original archive", async t => {
    const f = archivedOrphan(t);
    const parent = f.stores.tasks.get(f.parent.id)!;
    f.stores.tasks.update(parent.id, { status: "cancelled", result: { ...parent.result, submissionReviewChildTaskId: f.child.id } });
    f.stores.projects.applyOperations("p", undefined, [
        { type: "update_h3_segment", nodeId: "n", segmentId: "clip-a", patch: {
            status: "cancelled", runtimeTaskId: "", parentTaskId: "", recoverableVideoTaskId: f.child.id,
        } },
    ], { runtimeWrite: true });
    const runner = f.runner();
    await runner.reconcileTerminal(f.stores.tasks.get(parent.id)!);
    assert.equal(f.clips()[0].status, "cancelled");
    assert.equal(f.clips()[0].runtimeTaskId, "");
    assert.equal(f.clips()[0].recoverableVideoTaskId, f.child.id);
    const reclaimed = await runner.reclaim(parent.id);
    assert.equal(reclaimed.status, "succeeded", reclaimed.error || "");
    assert.equal(f.clips()[0].resultStorageKey, f.storageKey);
    assert.equal(f.clips()[0].runtimeTaskId, "");
    assert.ok(!f.clips()[0].recoverableVideoTaskId);
    assert.deepEqual(f.calls, []);
});
