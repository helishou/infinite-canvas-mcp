import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { diagnoseH3Clips } from "./h3-diagnose.js";
import { h3PromptContent } from "./h3-params.js";

const hash = (prompt: string) => createHash("sha256").update(h3PromptContent(prompt)).digest("hex");

function fixture(t: test.TestContext, prompts: Record<string, string>) {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const stores = createStores(db);
    stores.projects.create({
        id: "p",
        nodes: [{
            id: "n", type: "minimax-h3",
            metadata: {
                segments: Object.entries(prompts).map(([id, prompt]) => ({ id, prompt, directorEngine: "acheng", directorSourceHash: "s1" })),
            },
        }],
        connections: [],
    });
    return { db, stores };
}

function requirements(clips: Array<{ segmentId: string; promptContentHash?: string; sourceHash?: string }>, version = 7, revision = 3) {
    return {
        ownerId: "ep", revision, version,
        clips: clips.map(clip => ({
            nodeId: "n", segmentId: clip.segmentId, sourceHash: clip.sourceHash ?? "s1", promptContentHash: clip.promptContentHash,
            storyboardRequired: false, shots: [], literalDialogues: [],
        })),
    };
}

test("a draft without stored clip groups derives targets from the Clips that applied an artifact", t => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const stores = createStores(db);
    stores.projects.create({
        id: "p",
        nodes: [{ id: "n", type: "minimax-h3", metadata: { segments: [
            { id: "phys-a", prompt: "旧正文。", directorEngine: "acheng", directorSourceHash: "s0", productionClipProjection: { targetId: "a", artifactId: "h3-a" } },
        ] } }],
        connections: [],
    });
    const draft = {
        director: {
            sourceHash: "s1",
            artifacts: [{ id: "h3-a", kind: "h3", targetId: "a", prompt: "新正文。" }],
            source: { segments: [{ id: "a", shot_ids: [] }], shots: [] },
            shotInputs: {},
        },
        settings: {},
    };
    db.db.prepare("INSERT INTO canvas_productions (project_id, revision, draft_json, published_version, updated_at) VALUES (?, ?, ?, ?, ?)")
        .run("p", 3, JSON.stringify(draft), 0, new Date().toISOString());
    const requirements = stores.projects.getH3DraftRequirements?.("p");
    assert.equal(requirements?.clips.length, 1);
    assert.equal(requirements?.clips[0].nodeId, "n");
    assert.equal(requirements?.clips[0].segmentId, "phys-a");
    assert.equal(requirements?.clips[0].promptContentHash, hash("新正文。"));
    assert.deepEqual(stores.projects.getH3DraftRequirements?.("p", { id: "other", nodes: [] }), requirements,
        "a snapshot from a different canvas cannot replace the requested project");
});

test("diagnosis reuses the full canvas for group inference, even for filtered and paged reads", t => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const stores = createStores(db);
    const ids = ["z", "a", "b"];
    stores.projects.create({
        id: "p",
        nodes: ids.map(id => ({ id, type: "minimax-h3", metadata: { segments: [
            { id: "same", prompt: id, productionClipProjection: { targetId: id } },
        ] } })),
        connections: [],
    });
    const draft = {
        director: {
            source: { segments: ids.map(id => ({ id, shot_ids: [] })), shots: [] },
            artifacts: ids.map(id => ({ kind: "h3", targetId: id, prompt: id })),
        },
    };
    const published = { director: { source: draft.director.source, artifacts: [] } };
    db.db.prepare("INSERT INTO canvas_productions (project_id, revision, draft_json, published_json, published_version, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run("p", 3, JSON.stringify(draft), JSON.stringify(published), 2, new Date().toISOString());
    const reads = t.mock.method(db, "getCanvasProject");
    const page = diagnoseH3Clips(stores, { projectId: "p", nodeIds: ["b", "z"], offset: 1, pageSize: 1 });
    assert.equal(page.ownerId, "p");
    assert.equal(page.publishedVersion, 2);
    assert.equal(page.baseline, "draft");
    assert.equal(page.total, 2);
    assert.equal(page.counts.match, 2);
    assert.deepEqual(page.rows.map(row => row.targetId), ["b"]);
    assert.equal(reads.mock.callCount(), 1);
    db.db.prepare("UPDATE canvas_productions SET published_json=? WHERE project_id=?").run(JSON.stringify(draft), "p");
    const drafts = t.mock.method(stores.projects, "getH3DraftRequirements");
    const current = diagnoseH3Clips(stores, { projectId: "p" });
    assert.equal(current.baseline, "published");
    assert.deepEqual(current.rows.map(row => row.targetId), ids);
    assert.equal(reads.mock.callCount(), 2);
    assert.equal(drafts.mock.callCount(), 0);
});

