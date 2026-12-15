import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { BackendDatabase, type CanvasProject } from "../db.js";
import { BackendEventBus } from "../events.js";
import { CanvasBrowserScriptDispatcher } from "./browser-script-dispatcher.js";
import { createStores } from "../stores/index.js";
import { rawProject, sourceOf } from "./drama-asset-library.js";
import { CanvasImageDispatcher } from "./image-dispatcher.js";
import { resolveCanvasImageReferences } from "./image-references.js";

type Kind = "character" | "scene" | "prop";
const metadata = (project: CanvasProject, id: string) =>
    (project.nodes as Array<Record<string, any>>).find(node => node.id === id)!.metadata;
const image = (key: string) => ({ storageKey: key, url: `/media/${key}`, name: key, width: 1, height: 1, mimeType: "image/png" });

function fixture(t: TestContext, kind: Kind, writeThrough = true) {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const stores = createStores(db);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    const stored = stores.media.store(png, { name: "fixture.png", mimeType: "image/png", category: "output" });
    const output = { ...image(stored.storageKey), url: stores.media.url(stored), bytes: stored.bytes };
    const target = { projectId: "a", nodeId: "ref", model: "gpt-image-2", prompt: "fixture", params: { writeBackToTarget: true } };
    db.upsertCanvasFolder({ id: "drama", name: "剧目", isDrama: true, createdAt: "now" });
    const asset = db.upsertAsset({ id: "asset", kind, dramaId: "drama", title: "同名", coverUrl: "", tags: [], folderId: null, note: null,
        source: "Canvas", metadata: {}, createdAt: "now", updatedAt: "now", data: kind === "character"
            ? { images: [image("cover"), { ...image("outfit"), sha256: "old", generationTaskId: "old-task", content: "/media/outfit" }, image("other")], primaryIndex: 0 } : { image: image("cover") } });
    const source = sourceOf(asset)!;
    for (const id of ["a", "b"]) {
        db.createCanvasProject({ id, nodes: [
            { id: "unrelated", type: kind, title: "同名", metadata: { storageKey: "unrelated" } },
            { id: "off", type: "config", metadata: { characterReferences: { ref: { imageKeys: [] } } } },
            { id: "pinned", type: "config", metadata: { characterReferences: { ref: { imageKeys: ["cover", "other"] } } } },
        ], connections: ["off", "pinned"].map(toNodeId => ({ id: toNodeId, fromNodeId: "ref", toNodeId })) });
        db.upsertDramaEpisode({ id: `episode-${id}`, dramaId: "drama", episodeNumber: id === "a" ? 1 : 2,
            title: id, synopsis: "", fullPlot: "", canvasId: id, createdAt: "now", updatedAt: "now" });
        db.applyCanvasProjectOperations(id, undefined, [{ type: "add_node", id: "ref", nodeType: kind, metadata: {
            sharedAssetReference: { ...source, writeThrough }, ...(kind === "character" ? { characterGenerationTargetIndex: 1 } : {}),
        } }], { runtimeWrite: true });
    }

    const canonical = () => metadata(db.getCanvasProject(source.sourceProjectId)!, source.sourceNodeId);
    const sharedRevision = () => db.getCanvasProject(source.sourceProjectId)!.revision!;
    const reference = (id: string) => metadata(db.getCanvasProject(id)!, "ref");
    return { db, stores, output, target, source, canonical, sharedRevision, reference };
}

for (const kind of ["character", "scene", "prop"] as const) {
    test(`共享${kind}：真实执行器在任务完成前写回，源、分集和目录只采用同一份归档`, async t => {
        const { db, stores, output, target, canonical, sharedRevision, reference } = fixture(t, kind);
        const initial = sharedRevision();
        const direct = { supports: () => true, run: (_input: unknown, _hooks: unknown, id: string) => {
            db.createTask(id, "direct-image", {}, {});
            return db.updateTask(id, { status: "succeeded", result: { media: [output] } });
        } };
        const dispatcher = new CanvasImageDispatcher({} as never, stores, direct as never, {} as never);
        const { taskId } = dispatcher.start({ ...target, clientTaskId: "first" });
        for (let i = 0; i < 300 && ["running", "queued"].includes(db.getTask(taskId)!.status); i++)
            await new Promise(resolve => setTimeout(resolve, 5));
        assert.equal(db.getTask(taskId)!.status, "succeeded", db.getTask(taskId)!.error || "任务未收口");
        const key = output.storageKey;
        assert.equal(reference("a").generatedImageHistory.at(-1).taskId, taskId);
        assert.equal(sharedRevision(), initial + 1);
        for (const m of [canonical(), reference("a"), reference("b")]) {
            if (kind === "character") {
                assert.deepEqual(m.characterImages.map((i: any) => i.storageKey), ["cover", key, "other"]);
                assert.equal(m.characterImages[1].history.at(-1).storageKey, "outfit");
                assert.equal(m.characterImages[1].history.at(-1).generationTaskId, "old-task");
                assert.equal(m.characterImages[1].generationTaskId, taskId);
                assert.equal(m.characterImages[1].sha256, db.getMediaFile(key)!.sha256);
                assert.equal(m.characterImages[1].content, undefined);
                assert.equal(m.characterPrimaryIndex, 0);
                assert.equal(m.storageKey, "cover");
            } else {
                assert.equal(m[kind + "Image"].storageKey, key);
                assert.equal(m[kind + "Image"].generationTaskId, taskId);
                assert.equal(m.storageKey, key);
            }
        }
        const data = db.getAsset("asset")!.data as any;
        assert.equal(kind === "character" ? data.images[1].storageKey : data.image.storageKey, key);
        for (const id of ["a", "b"]) {
            const snapshot = db.getCanvasProject(id)!;
            assert.equal(metadata(snapshot, "unrelated").storageKey, "unrelated");
            const raw = metadata(rawProject(db, id)!, "ref");
            assert.equal(raw.storageKey, undefined);
            assert.equal(raw.sharedAssetReference.edits, undefined);
            if (kind === "character") {
                assert.deepEqual(resolveCanvasImageReferences(snapshot, "off"), []);
                assert.deepEqual(resolveCanvasImageReferences(snapshot, "pinned")!.map(ref => ref.storageKey), ["cover", "other"]);
            }
        }
    });
}

