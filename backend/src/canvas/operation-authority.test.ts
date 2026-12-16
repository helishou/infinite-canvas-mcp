import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as Y from "yjs";
import { h3Prompt } from "../../tests/h3-prompt.js";
import { BackendDatabase, type RuntimeTask } from "../db.js";

function fixture(t: TestContext) {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    db.createCanvasProject({ id: "p", nodes: [{ id: "h3", type: "minimax-h3:video", metadata: {
        status: "success", runtimeTaskId: "task", content: "video.mp4", segments: [
            { id: "s1", prompt: "一", status: "success", result: "one.mp4", runtimeTaskId: "child1" },
            { id: "s2", prompt: "二", status: "success", result: "two.mp4", runtimeTaskId: "child2" },
        ],
    } }], connections: [] });
    return db;
}

test("客户端不能伪装 task/system 来源篡改运行字段，整批失败无部分写入", (t) => {
    const db = fixture(t);
    const before = db.getCanvasProject("p");
    const changes = [
        { type: "update_node", id: "h3", metadata: { status: "loading" } },
        { type: "update_node", id: "h3", nodeId: "missing", metadata: { status: "loading" } },
        { type: "update_node", id: "h3", metadataDelete: ["segments"] },
        { type: "update_node", id: "h3", metadataDelete: ["content"] },
        { type: "update_h3_segment", nodeId: "h3", segmentId: "s1", patch: { runtimeTaskId: "fake" } },
        { type: "update_h3_segment", nodeId: "h3", segmentId: "s1", patchDelete: ["result"] },
        { type: "update_h3_segment", nodeId: "h3", segmentId: "s1", patch: { generationLogId: "fake" } },
        { type: "update_node", id: "h3", patch: { metadata: { segments: [] } } },
        { type: "update_node", id: "h3", patch: { id: "different" } },
        { type: "update_node", id: "h3", patch: { type: "text" } },
        { type: "update_h3_segment", nodeId: "h3", segmentId: "s1", patchDelete: ["id"] },
    ];
    for (const [index, change] of changes.entries()) {
        assert.throws(() => db.applyCanvasProjectOperations("p", undefined, [{ type: "update_project", patch: { title: "不应部分保存" } }, change], { operationId: `fake-${index}`, source: { kind: index % 2 ? "task" : "system" } }), /后台任务|ID 不可|metadata 必须|删除 Clip 必须/);
        assert.deepEqual(db.getCanvasProject("p"), before);
        assert.equal(db.readCanvasChanges("p", 0).commits.length, 0);
    }
});

test("H3 Clip 参数可以补全原先缺失的模式与分辨率字段", (t) => {
    const db = fixture(t);
    const result = db.applyCanvasProjectOperations("p", undefined, [{
        type: "update_h3_segment",
        nodeId: "h3",
        segmentId: "s1",
        patch: { mode: "t2v", taskMode: "t2v", aspectRatio: "9:16", megapixels: 0.4 },
    }], { operationId: "set-h3-clip-runtime" });
    const segment = (result.project.nodes as Array<{ metadata: { segments: Array<Record<string, unknown>> } }>)[0].metadata.segments[0];
    assert.equal(segment.mode, "t2v");
    assert.equal(segment.taskMode, "t2v");
    assert.equal(segment.aspectRatio, "9:16");
    assert.equal(segment.megapixels, 0.4);
});

