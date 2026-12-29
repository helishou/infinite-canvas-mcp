import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { H3RunPlanner } from "./h3-run-planner.js";
import { confirmSelectedH3Output, SelectedOutputConfirmError } from "./h3-output-confirm.js";

function fixture(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), "h3-output-confirm-"));
    const db = new BackendDatabase(join(dir, "runtime.sqlite"));
    t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
    const mediaPath = join(dir, "take-1.mp4");
    writeFileSync(mediaPath, "video-bytes");
    db.upsertMediaFile({
        storageKey: "video:take-1", filePath: mediaPath, mimeType: "video/mp4", bytes: 11,
        width: 16, height: 9, durationMs: 5000, createdAt: new Date().toISOString(),
    });
    db.createCanvasProject({
        id: "p", nodes: [{
            id: "h3", type: "minimax-h3:video", title: "H3", position: { x: 0, y: 0 }, width: 640, height: 360,
            metadata: { segments: [{
                id: "seg-1", prompt: "A person walks in.", duration: 5, status: "success", taskMode: "t2v",
                result: "/media/video:take-1", resultStorageKey: "video:take-1",
                results: [{ storageKey: "video:take-1", url: "/media/video:take-1", taskId: "task-1" }],
                firstPassReady: false,
            }] },
        }], connections: [],
    });
    const stores = createStores(db);
    const planner = new H3RunPlanner(stores);
    const project = db.getCanvasProject("p")!;
    const proof = planner.confirmableOutput(project, "h3", "seg-1");
    assert.ok(proof, "selected video must have a current-input fingerprint");
    // Freeze the generation-time fingerprint: the video was produced with the starting prompt.
    db.applyCanvasProjectOperations("p", undefined, [{
        type: "update_h3_segment", nodeId: "h3", segmentId: "seg-1", patch: { cacheFingerprint: proof.fingerprint },
    }], { runtimeWrite: true });
    return { db, stores, planner };
}

test("playing an unverified selected video to the end confirms it as current and invalidates on later input edits", (t) => {
    const { db, stores, planner } = fixture(t);
    const patchPrompt = (prompt: string) => db.applyCanvasProjectOperations("p", undefined, [{
        type: "update_h3_segment", nodeId: "h3", segmentId: "seg-1", patch: { prompt },
    }], { runtimeWrite: true });
    patchPrompt("A person runs through the rain.");
    const stateOf = () => planner.selectedOutputStates(db.getCanvasProject("p")!).find(row => row.segmentId === "seg-1")!;
    assert.equal(stateOf().state, "unverified");
    assert.equal(stateOf().reviewReason, "input_comparison_unavailable");

    // Old take key is rejected before writing.
    const revision = Number(db.getCanvasProject("p")!.revision);
    assert.throws(() => confirmSelectedH3Output(db, stores, "p", {
        nodeId: "h3", segmentId: "seg-1", storageKey: "video:other", expectedRevision: revision,
    }), (error: unknown) => error instanceof SelectedOutputConfirmError && error.code === "OUTPUT_CHANGED");

    const receipt = confirmSelectedH3Output(db, stores, "p", {
        nodeId: "h3", segmentId: "seg-1", storageKey: "video:take-1", expectedRevision: revision,
    });
    assert.equal(receipt.confirmed, true);
    assert.equal(stateOf().state, "current");

    // Confirming again is idempotent and does not rewrite the canvas.
    const again = confirmSelectedH3Output(db, stores, "p", { nodeId: "h3", segmentId: "seg-1", storageKey: "video:take-1" });
    assert.equal(again.confirmed, false);
    assert.equal(again.alreadyCounted, true);

    // Any later input change invalidates the old confirmation instead of carrying it forward.
    patchPrompt("A person sits by the window.");
    assert.equal(stateOf().state, "unverified");
    assert.equal(stateOf().reviewReason, "input_comparison_unavailable");
});

test("confirmation refuses stale revisions", (t) => {
    const { db, stores, planner } = fixture(t);
    db.applyCanvasProjectOperations("p", undefined, [{
        type: "update_h3_segment", nodeId: "h3", segmentId: "seg-1", patch: { prompt: "Changed after capture." },
    }], { runtimeWrite: true });
    const stale = Number(db.getCanvasProject("p")!.revision) - 1;
    assert.throws(() => confirmSelectedH3Output(db, stores, "p", {
        nodeId: "h3", segmentId: "seg-1", storageKey: "video:take-1", expectedRevision: stale,
    }), (error: unknown) => error instanceof SelectedOutputConfirmError && error.code === "REVISION_CONFLICT");
    assert.equal(planner.selectedOutputStates(db.getCanvasProject("p")!).find(row => row.segmentId === "seg-1")?.state, "unverified");
});