function browserImage(t: TestContext, kind: Kind, writeThrough = true) {
    const f = fixture(t, kind, writeThrough);
    const dispatcher = new CanvasBrowserScriptDispatcher(f.stores, new BackendEventBus(), {} as never);
    const { taskId } = dispatcher.start({ ...f.target, mode: "image" });
    const { claimToken, task } = dispatcher.claim(taskId, "fixture-worker");
    const complete = () => dispatcher.complete(taskId, "fixture-worker", { media: [f.output] }, claimToken);
    return { ...f, task, complete };
}

for (const kind of ["character", "scene", "prop"] as const) {
    test(`共享${kind}：等待期间目标被替换，旧结果仅进发起分集历史`, t => {
        const { db, source, sharedRevision, output, reference, task, complete } = browserImage(t, kind);
        const replacement = kind === "character"
            ? { characterImages: [image("cover"), image("edited"), image("other")] } : { [kind + "Image"]: image("edited") };
        db.applyCanvasProjectOperations(source.sourceProjectId, undefined,
            [{ type: "update_node", id: source.sourceNodeId, metadata: replacement }]);
        const revision = sharedRevision();
        assert.equal(complete().status, "succeeded");
        assert.equal(sharedRevision(), revision);
        for (const id of ["a", "b"]) {
            const m = reference(id);
            assert.equal(kind === "character" ? m.characterImages[1].storageKey : m.storageKey, "edited");
        }
        const caller = reference("a");
        assert.equal(caller.generatedImageHistory.at(-1).taskId, task.id);
        assert.equal(caller.generatedImageHistory.at(-1).storageKey, output.storageKey);
        assert.equal(caller.inputOutdated, true);
        assert.equal(caller.runtimeTaskId, undefined);
        assert.equal(reference("b").generatedImageHistory, undefined);
    });
}

test("更换角色主图不影响未变的生成槽；同一结果回执只生效一次", t => {
    const { db, target, source, sharedRevision, reference, output, task, complete } = browserImage(t, "character");
    db.applyCanvasProjectOperations(source.sourceProjectId, undefined,
        [{ type: "update_node", id: source.sourceNodeId, metadata: { characterPrimaryIndex: 2 } }]);
    const revision = sharedRevision();
    const completed = complete();
    assert.equal(completed.id, task.id);
    assert.equal(db.writeBackCanvasImageTask(completed, target, [output]), null);
    assert.equal(sharedRevision(), revision + 1);
    assert.equal(reference("b").storageKey, "other");
    assert.equal(reference("b").characterImages[1].storageKey, output.storageKey);
    assert.equal(reference("a").generatedImageHistory.length, 1);
});

test("普通共享引用的生成只修改本地造型，其他分集、共享源和封面保持不动", t => {
    const { sharedRevision, reference, output, complete } = browserImage(t, "character", false);
    const revision = sharedRevision();
    complete();
    assert.equal(sharedRevision(), revision);
    assert.equal(reference("a").storageKey, "cover");
    assert.equal(reference("a").characterImages[1].storageKey, output.storageKey);
    assert.equal(reference("b").characterImages[1].storageKey, "outfit");
});

test("写回不能使用错误的媒体、其他任务或未归档结果；回滚后正确结果仍可提交", t => {
    const { db, target, output, task, sharedRevision, reference, complete } = browserImage(t, "prop");
    const revision = sharedRevision();
    const delivered = { ...task, status: "succeeded" as const, result: { media: [output] } };
    assert.throws(() => db.writeBackCanvasImageTask(delivered, target, [image("other-task")]), /任务不匹配/);
    const missing = image("missing");
    assert.throws(() => db.writeBackCanvasImageTask({ ...delivered, result: { media: [missing] } }, target, [missing]), /归档媒体/);
    const original = db.getMediaFile(output.storageKey)!;
    db.upsertMediaFile({ ...original, sha256: "wrong-digest" });
    assert.throws(() => db.writeBackCanvasImageTask(delivered, target, [output]), /摘要不匹配/);
    db.upsertMediaFile(original);
    assert.equal(db.writeBackCanvasImageTask({ ...delivered, id: "another-task" }, target, [output]), null);
    assert.equal(reference("a").runtimeTaskId, task.id);
    assert.equal(reference("b").storageKey, "cover");
    assert.equal(sharedRevision(), revision);
    complete();
    assert.equal(reference("b").storageKey, output.storageKey);
});

test("共享场景部分失败只保留历史，不作为可传播的当前图", t => {
    const { db, target, output, task, sharedRevision, reference } = browserImage(t, "scene");
    const revision = sharedRevision();
    db.writeBackCanvasImageTask({ ...task, status: "failed", error: "partial" }, target, [output]);
    assert.equal(reference("a").generatedImageHistory.at(-1).storageKey, output.storageKey);
    assert.equal(reference("a").status, "error");
    assert.equal(reference("b").storageKey, "cover");
    assert.equal(sharedRevision(), revision);
});
