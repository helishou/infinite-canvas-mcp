import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { projectProductionRead, projectProductionVersion, productionReadQuery, productionWriteReceipt } from "./production-read.js";
const digest = (value: string) => crypto.createHash("sha256").update(value).digest("hex");
function record() {
    const artifacts = Array.from({ length: 28 }, (_, index) => ({ id: `h3-${index}`, targetId: `seg${index}`, kind: "h3", status: "ready", prompt: "长提示词😀abc".repeat(5000), references: [], sha256: "a".repeat(64) }));
    return { episodeId: "e", revision: 3, publishedVersion: 1, draft: { director: { sourceHash: "b".repeat(64), artifacts, source: { brief: "context", segments: artifacts.map(a => ({ id: a.targetId, action: a.prompt })) } } } };
}
test("28 long prompts can be traversed through a compact index without prompt leakage", () => {
    const production = record(); let cursor: string | undefined; const found: any[] = [];
    do { const page: any = projectProductionRead(production, { view: "artifact_index", pageSize: 5, cursor }); found.push(...page.artifacts.items); cursor = page.artifacts.nextCursor || undefined; } while (cursor);
    assert.equal(found.length, 28); assert.ok(found.every(item => !('prompt' in item))); assert.ok(JSON.stringify(found).length < 15000);
});

test("artifact index exposes only a short stale reason and leaves current statuses unchanged", () => {
    const production: any = record();
    production.draft.director.artifacts[0].status = "stale";
    let validityPrompt: string | undefined;
    const result: any = projectProductionRead(production, { view: "artifact_index", targetIds: ["seg0"], pageSize: 10 }, digest, undefined,
        (artifact: any) => { validityPrompt = artifact.prompt; return artifact.targetId === "seg0" ? "scope_input_changed" : undefined; });
    const artifact = result.artifacts.items[0];
    assert.equal(result.artifacts.items.length, 1);
    assert.equal(artifact.status, "stale");
    assert.equal(artifact.staleReason, "scope_input_changed");
    assert.equal(validityPrompt, production.draft.director.artifacts[0].prompt);
    assert.equal("prompt" in artifact, false);
});
test("UTF-8 chunks reconstruct a complete prompt and hash; changed revisions reject the cursor", () => {
    const production = record(); let cursor: string | undefined; let text = ""; let hash = "";
    do { const part: any = projectProductionRead(production, { view: "artifacts", targetIds: ["seg0"], chunkBytes: 2049, cursor }, digest); text += part.chunk.text; hash = part.chunk.sha256; cursor = part.chunk.nextCursor || undefined; } while (cursor);
    assert.equal(text, production.draft.director.artifacts[0].prompt); assert.equal(digest(text), hash);
    const first: any = projectProductionRead(production, { view: "artifact_index", pageSize: 1 });
    assert.throws(() => projectProductionRead({ ...production, revision: 4 }, { view: "artifact_index", pageSize: 1, cursor: first.artifacts.nextCursor }), /READ_CURSOR_EXPIRED/);
    assert.throws(() => projectProductionRead({ ...production, episodeId: "other" }, { view: "artifact_index", pageSize: 1, cursor: first.artifacts.nextCursor }), /READ_CURSOR_EXPIRED/);
});
test("source selection is complete and query serializes selectors", () => {
    const production = record(); const selected: any = projectProductionRead(production, { view: "source", sourceSection: "segments", targetIds: ["seg2"] });
    assert.equal(selected.source.length, 1); assert.equal(selected.source[0].id, "seg2");
    assert.ok(productionReadQuery({ view: "source", sourceSection: "segments", targetIds: ["seg2"], chunkBytes: 100 }).includes("sourceSection=segments"));
});