test("重排和完整替换按 Clip ID 继承省略的任务字段，不丢结果、不按数组下标串片段", (t) => {
    const db = fixture(t);
    const op = { type: "replace_h3_segments", nodeId: "h3", segments: [{ id: "s2", prompt: "二修改" }, { id: "s1", prompt: "一修改" }] };
    const original = structuredClone(op);
    const result = db.applyCanvasProjectOperations("p", undefined, [op], { operationId: "reorder" });
    const segments = ((result.project.nodes as Array<{ metadata: { segments: Record<string, unknown>[] } }>)[0]).metadata.segments;
    assert.equal(segments[0].result, "two.mp4");
    assert.equal(segments[1].runtimeTaskId, "child1");
    assert.deepEqual(op, original);
    db.applyCanvasProjectOperations("p", undefined, [{ type: "update_h3_segment", nodeId: "h3", segmentId: "s1", patch: { prompt: "后来修改" } }]);
    assert.deepEqual(db.applyCanvasProjectOperations("p", undefined, [op], { operationId: "reorder" }).project, result.project);
    assert.throws(() => db.applyCanvasProjectOperations("p", undefined, [{ type: "replace_h3_segments", nodeId: "h3", segments: [{ id: "s1", status: "idle" }] }]), /后台任务/);
    const replaced = db.applyCanvasProjectOperations("p", undefined, [{ type: "update_node", id: "h3", metadata: { segments: [{ id: "s2", prompt: "2" }, { id: "s1", prompt: "1" }] } }]);
    assert.equal((replaced.project.nodes as typeof result.project.nodes & Array<{ metadata: { segments: Record<string, unknown>[] } }>)[0].metadata.segments[0].result, "two.mp4");
});

test("旧页面移除 H3 参考时携带旧字段副本，事务保留删除意图与幂等回执", (t) => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const bindings = ["first", "second"].map((name) => ({ id: `binding-${name}`, assetId: `asset-${name}`, storageKey: `image:${name}`, mediaType: "image" }));
    const legacy = bindings.map((binding) => ({ bindingId: binding.id, storageKey: binding.storageKey, type: "image" }));
    db.createCanvasProject({ id: "legacy-retry", nodes: [{ id: "h3", type: "minimax-h3:video", metadata: { segments: [{ id: "ep01-v02", referenceBindings: bindings }] } }], connections: [] });
    const op = { type: "update_h3_segment", nodeId: "h3", segmentId: "ep01-v02", patch: { referenceBindings: [bindings[0]], refItems: legacy } };
    const before = db.getCanvasProject("legacy-retry")!;
    const beforeRevision = Number(before.revision || 0);
    const receipt = db.applyCanvasProjectOperations("legacy-retry", beforeRevision, [op], { operationId: "remove-stale-ref" });
    const segment = ((receipt.project.nodes as Array<{ metadata: { segments: Record<string, unknown>[] } }>)[0]).metadata.segments[0];
    assert.deepEqual(segment.referenceBindings, [bindings[0]]);
    assert.equal("refItems" in segment, false);
    assert.equal(receipt.revision, beforeRevision + 1);
    const replay = db.applyCanvasProjectOperations("legacy-retry", beforeRevision, [op], { operationId: "remove-stale-ref" });
    assert.equal(replay.duplicated, true);
    assert.equal(db.getCanvasProject("legacy-retry")!.revision, receipt.revision);

    const invalid = { ...op, patch: { referenceBindings: [], refItems: [...legacy, { bindingId: "unknown", storageKey: "image:unknown", type: "image" }] } };
    assert.throws(() => db.applyCanvasProjectOperations("legacy-retry", receipt.revision, [invalid], { operationId: "reject-extra-ref" }), /绑定与旧参考不一致/);
    assert.deepEqual(db.getCanvasProject("legacy-retry"), receipt.project);
});