test("unbound live H3 clips survive inspection without inventing a production target or including archived/non-H3 segments", t => {
    const db = new BackendDatabase(":memory:"); t.after(() => db.close());
    const stores = createStores(db);
    stores.projects.create({ id: "legacy", nodes: [
        { id: "active", type: "minimax-h3", metadata: { segments: [{ id: "physical", prompt: "单独画布" }] } },
        { id: "other", type: "text", metadata: { segments: [{ id: "wrong" }] } },
        { id: "archive", type: "minimax-h3", metadata: { productionArchiveLabel: "old", segments: [{ id: "old" }] } },
    ], connections: [] });
    const page = diagnoseH3Clips(stores, { projectId: "legacy" });
    assert.equal(page.total, 1);
    assert.equal(page.returnedCount, 1);
    assert.equal(page.rows[0].segmentId, "physical");
    assert.equal(page.rows[0].targetId, null);
    assert.match(page.rows[0].reason, /未绑定制作稿/);
});

test("identical text is a match, including after reference renumbering", t => {
    const { stores } = fixture(t, { a: "正文<Picture 1>与<Picture 2>。", b: "正文<Picture 1>与<Picture 2>。" });
    stores.projects.getH3ProductionRequirements = () => requirements([
        { segmentId: "a", promptContentHash: hash("正文<Picture 1>与<Picture 2>。") },
        { segmentId: "b", promptContentHash: hash("正文<Picture 3>与<Picture 9>。") },
    ]) as never;
    const result = diagnoseH3Clips(stores, { projectId: "p" });
    assert.equal(result.total, 2);
    assert.equal(result.counts.match, 2);
    assert.equal(result.counts.missingLive, 0);
    assert.equal(result.rows.every(row => row.code === "CLIP_MATCHES_PUBLISHED"), true);
});

test("edited text is informational difference, not an execution blocker", t => {
    const { stores } = fixture(t, { a: "现场手改的正文。" });
    stores.projects.getH3ProductionRequirements = () => requirements([{ segmentId: "a", promptContentHash: hash("发布稿的正文。") }]) as never;
    const row = diagnoseH3Clips(stores, { projectId: "p" }).rows[0];
    assert.equal(row.promptState, "different");
    assert.equal(row.code, "CLIP_TEXT_DIFFERS_FROM_PUBLISHED");
    assert.equal(row.severity, "info");
    assert.match(row.next, /当前 H3 正文/);
});

test("missing published artifact is unavailable with a reason, never a false mismatch", t => {
    const { stores } = fixture(t, { a: "现场正文。" });
    stores.projects.getH3ProductionRequirements = () => requirements([{ segmentId: "a" }]) as never;
    const row = diagnoseH3Clips(stores, { projectId: "p" }).rows[0];
    assert.equal(row.promptState, "unavailable");
    assert.equal(row.code, "CLIP_TEXT_NOT_COMPARABLE");
    assert.match(row.reason, /发布稿缺/);
});

test("published target missing from the canvas still appears and counts", t => {
    const { stores } = fixture(t, { a: "正文。" });
    stores.projects.getH3ProductionRequirements = () => requirements([
        { segmentId: "a", promptContentHash: hash("正文。") }, { segmentId: "gone", promptContentHash: "x".repeat(64) },
    ]) as never;
    const result = diagnoseH3Clips(stores, { projectId: "p" });
    assert.equal(result.total, 2);
    assert.equal(result.counts.missingLive, 1);
    assert.equal(result.rows.find(row => row.segmentId === "gone")?.code, "CLIP_MISSING_ON_CANVAS");
});

test("no production record reports unavailable instead of crashing", t => {
    const { stores } = fixture(t, { a: "正文。" });
    stores.projects.getH3ProductionRequirements = () => null as never;
    const result = diagnoseH3Clips(stores, { projectId: "p" });
    assert.equal(result.publishedVersion, null);
    assert.equal(result.ownerId, null);
    assert.equal(result.baseline, null);
    assert.equal(result.rows[0].promptState, "unavailable");
    assert.equal(result.rows[0].code, "CLIP_TEXT_NOT_COMPARABLE");
});