test("conditional reads reuse a complete revision and return new source after edits", () => {
    const production = record();
    const query = { view: "source", sourceSection: "segments", targetIds: ["seg2"] };
    const initial: any = projectProductionRead(production, query);
    const cached: any = projectProductionRead(production, { ...query, ifRevision: initial.revision });
    assert.equal(cached.unchanged, true);
    assert.equal(cached.source, undefined);
    assert.equal(cached.sourceHash, production.draft.director.sourceHash);
    assert.ok(JSON.stringify(cached).length < 500);
    const changed = structuredClone(production);
    changed.revision++;
    changed.draft.director.source.segments[2].action = "新的镜头内容";
    const refreshed: any = projectProductionRead(changed, { ...query, ifRevision: initial.revision });
    assert.equal(refreshed.unchanged, undefined);
    assert.equal(refreshed.source[0].action, "新的镜头内容");
    assert.match(productionReadQuery({ ...query, ifRevision: 0 }), /ifRevision=0/);
    const full: any = projectProductionRead(production, { view: "full", ifRevision: production.revision });
    assert.equal(full.unchanged, true);
    assert.equal(full.draft, undefined);
    assert.deepEqual(projectProductionRead(production, { view: "full", ifRevision: 0 }), production);
});

test("conditional checks never hide unread pages or bypass expired cursor validation", () => {
    const production = record();
    const query = { view: "source", sourceSection: "segments", pageSize: 1 };
    const first: any = projectProductionRead(production, query);
    const next: any = projectProductionRead(production, { ...query, ifRevision: production.revision, cursor: first.source.nextCursor });
    assert.equal(next.unchanged, undefined);
    assert.equal(next.source.items[0].id, "seg1");
    assert.throws(() => projectProductionRead({ ...production, revision: 4 }, { ...query, ifRevision: 4, cursor: first.source.nextCursor }), /READ_CURSOR_EXPIRED/);
});

test("repeated full checks preserve content while reducing total UTF-8 response bytes", () => {
    const production = record();
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
    const reads = 18;
    const previousBytes = reads * bytes(projectProductionRead(production, { view: "full" }));
    const newBytes = bytes(projectProductionRead(production, { view: "full" }))
        + (reads - 1) * bytes(projectProductionRead(production, { view: "full", ifRevision: production.revision }));
    assert.ok(newBytes < previousBytes / 10);
    console.log(`same task: ${reads} checks, UTF-8 bytes ${previousBytes} -> ${newBytes}`);
    const receipt: any = productionWriteReceipt({ ok: true, production }, { tool: "production_edit", input: { kind: "episode", id: "e", operationId: "saved" } });
    assert.equal(receipt.readPolicy.nextReadRequired, false);
    assert.equal(receipt.production.sourceHash, production.draft.director.sourceHash);
});

test("write receipts echo the authoritative target episode identity so wrong-episode edits are visible on the spot", () => {
    const production = record();
    const targetIdentity = { episodeId: "e", revision: 3, dramaId: "d", dramaName: "万妖姬录传", episodeNumber: 4, episodeTitle: "第 4 集" };
    const receipt: any = productionWriteReceipt(
        { ok: true, production, targetIdentity },
        { tool: "production_edit", input: { kind: "episode", id: "e", operationId: "saved" } },
    );
    assert.deepEqual(receipt.targetIdentity, targetIdentity);
    assert.equal(receipt.production.episodeId, "e");
    const without: any = productionWriteReceipt({ ok: true, production }, { tool: "production_edit", input: { kind: "episode", id: "e" } });
    assert.equal(without.targetIdentity, undefined);
});

test("workspace write receipts retain layout, identity and conflicts without repeating source or prompt data", () => {
    const production = record();
    const result: any = productionWriteReceipt({ ok: true, production: { ...production, referenceSync: [{ targetId: "seg2", status: "blocked", diagnostics: [{ code: "CLIP_EDIT_CONFLICT", message: "Keep the authored prompt" }] }] }, layoutReceipt: { planHash: "layout", created: [{ nodeIds: ["node"] }] }, mediaSubmitted: false });
    assert.equal(result.production.revision, 3);
    assert.equal(result.layoutReceipt.planHash, "layout");
    assert.equal(result.warnings.codes[0], "CLIP_EDIT_CONFLICT");
    assert.deepEqual(result.syncIssues, [{ targetId: "seg2", status: "blocked", diagnostics: [{ code: "CLIP_EDIT_CONFLICT", message: "Keep the authored prompt" }] }]);
    assert.equal(result.mediaSubmitted, false);
    assert.equal(result.production.draft, undefined);
    assert.ok(!JSON.stringify(result).includes("长提示词"));
});