test("旧检查点含参考副本时仍能重取已提交 H3 操作的原回执", (t) => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const oldBindings = ["first", "second"].map((name) => ({ id: `binding-${name}`, assetId: `asset-${name}`, storageKey: `image:${name}`, mediaType: "image" }));
    db.createCanvasProject({ id: "history-replay", nodes: [{ id: "h3", type: "minimax-h3:video", metadata: { segments: [{ id: "ep01-v02", referenceBindings: oldBindings }] } }], connections: [] });
    const operation = { type: "update_h3_segment", nodeId: "h3", segmentId: "ep01-v02", patch: {
        referenceBindings: [...oldBindings, { id: "binding-third", assetId: "asset-third", storageKey: "image:third", mediaType: "image" }],
    } };
    const first = db.applyCanvasProjectOperations("history-replay", undefined, [operation], { operationId: "already-committed" });
    const rawDb = (db as unknown as { db: { prepare: (sql: string) => { get: (...values: unknown[]) => { data_json: string }; run: (...values: unknown[]) => void } } }).db;
    const checkpoint = JSON.parse(rawDb.prepare("SELECT data_json FROM canvas_collaboration_checkpoints WHERE project_id = ?").get("history-replay").data_json) as Record<string, any>;
    checkpoint.nodes[0].metadata.segments[0].refItems = oldBindings.map((binding) => ({ bindingId: binding.id, storageKey: binding.storageKey, type: "image" }));
    rawDb.prepare("UPDATE canvas_collaboration_checkpoints SET data_json = ? WHERE project_id = ?").run(JSON.stringify(checkpoint), "history-replay");

    const duplicate = db.applyCanvasProjectOperations("history-replay", undefined, [operation], { operationId: "already-committed" });
    assert.equal(duplicate.duplicated, true);
    assert.deepEqual(duplicate.project, first.project);
    assert.deepEqual(db.getCanvasProject("history-replay"), first.project);
});

test("进程内任务权限可更新状态，普通提示词/布局仍可编辑", (t) => {
    const db = fixture(t);
    db.applyCanvasProjectOperations("p", undefined, [
        { type: "update_node", id: "h3", metadata: { status: "loading", runtimeTaskId: "new-parent" } },
        { type: "update_h3_segment", nodeId: "h3", segmentId: "s1", patch: { status: "loading", runtimeTaskId: "new-child" }, patchDelete: ["result"] },
    ], { runtimeWrite: true, source: { kind: "task" } });
    const updated = db.applyCanvasProjectOperations("p", undefined, [
        { type: "update_node", id: "h3", patch: { position: { x: 20, y: 40 } }, metadata: { prompt: "可编辑" } },
        { type: "update_h3_segment", nodeId: "h3", segmentId: "s1", patch: { prompt: "新台词" } },
    ]);
    const node = (updated.project.nodes as Array<{ position: unknown; metadata: Record<string, unknown> }>)[0];
    assert.deepEqual(node.position, { x: 20, y: 40 });
    assert.equal(node.metadata.runtimeTaskId, "new-parent");
    assert.equal((node.metadata.segments as Record<string, unknown>[])[0].prompt, "新台词");
});

test("普通节点绑定后台任务时丢弃客户端瞬态字段但保留布局和提示词", (t) => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    db.createCanvasProject({ id: "media", nodes: [{ id: "image", type: "image", position: { x: 0, y: 0 }, metadata: { prompt: "旧提示", status: "loading", runtimeTaskId: "task-1", runProgress: 0.4 } }], connections: [] });
    const result = db.applyCanvasProjectOperations("media", undefined, [{
        type: "update_node", id: "image", patch: { position: { x: 20, y: 30 } },
        metadata: { prompt: "新提示", status: "success", runtimeTaskId: "fake", runProgress: 1, errorDetails: "旧错误" },
        metadataDelete: ["runtimeTaskId"],
    }]);
    const node = (result.project.nodes as Array<Record<string, any>>)[0];
    assert.deepEqual(node.position, { x: 20, y: 30 });
    assert.equal(node.metadata.prompt, "新提示");
    assert.equal(node.metadata.status, "loading");
    assert.equal(node.metadata.runtimeTaskId, "task-1");
    assert.equal(node.metadata.runProgress, 0.4);
    assert.equal(node.metadata.errorDetails, undefined);
});