test("an unpublished production compares against the current draft instead of reporting nothing", t => {
    const { stores } = fixture(t, { a: "旧编译正文。", b: "当前编译正文。" });
    stores.projects.getH3ProductionRequirements = () => null as never;
    stores.projects.getH3DraftRequirements = () => requirements([
        { segmentId: "a", promptContentHash: hash("当前编译正文。") },
        { segmentId: "b", promptContentHash: hash("当前编译正文。") },
    ]) as never;
    const result = diagnoseH3Clips(stores, { projectId: "p" });
    assert.equal(result.baseline, "draft");
    const drifted = result.rows.find(row => row.segmentId === "a")!;
    assert.equal(drifted.baseline, "draft");
    assert.equal(drifted.promptState, "different");
    assert.equal(drifted.code, "CLIP_TEXT_DIFFERS_FROM_AUTHORED");
    assert.match(drifted.next, /当前 H3 正文/);
    assert.equal(result.rows.find(row => row.segmentId === "b")?.code, "CLIP_MATCHES_AUTHORED");
});

test("a published baseline wins over the draft once it carries compiled text", t => {
    const { stores } = fixture(t, { a: "正文。" });
    stores.projects.getH3ProductionRequirements = () => requirements([{ segmentId: "a", promptContentHash: hash("正文。") }]) as never;
    stores.projects.getH3DraftRequirements = () => requirements([{ segmentId: "a", promptContentHash: hash("另一版。") }]) as never;
    const row = diagnoseH3Clips(stores, { projectId: "p" }).rows[0];
    assert.equal(row.baseline, "published");
    assert.equal(row.code, "CLIP_MATCHES_PUBLISHED");
});

test("nodeIds filters and pagination separates total from the page", t => {
    const { stores } = fixture(t, { a: "A。", b: "B。" });
    stores.projects.getH3ProductionRequirements = () => requirements([{ segmentId: "a", promptContentHash: hash("A。") }]) as never;
    assert.equal(diagnoseH3Clips(stores, { projectId: "p", nodeIds: ["n"] }).total, 2);
    assert.equal(diagnoseH3Clips(stores, { projectId: "p", nodeIds: ["other"] }).total, 0);
    const paged = diagnoseH3Clips(stores, { projectId: "p", pageSize: 1 });
    assert.equal(paged.total, 2);
    assert.equal(paged.rows.length, 1);
    assert.equal(paged.rows[0].segmentId, "a");
    assert.equal(paged.truncated, true);
    assert.equal(paged.nextOffset, 1);
    const second = diagnoseH3Clips(stores, { projectId: "p", pageSize: 1, offset: 1 });
    assert.equal(second.rows[0].segmentId, "b");
    assert.equal(second.truncated, false);
    assert.equal(second.nextOffset, undefined);
});

test("diagnosis is read-only: project revision and task list are unchanged", t => {
    const { stores } = fixture(t, { a: "正文。" });
    stores.projects.getH3ProductionRequirements = () => requirements([{ segmentId: "a", promptContentHash: hash("正文。") }]) as never;
    const beforeProject = JSON.stringify(stores.projects.get("p"));
    const beforeTasks = JSON.stringify(stores.tasks.list());
    diagnoseH3Clips(stores, { projectId: "p" });
    assert.equal(JSON.stringify(stores.projects.get("p")), beforeProject);
    assert.equal(JSON.stringify(stores.tasks.list()), beforeTasks);
});

test("an unknown project fails loudly instead of returning an empty diagnosis", t => {
    const { stores } = fixture(t, { a: "正文。" });
    assert.throws(() => diagnoseH3Clips(stores, { projectId: "missing" }), /画布不存在/);
});

test("selected video receipt separates actual dimensions from submitted dimensions and proves log ownership", t => {
    const { db, stores } = fixture(t, { a: "旧正文。", b: "另一段。" });
    const storageKey = "video:take";
    db.upsertMediaFile({ storageKey, filePath: "fixture-does-not-exist.mp4", mimeType: "video/mp4",
        bytes: 1, width: 864, height: 480, durationMs: 8000, createdAt: new Date().toISOString() });
    const log = stores.logs.create({
        projectId: "p", nodeId: "n", segmentId: "a", status: "success", platform: "selected-video-model",
        model: "fake", taskMode: "reference_to_video", prompt: "已提交原正文。",
        startedAt: new Date().toISOString(), durationMs: 0, outputs: [{ storageKey }], inputCounts: {},
        references: [{ storageKey: "image:tail", usage: "continuity_reference", sourceSegmentId: "previous", sourceResultStorageKey: "video:previous", resolved: "/not-for-reporting" }],
        params: { generationSettings: { width: 1600, height: 896, duration: 8, password: "not-for-reporting" } },
    });
    for (const segmentId of ["a", "b"]) db.applyCanvasProjectOperations("p", undefined, [{
        type: "update_h3_segment", nodeId: "n", segmentId,
        patch: { status: "success", generationLogId: log.id, resultStorageKey: storageKey },
    }], { runtimeWrite: true });
    const [a, b] = diagnoseH3Clips(stores, { projectId: "p" }).rows;
    assert.equal(a.video!.state, "archive_missing");
    assert.deepEqual(a.video!.actual, { storageKey, width: 864, height: 480, durationMs: 8000 });
    assert.equal(a.video!.submitted!.width, 1600);
    assert.equal(a.video!.submitted!.references[0]!.sourceResultStorageKey, "video:previous");
    assert.doesNotMatch(JSON.stringify(a.video), /not-for-reporting/);
    assert.equal(b.video!.submitted, null);
});