test("production edit receipts verify submitted shared utterance delivery against the persisted source", () => {
    const production: any = record();
    production.draft.director.source.utterances = [{ id: "UTT1", delivery: "先说完半句再起跑。" }];
    const receipt: any = productionWriteReceipt({ ok: true, production }, { tool: "production_edit", input: {
        kind: "episode", id: "e", operationId: "edit-utterance",
        ops: [{ type: "set_director_shot_utterances", shotId: "S1", utterances: [{ utteranceId: "UTT1", delivery: "先说完半句再起跑。" }] }],
    } });
    assert.deepEqual(receipt.writeVerification, { status: "verified", fields: [{ path: "utterances.UTT1.delivery", status: "verified" }] });
    production.draft.director.source.utterances[0].delivery = "旧指导";
    const mismatch: any = productionWriteReceipt({ ok: true, production }, { tool: "production_edit", input: {
        kind: "episode", id: "e", operationId: "edit-utterance", ops: [{ type: "set_director_shot_utterances", shotId: "S1", utterances: [{ utteranceId: "UTT1", delivery: "先说完半句再起跑。" }] }],
    } });
    assert.equal(mismatch.writeVerification.status, "mismatch");
});

test("multi-Clip edit receipts keep one summary without pointing at the retired refresh query", () => {
    const production = record();
    const result: any = productionWriteReceipt({ ok: true, production: { ...production, clipRefreshes: [
        { operationId: "edit:clip:A", status: "queued", segmentId: "A", selectedTargets: ["A"], savedRevision: 4, compilationOperationId: "compile:A" },
        { operationId: "edit:clip:B", status: "queued", segmentId: "B", selectedTargets: ["B"], savedRevision: 4, compilationOperationId: "compile:B" },
    ] } }, { tool: "production_edit", input: { kind: "episode", id: "e", operationId: "edit" } });
    assert.deepEqual(result.clipRefreshSummary, { sourceSaved: true, targetCount: 2, targetIds: ["A", "B"], ready: 0, running: 2, blocked: 0, failed: 0, mediaSubmitted: false });
    assert.equal(result.nextAction, undefined, "旧刷新查询工具已下线，回执不再给出已摘除工具的调用指引");
});

test("write receipts include ready Clip conflicts but omit healthy targets and extra diagnostics", () => {
    const production = record();
    const result: any = productionWriteReceipt({ ok: true, production: { ...production, referenceSync: [
        { targetId: "seg-ready", status: "ready", diagnostics: [] },
        { targetId: "seg-conflict", status: "ready", diagnostics: [
            { code: "MANUAL_INPUT_CONFLICT", message: "Preserve the manual binding", path: "referenceBindings" },
            { code: "NON_BLOCKING_NOTICE", message: "Not an issue target" },
        ] },
        { targetId: "seg-blocked", status: "blocked", diagnostics: [{ code: "CLIP_INPUT_BLOCKED", message: "Current compilation artifact missing" }] },
    ] } }, { tool: "production_edit", input: { kind: "episode", id: "e", operationId: "sync-issues" } });
    assert.deepEqual(result.syncIssues, [
        { targetId: "seg-conflict", status: "ready", diagnostics: [{ code: "MANUAL_INPUT_CONFLICT", message: "Preserve the manual binding" }] },
        { targetId: "seg-blocked", status: "blocked", diagnostics: [{ code: "CLIP_INPUT_BLOCKED", message: "Current compilation artifact missing" }] },
    ]);
    assert.ok(!JSON.stringify(result.syncIssues).includes("referenceBindings"));
    assert.ok(!JSON.stringify(result).includes("long authored prompt"));
});