test("H3 个人视图字段在新建、导入节点和旧客户端更新边界全部剥离", (t) => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    db.createCanvasProject({ id: "local-view", nodes: [{ id: "seed", type: "minimax-h3:video", metadata: { selectedSegmentId: "S02", playhead: 4, minimaxPreviewH: 900, prompt: "共享" } }], connections: [] });
    let nodes = db.getCanvasProject("local-view")!.nodes as Array<Record<string, any>>;
    assert.equal(nodes[0].metadata.prompt, "共享");
    assert.equal(Object.hasOwn(nodes[0].metadata, "selectedSegmentId"), false);
    assert.equal(Object.hasOwn(nodes[0].metadata, "playhead"), false);
    assert.equal(Object.hasOwn(nodes[0].metadata, "minimaxPreviewH"), false);

    db.applyCanvasProjectOperations("local-view", undefined, [{ type: "add_node", id: "added", nodeType: "minimax-h3:video", metadata: { timelineScrollLeft: 320, nanFengExpandedSections: { model: true }, segments: [{ id: "S01" }] } }]);
    db.applyCanvasProjectOperations("local-view", undefined, [{ type: "update_node", id: "added", metadata: { selectedSegmentId: "S01", minimaxPromptW: 700, notes: "保留" }, metadataDelete: ["playhead"] }]);
    nodes = db.getCanvasProject("local-view")!.nodes as Array<Record<string, any>>;
    assert.deepEqual(nodes[1].metadata.segments, [{ id: "S01", start: 0 }]);
    assert.equal(nodes[1].metadata.notes, "保留");
    for (const field of ["timelineScrollLeft", "nanFengExpandedSections", "selectedSegmentId", "minimaxPromptW", "playhead"]) {
        assert.equal(Object.hasOwn(nodes[1].metadata, field), false);
    }

    const rawDb = (db as unknown as { db: { prepare: (sql: string) => { run: (...values: unknown[]) => void } } }).db;
    const legacy = structuredClone(db.getCanvasProject("local-view")!) as Record<string, any>;
    legacy.nodes[0].metadata = { ...legacy.nodes[0].metadata, selectedSegmentId: "S09", minimaxTimelineH: 999 };
    rawDb.prepare("UPDATE canvas_projects SET data_json = ? WHERE id = ?").run(JSON.stringify(legacy), "local-view");
    rawDb.prepare("UPDATE canvas_collaboration_checkpoints SET revision = ?, data_json = ? WHERE project_id = ?").run(Number(legacy.revision || 0), JSON.stringify(legacy), "local-view");
    assert.equal(Object.hasOwn((db.getCanvasProject("local-view")!.nodes as Array<Record<string, any>>)[0].metadata, "selectedSegmentId"), false);
    assert.equal(Object.hasOwn((db.listCanvasProjects()[0].nodes as Array<Record<string, any>>)[0].metadata, "minimaxTimelineH"), false);
    const receipt = db.applyCanvasProjectOperations("local-view", undefined, [{ type: "update_project", patch: { title: "迁移旧项目" } }], { operationId: "legacy-local-view" });
    assert.equal(Object.hasOwn((receipt.project.nodes as Array<Record<string, any>>)[0].metadata, "selectedSegmentId"), false);
    assert.deepEqual(db.applyCanvasProjectOperations("local-view", undefined, [{ type: "update_project", patch: { title: "迁移旧项目" } }], { operationId: "legacy-local-view" }).project, receipt.project);
});

test("拒绝输出修改时，同批合法文本增量与条件替换也完整回滚", (t) => {
    const db = fixture(t);
    assert.throws(() => db.getCanvasText("p", { nodeId: "h3", field: "content" }), /不是可协作文本/);
    const target = { nodeId: "h3", segmentId: "s1", field: "prompt" };
    const state = db.getCanvasText("p", target);
    const before = db.getCanvasProject("p");
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Buffer.from(state.state, "base64"));
    const vector = Y.encodeStateVector(doc);
    doc.getText("text").insert(0, "篡改");
    const update = Buffer.from(Y.encodeStateAsUpdate(doc, vector)).toString("base64");
    const invalid = { type: "update_node", id: "h3", metadata: { content: "篡改" } };
    assert.throws(() => db.applyCanvasProjectOperations("p", undefined, [{ type: "text_update", target, documentId: state.documentId, update }, invalid]), /后台任务/);
    assert.throws(() => db.applyCanvasProjectOperations("p", undefined, [{ type: "text_replace", target, documentId: state.documentId, expectedText: state.text, text: "篡改" }, invalid]), /后台任务/);
    assert.deepEqual(db.getCanvasText("p", target), state);
    assert.deepEqual(db.getCanvasProject("p"), before);
    assert.equal(db.readCanvasChanges("p", 0).commits.length, 0);
    doc.destroy();
});

