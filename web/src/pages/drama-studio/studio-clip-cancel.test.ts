import assert from "node:assert/strict";
import test from "node:test";
import { settleStudioClipStop, studioClipStopIntent, verifyStudioClipStopTarget } from "./studio-clip-cancel.js";
import type { BackendRuntimeTask } from "@/services/backend-api";
import type { StudioClipMedia } from "./use-studio-data";

const selected = { projectId: "C", nodeId: "N1", segmentId: "same", childTaskId: "task1" };
const child = { id: "task1", kind: "canvas-video", status: "running", progress: 0, projectId: "C", nodeId: "N1", segmentId: "same" } as BackendRuntimeTask;
const parent: BackendRuntimeTask = { id: "batch", kind: "canvas-h3-run", status: "running", progress: 0, input: {
    projectId: "C", runPlan: { plans: [{ nodeId: "N1", segmentId: "same" }, { nodeId: "N2", segmentId: "other" }] },
} };

test("Clip target uses formal owner and refuses ambiguous or unverified projections", () => {
    const clips = [
        { targetId: "prod", id: "same", nodeId: "N2", canvasTaskId: "wrong" },
        { targetId: "prod", id: "same", nodeId: "N1", canvasTaskId: "task1" },
    ] as StudioClipMedia[];
    assert.deepEqual(studioClipStopIntent("C", "prod", [{ id: "prod", nodeId: "N1", segmentId: "same" }], clips), selected);
    assert.equal(studioClipStopIntent("C", "prod", [], clips), undefined);
    assert.equal(studioClipStopIntent("C", "prod", [], [{ ...clips[0], canvasTaskId: undefined }]), undefined);
});

test("exact child or its proven batch can be stopped; a terminal or other node cannot", async () => {
    assert.deepEqual(await verifyStudioClipStopTarget(selected, async () => [child]), { taskId: child.id, batch: false, scope: "child" });
    const batch = { ...child, params: { parentTaskId: parent.id } };
    const read = async (id: string) => id === child.id ? [batch] : [parent];
    assert.deepEqual(await verifyStudioClipStopTarget(selected, read), { taskId: parent.id, batch: true, plannedClips: 2, scope: "parent" });
    assert.equal(await verifyStudioClipStopTarget(selected, async () => [{ ...child, nodeId: "N2" }]), undefined);
    assert.equal(await verifyStudioClipStopTarget(selected, async () => [{ ...child, status: "succeeded" }]), undefined);
    assert.equal(await verifyStudioClipStopTarget(selected, async () => [{ ...batch, parentTaskId: "different-parent" }]), undefined);
    const wrongScope = { ...parent, input: { projectId: "C", runPlan: { plans: [{ nodeId: "N2", segmentId: "same" }] } } };
    assert.equal(await verifyStudioClipStopTarget(selected, async (id) => id === child.id ? [batch] : [wrongScope]), undefined);
});

test("a queued parent can be stopped before a child exists, but must own the selected Clip", async () => {
    const queued: BackendRuntimeTask = { ...parent, status: "queued" };
    const intent = { ...selected, childTaskId: queued.id };
    assert.deepEqual(await verifyStudioClipStopTarget(intent, async () => [queued]), { taskId: queued.id, batch: true, plannedClips: 2, scope: "parent" });
    assert.equal(await verifyStudioClipStopTarget({ ...intent, nodeId: "wrong" }, async () => [queued]), undefined);
    assert.equal(await verifyStudioClipStopTarget(intent, async () => [{ ...queued, input: { projectId: "C" } }]), undefined);
    const succeededChild: BackendRuntimeTask = { ...child, status: "succeeded", params: { parentTaskId: parent.id } };
    assert.deepEqual(await verifyStudioClipStopTarget(selected, async id => id === child.id ? [succeededChild] : [parent]), { taskId: parent.id, batch: true, plannedClips: 2, scope: "parent" });
});

test("待确认的一采仍可停止其所属批次", async () => {
    const pending = { ...parent, status: "awaiting_confirmation" as const };
    assert.deepEqual(await verifyStudioClipStopTarget({ ...selected, childTaskId: parent.id }, async () => [pending]),
        { taskId: parent.id, batch: true, plannedClips: 2, scope: "parent" });
});

test("本地取消回执立即生效；不能误认其他任务的回执", async () => {
    const noRead = async () => { throw new Error("unexpected read"); };
    assert.equal(await settleStudioClipStop("wanted", { id: "wanted", status: "cancelled" }, noRead), "cancelled");
    await assert.rejects(settleStudioClipStop("wanted", { id: "other", status: "cancelled" }, noRead), /原任务/);
});

test("旧版仍在运行的回执不等于取消，回查只认原任务", async () => {
    const legacy = { id: "wanted", status: "running", stopAfterCurrent: true };
    assert.equal(await settleStudioClipStop("wanted", legacy, async id => ({ id, status: "running" })), "legacy_pending");
    assert.equal(await settleStudioClipStop("wanted", legacy, async id => ({ id, status: "cancelled" })), "cancelled");
    assert.equal(await settleStudioClipStop("wanted", legacy, async id => ({ id, status: "succeeded" })), "already_terminal");
    await assert.rejects(settleStudioClipStop("wanted", legacy, async () => ({ id: "other", status: "cancelled" })), /原任务/);
});
