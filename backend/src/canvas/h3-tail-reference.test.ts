import assert from "node:assert/strict";
import test from "node:test";
import { BackendDatabase } from "../db.js";
import { BackendEventBus } from "../events.js";
import { createStores } from "../stores/index.js";
import { CanvasH3Runner } from "./h3-runner.js";
import type { CanvasVideoGenerationInput } from "./video-dispatcher.js";

for (const crossNode of [false, true]) test(crossNode
    ? "跨 H3 节点沿正式边界独立运行仍提交上一段的准确尾帧"
    : "单独运行下一段追加尾帧参考，保留保存模式且不启用潜空间续写", async (t) => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const stores = createStores(db);
    const previous = stores.media.store(Buffer.from("previous-video"), { name: "previous.mp4", mimeType: "video/mp4", category: "output" });
    const tail = stores.media.store(Buffer.from("captured-image"), { name: "tail.png", mimeType: "image/png", category: "input" });
    const source = { id: "previous", mode: "t2v", prompt: "Previous shot", tailFrameContinuation: !crossNode, motionContextEnabled: false, result: stores.media.url(previous), resultStorageKey: previous.storageKey };
    const destination = { id: "next", mode: "t2v", prompt: "The next shot follows its own camera plan." };
    db.createCanvasProject({ id: "tail-project", nodes: crossNode ? [
        { id: "h3", type: "minimax-h3", metadata: { segments: [{ ...destination, productionClipProjection: { targetId: "b" } }] } },
        { id: "previous-node", type: "minimax-h3", metadata: { segments: [{ ...source, productionClipProjection: { targetId: "a" } }] } },
    ] : [{ id: "h3", type: "minimax-h3", metadata: { segments: [source, destination] } }], connections: [] });
    if (crossNode) {
        const project = stores.projects.get("tail-project")!;
        const actualRead = stores.projects.get;
        const actualOps = stores.projects.applyOperations;
        const addProjection = (value: any) => ({ ...value, nodes: value.nodes.map((node: any) => ({
            ...node, metadata: { ...node.metadata, segments: node.metadata.segments.map((clip: any) => ({
                ...clip, productionClipProjection: { ...clip.productionClipProjection, targetId: node.id === "h3" ? "b" : "a" },
            })) },
        })) });
        // Only the isolated fixture supplies source ownership; the real runner
        // must plan, freeze and submit the exact cross-node media dependency.
        stores.projects.get = (id) => id === project.id ? addProjection(actualRead(id)) : actualRead(id);
        stores.projects.applyOperations = (id, rev, ops, ctx) => actualOps(id, rev, ops, ctx);
        stores.projects.getH3DraftRequirements = () => ({ ownerId: "tail-project", version: 0, revision: 1, clips: [],
            boundaries: [{ from: "a", to: "b", tailFrame: true, videoContinuation: false }] });
        stores.projects.getStoryboardTrackResolver = () => segments => Object.fromEntries(segments.map((clip: any) =>
            [clip.id, { shots: [], duration: 5, fps: 24, bindings: [] }])) as never;
    }
    const submitted: CanvasVideoGenerationInput[] = [];
    const dispatcher = {
        generationSettings: (request: CanvasVideoGenerationInput) => ({ ...request.params, workflow: request.model }),
        start(input: CanvasVideoGenerationInput, onCreated?: (task: ReturnType<typeof stores.tasks.create>) => void) {
            submitted.push(input);
            const child = stores.tasks.create(input.clientTaskId!, "canvas-video", input, input.params!);
            onCreated?.(child);
            const output = stores.media.store(Buffer.from("next-video"), { name: "next.mp4", mimeType: "video/mp4", category: "output" });
            stores.tasks.update(child.id, { status: "succeeded", progress: 1, result: { media: [{ url: stores.media.url(output), storageKey: output.storageKey, mimeType: "video/mp4" }] } });
            return { taskId: child.id };
        },
        cancel() {},
    };
    const runner = new CanvasH3Runner(stores, new BackendEventBus(), dispatcher as never);
    Object.assign(runner, { captureTailFrame: async (source: string) => { assert.equal(source, previous.filePath); return tail; } });
    const parent = runner.start({ projectId: "tail-project", nodeId: "h3", segmentId: "next" }, "tail-parent");
    for (let i = 0; i < 100 && !["succeeded", "failed"].includes(db.getTask(parent.id)?.status || ""); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(db.getTask(parent.id)?.status, "succeeded", db.getTask(parent.id)?.error || "task did not finish");
    assert.equal(submitted.length, 1);
    assert.deepEqual(submitted[0].references?.map(ref => ref.storageKey), [tail.storageKey]);
    assert.equal(submitted[0].references?.[0].url, stores.media.url(tail));
    assert.equal(submitted[0].workflowReferenceCount, 1);
    assert.equal(submitted[0].params!.mode, "ref2va");
    assert.equal(submitted[0].params!.motionContextEnabled, undefined);
    assert.deepEqual(submitted[0].videoReferences, []);
    assert.match(String(submitted[0].prompt), /follows its own camera plan/);
    assert.match(String(submitted[0].prompt), /show the transition after the opening/);
    const log = stores.logs.list({ projectId: "tail-project", nodeId: "h3", segmentId: "next", limit: 1 })[0];
    assert.equal((log.params.submission as Record<string, any>).actualReferences[0].role, "motion_reference");
    assert.equal((log.params.submission as Record<string, any>).actualReferences[0].runtime, true);
    assert.deepEqual((log.params.submission as Record<string, any>).editableReferences, []);
    assert.equal((log.params.submission as Record<string, any>).authoredPrompt, "The next shot follows its own camera plan.");
    assert.equal((log.params.submission as Record<string, any>).continuation.requestedMode, "t2v");
    assert.equal((log.params.submission as Record<string, any>).continuation.runtimeMode, "ref2va");
    const generationSettings = log.params.generationSettings as Record<string, unknown>;
    assert.equal(generationSettings.mode, "ref2va");
    assert.equal(generationSettings.motionContextEnabled, undefined);
    assert.equal(generationSettings.workflow, submitted[0].model);
    assert.equal(log.runtimeTaskId, submitted[0].clientTaskId);
    assert.equal((submitted[0].params!.canvasBinding as Record<string, unknown>).generationLogId, log.id);
    const next = (stores.projects.get("tail-project")!.nodes as any[])[0].metadata.segments[crossNode ? 0 : 1];
    assert.equal(next.mode, "t2v");
    assert.equal(next.prompt, "The next shot follows its own camera plan.");
    assert.equal(next.referenceBindings?.length || 0, 0, "运行时尾帧不能回写为参考绑定");
    assert.equal(next.refItems?.length || 0, 0);
});