test("正式 Clip 可手动编辑正文，协作增量、条件替换与幂等回放保留编译基线和历史输出", (t) => {
    const db = fixture(t);
    const projection = { targetId: "formal-1", sourceHash: "compiled-source", inputHash: "compiled-input", fieldHashes: { prompt: "compiled-prompt" } };
    db.applyCanvasProjectOperations("p", undefined, [{ type: "update_h3_segment", nodeId: "h3", segmentId: "s1", patch: { prompt: h3Prompt("一"), productionClipProjection: projection, directorSourceHash: "compiled-source" } }], { runtimeWrite: true });
    const target = { nodeId: "h3", segmentId: "s1", field: "prompt" };
    const state = db.getCanvasText("p", target);
    const doc = new Y.Doc();
    t.after(() => doc.destroy());
    Y.applyUpdate(doc, Buffer.from(state.state, "base64"));
    const vector = Y.encodeStateVector(doc);
    const edited = h3Prompt("手动编辑：一"), replacement = h3Prompt("手动替换正文");
    assert.equal(state.text, h3Prompt("一"));
    doc.getText("text").insert(state.text.indexOf("一"), "手动编辑：");
    const operations = [{ type: "text_update", target, documentId: state.documentId, update: Buffer.from(Y.encodeStateAsUpdate(doc, vector)).toString("base64") }];
    const revision = Number(db.getCanvasProject("p")!.revision);
    const receipt = db.applyCanvasProjectOperations("p", revision, operations, { operationId: "formal-text-edit" });
    assert.equal(db.getCanvasText("p", target).text, edited);
    assert.equal(db.applyCanvasProjectOperations("p", revision, operations, { operationId: "formal-text-edit" }).duplicated, true);
    assert.equal(db.getCanvasProject("p")!.revision, receipt.revision);
    const afterEdit = db.getCanvasText("p", target);
    const replace = (text: string) => db.applyCanvasProjectOperations("p", receipt.revision, [
        { type: "text_replace", target, documentId: state.documentId, expectedText: edited, text },
    ]);
    assert.throws(() => replace("手动替换正文"), { code: "PROMPT_INCOMPLETE_H3_SIX_SECTION" });
    assert.deepEqual(db.getCanvasText("p", target), afterEdit);
    assert.equal(db.getCanvasProject("p")!.revision, receipt.revision);
    replace(replacement);
    assert.equal(db.getCanvasText("p", target).text, replacement);
    const clip = (db.getCanvasProject("p")!.nodes as any[])[0].metadata.segments[0];
    assert.equal(clip.prompt, replacement);
    assert.deepEqual(clip.productionClipProjection, projection);
    assert.equal(clip.directorSourceHash, "compiled-source");
    assert.equal(clip.result, "one.mp4");
    assert.equal(clip.runtimeTaskId, "child1");
    const before = db.getCanvasProject("p");
    for (const patch of [{ productionClipProjection: {} }, { directorSourceHash: "forged" }, { result: "forged.mp4" }]) {
        assert.throws(() => db.applyCanvasProjectOperations("p", undefined, [{ type: "update_h3_segment", nodeId: "h3", segmentId: "s1", patch }]), /Backend|编译身份|后台任务/);
        assert.deepEqual(db.getCanvasProject("p"), before);
    }
});