test("ledger entries can be read by stable identity without pulling the complete context", () => {
    const production = record(); (production.draft.director.source as any).ledger = { contract_version: 2, events: [{ id: "E1", reason: "full authored reason" }, { id: "E2", reason: "other" }] };
    const result: any = projectProductionRead(production, { view: "source", sourceSection: "ledger.events", targetIds: ["E1"] });
    assert.deepEqual(result.source, [{ id: "E1", reason: "full authored reason" }]);
    const context: any = projectProductionRead(production, { view: "source", sourceSection: "context" });
    assert.equal(context.source.ledger, undefined);
    assert.equal(context.ledgerSummary.counts.events, 2);
    assert.ok(context.omittedSourceSections.includes("ledger"));
});

test("default summaries exclude growing collections and honor the selected published snapshot", () => {
    const production: any = record();
    production.draft.keyframes = { huge: { prompt: "private".repeat(100000) } };
    production.published = { ...production.draft, director: { ...production.draft.director, sourceHash: "published" } };
    production.published.director.source = { ...production.draft.director.source, version: 2, prompt_assembly: { version: 2 }, ledger: { contract_version: 2 } };
    const summary: any = projectProductionRead(production, { snapshot: "published" });
    assert.equal(summary.draft, undefined);
    assert.equal(summary.published.director.sourceHash, "published");
    assert.equal(summary.published.director.counts.artifacts, 28);
    assert.ok(JSON.stringify(summary).length < 2000);
    assert.ok(!JSON.stringify(summary).includes("private"));
    assert.equal(summary.nextRead.tool, "production_get_artifact_index");
    assert.equal(summary.nextRead.input.pageSize, 50);
    const index: any = projectProductionRead(production, { ...summary.nextRead.input, view: "artifact_index" });
    assert.equal(index.artifacts.items.length, 28);
    assert.equal(index.artifacts.nextCursor, null);
});

test("historical chunks bind immutable version and snapshot content, never the live draft", () => {
    const version = { version: 2, stage: "director", snapshot: record().draft, createdAt: "2026-01-01" };
    const query = { view: "artifacts", targetIds: ["seg0"], chunkBytes: 2049 };
    const first: any = projectProductionVersion({ episodeId: "e" }, version, query, digest);
    let cursor = first.snapshot.chunk.nextCursor; let text = first.snapshot.chunk.text;
    while (cursor) {
        const part: any = projectProductionVersion({ episodeId: "e" }, version, { ...query, cursor }, digest);
        text += part.snapshot.chunk.text; cursor = part.snapshot.chunk.nextCursor;
    }
    assert.equal(text, version.snapshot.director.artifacts[0].prompt);
    assert.throws(() => projectProductionVersion({ episodeId: "e" }, { ...version, version: 3 }, { ...query, cursor: first.snapshot.chunk.nextCursor }, digest), /READ_CURSOR_EXPIRED/);
    assert.throws(() => projectProductionVersion({ episodeId: "e" }, { ...version, snapshot: { ...version.snapshot, changed: true } }, { ...query, cursor: first.snapshot.chunk.nextCursor }, digest), /READ_CURSOR_EXPIRED/);
});

test("write receipts discard top-level snapshots and retain operation replay identity", () => {
    const payload: any = { ok: true, replayed: true, production: record(), canvas: { prompt: "huge".repeat(100000) }, layoutReceipt: { created: Array(100).fill({ nodes: "huge" }), reused: [], diagnostics: [] } };
    const receipt: any = productionWriteReceipt(payload, { tool: "production_prepare_targets", input: { kind: "canvas", id: "c", operationId: "original" } });
    assert.equal(receipt.operationId, "original"); assert.equal(receipt.replayed, true);
    assert.equal(receipt.layoutReceipt.created, 100); assert.equal(receipt.canvas.prompt, undefined);
    assert.deepEqual(receipt.nextRead, { tool: "production_get", input: { kind: "canvas", id: "c" } });
    assert.ok(JSON.stringify(receipt).length < 2000);
    console.log(`write projection: ${Buffer.byteLength(JSON.stringify(payload))} -> ${Buffer.byteLength(JSON.stringify(receipt))} bytes`);
});