test("tail continuity reports omitted, stale and byte-equivalent frames across H3 nodes", t => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const stores = createStores(db);
    const now = new Date().toISOString();
    stores.projects.create({ id: "p", connections: [], nodes: ["a", "b"].map(id => ({
        id: `n-${id}`, type: "minimax-h3",
        metadata: { segments: [{ id, prompt: id, directorEngine: "acheng", productionClipProjection: { targetId: id.toUpperCase() } }] },
    })) });
    stores.projects.getH3DraftRequirements = () => ({
        ...requirements([]), boundaries: [{ from: "A", to: "B", tailFrame: true, videoContinuation: false }],
    }) as never;
    const archive = (storageKey: string, mimeType: string, sha256?: string) => db.upsertMediaFile({
        storageKey, filePath: "fixture", mimeType, sha256, bytes: 1, width: 10, height: 10, durationMs: null, createdAt: now,
    });
    archive("video:a", "video/mp4");
    archive("video:b", "video/mp4");
    archive("image:expected", "image/png", "a".repeat(64));
    archive("image:equivalent", "image/png", "a".repeat(64));
    archive("image:other", "image/png", "b".repeat(64));
    db.applyCanvasProjectOperations("p", undefined, [{ type: "update_h3_segment", nodeId: "n-a", segmentId: "a",
        patch: { status: "success", resultStorageKey: "video:a",
            tailFrameAnchor: { captureMethod: "last-decoded-v1", storageKey: "image:expected", sourceStorageKey: "video:a" } },
    }], { runtimeWrite: true });

    const reference = { usage: "continuity_reference", sourceNodeId: "n-a", sourceSegmentId: "a",
        sourceResultStorageKey: "video:a", storageKey: "image:equivalent" };
    function diagnose(references: Array<Record<string, unknown>>) {
        const log = stores.logs.create({
            projectId: "p", nodeId: "n-b", segmentId: "b", status: "success",
            platform: "video-model", prompt: "b", startedAt: now, durationMs: 0,
            outputs: [{ storageKey: "video:b" }], inputCounts: {}, references, params: {},
        });
        db.applyCanvasProjectOperations("p", undefined, [{ type: "update_h3_segment", nodeId: "n-b", segmentId: "b",
            patch: { status: "success", resultStorageKey: "video:b", generationLogId: log.id },
        }], { runtimeWrite: true });
        return diagnoseH3Clips(stores, { projectId: "p", nodeId: "n-b" }).rows[0]?.tailContinuity;
    }
    assert.equal(diagnose([])?.state, "not_submitted");
    assert.equal(diagnose([{ ...reference, sourceResultStorageKey: "video:old" }])?.state, "different_source");
    assert.equal(diagnose([{ ...reference, sourceNodeId: "unrelated-node" }])?.state, "different_source");
    assert.equal(diagnose([{ ...reference, storageKey: "image:other" }])?.state, "different_frame");
    const evidence = diagnose([reference]);
    assert.equal(evidence?.state, "matching_archive");
    assert.equal(evidence?.constraint, "soft_reference");
    assert.deepEqual(evidence?.expected, { video: "video:a", frame: "image:expected" });
    db.applyCanvasProjectOperations("p", undefined, [{ type: "update_h3_segment", nodeId: "n-a", segmentId: "a",
        patch: { tailFrameAnchor: { storageKey: "image:expected", sourceStorageKey: "video:a" } },
    }], { runtimeWrite: true });
    const legacy = diagnose([reference]);
    assert.equal(legacy?.state, "unverified");
    assert.equal(legacy?.expected.frame, null);
    assert.equal(legacy?.submitted.frame, "image:equivalent");
});