test("formal Clip Shot storyboard is source-owned while ordinary H3 reference fields remain editable", (t) => {
    const db = fixture(t);
    const projection = { targetId: "formal-1", inputHash: "compiled-input" };
    const storyboardShots = [{ id: "shot-1", duration: 5 }];
    db.applyCanvasProjectOperations("p", undefined, [{ type: "update_h3_segment", nodeId: "h3", segmentId: "s1", patch: { productionClipProjection: projection, directorSourceHash: "compiled-source", storyboardModeEnabled: true, storyboardShots } }], { runtimeWrite: true });
    const before = db.getCanvasProject("p");
    assert.throws(() => db.applyCanvasProjectOperations("p", undefined, [{ type: "update_h3_segment", nodeId: "h3", segmentId: "s1", patch: {
        referenceBindings: [{ id: "board", role: "storyboard", mediaType: "image", storageKey: "image:frame" }],
        storyboardShots: [{ id: "shot-2", duration: 5 }],
    } }]), /制作.*Shot|制作分镜/);
    // 方案二：归属段可从 replace 中删除（画布与制作台对等维护），不再抛门禁错。
    db.applyCanvasProjectOperations("p", undefined, [{ type: "replace_h3_segments", nodeId: "h3", segments: [] }]);
    assert.deepEqual((db.getCanvasProject("p")!.nodes as any[])[0].metadata.segments, []);
    // 重置回 setup 后的两段基线，供后续断言使用（保留 result 等字段）。
    const originalSegments = (before!.nodes as any[])[0].metadata.segments;
    db.applyCanvasProjectOperations("p", undefined, [{ type: "replace_h3_segments", nodeId: "h3", segments: originalSegments }], { runtimeWrite: true });

    db.applyCanvasProjectOperations("p", undefined, [{ type: "update_h3_segment", nodeId: "h3", segmentId: "s1", patch: {
        referenceBindings: [{ id: "manual-ref", assetId: "manual-asset", label: "Manual image", role: "other", tags: [], enabled: true, usage: "reference", mediaType: "image", storageKey: "image:manual" }],
        tailFrameContinuation: true, motionContextEnabled: false,
    } }]);
    let clip = (db.getCanvasProject("p")!.nodes as any[])[0].metadata.segments[0];
    assert.equal(clip.referenceBindings[0].storageKey, "image:manual");
    assert.deepEqual(clip.storyboardShots, storyboardShots);
    assert.equal(clip.tailFrameContinuation, true);
    assert.equal(clip.motionContextEnabled, false);
    db.applyCanvasProjectOperations("p", undefined, [{ type: "replace_h3_segments", nodeId: "h3", segments: [{ id: "s1", prompt: "replacement" }, { id: "s2", prompt: "二" }] }]);
    clip = (db.getCanvasProject("p")!.nodes as any[])[0].metadata.segments[0];
    assert.equal(clip.prompt, "replacement");
    assert.deepEqual(clip.productionClipProjection, projection);
    assert.equal(clip.directorSourceHash, "compiled-source");
    assert.equal(clip.storyboardShots[0].id, "shot-1");
    assert.equal(clip.result, "one.mp4");
});

test("真实任务回写仍可落库并记录增量，旧任务不能覆盖已被接管的 Clip", (t) => {
    const db = fixture(t);
    const task = { id: "child1", status: "succeeded", progress: 100 } as RuntimeTask;
    const binding = { projectId: "p", nodeId: "h3", segmentId: "s1", generationLogId: "pruned-log" };
    const output = { url: "new.mp4", storageKey: "new.mp4", type: "video" };
    const saved = db.writeBackH3Task(task, binding, output);
    assert.ok(saved);
    const node = (saved.project.nodes as Array<{ metadata: Record<string, unknown> }>)[0];
    const segments = node.metadata.segments as Record<string, unknown>[];
    assert.equal(node.metadata.content, "new.mp4");
    assert.equal(segments[0].result, "new.mp4");
    assert.equal(segments[0].runtimeTaskId, "");
    assert.equal(segments[1].result, "two.mp4");
    assert.equal(db.readCanvasChanges("p", 0).commits.length, 1);
    db.applyCanvasProjectOperations("p", undefined, [{ type: "update_h3_segment", nodeId: "h3", segmentId: "s1", patch: { runtimeTaskId: "new-task", status: "loading" } }], { runtimeWrite: true });
    const before = db.getCanvasProject("p");
    assert.equal(db.writeBackH3Task(task, binding, { ...output, url: "stale.mp4" }), null);
    assert.deepEqual(db.getCanvasProject("p"), before);
});