test("multi-section source reads collapse several sections into one round trip", () => {
    const production: any = record();
    production.draft.director.source.shots = [{ id: "s1", duration_frames: 24, camera: { size: "medium" } }];
    production.draft.settings = { parallelScenes: true };
    const result: any = projectProductionRead(production, { view: "source", sourceSections: ["segments", "shots", "settings"] });
    assert.deepEqual(result.sourceSections, ["segments", "shots", "settings"]);
    assert.equal(result.sources.segments.length, 28);
    assert.equal(result.sources.shots.length, 1);
    assert.equal(result.sources.settings.parallelScenes, true);
    assert.deepEqual(result.counts, { segments: 28, shots: 1, settings: 1 });
    assert.ok(result.bytes > 0);
    // 单段路径保持原形状（source 直接是值，不是分节字典）。
    const single: any = projectProductionRead(production, { view: "source", sourceSection: "segments" });
    assert.ok(Array.isArray(single.source));
    // fields 投影对每段分别生效。
    const projected: any = projectProductionRead(production, { view: "source", sourceSections: ["shots"], fields: ["duration_frames"] });
    assert.deepEqual(projected.sources.shots, [{ id: "s1", duration_frames: 24 }]);
    // 组合校验：二选一、不支持分块与续页。
    assert.throws(() => projectProductionRead(production, { view: "source", sourceSection: "segments", sourceSections: ["shots"] }), /SOURCE_SECTIONS_CONFLICT/);
    assert.throws(() => projectProductionRead(production, { view: "source", sourceSections: ["segments"], chunkBytes: 100 }), /SOURCE_SECTIONS_CHUNK/);
    assert.throws(() => projectProductionRead(production, { view: "source", sourceSections: ["segments"], cursor: "x", pageSize: 2 }), /SOURCE_SECTIONS_CURSOR/);
    // 多段查询序列化与「不允许整份源稿」的读取边界。
    assert.match(productionReadQuery({ view: "source", sourceSections: ["segments", "settings"] }), /sourceSections=segments%2Csettings/);
    assert.throws(() => productionReadQuery({ view: "source" }), /SOURCE_SECTION_REQUIRED/);
});


test("live compact production read distinguishes physical canvas identity and revision from source owner", () => {
    const production = { ...record(), canvasId: "bound-canvas", canvasRevision: 2598 };
    for (const view of ["summary", "numbering"] as const) {
        const read: any = projectProductionRead(production, { view });
        assert.equal(read.episodeId, "e");
        assert.equal(read.canvasId, "bound-canvas");
        assert.equal(read.canvasRevision, 2598);
        assert.equal(read.revision, 3);
        const refreshed: any = projectProductionRead({ ...production, canvasId: "new-canvas", canvasRevision: 0 }, { view, ifRevision: 3 });
        assert.equal(refreshed.unchanged, true);
        assert.equal(refreshed.canvasId, "new-canvas");
        assert.equal(refreshed.canvasRevision, 0);
    }
    const unbound: any = projectProductionRead({ ...production, canvasId: null, canvasRevision: null }, { view: "summary" });
    assert.equal(unbound.canvasId, null);
    assert.equal(unbound.canvasRevision, null);
});

test("scene batch receipt is compact and preserves the distinct projection and author-review results",()=>{
    const receipt:any=productionWriteReceipt({ok:true,mediaSubmitted:false,mediaAuthorized:false,production:{...record(),sceneBatchReceipt:{
        sourceSaved:true,projectionVerified:true,mediaSubmitted:false,matched:1,changed:1,revalidated:0,needsAuthorReview:1,
        clips:[{targetId:"seg1",shotIds:["shot1"],assetId:"scene",pictureBindingId:"pic",storageKey:"image:scene",sha256:"a".repeat(64),
            promptReviewRequired:true,promptValidation:"needs_author_review",selectedMediaRetained:true,secret:"not in receipt"}],
        internal:"not in receipt"}}});
    assert.equal(receipt.sceneBatchReceipt.needsAuthorReview,1);
    assert.equal(receipt.sceneBatchReceipt.clips[0].selectedMediaRetained,true);
    assert.equal(receipt.projectionVerified,true);
    assert.equal(receipt.sceneBatchReceipt.clips[0].secret,undefined);
    assert.equal(receipt.sceneBatchReceipt.internal,undefined);
});
