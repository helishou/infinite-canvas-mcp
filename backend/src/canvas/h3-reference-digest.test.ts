import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { archivedMediaDigest } from "./archived-media-digest.js";
import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { H3RunPlanner } from "./h3-run-planner.js";
import { H3ChildMedia } from "./h3-child-media.js";
import { compileH3Submission } from "./h3-clip-compilation.js";
import { normalizeInput, type H3Segment } from "./h3-run-input.js";

test("计划身份复用归档摘要，不在同步预检里重读文件内容", (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "h3-ref-digest-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "reference.mp4");
    const content = "not the archived bytes";
    fs.writeFileSync(file, content);
    const archived = "a".repeat(64);
    // 即使文件内容与归档摘要不同，也只使用入库时算好的摘要；真实字节在提交前另行异步核验。
    assert.equal(archivedMediaDigest({ filePath: file, sha256: archived }), archived);
    assert.equal(archivedMediaDigest(null), null);
    assert.equal(archivedMediaDigest({ filePath: path.join(dir, "missing.mp4"), sha256: archived }), null);
    // 旧记录缺摘要时才回退重算，保持既有语义。
    const fallback = createHash("sha256").update(content).digest("hex");
    assert.equal(archivedMediaDigest({ filePath: file, sha256: null }), fallback);
    assert.equal(archivedMediaDigest({ filePath: file }), fallback);
});

test("an aliased live scene absent from the catalog snapshot stays protected by the frozen plan", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "h3-scene-"));
    const db = new BackendDatabase(":memory:");
    t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const stores = createStores(db);
    const sha256 = createHash("sha256").update("river").digest("hex");
    for (const id of ["base", "copy"]) {
        const filePath = path.join(dir, id + ".png");
        fs.writeFileSync(filePath, "river");
        db.upsertMediaFile({ filePath, storageKey: "image:" + id, sha256, mimeType: "image/png", bytes: 5,
            width: null, height: null, durationMs: null, createdAt: new Date().toISOString() });
    }
    const ref = { mediaType: "image", label: "River", role: "scene", enabled: true, usage: "reference", tags: [] };
    const segment: H3Segment = { id: "s", taskMode: "ref2va", prompt: "River <Picture 1> <Picture 2>", referenceBindings: [
        { ...ref, id: "a", assetId: "a", storageKey: "image:base" },
        { ...ref, id: "b", assetId: "b", storageKey: "image:old", sourceNodeId: "live" },
    ] };
    stores.projects.create({ id: "p", connections: [], nodes: [
        { id: "n", type: "minimax-h3", metadata: { segments: [segment] } },
        { id: "live", type: "scene", metadata: { sceneImage: { storageKey: "image:copy" } } },
    ] });
    const input = { projectId: "p", nodeId: "n", segmentId: "s" };
    const planner = new H3RunPlanner(stores);
    const preview = planner.preview(input);
    assert.deepEqual(preview.clips[0].referenceMap.map(r => r.storageKey), ["image:base"]);
    const { runPlan } = planner.prepare(normalizeInput({ ...input, expectedPlanHash: preview.planHash }), () => {});
    assert.equal(runPlan.referenceDigests?.["image:copy"], sha256);
    const { sceneDigest } = planner.clips.read({ ...input, runPlan }, runPlan.plans[0]);
    const { compilation, editableReferences } = compileH3Submission(runPlan.project, segment, "ref2va", sceneDigest);
    assert.equal(compilation.references.length, 1);
    assert.deepEqual(editableReferences.map(r => r.storageKey), ["image:base", "image:copy"]);
    // Simulate an old queued run where integrity hashes were not marked as indexed.
    const legacyPlan = { ...runPlan.plans[0], sceneDigestKeys: undefined };
    const legacy = planner.clips.read({ ...input, runPlan }, legacyPlan);
    assert.equal(legacy.sceneDigest("image:copy"), sha256);
    db.db.prepare("UPDATE media_files SET sha256 = NULL WHERE storage_key = ?").run("image:copy");
    assert.equal(legacy.sceneDigest("image:copy"), undefined);
    assert.equal(sceneDigest("image:copy"), sha256, "a new run freezes its preview identity");
    fs.writeFileSync(path.join(dir, "copy.png"), "other");
    await assert.rejects(new H3ChildMedia(stores).verifyFrozenReferences({ ...input, runPlan }, editableReferences), /参考文件在提交前已变化：image:copy/);
});