test("manual review cannot be carried forward when an archived reference's bytes change under the same key", t => {
    const { db, stores, planner } = fixture(t);
    const key = "image:review";
    const save = (content: string) => stores.media.store(Buffer.from(content), { storageKey: key, name: "review.png", mimeType: "image/png", category: "input" });
    save("original");
    db.applyCanvasProjectOperations("p", undefined, [{ type: "update_h3_segment", nodeId: "h3", segmentId: "seg-1", patch: {
        taskMode: "ref2va", mode: "ref2va", prompt: "A person walks using <Picture 1>.",
        referenceBindings: [{ id: "reference", assetId: "reference", enabled: true, storageKey: key, role: "other", label: "reference", mediaType: "image" }],
    } }], { runtimeWrite: true });
    const state = () => planner.selectedOutputStates(db.getCanvasProject("p")!)[0].state;
    assert.equal(state(), "unverified");
    assert.equal(confirmSelectedH3Output(db, stores, "p", { nodeId: "h3", segmentId: "seg-1", storageKey: "video:take-1" }).confirmed, true);
    assert.equal(state(), "current");
    save("changed");
    assert.equal(state(), "unverified");
    save("original");
    assert.equal(state(), "current");
});

test("a selected-output confirmation cannot move to replacement output bytes or another producing take", t => {
    const { db, stores, planner } = fixture(t);
    const key = "video:take-1";
    const save = (content: string) => stores.media.store(Buffer.from(content), {
        storageKey: key, name: "take.mp4", mimeType: "video/mp4", category: "output",
    });
    const state = () => planner.selectedOutputStates(db.getCanvasProject("p")!)[0];
    const segmentPatch = (patch: Record<string, unknown>) => db.applyCanvasProjectOperations("p", undefined, [{
        type: "update_h3_segment", nodeId: "h3", segmentId: "seg-1", patch,
    }], { runtimeWrite: true });
    const confirm = () => confirmSelectedH3Output(db, stores, "p", { nodeId: "h3", segmentId: "seg-1", storageKey: key });
    segmentPatch({ prompt: "Changed prompt; manually reviewed take." });
    assert.equal(confirm().confirmed, true);
    const initial = ((db.getCanvasProject("p")!.nodes as any[])[0].metadata.segments[0]).outputConfirmation;
    assert.match(initial.outputSha256, /^[a-f0-9]{64}$/);
    save("replacement video");
    assert.throws(() => confirmSelectedH3Output(db, stores, "p", {
        nodeId: "h3", segmentId: "seg-1", storageKey: key,
        expectedOutputSha256: initial.outputSha256, expectedTakeIdentity: initial.takeIdentity,
    }), (error: unknown) => error instanceof SelectedOutputConfirmError && error.code === "OUTPUT_CHANGED");
    assert.equal(state().state, "unverified");
    assert.equal(state().reviewReason, "selected_media_changed");
    assert.deepEqual(((db.getCanvasProject("p")!.nodes as any[])[0].metadata.segments[0]).outputConfirmation, initial);
    assert.equal(confirm().confirmed, true);
    assert.equal(state().state, "current");
    // Renaming the archived candidate is not a new visual version.
    segmentPatch({ results: [{ storageKey: key, taskId: "task-1", title: "Renamed" }] });
    assert.equal(state().state, "current");
    segmentPatch({ results: [{ storageKey: key, taskId: "task-2" }] });
    assert.equal(state().state, "unverified");
    assert.equal(state().reviewReason, "selected_media_changed");
});

test("legacy manual confirmation without output digest is retained but cannot certify unknown bytes", t => {
    const { db, stores, planner } = fixture(t);
    const project = db.getCanvasProject("p")!;
    const previous = planner.confirmableOutput(project, "h3", "seg-1")!;
    db.applyCanvasProjectOperations("p", undefined, [{
        type: "update_h3_segment", nodeId: "h3", segmentId: "seg-1",
        patch: { outputConfirmation: { storageKey: previous.storageKey, fingerprint: previous.fingerprint, confirmedAt: "2020-01-01" } },
    }], { runtimeWrite: true });
    const state = () => planner.selectedOutputStates(db.getCanvasProject("p")!)[0];
    assert.equal(state().state, "unverified");
    assert.equal(state().reviewReason, "selected_media_changed");
    assert.equal(confirmSelectedH3Output(db, stores, "p", {
        nodeId: "h3", segmentId: "seg-1", storageKey: previous.storageKey,
    }).confirmed, true);
    assert.equal(state().state, "current");
});