test("production scene H3 segments can be edited from canvas under peer maintenance, but node removal still honors task history", t => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    db.createCanvasProject({ id: "owned", nodes: [{ id: "scene-h3", type: "minimax-h3:video", metadata: {
        productionSceneId: "scene-1", productionOwnerKind: "episode", productionOwnerId: "ep",
        segments: [{ id: "clip-1", productionClipProjection: { targetId: "clip-source-1" }, storyboardShots: [{ id: "shot-1", duration: 5 }] }],
    } }], connections: [] });
    // 方案二：段的新增/删除/内容编辑从画布放行（画布与制作台对等维护）。
    db.applyCanvasProjectOperations("owned", undefined, [{ type: "delete_h3_segment", nodeId: "scene-h3", segmentId: "clip-1" }], { operationId: "peer-delete-seg" });
    assert.equal((db.getCanvasProject("owned")!.nodes as any[])[0].metadata.segments.length, 0);
    db.applyCanvasProjectOperations("owned", undefined, [{ type: "add_h3_segment", nodeId: "scene-h3", segment: { id: "clip-2", prompt: "新段" } }], { operationId: "peer-add-seg" });
    assert.equal((db.getCanvasProject("owned")!.nodes as any[])[0].metadata.segments[0].id, "clip-2");
    // 制作场次绑定字段仍受守护，不能从画布改。
    assert.throws(() => db.applyCanvasProjectOperations("owned", undefined, [{ type: "update_node", id: "scene-h3", metadata: { productionSceneId: "hacked" } }], { operationId: "peer-scene-hack" }), /制作场次绑定/);
});

test("an empty unreferenced production scene H3 node can be removed, but a node with task history stays protected", t => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    db.createCanvasProject({ id: "empty-scene", nodes: [{ id: "empty-h3", type: "minimax-h3:video", metadata: {
        productionSceneId: "SC01", productionOwnerKind: "episode", productionOwnerId: "ep", status: "idle", segments: [],
    } }], connections: [] });
    const removed = db.applyCanvasProjectOperations("empty-scene", undefined, [{ type: "delete_node", id: "empty-h3" }], { operationId: "remove-empty-scene-h3" });
    assert.equal(removed.project.nodes.length, 0);

    db.createCanvasProject({ id: "task-scene", nodes: [{ id: "task-h3", type: "minimax-h3:video", metadata: {
        productionSceneId: "SC01", productionOwnerKind: "episode", productionOwnerId: "ep", status: "idle", segments: [],
    } }], connections: [] });
    db.createTask("empty-scene-old-task", "comfyui:minimax-h3", { projectId: "task-scene", nodeId: "task-h3" }, {});
    const before = db.getCanvasProject("task-scene");
    assert.throws(() => db.applyCanvasProjectOperations("task-scene", undefined, [{ type: "delete_node", id: "task-h3" }]), /任务或生成历史/);
    assert.deepEqual(db.getCanvasProject("task-scene"), before);
});

test("orphan segments (no productionClipProjection target) can be deleted from a production-bound H3 node, owned segments stay protected", (t) => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    db.createCanvasProject({ id: "mixed", nodes: [{ id: "h3", type: "minimax-h3:video", metadata: {
        productionSceneId: "scene-1", productionOwnerKind: "episode", productionOwnerId: "ep",
        segments: [
            { id: "owned-1", productionClipProjection: { targetId: "source-1" }, prompt: "真段" },
            { id: "owned-2", productionClipProjection: { targetId: "source-2" }, prompt: "真段二" },
            { id: "beat-1", prompt: "节拍 1", status: "idle" },
            { id: "beat-2", prompt: "节拍 2", status: "idle" },
        ],
    } }], connections: [] });
    // 方案二：归属段也可从画布直接删（对等维护），不再被门禁拒绝。
    db.applyCanvasProjectOperations("mixed", undefined, [{ type: "delete_h3_segment", nodeId: "h3", segmentId: "owned-1" }], { operationId: "peer-del-owned" });
    // 带投影但 targetId 悬空的段仍可显式确认后删除
    db.applyCanvasProjectOperations("mixed", undefined, [{ type: "update_h3_segment", nodeId: "h3", segmentId: "owned-2", patch: { productionClipProjection: { targetId: "stale-source" } } }], { runtimeWrite: true });
    db.applyCanvasProjectOperations("mixed", undefined, [{ type: "delete_h3_segment", nodeId: "h3", segmentId: "owned-2", confirmed: true }]);
    // 删纯孤儿段：放行
    const r = db.applyCanvasProjectOperations("mixed", undefined, [
        { type: "delete_h3_segment", nodeId: "h3", segmentId: "beat-1" },
        { type: "delete_h3_segment", nodeId: "h3", segmentId: "beat-2" },
    ]);
    const segs = (db.getCanvasProject("mixed").nodes[0].metadata as any).segments;
    assert.deepEqual(segs.map((s: any) => s.id), []);
});

