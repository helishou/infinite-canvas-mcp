import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { BackendEventBus } from "../events.js";
import { CanvasH3Runner } from "./h3-runner.js";
import { H3RunPlanner } from "./h3-run-planner.js";
import { indexH3Boundaries } from "./h3-boundary-source.js";
import type { H3Segment } from "./h3-run-input.js";

const clip = (id: string, more: Record<string, unknown> = {}) => ({ id, mode: "t2v", prompt: `A shot of ${id}.`, duration: 5, ...more });
const node = (id: string, segments: H3Segment[]) => ({ id, type: "minimax-h3:video", metadata: { segments } });
function fixture(t: TestContext, nodes: ReturnType<typeof node>[]) {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    db.createCanvasProject({ id: "p", nodes, connections: [] });
    const stores = createStores(db);
    const planner = new H3RunPlanner(stores);
    return { db, stores, planner };
}
test("28 tail consumers identify one actual cause; an independent cut and target-only recheck retain their scope", t => {
    const source = clip("head", { tailFrameContinuation: true, prompt: "Show <Picture 7>." });
    const tail = Array.from({ length: 28 }, (_, i) => clip(`next-${i + 1}`, { tailFrameContinuation: i < 27 }));
    const { db, planner } = fixture(t, [node("n", [source, ...tail, clip("cut")])]);
    const input = { projectId: "p", nodeId: "n", segmentId: "head", runFromCurrent: true };
    const result = planner.preview(input);
    const cause = result.diagnostics.find(issue => issue.segmentId === "head");
    assert.ok(cause, JSON.stringify(result.diagnostics));
    assert.match(cause.message, /Picture 7/);
    const propagated = result.diagnostics.filter(issue => issue.code === "H3_CONTINUITY_SOURCE_BLOCKED");
    assert.equal(propagated.length, 28);
    for (const issue of propagated) assert.deepEqual(issue.rootCause, cause);
    assert.deepEqual(result.readyTargets, [{ nodeId: "n", segmentId: "cut" }]);

    db.applyCanvasProjectOperations("p", undefined, [{ type: "update_h3_segment", nodeId: "n", segmentId: "head", patch: { prompt: "A repaired opening." } }], {});
    const scoped = planner.preview({ projectId: "p", nodeId: "n", segmentIds: ["head", "next-1"] });
    assert.deepEqual(scoped.readyTargets.map(row => row.segmentId), ["head", "next-1"]);
    assert.equal(planner.preview(input).readyTargets.length, 30);
    assert.equal(db.listTasks({}).length, 0);
});
test("formal source wins over a wrong physical neighbor and reversed node order without a numbering table", t => {
    const src = clip("source", { productionClipProjection: { targetId: "a" } });
    const dst = clip("consumer", { productionClipProjection: { targetId: "b" } });
    const nodes = [node("n2", [clip("unrelated", { tailFrameContinuation: true }), dst]), node("n1", [src])];
    const { planner, stores } = fixture(t, nodes);
    const project = { ...stores.projects.get("p")!, nodes, h3BoundaryIndex: indexH3Boundaries({ nodes }, [{ from: "a", to: "b", tailFrame: true, videoContinuation: false }]) };
    const request = { projectId: "p", nodeIds: ["n1", "n2"], segmentIds: ["consumer", "source"] };
    assert.deepEqual(planner.plansFor(request, project).map(plan => plan.segmentId), ["source", "consumer"]);
    const result = planner.preview(request, undefined, { project, stale: [], missingTiming: [], scheduleIssues: new Map(), dialogueWarnings: new Map() });
    assert.deepEqual(result.readyTargets.map(row => row.segmentId), ["source", "consumer"]);
});
test("single Clip preflight uses an outdated or previously failed archive with a warning, rejects only first-pass and missing archives", t => {
    const { db, stores, planner } = fixture(t, [node("n", [clip("source", { tailFrameContinuation: true }), clip("next")])]);
    const selected = stores.media.store(Buffer.from("local fixture output"), { name: "a.mp4", mimeType: "video/mp4", category: "output" });
    const set = (patch: Record<string, unknown>) => db.applyCanvasProjectOperations("p", undefined,
        [{ type: "update_h3_segment", nodeId: "n", segmentId: "source", patch: { result: "", resultStorageKey: selected.storageKey,
            status: "success", inputOutdated: false, firstPassReady: false, ...patch } }], { runtimeWrite: true });
    const request = { projectId: "p", nodeId: "n", segmentId: "next" };
    set({ inputOutdated: true });
    const stale = planner.preview(request);
    assert.equal(stale.ready, true);
    assert.deepEqual(stale.diagnostics, []);
    assert.equal(stale.warnings.filter(issue => issue.code === "H3_CONTINUITY_SOURCE_OUTDATED").length, 1);
    assert.equal(planner.prepare(request, () => {}).blockedPlans.length, 0);
    for (const [patch, reason] of [[{ firstPassReady: true }, /一采/],
        [{ inputOutdated: true, resultStorageKey: "video:missing" }, /归档不存在/]] as const) {
        set(patch);
        const issue = planner.preview(request).diagnostics.find(issue => issue.code === "H3_CONTINUITY_SOURCE_UNAVAILABLE")!;
        assert.ok(issue);
        assert.equal(issue.rootCause?.segmentId, "source");
        assert.match(issue.message, reason);
    }
    // 上一段上一次重拍失败（status error）但选中成片归档还在：只提醒，不阻断；改了提示词的过期成片同理。
    for (const patch of [{ status: "error", inputOutdated: true }, { status: "failed" }, { status: "cancelled" }]) {
        set(patch);
        const afterFail = planner.preview(request);
        assert.equal(afterFail.ready, true, JSON.stringify(afterFail.diagnostics));
        assert.deepEqual(afterFail.diagnostics, []);
        assert.equal(afterFail.warnings.filter(issue => issue.code === "H3_CONTINUITY_SOURCE_OUTDATED").length, 1);
        assert.equal(planner.prepare(request, () => {}).blockedPlans.length, 0);
    }
    // 还在本轮生成中的上一段仍要等它收片。
    for (const status of ["queued", "loading", "running"]) {
        set({ status });
        const running = planner.preview(request).diagnostics.find(issue => issue.code === "H3_CONTINUITY_SOURCE_UNAVAILABLE")!;
        assert.ok(running, status);
        assert.match(running.message, /尚未成功收片/);
    }
    set({});
    assert.deepEqual(planner.preview(request).readyTargets.map(row => row.segmentId), ["next"]);
});
test("a failed source with an old video blocks only the tail chain, not the next independent Clip", async t => {
    const { stores } = fixture(t, [node("n", [clip("source", { result: "unrelated-old.mp4", tailFrameContinuation: true }),
        clip("middle", { result: "another-old.mp4", tailFrameContinuation: true }), clip("last"), clip("cut")])]);
    const submitted: string[] = [];
    const runner = new CanvasH3Runner(stores, new BackendEventBus(), {
        start(req: any, bind: (task: any) => void) {
            const target = req.params.canvasBinding.segmentId;
            submitted.push(target);
            const child = stores.tasks.create(req.clientTaskId, "canvas-video", req, req.params);
            bind(child);
            if (target === "source") stores.tasks.update(child.id, { status: "failed", error: "fixture root cause" });
            else {
                const key = stores.media.store(Buffer.from("synthetic cut"), { name: "cut.mp4", mimeType: "video/mp4", category: "output" }).storageKey;
                stores.tasks.update(child.id, { status: "succeeded", result: { media: [{ url: "/media/" + encodeURIComponent(key), storageKey: key, mimeType: "video/mp4" }] } });
            }
            return { taskId: child.id };
        }, generationSettings() { return {}; },
    } as never);
    const parent = runner.start({ projectId: "p", nodeId: "n", segmentId: "source", runFromCurrent: true, forceRegenerate: true }, "chain");
    for (let i = 0; i < 200 && !["succeeded", "failed"].includes(stores.tasks.get(parent.id)!.status); i++) await new Promise(resolve => setTimeout(resolve, 5));
    const finished = stores.tasks.get(parent.id)!;
    assert.equal(finished.status, "failed", finished.error || "");
    assert.deepEqual(submitted, ["source", "cut"]);
    assert.deepEqual((finished.result?.clipFailures as any[]).map(row => row.segmentId), ["source", "middle", "last"]);
    assert.match((finished.result?.clipFailures as any[])[2].message, /source.*fixture root cause/);
});
test("released parent binding is satisfied only by its exact selected child receipt, even for same-byte alternatives", async t => {
    const { stores, db } = fixture(t, [node("n", [clip("previous"), clip("next")])]);
    const key = stores.media.store(Buffer.from("test-only output"), { name: "video.mp4", mimeType: "video/mp4", category: "output" }).storageKey;
    const parent = stores.tasks.create("prev-task", "canvas-h3-run", { projectId: "p" }, {});
    stores.tasks.update(parent.id, { status: "succeeded" });
    const next = stores.tasks.create("next-task", "canvas-h3-run", { projectId: "p" }, {});
    stores.tasks.update(next.id, { status: "running" });
    const select = (id: string) => db.applyCanvasProjectOperations("p", undefined, [{ type: "update_h3_segment", nodeId: "n", segmentId: "previous",
        patch: { status: "success", resultStorageKey: key, result: "/media/" + encodeURIComponent(key), generationLogId: "log-" + id,
            parentTaskId: "", results: [{ storageKey: key, taskId: id, generationLogId: "log-" + id }] } }], { runtimeWrite: true });
    stores.tasks.addEvent(parent.id, "clip_completed", { nodeId: "n", segmentId: "previous", childTaskId: "child", output: { storageKey: key } });
    const runner = new CanvasH3Runner(stores, new BackendEventBus());
    const wait = () => (runner as any).waitForTailFrameSource(next.id, "p", "n", { id: "previous", status: "loading", parentTaskId: parent.id, tailFrameContinuation: true });
    select("child");
    assert.equal((await wait()).resultStorageKey, key);
    select("other-child");
    await assert.rejects(wait, /不属于固定任务/);
});
test("a failed latent member blocks its group's outgoing tail without poisoning a same-name latent group on another node", t => {
    const rows = (bad: boolean) => [clip("one", { motionContextEnabled: true, ...bad && { prompt: "Use <Picture 7>." } }),
        clip("two", { tailFrameContinuation: true }), clip("three")];
    const { stores, planner } = fixture(t, [node("invalid", rows(true)), node("valid", rows(false))]);
    stores.settings.set("plugin:minimax-h3:defaults:v1", { selectedVideoModelEnabled: false, selectedVideoModel: "fixture::legacy" });
    const input = { projectId: "p", nodeIds: ["invalid", "valid"], segmentId: "one", runFromCurrent: true };
    const result = planner.preview(input);
    assert.ok(result.diagnostics.some(issue => issue.nodeId === "invalid" && issue.segmentId === "two" && issue.code === "H3_LATENT_GROUP_BLOCKED" && issue.rootCause?.segmentId === "one"));
    assert.ok(result.diagnostics.some(issue => issue.nodeId === "invalid" && issue.segmentId === "three" && issue.code === "H3_CONTINUITY_SOURCE_BLOCKED" && issue.rootCause?.segmentId === "one"));
    assert.deepEqual(result.readyTargets.map(row => [row.nodeId, row.segmentId]), [["valid", "one"], ["valid", "two"], ["valid", "three"]]);
    assert.deepEqual(planner.prepare(input, () => {}).blockedPlans.map(row => row.nodeId), ["invalid", "invalid", "invalid"]);
});
test("a reused predecessor with a stale error status still supplies its tail to the same batch", t => {
    const { db, stores, planner } = fixture(t, [node("n", [clip("head", { tailFrameContinuation: true }), clip("next")])]);
    const key = stores.media.store(Buffer.from("local fixture output"), { name: "head.mp4", mimeType: "video/mp4", category: "output" }).storageKey;
    const request = { projectId: "p", nodeIds: ["n"], segmentIds: ["head", "next"],
        skipCompleted: true, requireMatchingOutput: true, params: { resolution: "1080p" } };
    const plan = planner.plansFor(request)[0];
    const fingerprint = planner.clips.cacheState(request, plan, request.params, new Map()).matchingOutputFingerprint;
    db.applyCanvasProjectOperations("p", undefined, [{ type: "update_h3_segment", nodeId: "n", segmentId: "head",
        patch: { status: "error", result: "/media/" + encodeURIComponent(key), resultStorageKey: key,
            cacheFingerprint: fingerprint, inputOutdated: false, firstPassReady: false } }], { runtimeWrite: true });
    const result = planner.preview(request);
    assert.deepEqual(result.reusedTargets, [{ nodeId: "n", segmentId: "head" }]);
    assert.deepEqual(result.diagnostics, []);
    assert.deepEqual(result.readyTargets.map(row => row.segmentId), ["next"]);
});