test("formal Clip duration is derived from source shots: canvas ops reject it, runtime projection still writes", (t) => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    db.createCanvasProject({ id: "dur", nodes: [{ id: "h3", type: "minimax-h3:video", metadata: {
        segments: [
            { id: "formal", productionClipProjection: { targetId: "source-1" }, duration: 6 },
            { id: "manual", duration: 6 },
        ],
    } }], connections: [] });
    // 客户端改正式 Clip 时长被拒，普通 Clip 不受限。
    assert.throws(() => db.applyCanvasProjectOperations("dur", undefined, [
        { type: "update_h3_segment", nodeId: "h3", segmentId: "formal", patch: { duration: 10 } },
    ]), /FORMAL_CLIP_DURATION_OWNED|派生/);
    db.applyCanvasProjectOperations("dur", undefined, [
        { type: "update_h3_segment", nodeId: "h3", segmentId: "manual", patch: { duration: 10 } },
    ]);
    // 编译/派生投影（runtimeWrite）仍可写时长。
    db.applyCanvasProjectOperations("dur", undefined, [
        { type: "update_h3_segment", nodeId: "h3", segmentId: "formal", patch: { duration: 8 } },
    ], { runtimeWrite: true });
    const segs = (db.getCanvasProject("dur").nodes[0].metadata as any).segments;
    assert.equal(segs.find((s: any) => s.id === "formal").duration, 8);
    assert.equal(segs.find((s: any) => s.id === "manual").duration, 10);
});

test("failed, mismatched and outdated retries retain each receipt without selecting it or replacing the node preview", t => {
    for (const legacy of [false, true]) {
        const db = fixture(t);
        const binding = { projectId: "p", nodeId: "h3", segmentId: "s1" };
        const view = () => (db.getCanvasProject("p")!.nodes as Array<{ metadata: {
            content: string; segments: Array<{ generationLogId: string; results: Array<{ generationLogId: string }> }>;
        } }>)[0].metadata;
        const history: string[] = [];
        for (const id of ["original", "failure", "mismatch", "outdated", "retry"]) {
            const patch = { runtimeTaskId: id, status: "loading", ...(legacy && id === "failure" ? { generationLogId: "" } : {}) };
            db.applyCanvasProjectOperations("p", undefined, [{ type: "update_h3_segment", nodeId: "h3", segmentId: "s1", patch }], { runtimeWrite: true });
            const task = { id, status: id === "failure" ? "failed" : "succeeded", progress: 100,
                input: { params: id === "outdated" ? { canvasControlHash: "old" } : {} },
                result: { specification: { status: id === "mismatch" ? "mismatch" : "ok" } },
            } as RuntimeTask;
            const output = { storageKey: "video:shared", url: "/preview/" + id };
            assert.ok(db.writeBackH3Task(task, { ...binding, generationLogId: id }, output));
            history.push(id);
            const active = id === "retry" ? id : "original";
            const { content, segments: [clip] } = view();
            assert.equal(clip.generationLogId, active);
            assert.equal(content, "/preview/" + active);
            assert.deepEqual(clip.results.map(item => item.generationLogId), history);
        }
    }
});
