import { compileReferenceSubmission, observedSegmentLook } from "@basketikun/canvas-agent/reference-contract";
import { createLogger } from "../logger.js";
import { registerGenerationLogHttpRoutes } from "../server/generation-log-http-routes.js";
import { registerCanvasProjectHttpRoutes } from "../server/canvas-project-http-routes.js";
import { archiveClipShots } from "./history-clip-inputs.js";
import { H3RunPlanner, h3SegmentCompleted } from "../canvas/h3-run-planner.js";
import { h3SourceMediaProblem } from "../canvas/h3-boundary-source.js";
import { h3Prompt } from "../../tests/h3-prompt.js";
import { formalClipScheduleIssue } from "@basketikun/canvas-agent/drama/segment-writer";
import { resolveH3Runtime } from "@basketikun/canvas-agent/plugins/minimax-h3/runtime-params";
import { buildProductionClip, clipInputHash, productionClipProjection } from "./clip-inputs.js";
import { collectFinalClips, productionRenderManifest, renderReadiness } from "./final-composer.js";
import { productionLayoutStableId } from "./production-layout-geometry.js";
import { createH3NodeMetadata } from "@basketikun/canvas-agent/plugins/minimax-h3/node-factory";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { readStoredProjectRows, writeStoredProjectDelta } from "../stores/canvas-project-storage.js";
import { BackendEventBus } from "../events.js";
import { EpisodeProductionService, ProductionConflictError, legacySharedBindingIds } from "./production.js";
import { EpisodeProductionRunner } from "./production-runner.js";
import { ensureProductionCanvas, productionCanvasContext } from "./production-canvas.js";
import { listApprovedSharedAssets, registerSharedAssetVersion } from "./shared-assets.js";
import { entityNodeId } from "./entity-nodes.js";
import { sourceOf } from "../canvas/drama-asset-library.js";
import { directorHash, projectDirector, promptHash, publicProductionRecord, withoutDirectorProjection } from "./director.js";
import { recordTake } from "./clip-video-versions.js";
import { applyMediaInheritance, previewMediaInheritance, findVerifiedInheritedClip, findVerifiedInheritedClipCandidate } from "./clip-inheritance.js";
import { decodeReceipt } from "./receipt-storage.js";
import { createManualDirectorAsset as createManualDirectorAssetSource } from "./director-asset-delete.js";
import { productionScriptNodes } from "./script-nodes.js";
import { adoptedDirectorFields } from "./input-merge.js";
import { NativeProductionGeneration } from "./native-generation.js";
import type { DirectorProduction } from "@basketikun/canvas-agent/drama/production-contract";
import { compilationScopeInput, currentCompilationArtifact } from "@basketikun/canvas-agent/drama/compilation-scope";
import type { CanvasGenerationService } from "../canvas/generation-service.js";
import { directorSourceV2Diagnostics, emptyEpisodeProduction, productionEditSchema, productionWriteReceipt } from "@basketikun/canvas-agent/drama/production-contract";
import express from "express";
import { once } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { registerBackendMcpHttpRoutes } from "../mcp.js";
import { registerDramaVideoReprocessRoutes } from "../server/drama-video-reprocess-routes.js";
import { registerDramaProductionRoutes } from "../server/drama-production-routes.js";

function replaceStoredProject(db: BackendDatabase, project: Record<string, unknown>) {
    db.db.exec("BEGIN IMMEDIATE");
    try {
        const stored = readStoredProjectRows(db.db, String(project.id));
        assert.ok(stored);
        writeStoredProjectDelta(db.db, stored, project);
        db.db.exec("COMMIT");
    } catch (error) { db.db.exec("ROLLBACK"); throw error; }
}

function fixture(t: test.TestContext) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "production-canvas-"));
    const file = path.join(directory, "db.sqlite"), db = new BackendDatabase(file), stores = createStores(db), events = new BackendEventBus();
    db.onCanvasCommit(commit => events.publishCanvasDelta({ entityId: commit.projectId, revision: commit.revision, operations: commit.operations }));
    db.upsertCanvasFolder({ id: "drama", name: "Drama", createdAt: new Date().toISOString(), isDrama: true });
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "Episode", synopsis: "" });
    db.upsertDramaEpisode({ id: "ep2", dramaId: "drama", episodeNumber: 2, title: "Episode 2", synopsis: "" });
    const episode = new EpisodeProductionService(db, events, directory, false, () => {});
    const shared = new EpisodeProductionService(db, events, directory, true, () => {});
    t.after(() => { db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
    return { db, stores, events, episode, shared, directory, file };
}
function director(): DirectorProduction {
    const source = { version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1, style_policy: "waived", style_policy_reason: "one existing identity reference",
        subject_registry: [], character_registry: [], scene_registry: [{ id: "room", name: "Room" }], script_scenes: [{ id: "morning", scene_id: "room", scene_name: "Morning", text: "First visit", beat_ids: ["b1"] }, { id: "night", scene_id: "room", scene_name: "Night", text: "Return", beat_ids: ["b2"] }],
        asset_plan: [{ asset_id: "ROLE", asset_name: "Character", version: "v1", depends_on: [] }, { asset_id: "FRAME", asset_name: "Opening frame", version: "v1", depends_on: ["ROLE"] }],
        shots: [{ id: "s1", title: "Entrance", scene_id: "room", timeline_id: "main", story_beat_ids: ["b1"], story_order: 0, duration_frames: 120, visual: "Enter", camera: "static" },
            { id: "s2", title: "Return", scene_id: "room", timeline_id: "main", story_beat_ids: ["b2"], story_order: 1, duration_frames: 120, visual: "Return", camera: "static" }],
        segments: [{ id: "seg1", timeline_id: "main", shot_ids: ["s1"], mode: "T2VA" }, { id: "seg2", timeline_id: "main", shot_ids: ["s2"], mode: "T2VA" }], ledger: { contract_version: 2, facts: [], timelines: [{ id: "main", start_frame: 0 }], initial: [], events: [], requirements: [], coverage: [] } };
    const sourceHash = directorHash(source), engine = { commit: "a".repeat(40), patchVersion: "test", runtimeId: "test-engine", version: "4.3.9" };
    const artifacts: DirectorProduction["artifacts"] = ["ROLE", "FRAME", "seg1", "seg2"].map(id => {
        const prompt = `integrated_multimodal_description:\n[Shot 1] Complete ${id}.\n\noverall_soundscape:\nN/A\n\nnon_diegetic_music:\nN/A\n`, sha256 = promptHash(prompt);
        return { id, targetId: id, kind: id.startsWith("seg") ? "h3" : "image", prompt, sha256, sourceHash, status: "ready", references: [], receipt: { sourceHash, promptHash: sha256, engineRuntimeId: engine.runtimeId, validator: "fixture" } };
    });
    return { schemaVersion: 1, engine, source, sourceHash, artifacts, assets: { ROLE: { version: "v1", status: "planned" } },
        modules: { story: { status: "committed", evidence: [], unresolved: [] } }, shotInputs: { s1: { assetIds: ["ROLE"], keyframePolicy: "new", keyframeAssetId: "FRAME" }, s2: { assetIds: ["ROLE"], keyframePolicy: "none" } },
        boundaries: [{ from: "seg1", to: "seg2", tailFrame: false, motionContext: false, reason: "Authored cut" }], executionAuthorized: false, unresolved: [], workflow: { mediaProductionMode: "automatic" } };
}
function save(service: EpisodeProductionService, id: string, d: DirectorProduction, compiledTargets?: ReadonlySet<string>) {
    // Keep v2 compiler receipts tied to the exact source under test. Many tests
    // intentionally mutate source after calling director(); ready artifacts
    // must not accidentally carry the helper's previous source hash.
    d.sourceHash = directorHash(d.source);
    for (const artifact of d.artifacts) {
        if (artifact.status === "ready") {
            artifact.sourceHash = d.sourceHash;
            artifact.receipt.sourceHash = d.sourceHash;
        }
    }
    const current = service.get(id);
    const effectiveCompiledTargets = compiledTargets ?? new Set(d.artifacts.filter(artifact => artifact.status === "ready").map(artifact => artifact.targetId));
    return service.edit(id, { operationId: crypto.randomUUID(), expectedRevision: current.revision, ops: [{ type: "set_director_production", director: d }] }, undefined, false, undefined, undefined, effectiveCompiledTargets);
}
function addManualScriptNodes(f: ReturnType<typeof fixture>, canvasId: string) {
    const owner = { kind: "episode" as const, id: "ep" };
    const scripts = productionScriptNodes(f.episode.get("ep").draft, owner);
    const project = f.db.getCanvasProject(canvasId)!;
    f.db.applyCanvasProjectOperations(canvasId, Number(project.revision || 0), scripts.map((script, index) => ({
        type: "add_node", id: script.id, nodeType: "text", title: script.title,
        position: { x: index * 640, y: 0 }, width: 560, height: 320,
        metadata: { content: script.content, status: "success", productionScriptId: script.scriptId, productionScriptSceneId: script.sceneId },
    })), { runtimeWrite: true });
    return (f.db.getCanvasProject(canvasId)!.nodes as any[]).filter(node => node.metadata?.productionScriptId);
}
// Old persisted productions can predate automatic canvas materialization during edits.
// Seed that storage state directly so preparation tests still exercise first binding.
function seedUnboundEpisode(f: ReturnType<typeof fixture>, id = "ep", d = director()) {
    const draft = emptyEpisodeProduction();
    draft.director = structuredClone(d);
    projectDirector(draft);
    f.db.db.prepare("INSERT INTO episode_productions (episode_id, revision, draft_json, published_json, published_version, updated_at) VALUES (?, 1, ?, NULL, 0, ?)")
        .run(id, JSON.stringify(withoutDirectorProjection(draft)), new Date().toISOString());
    assert.equal(f.db.getDramaEpisode(id)!.canvasId, null);
}
function publish(service: EpisodeProductionService, id: string) {
    return service.publish(id, { operationId: crypto.randomUUID(), expectedRevision: service.get(id).revision, stage: "director" });
}
async function assertThrowsOrRejects(action: () => unknown, pattern: RegExp) {
    let result: unknown;
    try { result = action(); }
    catch (error) { assert.match(String((error as Error)?.message ?? error), pattern); return; }
    await assert.rejects(Promise.resolve(result), pattern);
}

test("shared character changes immediately refresh linked H3 references without changing prompt or output", async t => {
    const f = fixture(t), shared = ensureProductionCanvas(f.db, "shared-assets", "drama");
    const episodeCanvas = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    f.db.applyCanvasProjectOperations(shared.project.id, undefined, [{ type: "add_node", id: "shared-character", nodeType: "character", title: "共享人物", position: { x: 0, y: 0 }, width: 240, height: 320,
        metadata: { productionEntity: { ownerKind: "canvas", ownerId: shared.project.id, kind: "character", entityId: "CANON_CHARACTER" }, characterName: "共享人物", characterImages: [{ id: "old-image", storageKey: "image:old", url: "/media/old.png", name: "身份图", role: "character_identity" }], characterPrimaryIndex: 0 } }], { runtimeWrite: true });
    save(f.episode, "ep", director());
    const current = f.episode.get("ep");
    const sharedSource = { dramaId: "drama", assetId: f.db.listSharedAssetRecordsForProject(shared.project.id).find(a => sourceOf(a)?.sourceNodeId === "shared-character")!.id, sourceProjectId: shared.project.id, sourceNodeId: "shared-character" };
    const createAsset: any = { type: "create_manual_director_asset", assetPlan: { id: "SHARED_CHARACTER", kind: "character", asset_name: "共享人物", entity_id: "CHAR_SHARED", version: "v1", description: "角色身份", purpose: "共享角色", depends_on: [], status: "planned", canvas_scope: "episode", sharedSource },
        assetCard: { id: "SHARED_CHARACTER", asset_id: "SHARED_CHARACTER", asset_kind: "character", asset_version: "v1", prompt: "", references: [] }, registryKind: "character",
        registryEntity: { id: "CHAR_SHARED", name: "共享人物", description: "角色身份", appearance: "角色身份" },
        subject: { id: "SUB_SHARED", kind: "character", entityRef: { ownerKind: "episode", ownerId: "ep", kind: "character", id: "CHAR_SHARED" }, pictureBindings: [] } };
    const added = await f.episode.edit("ep", { operationId: "add-shared-character-for-h3-sync", expectedRevision: current.revision, ops: [createAsset] });
    const entityNode = (f.db.getCanvasProject(episodeCanvas)!.nodes as any[]).find(node => node.metadata?.productionEntity?.entityId === "CHAR_SHARED");
    const pictureBinding = added.draft.director!.source.subject_registry.find((subject: any) => subject.id === "SUB_SHARED")!.pictureBindings[0];
    const clip = { id: "shared-clip", prompt: "Keep <Picture 1> as the identity reference.", duration: 5, taskMode: "ref2va", status: "success", resultStorageKey: "video:old",
        referenceBindings: [{ id: "shared-ref", assetId: "shared-ref", label: "<Picture 1>", role: "character_identity", tags: [], enabled: false, usage: "reference", mediaType: "image", sourceNodeId: entityNode.id, subjectId: "SUB_SHARED", pictureBindingId: pictureBinding.id, storageKey: "image:old" }],
        h3CharacterGroups: { character: { id: "character", characterNodeId: entityNode.id, subjectId: "SUB_SHARED", characterName: "共享人物", characterAssetId: sharedSource.assetId, outfits: [{ id: "outfit", name: "身份图", role: "character_identity", enabled: true, sourceNodeId: entityNode.id, subjectId: "SUB_SHARED", pictureBindingId: pictureBinding.id, storageKey: "image:old", url: "/media/old.png" }] } },
        productionClipProjection: { fieldHashes: {} } };
    f.db.applyCanvasProjectOperations(episodeCanvas, undefined, [{ type: "add_node", id: "h3-shared", nodeType: "minimax-h3:video", title: "H3", position: { x: 600, y: 0 }, width: 620, height: 500,
        metadata: { ...createH3NodeMetadata({}, { segments: [clip] }), productionOwnerKind: "episode", productionOwnerId: "ep" } }]);

    f.db.applyCanvasProjectOperations(shared.project.id, undefined, [{ type: "update_node", id: "shared-character", metadata: { characterImages: [{ id: "new-image", storageKey: "image:new", url: "/media/new.png", name: "新版身份图", role: "character_identity" }], characterPrimaryIndex: 0 } }]);

    const refreshedProject = f.db.getCanvasProject(episodeCanvas)!;
    const synced = (refreshedProject.nodes as any[]).find(node => node.id === "h3-shared").metadata.segments[0];
    assert.equal(synced.referenceBindings[0].storageKey, "image:new");
    assert.equal(synced.referenceBindings[0].enabled, false, "refresh must not re-enable the disabled snapshot");
    assert.equal(synced.h3CharacterGroups.character.outfits[0].storageKey, "image:new");
    assert.equal(synced.h3CharacterGroups.character.outfits[0].enabled, true, "refresh must preserve the enabled outfit independently");
    const submission = compileReferenceSubmission(refreshedProject, synced);
    assert.deepEqual(
        submission.references.map(({ token, storageKey, groupId, outfitId }) => ({ token, storageKey, groupId, outfitId })),
        [{ token: "<Picture 1>", storageKey: "image:new", groupId: "character", outfitId: "outfit" }],
        "only the refreshed group outfit occupies Picture 1",
    );
    assert.equal(submission.compiledPrompt, clip.prompt);
    assert.deepEqual(submission.issues.filter(issue => issue.severity === "error"), []);
    assert.equal(synced.prompt, clip.prompt);
    assert.equal(synced.duration, clip.duration);
    assert.equal(synced.resultStorageKey, "video:old");
    assert.equal(synced.inputOutdated, true);
});

test("Acheng v2 storage keeps source as the only authored storyboard and explicitly deduplicates clean historical mirrors", async t => {
    const f = fixture(t);
    ensureProductionCanvas(f.db, "episode", "ep");
    const saved = save(f.episode, "ep", director());
    const stored = JSON.parse((f.db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id='ep'").get() as any).draft_json);
    assert.equal(Object.hasOwn(stored, "scenes"), false);
    assert.equal(Object.hasOwn(stored, "shots"), false);
    assert.equal(Object.hasOwn(stored, "clipGroups"), false);
    assert.equal(saved.draft.shots.length, 2, "legacy projection remains an in-memory compatibility view");

    await publish(f.episode, "ep");
    const projectedRecord = f.episode.get("ep");
    const dualWrite = (snapshot: any) => ({ ...snapshot, director: structuredClone(snapshot.director) });
    f.db.db.prepare("UPDATE episode_productions SET draft_json=?, published_json=? WHERE episode_id='ep'")
        .run(JSON.stringify(dualWrite(projectedRecord.draft)), JSON.stringify(dualWrite(projectedRecord.published)));
    const before = (f.db.db.prepare("SELECT draft_json, revision FROM episode_productions WHERE episode_id='ep'").get() as any);
    const report = f.episode.inspectSingleSourceStorage("ep");
    const afterInspect = (f.db.db.prepare("SELECT draft_json, revision FROM episode_productions WHERE episode_id='ep'").get() as any);
    assert.deepEqual(report, { episodeId: "ep", revision: before.revision, status: "ready", blockers: [] });
    assert.equal(afterInspect.draft_json, before.draft_json, "inspection must not write");
    const sourceHash = f.episode.get("ep").draft.director!.sourceHash;
    const applied = f.episode.applySingleSourceStorage("ep", before.revision, "dedupe-v2-source", { expectedCanvasRevision: f.db.getCanvasProjectRevision(f.db.getDramaEpisode("ep")!.canvasId!) });
    assert.equal(applied.revision, before.revision + 1);
    assert.equal(applied.draft.director!.sourceHash, sourceHash);
    const canonical = f.db.db.prepare("SELECT draft_json, published_json FROM episode_productions WHERE episode_id='ep'").get() as any;
    for (const raw of [canonical.draft_json, canonical.published_json]) for (const field of ["scenes", "shots", "clipGroups"]) assert.equal(Object.hasOwn(JSON.parse(raw), field), false);
    assert.throws(() => f.episode.applySingleSourceStorage("ep", before.revision, "stale-v2-source", { expectedCanvasRevision: f.db.getCanvasProjectRevision(f.db.getDramaEpisode("ep")!.canvasId!) }), /revision|版本/i);
});

test("v2 mirror migration judges information loss, not byte equality: key order and newly derived fields never block, real conflicts do", async t => {
    const f = fixture(t);
    ensureProductionCanvas(f.db, "episode", "ep");
    save(f.episode, "ep", director());
    await publish(f.episode, "ep");
    const projectedRecord = f.episode.get("ep");
    // 深拷贝整份草稿：shallow spread 会让 draft.shots 与基线共享引用，
    // 上一步的改动会渗进下一步的「干净基线」。
    const dualWrite = (snapshot: any) => structuredClone(snapshot);
    const writeMirror = (mutate?: (draft: any) => void) => {
        const draft = dualWrite(projectedRecord.draft);
        mutate?.(draft);
        f.db.db.prepare("UPDATE episode_productions SET draft_json=?, published_json=NULL WHERE episode_id='ep'")
            .run(JSON.stringify(draft));
    };

    // (1) 仅键序不同：早期 dialogue block 写作 {id,kind,text,speaker}，投影产 {id,kind,speaker,text}。
    //     值完全一致 → 不得阻塞（JSON.stringify 指纹会误判，这正是迁移死锁的成因）。
    writeMirror(draft => {
        const block: any = draft.scenes?.[0]?.blocks?.[0];
        if (block) draft.scenes[0].blocks[0] = { id: block.id, kind: block.kind, text: block.text, ...(block.speaker ? { speaker: block.speaker } : {}) };
    });
    assert.equal(f.episode.inspectSingleSourceStorage("ep").status, "ready", "key-order-only differences must not block migration");

    // (2) 投影新增派生字段（镜像里没有）：删掉镜像不丢信息 → 放行。
    writeMirror(draft => {
        for (const shot of draft.shots || []) { delete shot.characters; delete shot.startFrame; delete shot.endFrame; delete shot.stateUnresolved; }
    });
    assert.equal(f.episode.inspectSingleSourceStorage("ep").status, "ready", "fields the projection derives must not block migration");

    // (3) 真冲突：镜像里值与 source 投影不一致 → 必须阻塞。
    writeMirror(draft => { if (draft.shots?.[0]) draft.shots[0].title = "被篡改的标题"; });
    const conflicted = f.episode.inspectSingleSourceStorage("ep");
    assert.equal(conflicted.status, "blocked", "a value that disagrees with the source must block");
    assert.ok(conflicted.blockers.some(b => b.includes("title")), `expected a title conflict, got ${JSON.stringify(conflicted.blockers)}`);

    // (4) 真丢信息：镜像含投影不产出的 Shot（例如 source 已删、镜像还留着）
    //     → 去重会把这些内容一并抹掉，必须阻塞。
    writeMirror(draft => {
        const template = draft.shots?.[0];
        if (template) draft.shots.push({ ...structuredClone(template), id: "s-mirror-only", sceneId: template.sceneId });
    });
    const lossy = f.episode.inspectSingleSourceStorage("ep");
    assert.equal(lossy.status, "blocked", "a Shot the projection cannot produce must block because dedup would lose it");
    assert.ok(lossy.blockers.some(b => b.includes("shots")), `expected a shots blocker, got ${JSON.stringify(lossy.blockers)}`);
});

test("Acheng Segment Canvas lookup requires one owner-bound target and blocks ambiguous runtime association", t => {
    const f = fixture(t);
    ensureProductionCanvas(f.db, "episode", "ep");
    save(f.episode, "ep", director());
    const canvasId = f.db.getDramaEpisode("ep")!.canvasId!;
    const project = f.db.getCanvasProject(canvasId)!;
    const sourceHash = f.episode.get("ep").draft.director!.sourceHash;
    assert.equal(f.episode.resolveDirectorSegmentRuntime("ep", "not-present").status, "missing");
    const target = (project.nodes as any[]).flatMap(node => (node.metadata?.segments || []).map((segment: any) => ({ node, segment })))
        .find(item => item.segment.productionClipProjection?.targetId === "seg1");
    assert.ok(target, "source Segment is projected to its owner Canvas");
    assert.equal(f.episode.resolveDirectorSegmentRuntime("ep", "seg1").status, "resolved");
    f.db.applyCanvasProjectOperations(canvasId, project.revision, [{ type: "add_node", id: "duplicate-segment-owner", nodeType: target.node.type, title: "duplicate", position: { x: 800, y: 800 }, width: target.node.width, height: target.node.height,
        metadata: { ...target.node.metadata, segments: [{ ...target.segment, id: "duplicate-segment-id" }] } }], { runtimeWrite: true });
    assert.equal(f.episode.resolveDirectorSegmentRuntime("ep", "seg1").status, "ambiguous");
    assert.equal(f.episode.get("ep").draft.director!.sourceHash, sourceHash, "runtime ambiguity must not change authored source");
});

test("ordinary reads reject a legacy Director format while explicit prepared-v2 migration uses the revision transaction", async t => {
    const f = fixture(t), legacy = director();
    legacy.source.version = 1;
    (legacy.source.ledger as any).contract_version = 1;
    legacy.sourceHash = directorHash(legacy.source);
    const draft = emptyEpisodeProduction(); draft.director = legacy;
    f.db.db.prepare("INSERT INTO episode_productions (episode_id, revision, draft_json, published_json, published_version, updated_at) VALUES (?, 7, ?, ?, 3, ?)")
        .run("ep", JSON.stringify(draft), JSON.stringify(draft), new Date().toISOString());
    assert.throws(() => f.episode.get("ep"), /UNSUPPORTED_PRODUCTION_FORMAT|旧版 Acheng/);
    const migrated = await f.episode.migrateSubjectPromptV2("ep", 7, "prepared-v2-source", director().source as Record<string, unknown>, { expectedCanvasRevision: null });
    assert.equal(migrated.revision, 8);
    const replayed = await f.episode.migrateSubjectPromptV2("ep", 7, "prepared-v2-source", director().source as Record<string, unknown>, { expectedCanvasRevision: null });
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.revision, 8);
    const current = f.episode.get("ep");
    assert.equal(current.storageFormat, "v2-single-source", "a preserved legacy published snapshot is not a v2 mirror");
    assert.equal(current.publishedFormatStatus, "legacy-maintenance-required");
    assert.equal(publicProductionRecord(current).published, null, "ordinary API payloads do not expose the old Director snapshot");
    assert.equal(current.publishedVersion, 3, "the historical version identity is preserved");
    const stored = JSON.parse((f.db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id='ep'").get() as any).draft_json);
    assert.equal(stored.director.source.version, 2);
    assert.equal(Object.hasOwn(stored, "shots"), false);
});

test("episode asset registration creates an identity-bound shared reference and removal keeps its source", async t => {
    const f = fixture(t), shared = ensureProductionCanvas(f.db, "shared-assets", "drama");
    ensureProductionCanvas(f.db, "episode", "ep");
    f.db.applyCanvasProjectOperations(shared.project.id, undefined, [{ type: "add_node", id: "shared-person", nodeType: "character", title: "共享人物", position: { x: 80, y: 90 }, width: 240, height: 320,
        metadata: { productionEntity: { ownerKind: "canvas", ownerId: shared.project.id, kind: "character", entityId: "CANON_PERSON" }, characterName: "共享人物", characterDescription: "蓝色长发", characterImages: [{ storageKey: "image:shared-person", name: "共享人物身份图", width: 512, height: 768, bytes: 123, mimeType: "image/png" }], characterPrimaryIndex: 0 } }], { runtimeWrite: true });
    save(f.episode, "ep", director());
    const current = f.episode.get("ep");
    const operation: any = { type: "create_manual_director_asset", assetPlan: { id: "AST_SHARED_PERSON", kind: "character", asset_name: "共享人物", entity_id: "CHAR_SHARED_PERSON", version: "v1", description: "蓝色长发", purpose: "剧目共享资产", depends_on: [], status: "planned", canvas_scope: "episode",
        sharedSource: { dramaId: "drama", assetId: f.db.listSharedAssetRecordsForProject(shared.project.id).find(a => sourceOf(a)?.sourceNodeId === "shared-person")!.id, sourceProjectId: shared.project.id, sourceNodeId: "shared-person" } },
        assetCard: { id: "AST_SHARED_PERSON", asset_id: "AST_SHARED_PERSON", asset_kind: "character", asset_version: "v1", prompt: "", references: [] }, registryKind: "character",
        registryEntity: { id: "CHAR_SHARED_PERSON", name: "共享人物", description: "蓝色长发", appearance: "蓝色长发" },
        subject: { id: "SUBJECT_SHARED_PERSON", kind: "character", entityRef: { ownerKind: "episode", ownerId: "ep", kind: "character", id: "CHAR_SHARED_PERSON" }, pictureBindings: [] } };
    const manualProbe = structuredClone(current.draft.director!);
    createManualDirectorAssetSource(manualProbe, operation, { kind: "episode", id: "ep" });
    assert.equal((manualProbe.source.character_registry as any[]).some(item => item.id === "CHAR_SHARED_PERSON"), true);
    assert.deepEqual(directorSourceV2Diagnostics(manualProbe.source as any).filter(issue => issue.message.includes("Subject 必须")), []);
    const parsedOperation = productionEditSchema.parse({ operationId: "probe-shared", expectedRevision: current.revision, ops: [operation] }).ops[0] as any;
    assert.equal(parsedOperation.registryEntity.id, "CHAR_SHARED_PERSON");
    const added = await f.episode.edit("ep", { operationId: "include-shared-person", expectedRevision: current.revision, ops: [operation] });
    const canonicalId = f.db.listSharedAssetRecordsForProject(shared.project.id)
        .find(asset => asset.metadata.sharedAssetSource?.sourceNodeId === "shared-person")!.id;
    const plan = added.draft.director!.source.asset_plan.find((item: any) => item.id === canonicalId) as any;
    const projectId = f.db.getDramaEpisode("ep")!.canvasId!;
    const ref = (f.db.getCanvasProject(projectId)!.nodes as any[]).find(node => node.metadata?.productionEntity?.entityId === "CHAR_SHARED_PERSON");
    const registeredSubject = added.draft.director!.source.subject_registry.find((subject: any) => subject.id === "SUBJECT_SHARED_PERSON") as any;
    assert.equal(plan.sharedSource.sourceNodeId, "shared-person");
    assert.equal(added.draft.director!.source.asset_cards.find((card: any) => card.id === canonicalId)?.reference_policy, "none");
    assert.equal(registeredSubject.pictureBindings.length, 2);
    assert.deepEqual(registeredSubject.pictureBindings[1].provides, ["identity", "clothing"]);
    assert.equal(registeredSubject.pictureBindings[1].selection.resultId, ref.id + ":character-image:image:shared-person");
    assert.deepEqual(registeredSubject.pictureBindings[0].sourceNode, { projectId, nodeId: ref.id });
    assert.equal(registeredSubject.pictureBindings[0].assetId, canonicalId);
    assert.equal(ref.metadata.sharedAssetReference.writeThrough, true);
    assert.equal(ref.metadata.sharedAssetReference.sourceProjectId, shared.project.id);
    assert.equal(f.db.getAssetRecord(canonicalId)!.metadata.sharedAssetSource.sourceNodeId, "shared-person");
    f.db.applyCanvasProjectOperations(shared.project.id, undefined, [{ type: "update_node", id: "shared-person", metadata: { characterImages: [{ storageKey: "image:shared-person-v2", name: "共享人物身份图 v2", width: 640, height: 960, bytes: 456, mimeType: "image/png" }], characterPrimaryIndex: 0 } }]);
    assert.equal((f.db.getCanvasProject(projectId)!.nodes as any[]).find(node => node.id === ref.id).metadata.characterImages[0].storageKey, "image:shared-person-v2");
    const duplicate = await f.episode.edit("ep", { operationId: "include-shared-person-again", expectedRevision: added.revision, ops: [operation] });
    assert.equal(duplicate.draft.director!.source.asset_plan.filter((item: any) => item.id === canonicalId).length, 1);
    assert.equal((f.db.getCanvasProject(projectId)!.nodes as any[]).filter(node => node.metadata?.productionEntity?.entityId === "CHAR_SHARED_PERSON").length, 1);
    await f.episode.edit("ep", { operationId: "clear-shared-picture-binding", expectedRevision: duplicate.revision, ops: [{ type: "upsert_director_subject", subject: { ...registeredSubject, pictureBindings: [] } }] });
    const generation = { run: () => { throw new Error("Picture binding preparation must not submit media"); } } as unknown as CanvasGenerationService;
    const runner = new EpisodeProductionRunner(f.episode, f.stores, generation);
    const repaired = await runner.prepareTargets("ep", f.episode.get("ep").revision, ["entity:character:CHAR_SHARED_PERSON"], "repair-shared-picture-binding");
    assert.equal(repaired.draft.director!.source.subject_registry.find((subject: any) => subject.id === "SUBJECT_SHARED_PERSON")!.pictureBindings.length, 2);

    ensureProductionCanvas(f.db, "episode", "ep2");
    save(f.episode, "ep2", director());
    const ep2Operation = structuredClone(operation);
    ep2Operation.subject.entityRef.ownerId = "ep2";
    await f.episode.edit("ep2", { operationId: "include-shared-person-ep2", expectedRevision: f.episode.get("ep2").revision, ops: [ep2Operation] });
    const ep2Canvas = f.db.getDramaEpisode("ep2")!.canvasId!;
    await f.episode.edit("ep", { operationId: "shared-asset-page-edit", expectedRevision: f.episode.get("ep").revision,
        ops: [{ type: "patch_director_source", entity: "character", id: "CHAR_SHARED_PERSON", patch: { name: "资产页修改名", appearance: "资产页修改说明" } }] });
    assert.equal((f.db.getCanvasProject(shared.project.id)!.nodes as any[]).find(node => node.id === "shared-person").title, "资产页修改名");
    assert.equal(f.episode.get("ep2").draft.director!.source.character_registry[0].appearance, "资产页修改说明");
    const currentEpisodeEntity = f.episode.get("ep").draft.director!.source.character_registry[0] as any;
    const currentEpisodeNode = (f.db.getCanvasProject(projectId)!.nodes as any[]).find(node => node.id === ref.id);
    assert.equal(currentEpisodeEntity.name, currentEpisodeNode.title);
    assert.equal(currentEpisodeEntity.name, currentEpisodeNode.metadata.characterName);
    f.db.applyCanvasProjectOperations(projectId, undefined, [{ type: "update_node", id: ref.id, patch: { title: "本集编辑名" }, metadata: { characterDescription: "本集编辑说明" } }]);
    assert.equal((f.db.getCanvasProject(shared.project.id)!.nodes as any[]).find(node => node.id === "shared-person").title, "本集编辑名");
    assert.equal(f.episode.get("ep2").draft.director!.source.character_registry[0].appearance, "本集编辑说明");
    f.db.applyCanvasProjectOperations(shared.project.id, undefined, [{ type: "update_node", id: "shared-person", patch: { title: "共享人物新名" }, metadata: { characterDescription: "黑色短发" } }]);
    assert.equal(f.episode.get("ep").draft.director!.source.character_registry[0].name, "共享人物新名");
    assert.equal(f.episode.get("ep2").draft.director!.source.character_registry[0].appearance, "黑色短发");
    assert.equal((f.db.getCanvasProject(projectId)!.nodes as any[]).find(node => node.metadata?.productionEntity?.entityId === "CHAR_SHARED_PERSON").metadata.characterDescription, "黑色短发");
    assert.equal((f.db.getCanvasProject(ep2Canvas)!.nodes as any[]).find(node => node.metadata?.productionEntity?.entityId === "CHAR_SHARED_PERSON").title, "共享人物新名");
    const ep2ReferenceId = (f.db.getCanvasProject(ep2Canvas)!.nodes as any[]).find(node => node.metadata?.productionEntity?.entityId === "CHAR_SHARED_PERSON").id;
    f.db.applyCanvasProjectOperations(ep2Canvas, undefined, [{ type: "delete_node", id: ep2ReferenceId }]);
    assert.equal(f.episode.get("ep2").draft.director!.source.asset_plan.some((item: any) => item.id === canonicalId), false);
    assert.ok((f.db.getCanvasProject(shared.project.id)!.nodes as any[]).some(node => node.id === "shared-person"));

    const removed = await f.episode.edit("ep", { operationId: "remove-shared-person", expectedRevision: f.episode.get("ep").revision, ops: [{ type: "remove_shared_director_asset", id: canonicalId }] });
    const repeatedRemoval = await f.episode.edit("ep", { operationId: "remove-shared-person-again", expectedRevision: removed.revision, ops: [{ type: "remove_shared_director_asset", id: canonicalId }] });
    assert.equal(repeatedRemoval.draft.director!.source.asset_plan.some((item: any) => item.id === canonicalId), false);
    assert.equal((f.db.getCanvasProject(projectId)!.nodes as any[]).some(node => node.id === ref.id), false);
    assert.ok((f.db.getCanvasProject(shared.project.id)!.nodes as any[]).some(node => node.id === "shared-person"));
    assert.ok(f.db.getAssetRecord(canonicalId), "removing a usage does not delete its shared source record");
});

test("saving a Subject with a shared binding supersedes a local copy and keeps its Shot reference valid", async t => {
    const f = fixture(t), shared = ensureProductionCanvas(f.db, "shared-assets", "drama");
    ensureProductionCanvas(f.db, "episode", "ep");
    f.db.applyCanvasProjectOperations(shared.project.id, undefined, [{ type: "add_node", id: "shared-person", nodeType: "character", title: "共享人物", position: { x: 80, y: 90 }, width: 240, height: 320,
        metadata: { characterImages: [{ storageKey: "image:shared-person" }], characterPrimaryIndex: 0 } }], { runtimeWrite: true });
    save(f.episode, "ep", director());
    const operation: any = { type: "create_manual_director_asset", assetPlan: { id: "AST_SHARED_PERSON", kind: "character", asset_name: "共享人物", entity_id: "CHAR_SHARED_PERSON", version: "v1", description: "蓝色长发", purpose: "剧目共享资产", depends_on: [], status: "planned", canvas_scope: "episode",
        sharedSource: { dramaId: "drama", assetId: f.db.listSharedAssetRecordsForProject(shared.project.id).find(a => sourceOf(a)?.sourceNodeId === "shared-person")!.id, sourceProjectId: shared.project.id, sourceNodeId: "shared-person" } },
        assetCard: { id: "AST_SHARED_PERSON", asset_id: "AST_SHARED_PERSON", asset_kind: "character", asset_version: "v1", prompt: "", references: [] }, registryKind: "character",
        registryEntity: { id: "CHAR_SHARED_PERSON", name: "共享人物", description: "蓝色长发", appearance: "蓝色长发" },
        subject: { id: "SUBJECT_SHARED_PERSON", kind: "character", entityRef: { ownerKind: "episode", ownerId: "ep", kind: "character", id: "CHAR_SHARED_PERSON" }, pictureBindings: [] } };
    const added = await f.episode.edit("ep", { operationId: "include-shared-person", expectedRevision: f.episode.get("ep").revision, ops: [operation] });
    const sharedBinding = added.draft.director!.source.subject_registry.find((subject: any) => subject.id === "SUBJECT_SHARED_PERSON")!.pictureBindings[0];
    assert.ok(added.draft.director!.source.asset_plan.find((plan: any) => plan.id === sharedBinding.assetId)?.sharedSource, "the kept binding is the shared-source one");

    // 旧数据现场：共享绑定之外还留着一条用途重叠的本地副本，镜头正引用这条副本。
    const localBinding = { id: "picture:local-copy", assetId: "LOCAL_COPY", sourceNode: { projectId: f.db.getDramaEpisode("ep")!.canvasId!, nodeId: "local-copy-node" },
        selection: { mode: "node_selection" }, provides: ["identity"], retain: ["character identity"], exclude: ["pose"], applicableState: {}, defaultFor: [] };
    const stored = JSON.parse(String(f.db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id='ep'").get()?.draft_json));
    const storedSubject = stored.director.source.subject_registry.find((subject: any) => subject.id === "SUBJECT_SHARED_PERSON");
    storedSubject.pictureBindings.push(localBinding);
    stored.director.source.shots[0].subject_usages = [{ subjectId: "SUBJECT_SHARED_PERSON", presentation: "visible", pictureBindingIds: [localBinding.id] }];
    f.db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id='ep'").run(JSON.stringify(stored));

    const current = f.episode.get("ep");
    const dirtySubject = current.draft.director!.source.subject_registry.find((subject: any) => subject.id === "SUBJECT_SHARED_PERSON")!;
    const outfitBinding = dirtySubject.pictureBindings.find((binding: any) => binding.provides.includes("clothing"))!;
    assert.equal(outfitBinding.assetId, sharedBinding.assetId);
    assert.deepEqual(dirtySubject.pictureBindings.map((binding: any) => binding.id), [sharedBinding.id, outfitBinding.id, localBinding.id]);
    const saved = await f.episode.edit("ep", { operationId: "save-subject-with-local-copy", expectedRevision: current.revision, ops: [{ type: "upsert_director_subject", subject: dirtySubject as any }] });
    const savedSubject = saved.draft.director!.source.subject_registry.find((subject: any) => subject.id === "SUBJECT_SHARED_PERSON")!;
    assert.deepEqual(savedSubject.pictureBindings.map((binding: any) => binding.id), [sharedBinding.id, outfitBinding.id], "the local copy yields to the shared reference binding");
    assert.deepEqual(saved.draft.director!.source.shots[0].subject_usages[0].pictureBindingIds, [sharedBinding.id], "the Shot keeps a valid reference by pointing at the shared binding");
});

test("shared asset registration keeps the entity name when it differs from the canvas node title", async t => {
    const f = fixture(t), shared = ensureProductionCanvas(f.db, "shared-assets", "drama");
    ensureProductionCanvas(f.db, "episode", "ep");
    // 节点标题是卡片展示名（带「· 动画身份图」后缀），人物名称才是编译进 Subject 定义的身份名。
    f.db.applyCanvasProjectOperations(shared.project.id, undefined, [{ type: "add_node", id: "library-person", nodeType: "character", title: "慕璃 · 动画身份图", position: { x: 80, y: 90 }, width: 240, height: 320,
        metadata: { characterName: "慕璃", characterDescription: "深蓝长发", characterImages: [{ storageKey: "image:muli", name: "慕璃身份图", width: 512, height: 768, bytes: 123, mimeType: "image/png" }], characterPrimaryIndex: 0 } }], { runtimeWrite: true });
    // 共享画布上的角色节点已自动登记为资产，沿用该身份，不另造重复登记。
    const library = f.db.listSharedAssetRecordsForProject(shared.project.id).find(asset => sourceOf(asset)?.sourceNodeId === "library-person")!;
    save(f.episode, "ep", director());
    const current = f.episode.get("ep");
    const operation: any = { type: "create_manual_director_asset", assetPlan: { id: library.id, kind: "character", asset_name: "慕璃", entity_id: "CHAR_MULI", version: "v1", description: "深蓝长发", purpose: "剧目共享资产", depends_on: [], status: "planned", canvas_scope: "episode",
        sharedSource: { dramaId: "drama", assetId: library.id, sourceProjectId: shared.project.id, sourceNodeId: "library-person" } },
        assetCard: { id: library.id, asset_id: library.id, asset_kind: "character", asset_version: "v1", prompt: "", references: [] }, registryKind: "character",
        registryEntity: { id: "CHAR_MULI", name: "慕璃", description: "深蓝长发", appearance: "深蓝长发" },
        subject: { id: "SUBJECT_MULI", kind: "character", entityRef: { ownerKind: "episode", ownerId: "ep", kind: "character", id: "CHAR_MULI" }, pictureBindings: [] } };
    await f.episode.edit("ep", { operationId: "include-muli", expectedRevision: current.revision, ops: [operation] });
    const registered = f.db.getAsset(library.id)!;
    assert.equal(registered.title, "慕璃 · 动画身份图", "the library keeps the card title for display");
    assert.equal(registered.data.name, "慕璃", "the asset name is the entity name, not the node title");
    assert.equal(f.episode.get("ep").draft.director!.source.character_registry.find((item: any) => item.id === "CHAR_MULI")!.name, "慕璃");
    f.db.applyCanvasProjectOperations(shared.project.id, undefined, [{ type: "update_node", id: "library-person", metadata: { characterDescription: "深蓝长发，白袍" } }]);
    const registry = f.episode.get("ep").draft.director!.source.character_registry.find((item: any) => item.id === "CHAR_MULI")! as any;
    assert.equal(registry.name, "慕璃", "shared sync must not overwrite the entity name with the node title");
    assert.equal(registry.appearance, "深蓝长发，白袍");
    assert.equal(f.db.getAsset(library.id)!.data.name, "慕璃");
});

test("switching a Subject directly to an unregistered shared node includes it and binds its live reference atomically", async t => {
    const f = fixture(t), shared = ensureProductionCanvas(f.db, "shared-assets", "drama");
    ensureProductionCanvas(f.db, "episode", "ep");
    f.db.applyCanvasProjectOperations(shared.project.id, undefined, [{ type: "add_node", id: "shared-person", nodeType: "character", title: "共享人物", position: { x: 80, y: 90 }, width: 240, height: 320,
        metadata: { characterImages: [{ storageKey: "image:shared-person" }], characterPrimaryIndex: 0 } }], { runtimeWrite: true });
    const initial = director();
    initial.source.character_registry = [{ id: "LOCAL_PERSON", name: "本地人物" }];
    initial.source.asset_plan = [{ id: "LOCAL_ASSET", kind: "character", entity_id: "LOCAL_PERSON", asset_name: "本地人物", version: "v1", depends_on: [] }];
    initial.source.subject_registry = [{ id: "SUBJECT_LOCAL", kind: "character", entityRef: { ownerKind: "episode", ownerId: "ep", kind: "character", id: "LOCAL_PERSON" }, pictureBindings: [] }];
    initial.sourceHash = directorHash(initial.source);
    save(f.episode, "ep", initial);
    const current = f.episode.get("ep"), canvasId = f.db.getDramaEpisode("ep")!.canvasId!;
    const include: any = { type: "create_manual_director_asset", assetPlan: { id: "SHARED_CANON_PERSON", kind: "character", asset_name: "共享人物", entity_id: "CHAR_CANON_PERSON", version: "v1", description: "", purpose: "剧目共享资产", depends_on: [], status: "planned", canvas_scope: "episode",
        sharedSource: { dramaId: "drama", assetId: f.db.listSharedAssetRecordsForProject(shared.project.id).find(a => sourceOf(a)?.sourceNodeId === "shared-person")!.id, sourceProjectId: shared.project.id, sourceNodeId: "shared-person" } },
        assetCard: { id: "SHARED_CANON_PERSON", asset_id: "SHARED_CANON_PERSON", asset_kind: "character", asset_version: "v1", prompt: "", references: [] }, registryKind: "character",
        registryEntity: { id: "CHAR_CANON_PERSON", name: "共享人物", description: "", appearance: "" } };
    const subject = structuredClone(current.draft.director!.source.subject_registry[0]) as any;
    subject.entityRef = { ownerKind: "episode", ownerId: "ep", kind: "character", id: "CHAR_CANON_PERSON" };
    subject.pictureBindings = [];
    const switched = await f.episode.edit("ep", { operationId: "include-and-switch-shared-person", expectedRevision: current.revision, ops: [include, { type: "upsert_director_subject", subject }] });
    const updatedSubject = switched.draft.director!.source.subject_registry.find((row: any) => row.id === "SUBJECT_LOCAL") as any;
    const projected = (f.db.getCanvasProject(canvasId)!.nodes as any[]).find(node => node.metadata?.productionEntity?.entityId === "CHAR_CANON_PERSON");
    assert.equal(updatedSubject.entityRef.id, "CHAR_CANON_PERSON");
    assert.equal(updatedSubject.pictureBindings.length, 2);
    assert.deepEqual(updatedSubject.pictureBindings[1].provides, ["identity", "clothing"]);
    assert.equal(updatedSubject.pictureBindings[1].selection.resultId, projected.id + ":character-image:image:shared-person");
    assert.deepEqual(updatedSubject.pictureBindings[0].sourceNode, { projectId: canvasId, nodeId: projected.id });
    const canonicalId = f.db.listSharedAssetRecordsForProject(shared.project.id).find(asset => asset.metadata.sharedAssetSource?.sourceNodeId === "shared-person")!.id;
    assert.equal(f.episode.subjectWorkbench("ep", "SUBJECT_LOCAL").subjectWorkbench.pictureBindings[0].assetId, canonicalId);
});

test("scene storyboard replacement replays once without changing other scenes and refuses future revisions", async t => {
    const f = fixture(t), d = director();
    (d.source.shots as any[])[0].source_scene_id = "morning";
    (d.source.shots as any[])[1].source_scene_id = "night";
    d.sourceHash = directorHash(d.source);
    for (const artifact of d.artifacts) { artifact.sourceHash = d.sourceHash; artifact.receipt.sourceHash = d.sourceHash; }
    const before = save(f.episode, "ep", d);
    const first = (d.source.shots as any[])[0];
    const request = { operationId: "scene-replacement", expectedRevision: before.revision, ops: [{ type: "replace_director_scene_storyboard", sceneId: "morning",
        shots: [{ ...first, duration_frames: 60, timeline_id: "main" }, { ...first, id: "s1b", story_order: 1, duration_frames: 60, timeline_id: "main" }],
        segments: [{ ...(d.source.segments as any[])[0], shot_ids: ["s1", "s1b"] }], shotInputs: { s1: { keyframePolicy: "none", assetIds: ["ROLE"] }, s1b: { keyframePolicy: "none", assetIds: ["ROLE"] } } }] };
    const saved = await f.episode.edit("ep", request);
    assert.equal(saved.revision, before.revision + 1);
    assert.equal((await f.episode.edit("ep", request)).replayed, true);
    assert.equal(f.episode.get("ep").revision, saved.revision);
    const savedOther = (saved.draft.director!.source.shots as any[]).find(shot => shot.id === "s2");
    const beforeOther = (before.draft.director!.source.shots as any[]).find(shot => shot.id === "s2");
    assert.equal(savedOther.story_order, 2, "later Shots shift to keep the timeline order contiguous");
    assert.deepEqual({ ...savedOther, story_order: 0 }, { ...beforeOther, story_order: 0 });
    await assert.rejects(async () => await f.episode.edit("ep", { ...request, operationId: "future-revision", expectedRevision: saved.revision + 1 }), /版本已变化/);
});

test("cross-Clip drag persists both physical rows and isolates old results, publication and late tasks", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const d = director(), source = d.source as Record<string, any>, ids = ["s1", "s2", "s3", "s4"];
    source.shots = ids.map((id, story_order) => ({ ...source.shots[0], id, story_order, source_scene_id: "morning", duration_frames: 96 }));
    source.project_id = projectId;
    const audio = { id: "voice", role: "source_audio", label: "Voice", shotIds: ["s1", "s2"], mimeType: "audio/wav",
        sourceNode: { projectId, nodeId: "voice-node" }, storageKey: "audio:voice", sha256: "b".repeat(64) };
    source.segments = [
        { ...source.segments[0], shot_ids: ids.slice(0, 2), summary: "Left", styleTemplateId: null, audio_bindings: [audio] },
        { ...source.segments[1], shot_ids: ids.slice(2), summary: "Right" },
    ];
    d.workflow.finalResource = { storageKey: "video:old-final", stale: false };
    d.shotInputs = {}; d.artifacts = []; d.assets = {}; source.asset_plan = [];
    await save(f.episode, "ep", d);
    await publish(f.episode, "ep");
    const before = f.episode.get("ep");
    const readRows = () => (f.db.getCanvasProject(projectId)!.nodes as any[]).flatMap(node => node.metadata?.segments || []);
    const patch = (index: number, changes: Record<string, unknown>) => {
        const row = before.draft.clipGroups[index];
        f.db.applyCanvasProjectOperations(projectId, Number(f.db.getCanvasProject(projectId)!.revision), [
            { type: "update_h3_segment", nodeId: row.nodeId!, segmentId: row.segmentId!, patch: changes },
        ], { runtimeWrite: true });
    };
    const move = (count: number) => {
        const current = f.episode.get("ep");
        return f.episode.edit("ep", { expectedRevision: current.revision, operationId: crypto.randomUUID(), ops: [{
            type: "repartition_director_clips", shotIds: ids,
            segments: [ids.slice(0, count), ids.slice(count)].map((shot_ids, index) => ({
                shot_ids, executionProfileSourceId: current.draft.clipGroups[index].id,
            })),
        }] });
    };
    const frame = { id: "frame", mediaType: "image", role: "storyboard", storageKey: "image:second" };
    patch(0, { status: "running", runtimeTaskId: "old-task", referenceBindings: [frame],
        storyboardShots: [{ id: "s1", duration: 4 }, { id: "s2", duration: 4, referenceBindingId: frame.id }] });
    await assert.rejects(async () => move(1), /OCCUPIED|正在执行任务/);
    assert.equal(f.episode.get("ep").revision, before.revision);
    patch(0, { status: "success", resultStorageKey: "video:left", generationLogId: "log-left", cacheFingerprint: "old" });
    patch(1, { status: "success", resultStorageKey: "video:right", results: [{ storageKey: "video:right" }],
        referenceBindings: [{ id: "manual", mediaType: "image", role: "reference", storageKey: "image:manual" }] });
    assert.equal(f.episode.currentClipVideos("ep").length, 2);
    for (const count of [1, 2, 3]) {
        await move(count);
        const reopened = new EpisodeProductionService(f.db, undefined, f.directory, false, () => {}).get("ep");
        const groups = reopened.draft.clipGroups, rows = readRows();
        const coverage = [ids.slice(0, count), ids.slice(count)];
        assert.deepEqual(groups.map(group => group.shotIds), coverage);
        assert.deepEqual(groups.map(group => group.segmentId), before.draft.clipGroups.map(group => group.segmentId));
        assert.deepEqual(rows.map(row => row.productionClipProjection.targetId), groups.map(group => group.id));
        assert.deepEqual(rows.map(row => row.storyboardShots.map((shot: any) => shot.id)), coverage);
        assert.deepEqual(rows.map(row => row.duration), [count * 4, (4 - count) * 4]);
        const owner = rows[count === 1 ? 1 : 0];
        assert.equal(owner.storyboardShots.find((item: any) => item.id === "s2").referenceBindingId, frame.id);
        assert.equal(owner.referenceBindings.find((item: any) => item.id === frame.id).storageKey, frame.storageKey);
        assert.equal(rows.flatMap(row => row.referenceBindings).filter(item => item.id === frame.id).length, 1);
        assert.ok(rows[1].referenceBindings.some((item: any) => item.id === "manual"));
        const segments = reopened.draft.director!.source.segments as any[];
        assert.deepEqual(segments.map(segment => segment.summary), ["Left", "Right"]);
        assert.deepEqual(segments.flatMap(segment => (segment.audio_bindings || []).flatMap((item: any) => item.shotIds)), audio.shotIds);
        assert.equal(segments[0].styleTemplateId, null);
        assert.equal(Object.hasOwn(segments[1], "styleTemplateId"), false);
        assert.deepEqual(reopened.draft.director!.boundaries, [{ ...d.boundaries[0], from: groups[0].id, to: groups[1].id }]);
        assert.equal(rows[0].tailFrameContinuation, false);
        assert.deepEqual(reopened.published!.director!.source, before.published!.director!.source);
        assert.deepEqual(reopened.published!.director!.workflow.finalResource, { storageKey: "video:old-final", stale: false });
        assert.deepEqual(reopened.draft.director!.workflow.finalResource, { storageKey: "video:old-final", stale: true });
        assert.deepEqual(f.episode.currentClipVideos("ep"), []);
        assert.deepEqual(rows.map(row => row.results.map((item: any) => item.storageKey)), [["video:left"], ["video:right"]]);
        assert.ok(rows.every(row => row.inputOutdated && !row.cacheFingerprint && !row.resultStorageKey && !row.runtimeTaskId));
        assert.deepEqual(collectFinalClips(f.db.getCanvasProject(projectId), productionRenderManifest({ draft: reopened.draft })), []);
        assert.deepEqual(renderReadiness(f.db.getCanvasProject(projectId), groups, segments), { total: 2, missing: 2, stale: 0 });
    }
    // Exercise the real completion path (including its CAS), even for an old task with no frozen input hash.
    const [first] = before.draft.clipGroups;
    const late = f.db.writeBackH3Task({ id: "old-task", status: "succeeded", progress: 100, input: {} } as any,
        { projectId, nodeId: first.nodeId!, segmentId: first.segmentId! }, { storageKey: "video:late", url: "late" });
    assert.equal(late, null);
    assert.equal(readRows()[0].resultStorageKey, undefined);
    patch(0, { status: "success", resultStorageKey: "video:new", inputOutdated: false });
    assert.deepEqual(collectFinalClips(f.db.getCanvasProject(projectId), productionRenderManifest(before)), []);
    const after = f.episode.get("ep");
    assert.deepEqual(collectFinalClips(f.db.getCanvasProject(projectId), productionRenderManifest({ draft: after.draft })),
        [{ storageKey: "video:new", duration: 12 }]);
});

test("Clip storyboard edits replace formal Shots and immediately reproject H3 track cells", async t => {
    const f = fixture(t), { project } = ensureProductionCanvas(f.db, "episode", "ep"), d = director();
    (d.source.shots as any[])[0].source_scene_id = "morning";
    (d.source.shots as any[])[1].source_scene_id = "night";
    d.sourceHash = directorHash(d.source);
    for (const artifact of d.artifacts) { artifact.sourceHash = d.sourceHash; artifact.receipt.sourceHash = d.sourceHash; }
    const before = save(f.episode, "ep", d);
    const original = (d.source.shots as any[])[0];
    const formalSegment = (d.source.segments as any[])[0];
    const request = { operationId: "clip-track-writeback", expectedRevision: before.revision, ops: [{ type: "replace_director_clip_storyboard", segmentId: "seg1",
        segment: { ...formalSegment, shot_ids: ["s1", "s1b"] },
        shots: [{ ...original, duration_frames: 60, timeline_id: "main" }, { ...original, id: "s1b", story_order: 1, duration_frames: 60, timeline_id: "main" }],
        shotInputs: { s1: { keyframePolicy: "none", assetIds: [] }, s1b: { keyframePolicy: "none", assetIds: [] } } }] };
    const saved = await f.episode.edit("ep", request);
    assert.deepEqual((saved.draft.director!.source.shots as any[]).map(shot => shot.id), ["s1", "s1b", "s2"]);
    const storedReceipt = f.db.db.prepare("SELECT receipt_json FROM episode_production_operations WHERE operation_id=?").get("clip-track-writeback") as { receipt_json: Uint8Array };
    assert.ok(storedReceipt.receipt_json instanceof Uint8Array, "new operation receipts are stored as Brotli BLOBs");
    const decodedReceipt = decodeReceipt<any>(storedReceipt.receipt_json);
    assert.equal(decodedReceipt.revision, saved.revision);
    assert.deepEqual(decodedReceipt.draft.director, saved.draft.director);
    const replayed = await f.episode.edit("ep", request);
    assert.equal(replayed.replayed, true, "idempotent edit replay must decode the current Brotli BLOB");
    const legacyText = JSON.stringify(decodedReceipt);
    f.db.db.prepare("UPDATE episode_production_operations SET receipt_json=? WHERE operation_id=?").run(legacyText, "clip-track-writeback");
    assert.throws(() => f.episode.operationReceipt("ep", "clip-track-writeback"), /Unsupported receipt storage type/);
    f.db.db.prepare("UPDATE episode_production_operations SET receipt_json=? WHERE operation_id=?").run(storedReceipt.receipt_json, "clip-track-writeback");
    const replayReceipt = f.episode.operationReceipt("ep", "clip-track-writeback");
    assert.equal(replayReceipt?.revision, saved.revision);
    assert.deepEqual(replayReceipt?.draft.director?.source, saved.draft.director?.source);
    const group = saved.draft.clipGroups.find(item => item.id === "seg1")!;
    const canvas = f.db.getCanvasProject(project.id)!;
    const node = (canvas.nodes as any[]).find(item => item.id === group.nodeId);
    const clip = node.metadata.segments.find((item: any) => item.id === group.segmentId);
    assert.deepEqual(clip.storyboardShots.map((shot: any) => shot.id), ["s1", "s1b"]);
    assert.equal(clip.duration, 5);
    await assert.rejects(async () => await f.episode.edit("ep", { operationId: "clip-last-shot-delete", expectedRevision: saved.revision, ops: [{ type: "replace_director_clip_storyboard", segmentId: "seg1", segment: formalSegment, shots: [], shotInputs: {} }] }), /shots|至少|Too small/i);
});

test("Clip storyboard patch edits one existing Shot without resending the whole Clip", async t => {
    const f = fixture(t), { project } = ensureProductionCanvas(f.db, "episode", "ep"), d = director();
    (d.source.shots as any[])[0].source_scene_id = "morning";
    (d.source.shots as any[])[1].source_scene_id = "night";
    d.sourceHash = directorHash(d.source);
    for (const artifact of d.artifacts) { artifact.sourceHash = d.sourceHash; artifact.receipt.sourceHash = d.sourceHash; }
    const before = save(f.episode, "ep", d);
    const saved = await f.episode.edit("ep", {
        operationId: "clip-storyboard-patch", expectedRevision: before.revision,
        ops: [{ type: "replace_director_clip_storyboard", segmentId: "seg1", patch: true, shots: [{ id: "s1", visual: "Enter with a lit lamp" }] }],
    });
    const shots = saved.draft.director!.source.shots as any[];
    assert.equal(shots.find(shot => shot.id === "s1")!.visual, "Enter with a lit lamp");
    assert.equal(shots.find(shot => shot.id === "s2")!.visual, "Return", "other Clip's Shot keeps its content");
    assert.deepEqual((saved.draft.director!.source.segments as any[]).find(segment => segment.id === "seg1")!.shot_ids, ["s1"]);
    // 未传的镜头输入沿用原值，不能被归一化清空。
    assert.deepEqual(saved.draft.director!.shotInputs.s1.assetIds, ["ROLE"]);
    assert.equal(saved.draft.director!.shotInputs.s1.keyframePolicy, "new");
    const group = saved.draft.clipGroups.find(item => item.id === "seg1")!;
    const canvas = f.db.getCanvasProject(project.id)!;
    const node = (canvas.nodes as any[]).find(item => item.id === group.nodeId);
    const clip = node.metadata.segments.find((item: any) => item.id === group.segmentId);
    assert.equal(clip.storyboardModeEnabled, true, "patch still reprojects the H3 storyboard track");
});

test("large preparation, arrangement and synchronization recover lost responses without duplicate effects", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const d = director();
    (d.source.script_scenes as any[]).forEach(scene => { scene.text = "完整剧情😀".repeat(25000); });
    Object.values(d.shotInputs).forEach(input => { input.assetIds = []; input.keyframePolicy = "none"; delete input.keyframeAssetId; });
    d.sourceHash = directorHash(d.source);
    d.artifacts.forEach(artifact => { artifact.prompt += "完整镜头正文😀".repeat(10000); artifact.sha256 = promptHash(artifact.prompt); artifact.sourceHash = d.sourceHash; artifact.receipt.sourceHash = d.sourceHash; artifact.receipt.promptHash = artifact.sha256; });
    save(f.episode, "ep", d); const published = await publish(f.episode, "ep");
    const generation = { run: () => { throw new Error("Acceptance must never submit media"); } } as unknown as CanvasGenerationService;
    let runner = new EpisodeProductionRunner(f.episode, f.stores, generation);
    const measure = async (tool: string, input: Record<string, unknown>, action: () => any) => {
        const start = performance.now(), production = await action();
        const beforeBytes = Buffer.byteLength(JSON.stringify({ ok: true, production }));
        const receipt = productionWriteReceipt({ ok: true, production }, { tool, input });
        console.log(JSON.stringify({ tool, calls: 1, beforeBytes, afterBytes: Buffer.byteLength(JSON.stringify(receipt)), elapsedMs: Math.round(performance.now() - start) }));
        assert.ok(Buffer.byteLength(JSON.stringify(receipt)) < 8192);
        return production;
    };
    const revision = f.episode.get("ep").revision;
    const prepareInput = { kind: "episode", id: "ep", expectedRevision: revision, operationId: "lost-prepare", targets: ["segment:seg1"] };
    await measure("production_prepare_targets", prepareInput, () => runner.prepareTargets("ep", revision, prepareInput.targets, prepareInput.operationId));
    const afterPrepare = f.db.getCanvasProject(projectId)!;
    const reopened = new EpisodeProductionService(f.db, f.events, f.directory, false, () => {});
    runner = new EpisodeProductionRunner(reopened, f.stores, generation);
    const app = express(); app.use(express.json());
    app.get("/plugins/mcp", (_req, res) => res.json({ ok: true, declarations: [] }));
    app.post("/mcp/observability/events", (_req, res) => res.json({ ok: true }));
    registerDramaProductionRoutes(app, reopened, runner);
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as any).port}`;
    const routes = registerBackendMcpHttpRoutes(app, { url, token: "fixture", port: 0, origins: [] });
    const client = new Client({ name: "lost-response-recovery", version: "1" });
    t.after(async () => { await client.close(); await routes.closeAll(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    await client.connect(new StreamableHTTPClientTransport(new URL(url + "/mcp")));
    const recover = async (tool: string, input: Record<string, unknown>) => {
        const start = performance.now();
        const response: any = await client.callTool({ name: tool, arguments: input });
        assert.equal(response.isError, undefined, JSON.stringify(response));
        assert.ok(Buffer.byteLength(JSON.stringify(response)) < 8192);
        console.log(JSON.stringify({ tool, recoveryCalls: 1, recoveryMcpBytes: Buffer.byteLength(JSON.stringify(response)), elapsedMs: Math.round(performance.now() - start) }));
        return JSON.parse(response.content[0].text);
    };
    assert.equal((await recover("production_prepare_targets", prepareInput)).production.replayed, true);
    assert.equal(f.db.getCanvasProject(projectId)!.revision, afterPrepare.revision);
    const arrangeRevision = reopened.get("ep").revision;
    const arrangeInput = { kind: "episode", id: "ep", sceneId: "morning", expectedRevision: arrangeRevision, operationId: "lost-arrange" };
    await measure("production_arrange_scene", arrangeInput, () => runner.arrangeScene("ep", "morning", arrangeRevision, arrangeInput.operationId));
    const afterArrange = f.db.getCanvasProject(projectId)!;
    const advertised = (await client.listTools()).tools.map(tool => tool.name);
    assert.equal(advertised.includes("production_arrange_scene"), false, "layout is now a REST-only command");
    const arranged = await fetch(url + "/drama/episodes/ep/production/arrange-scene", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(arrangeInput),
    });
    assert.equal(arranged.status, 200);
    const response = await arranged.json() as any;
    assert.equal(response.production.replayed, true);
    assert.equal(response.mediaSubmitted, false);
    assert.equal(f.db.getCanvasProject(projectId)!.revision, afterArrange.revision);
    await measure("production_sync_clips", { kind: "episode", id: "ep" }, () => runner.syncClips("ep", published.publishedVersion));
    const afterSync = f.db.getCanvasProject(projectId)!;
    const productionRevision = reopened.get("ep").revision;
    const repeatedSync = await recover("production_sync_clips", { kind: "episode", id: "ep" });
    assert.equal(repeatedSync.counts.updated, 0);
    assert.equal(repeatedSync.counts.skipped, published.published!.clipGroups.length);
    assert.equal(f.db.getCanvasProject(projectId)!.revision, afterSync.revision, "repeated synchronization must not rewrite identical Clip inputs");
    assert.equal(reopened.get("ep").revision, productionRevision);
    assert.deepEqual((f.db.getCanvasProject(projectId)!.nodes as any[]).filter(node => node.type === "minimax-h3:video").map(node => node.metadata.segments.map((segment: any) => segment.id)),
        (afterSync.nodes as any[]).filter(node => node.type === "minimax-h3:video").map(node => node.metadata.segments.map((segment: any) => segment.id)));
    assert.equal(f.stores.tasks.list().length, 0);
});

test("synchronization repairs shared-node Clip ordering once and then leaves revisions unchanged", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const d = director();
    d.source.script_scenes = [{ id: "morning", scene_id: "room", scene_name: "Morning", text: "One scene", beat_ids: ["b1", "b2"] }];
    Object.values(d.shotInputs).forEach(input => { input.assetIds = []; input.keyframePolicy = "none"; delete input.keyframeAssetId; });
    d.sourceHash = directorHash(d.source);
    d.artifacts.forEach(artifact => { artifact.sourceHash = d.sourceHash; artifact.receipt.sourceHash = d.sourceHash; });
    save(f.episode, "ep", d); const published = await publish(f.episode, "ep");
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const first = await runner.syncClips("ep", published.publishedVersion);
    const [a, b] = first.published!.clipGroups;
    assert.equal(a.nodeId, b.nodeId);
    f.stores.projects.applyOperations(projectId, undefined, [{ type: "move_h3_segment", nodeId: a.nodeId!, segmentId: b.segmentId!, beforeSegmentId: a.segmentId! }], { runtimeWrite: true });
    const repaired = await runner.syncClips("ep", published.publishedVersion);
    const segments = () => ((f.db.getCanvasProject(projectId)!.nodes as any[]).find(node => node.id === a.nodeId).metadata.segments as any[]).map(segment => segment.id);
    assert.deepEqual(segments(), [a.segmentId, b.segmentId]); assert.ok(repaired.syncReceipt.reordered > 0);
    const revision = f.db.getCanvasProject(projectId)!.revision;
    const repeated = await runner.syncClips("ep", published.publishedVersion);
    assert.equal(f.db.getCanvasProject(projectId)!.revision, revision);
    assert.equal(repeated.syncReceipt.updated, 0); assert.equal(repeated.syncReceipt.reordered, 0); assert.equal(repeated.syncReceipt.skipped, 2);
    assert.equal(f.stores.tasks.list().length, 0);
});

test("published Clip sync keeps published and draft regroup targets, while removing superseded projections", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const d = director();
    Object.values(d.shotInputs).forEach(input => { input.assetIds = []; input.keyframePolicy = "none"; delete input.keyframeAssetId; });
    save(f.episode, "ep", d);
    const published = await publish(f.episode, "ep");
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const first = await runner.syncClips("ep", published.publishedVersion);
    const [a, b] = first.published!.clipGroups;
    const node = () => (f.db.getCanvasProject(projectId)!.nodes as any[]).find(item => item.id === a.nodeId);
    const original = node().metadata.segments.find((segment: any) => segment.id === a.segmentId);
    const draft = structuredClone(first.draft);
    draft.director!.source.segments = [{ id: "draft-regrouped", timeline_id: "main", shot_ids: ["s1", "s2"], mode: "T2VA" }];
    draft.director!.sourceHash = directorHash(draft.director!.source);
    // Seed a stored unpublished draft without side effects; only syncClips is under test.
    f.db.db.prepare("UPDATE episode_productions SET draft_json = ? WHERE episode_id = ?")
        .run(JSON.stringify(withoutDirectorProjection(draft)), "ep");
    const projected = (id: string) => ({ ...original, id, productionClipProjection: { ...original.productionClipProjection, targetId: id } });
    f.stores.projects.applyOperations(projectId, undefined, [
        { type: "add_h3_segment", nodeId: a.nodeId!, segment: projected("draft-regrouped") },
        { type: "add_h3_segment", nodeId: a.nodeId!, segment: projected("old-projection") },
    ], { runtimeWrite: true });
    // Sync only b so a's survival cannot be explained by this invocation recreating it.
    await runner.syncClips("ep", published.publishedVersion, [b.id]);
    const ids = node().metadata.segments.map((segment: any) => segment.id);
    assert.ok(ids.includes(a.segmentId), "a draft-only regroup must not delete a published Clip");
    assert.ok(ids.includes("draft-regrouped"), "syncing the published version must preserve draft-only Clips");
    assert.ok(!ids.includes("old-projection"), "a projection absent from both timelines can be cleaned");
    assert.equal(f.stores.tasks.list().length, 0);
});

test("complete draft preparation repairs Clip order without publishing or submitting media", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const d = director();
    d.source.script_scenes = [{ id: "morning", scene_id: "room", scene_name: "Morning", text: "One scene", beat_ids: ["b1", "b2"] }];
    Object.values(d.shotInputs).forEach(input => { input.assetIds = []; input.keyframePolicy = "none"; delete input.keyframeAssetId; });
    d.sourceHash = directorHash(d.source);
    d.artifacts.forEach(artifact => { artifact.sourceHash = d.sourceHash; artifact.receipt.sourceHash = d.sourceHash; });
    save(f.episode, "ep", d);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const first = await runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1", "segment:seg2"], "prepare-draft");
    const [a, b] = first.draft.clipGroups;
    f.stores.projects.applyOperations(projectId, undefined, [{ type: "move_h3_segment", nodeId: a.nodeId!, segmentId: b.segmentId!, beforeSegmentId: a.segmentId! }], { runtimeWrite: true });
    await runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1", "segment:seg2"], "repair-draft-order");
    const node = (f.db.getCanvasProject(projectId)!.nodes as any[]).find(node => node.id === a.nodeId);
    assert.deepEqual(node.metadata.segments.map((segment: any) => segment.id), [a.segmentId, b.segmentId]);
    assert.equal(f.episode.get("ep").publishedVersion, 0);
    assert.equal(f.stores.tasks.list().length, 0);
});

test("production saves do not create script text nodes; existing collaborative script nodes still sync atomically", t => {
    const f = fixture(t), canvasId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const d = director();
    d.source.script_scenes = [{ id: "action", scene_id: "room", scene_name: "Morning", kind: "action", text: "原动作", beat_ids: ["b1"] }, { id: "dialogue", scene_id: "room", kind: "dialogue", text: "原对白", beat_ids: ["b1"] }];
    d.sourceHash = directorHash(d.source); d.artifacts = d.artifacts.map(item => ({ ...item, status: "stale" }));
    save(f.episode, "ep", d);
    assert.equal((f.db.getCanvasProject(canvasId)!.nodes as any[]).filter(node => node.metadata?.productionScriptId).length, 0);
    const scripts = addManualScriptNodes(f, canvasId);
    const project = f.db.getCanvasProject(canvasId)!;
    assert.equal(scripts.length, 2);
    assert.deepEqual(scripts.map(node => node.metadata.content), ["原动作", "原对白"]);
    const node = scripts[1], target = { nodeId: node.id, field: "content" as const };
    const document = f.db.getCanvasText(canvasId, target), prior = f.episode.get("ep");
    const request = [{ type: "text_replace", target, documentId: document.documentId, expectedText: "原对白", text: "新对白😀" }];
    const changed = f.db.applyCanvasProjectOperations(canvasId, Number(project.revision), request, { operationId: "script-text-edit" });
    const current = f.episode.get("ep"), blocks = current.draft.director!.source.script_scenes as any[];
    assert.deepEqual(blocks.map(block => [block.id, block.kind, block.text, block.beat_ids]), [["action", "action", "原动作", ["b1"]], ["dialogue", "dialogue", "新对白😀", ["b1"]]]);
    assert.equal(current.revision, prior.revision + 1);
    assert.equal(current.draft.director!.sourceHash, directorHash(current.draft.director!.source));
    assert.equal(current.draft.director!.executionAuthorized, false);
    assert.deepEqual(current.published, prior.published);
    assert.equal(f.db.applyCanvasProjectOperations(canvasId, Number(project.revision), request, { operationId: "script-text-edit" }).duplicated, true);
    assert.deepEqual(f.episode.get("ep"), current);
    assert.equal(changed.project.revision, Number(project.revision) + 1);
    const beforeFailure = f.db.getCanvasProject(canvasId);
    assert.throws(() => f.db.applyCanvasProjectOperations(canvasId, Number(beforeFailure!.revision), [{ type: "update_node", id: node.id, metadata: { content: "不能提交" } }, { type: "update_node", id: "missing", metadata: { content: "错误" } }], { operationId: "failed-script-edit" }));
    assert.deepEqual(f.episode.get("ep"), current);
    assert.deepEqual(f.db.getCanvasProject(canvasId), beforeFailure);
});

test("formal script edits update the same text node and document while preserving user layout and other scenes", async t => {
    const f = fixture(t), canvasId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    save(f.episode, "ep", director());
    assert.equal((f.db.getCanvasProject(canvasId)!.nodes as any[]).filter(node => node.metadata?.productionScriptId).length, 0);
    const scripts = addManualScriptNodes(f, canvasId);
    const node = scripts[0], other = scripts[1], target = { nodeId: node.id, field: "content" as const };
    f.db.getCanvasText(canvasId, target);
    f.db.applyCanvasProjectOperations(canvasId, undefined, [{ type: "update_node", id: node.id, patch: { position: { x: 300, y: 800 }, width: 700 } }]);
    const current = f.episode.get("ep");
    const request = { operationId: "source-script-edit", expectedRevision: current.revision, ops: [{ type: "patch_director_source", entity: "scene", id: "morning", patch: { text: "Changed scene" } }] };
    await f.episode.edit("ep", request);
    const project = f.db.getCanvasProject(canvasId)!, edited = (project.nodes as any[]).find(item => item.id === node.id);
    assert.equal(edited.metadata.content, "Changed scene");
    assert.deepEqual(edited.position, { x: 300, y: 800 }); assert.equal(edited.width, 700);
    const preservedOther = (project.nodes as any[]).find(item => item.id === other.id);
    assert.equal(preservedOther.metadata.content, other.metadata.content);
    assert.deepEqual(preservedOther.position, other.position);
    assert.equal(preservedOther.width, other.width);
    assert.equal(preservedOther.metadata.groupId, undefined, "formal script nodes are no longer attached to auto-generated scene groups");
    assert.equal(f.db.getCanvasText(canvasId, target).text, "Changed scene");
    assert.equal((await f.episode.edit("ep", request)).replayed, true);
    assert.deepEqual(f.db.getCanvasProject(canvasId), project);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const revision = f.episode.get("ep").revision;
    await runner.prepareTargets("ep", revision, ["scene:morning"], "prepare-script-nodes");
    await runner.prepareTargets("ep", revision, ["scene:morning"], "prepare-script-nodes");
    assert.deepEqual(f.db.getCanvasProject(canvasId), project);
});

test("asset preparation validates declared canvas scope before reserving operations", async t => {
    const f = fixture(t), episodeCanvas = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const sharedCanvas = ensureProductionCanvas(f.db, "shared-assets", "drama").project.id;
    const episodeDirector = director();
    (episodeDirector.source.asset_plan as Array<Record<string, unknown>>)[0].canvas_scope = "shared";
    episodeDirector.sourceHash = directorHash(episodeDirector.source);
    episodeDirector.artifacts = episodeDirector.artifacts.map(item => ({ ...item, status: "stale" }));
    const revision = f.episode.get("ep").revision;
    await assertThrowsOrRejects(() => save(f.episode, "ep", episodeDirector), /尚未选择共享画布来源/);
    assert.equal(f.episode.get("ep").revision, revision);
    assert.equal(f.db.db.prepare("SELECT 1 FROM production_preparations WHERE operation_id=?").get("wrong-episode-owner"), undefined);
    assert.ok(f.db.getCanvasProject(episodeCanvas));

    const sharedDirector = director();
    (sharedDirector.source.asset_plan as Array<Record<string, unknown>>)[0].canvas_scope = "episode";
    sharedDirector.sourceHash = directorHash(sharedDirector.source);
    sharedDirector.artifacts = sharedDirector.artifacts.map(item => ({ ...item, status: "stale" }));
    save(f.shared, sharedCanvas, sharedDirector);
    const sharedRunner = new EpisodeProductionRunner(f.shared, f.stores, {} as CanvasGenerationService);
    await assert.rejects(() => sharedRunner.prepareTargets(sharedCanvas, f.shared.get(sharedCanvas).revision, ["asset:ROLE"], "wrong-shared-owner"), /属于本集专用/);
    assert.equal(f.db.db.prepare("SELECT 1 FROM production_preparations WHERE operation_id=?").get("wrong-shared-owner"), undefined);
});

async function historyFixture(t: test.TestContext) {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    save(f.episode, "ep", director());
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    await runner.prepareTargets("ep", f.episode.get("ep").revision, ["asset:ROLE", "frame:s1", "segment:seg1", "segment:seg2"], "history-prepare");
    const published = await publish(f.episode, "ep");
    function result(kind: "asset" | "keyframe" | "segment", targetId: string, storageKey: string, taskId = `history:${targetId}`) {
        const nodeId = kind === "segment" ? published.draft.clipGroups.find(group => group.id === targetId)!.nodeId! : kind === "keyframe" ? published.draft.director!.assets.FRAME.nodeId! : published.draft.director!.assets.ROLE.nodeId!;
        const segmentId = kind === "segment" ? published.draft.clipGroups.find(group => group.id === targetId)!.segmentId! : undefined;
        const mimeType = kind === "segment" ? "video/mp4" : "image/png";
        const filePath = path.join(f.directory, `${targetId}.media`); fs.writeFileSync(filePath, storageKey);
        f.db.upsertMediaFile({ storageKey, filePath, mimeType, bytes: storageKey.length, width: 8, height: 8, durationMs: kind === "segment" ? 5000 : null, createdAt: new Date().toISOString() });
        const task = f.db.createTask(taskId, "fixture", { projectId, nodeId, segmentId }, {});
        f.db.updateTask(task.id, { status: "succeeded", result: { media: [{ storageKey, mimeType }] } });
        f.db.db.prepare("INSERT INTO production_task_bindings(task_id,owner_kind,owner_id,version,source_hash,project_id,node_id,target_kind,target_id,targets_json,status) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
            .run(task.id, "episode", "ep", published.publishedVersion, published.draft.director!.sourceHash, projectId, nodeId, kind, targetId, JSON.stringify([{ targetId, segmentId }]), "bound");
        const log = f.db.createGenerationLog({ projectId, nodeId, segmentId, status: "success", platform: kind === "segment" ? "h3" : "image", model: "fixture", runtimeTaskId: task.id, references: [], inputCounts: {}, startedAt: new Date().toISOString(), durationMs: 0, outputs: [{ storageKey, mimeType }], params: {} });
        return { type: "select_director_result" as const, targetKind: kind, targetId, nodeId, storageKey, generationLogId: log.id, canvasRevision: Number(f.db.getCanvasProject(projectId)!.revision) };
    }
    return { ...f, projectId, result };
}

test("history selection atomically restores one formal result, preserves task inputs and replays without notification", async t => {
    const f = await historyFixture(t), op = f.result("asset", "ROLE", "image:old");
    const request = { operationId: "select-old", expectedRevision: f.episode.get("ep").revision, ops: [op] };
    const originalTask = f.db.getTask("history:ROLE");
    const canvasBefore = f.db.getCanvasProject(f.projectId);
    assert.equal((await f.episode.preflight("ep", { action: "edit", request })).valid, true);
    assert.deepEqual(f.db.getCanvasProject(f.projectId), canvasBefore, "preflight is read-only");
    let notifications = 0; f.db.onCanvasCommit(() => { notifications++; assert.equal(f.episode.get("ep").draft.director!.assets.ROLE.storageKey, "image:old"); });
    const selected = await f.episode.edit("ep", request);
    assert.equal(selected.draft.director!.assets.ROLE.status, "generated");
    assert.deepEqual(withoutDirectorProjection(selected.published!), withoutDirectorProjection(f.episode.version("ep", selected.publishedVersion)!.snapshot));
    assert.equal(selected.published!.director!.assets.ROLE.storageKey, undefined);
    const restored = (f.db.getCanvasProject(f.projectId)!.nodes as any[]).find(node => node.id === op.nodeId).metadata;
    assert.equal(restored.storageKey, "image:old");
    assert.equal(restored.smartImageReferenceSelection.resultId, restored.primaryImageId);
    assert.equal(restored.images.find((image: any) => image.id === restored.primaryImageId).storageKey, "image:old");
    assert.ok(notifications > 0); assert.deepEqual(f.db.getTask("history:ROLE"), originalTask);
    const committedNotifications = notifications;
    assert.equal((await f.episode.edit("ep", request)).replayed, true); assert.equal(notifications, committedNotifications);
});

test("formal image result selection resolves the exact archive log from canvas_task_status taskId", async t => {
    const f = await historyFixture(t), op = f.result("asset", "ROLE", "image:task-id-selection");
    const { generationLogId: _generationLogId, ...selection } = op;
    const before = f.episode.get("ep"), task = f.db.getTask("history:ROLE")!;
    const request = { operationId: "select-image-by-task-id", expectedRevision: before.revision, ops: [{ ...selection, taskId: task.id }] };
    assert.equal((await f.episode.preflight("ep", { action: "edit", request })).valid, true);
    const selected = await f.episode.edit("ep", request);
    assert.equal(selected.draft.director!.assets.ROLE.storageKey, "image:task-id-selection");
    assert.equal(selected.draft.director!.assets.ROLE.status, "generated");
    assert.equal(selected.draft.director!.assets.ROLE.selectedResult?.taskId, task.id);
    assert.ok((f.db.getCanvasProject(f.projectId)!.nodes as any[]).find(node => node.id === op.nodeId)?.metadata.images.some((image: any) => image.storageKey === "image:task-id-selection"));
});

test("Subject Prompt v2 continuity edits stale old compile receipts before reprojection", async t => {
    const f = fixture(t), d = director();
    const shots = d.source.shots as any[];
    d.source = {
        version: 2,
        prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1, scene_registry: [{ id: "room", name: "Room" }],
        character_registry: [{ id: "ROLE", name: "Character" }], subject_registry: [{ id: "SUB_ROLE", kind: "character",
            entityRef: { ownerKind: "episode", ownerId: "ep", kind: "character", id: "ROLE" }, pictureBindings: [] }], asset_plan: d.source.asset_plan, asset_cards: [],
        script_scenes: [{ id: "morning", scene_id: "room", scene_name: "Morning", text: "First visit", beat_ids: ["b1"] }, { id: "night", scene_id: "room", scene_name: "Night", text: "Return", beat_ids: ["b2"] }],
        shots: shots.map((shot, index) => ({ id: shot.id, title: shot.title, scene_id: "room", timeline_id: "main", story_order: index,
            duration_frames: 120, visual: shot.visual, camera: { framing: "MS", attention_subject_ids: [], editorial_reason: "Keep the action readable." },
            subject_usages: [], keyframes: [], utterance_refs: [] })),
        segments: [{ id: "seg1", shot_ids: ["s1"], mode: "T2VA" }, { id: "seg2", shot_ids: ["s2"], mode: "T2VA" }], utterances: [],
        ledger: { contract_version: 2, facts: [], timelines: [{ id: "main" }], initial: [], events: [], requirements: [], coverage: [] },
    };
    d.sourceHash = directorHash(d.source);
    d.artifacts = d.artifacts.map(item => ({ ...item, sourceHash: d.sourceHash,
        receipt: { ...item.receipt, sourceHash: d.sourceHash } }));
    const saved = save(f.episode, "ep", d);
    const seeded = structuredClone(saved.draft.director!);
    const ready = seeded.artifacts.find(item => item.targetId === "seg1")!;
    ready.status = "ready";
    ready.sourceHash = seeded.sourceHash;
    ready.receipt.sourceHash = seeded.sourceHash;
    // Saving a fixture artifact through the normal edit keeps this test on the
    // same transactional path as production; set_director_production is the
    // existing full-source fixture operation.
    const reseeded = save(f.episode, "ep", seeded);
    const revision = reseeded.revision;
    const result = await f.episode.edit("ep", { operationId: "v2-continuity-stales-compiled", expectedRevision: revision, ops: [{
        type: "edit_director_continuity", changes: [{ collection: "facts", action: "upsert", id: "FACT1", value: {
            id: "FACT1", object_kind: "character", object_id: "ROLE", allowed_values: ["standing"], value_descriptions: { standing: "The character remains standing." },
        } }],
    }] as any });
    assert.equal(result.revision, revision + 1);
    assert.ok(result.draft.director!.artifacts.every(item => item.status !== "ready"));
});

test("history selection rolls back canvas, production and receipts when a later operation fails", async t => {
    const f = await historyFixture(t), op = f.result("asset", "ROLE", "image:rollback");
    const project = f.db.getCanvasProject(f.projectId), record = f.episode.get("ep"); let notifications = 0; f.db.onCanvasCommit(() => notifications++);
    await assert.rejects(async () => await f.episode.edit("ep", { operationId: "failed-select", expectedRevision: record.revision, ops: [op, { type: "bind_director_asset", assetId: "MISSING", nodeId: "missing" }] }));
    assert.deepEqual(f.db.getCanvasProject(f.projectId), project); assert.deepEqual(f.episode.get("ep"), record); assert.equal(notifications, 0);
    assert.equal(f.db.getCanvasOperationReceipt(f.projectId, "failed-select:result:asset:ROLE").committed, false);
});

test("history selection rejects mismatched owners and stale revisions but tolerates stale busy badges", async t => {
    const f = await historyFixture(t), image = f.result("asset", "ROLE", "image:valid");
    const select = (op: Record<string, unknown>) => f.episode.edit("ep", { operationId: crypto.randomUUID(), expectedRevision: f.episode.get("ep").revision, ops: [op] });
    await assertThrowsOrRejects(() => select({ ...image, storageKey: "image:forged" }), /不一致/);
    await assertThrowsOrRejects(() => select({ ...image, canvasRevision: image.canvasRevision + 1 }), /画布已变化/);
    const video = f.result("segment", "seg1", "video:old");
    await assertThrowsOrRejects(() => select({ ...video, targetId: "seg2" }), /Clip/);
    const nodeId = video.nodeId;
    f.db.applyCanvasProjectOperations(f.projectId, Number(f.db.getCanvasProject(f.projectId)!.revision), [{ type: "update_h3_segment", nodeId, segmentId: f.episode.get("ep").draft.clipGroups[0].segmentId, patch: { status: "loading" } }], { runtimeWrite: true });
    await select({ ...video, canvasRevision: Number(f.db.getCanvasProject(f.projectId)!.revision) });
});

test("history selection restores the exact Clip without changing authored timing or continuity", async t => {
    const f = await historyFixture(t), op = f.result("segment", "seg2", "video:second");
    const before = f.episode.get("ep");
    const selected = await f.episode.edit("ep", { operationId: "select-clip", expectedRevision: before.revision, ops: [op] });
    const nodes = f.db.getCanvasProject(f.projectId)!.nodes as any[];
    const clips = nodes.flatMap(node => node.type === "minimax-h3:video" ? node.metadata.segments : []);
    const restoredClip = nodes.find(node => node.id === op.nodeId).metadata.segments[0];
    assert.equal(restoredClip.resultStorageKey, "video:second");
    assert.equal(clips.filter((clip: any) => clip.resultStorageKey).length, 1);
    assert.deepEqual(selected.draft.director!.source, before.draft.director!.source); assert.deepEqual(selected.draft.director!.boundaries, before.draft.director!.boundaries);
    assert.equal(selected.draft.clipGroups[1].selectedResult?.generationLogId, op.generationLogId);
    // Canvas-level output restoration is allowed; authored source and continuity are verified above.
    f.db.applyCanvasProjectOperations(f.projectId, Number(f.db.getCanvasProject(f.projectId)!.revision), [{ type: "restore_h3_output", nodeId: op.nodeId, segmentId: before.draft.clipGroups[1].segmentId, generationLogId: op.generationLogId, storageKey: op.storageKey, settings: {} }]);
});

test("HTTP: selection, replay and publish follow the exact take even when several logs reuse the same bytes", async t => {
    const f = await historyFixture(t), key = "video:shared";
    const takes = ["a", "b", "c"].map(id => f.result("segment", "seg2", key, id));
    const authoredPrompts = ["a", "b", "c"].map(id => `integrated_multimodal_description:\n[Shot 1] Take ${id}.\n\noverall_soundscape:\nN/A\n\nnon_diegetic_music:\nN/A\n`);
    takes.forEach((take, index) => f.db.updateGenerationLog(take.generationLogId, { params: { submission: {
        authoredPrompt: authoredPrompts[index],
        shotSnapshot: { version: 1, targetId: "seg2", fpsNum: 24, fpsDen: 1, shots: [{
            id: "s2", frames: 120 + index * 24, content: { title: "Return", visual: `take ${index}`, camera: index ? "pan" : "static" },
        }] },
    } } }));
    const logs = takes.map(take => f.db.getGenerationLog(take.generationLogId)!);
    const before = f.episode.get("ep"), group = before.draft.clipGroups[1];
    const app = express(); app.use(express.json());
    registerDramaProductionRoutes(app, f.episode);
    registerDramaVideoReprocessRoutes(app, f.db, f.stores);
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    t.after(() => { server.closeAllConnections(); server.close(); });
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/drama/episodes/ep`;
    const request = async (endpoint: string, body?: object) => {
        const response = await fetch(url + endpoint, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {});
        const result = await response.json();
        assert.equal(response.status, 200, JSON.stringify(result).slice(0, 400));
        return result;
    };
    const active = () => (f.db.getCanvasProject(f.projectId)!.nodes as any[]).find(node => node.id === group.nodeId)
        .metadata.segments.find((clip: any) => clip.id === group.segmentId);
    const seen = new Set<string>();
    // All ordered pairs including repeated selections; original receipts must survive A -> B -> A.
    let frozenVersion = 0;
    for (const index of [0, 0, 1, 1, 2, 2, 0, 2, 1, 0, 1]) {
        const take = takes[index], log = logs[index];
        const canvasRevision = Number(f.db.getCanvasProject(f.projectId)!.revision);
        const body = { operationId: crypto.randomUUID(), expectedRevision: f.episode.get("ep").revision, ops: [{ ...take, canvasRevision }] };
        await request("/production/ops", body);
        const revision = f.db.getCanvasProject(f.projectId)!.revision;
        await request("/production/ops", body);
        assert.equal(f.db.getCanvasProject(f.projectId)!.revision, revision);
        assert.equal((await request("/production/clip-videos/current")).clipVideos[0].generationLogId, log.id);
        assert.equal((await request(`/segments/${group.segmentId}/reprocess-video`)).generationLogId, log.id);
        assert.equal(active().prompt, authoredPrompts[index]);
        assert.equal(active().duration, 5 + index);
        assert.equal(active().storyboardShots.find((shot: any) => shot.id === "s2").duration, 5 + index);
        const restoredShot = (f.episode.get("ep").draft.director!.source.shots as any[]).find(shot => shot.id === "s2");
        assert.equal(restoredShot.duration_frames, 120 + index * 24);
        assert.equal(restoredShot.visual, `take ${index}`);
        assert.equal(restoredShot.camera, index ? "pan" : "static");
        assert.equal(active().generationLogId, log.id);
        assert.equal(f.episode.get("ep").draft.clipGroups[1].selectedResult?.taskId, log.runtimeTaskId);
        seen.add(log.id);
        assert.deepEqual(active().results.map((item: any) => item.generationLogId).sort(), [...seen].sort());
        if (!frozenVersion) frozenVersion = (await publish(f.episode, "ep")).publishedVersion;
    }
    const selected = f.episode.get("ep").draft.clipGroups[1].selectedResult!;
    assert.equal(selected.generationLogId, logs[1].id);
    assert.equal(selected.taskId, logs[1].runtimeTaskId);
    assert.equal((await request(`/production/clip-videos/${frozenVersion}`)).clipVideos[0].generationLogId, logs[0].id);
    assert.deepEqual(logs.map(log => f.db.getGenerationLog(log.id)), logs);
    const source = f.episode.get("ep").draft.director!.source;
    assert.deepEqual(source.ledger, before.draft.director!.source.ledger);
    assert.deepEqual((source.shots as any[]).find(shot => shot.id === "s1"), (before.draft.director!.source.shots as any[]).find(shot => shot.id === "s1"));
    assert.deepEqual(source.segments, before.draft.director!.source.segments);
});

for (const finalStatus of ["succeeded", "failed", "cancelled"] as const) test(`HTTP: picking an old take during generation survives a late ${finalStatus} receipt and replay`, async t => {
    const f = await historyFixture(t);
    const take = f.result("segment", "seg2", "video:historical");
    const group = f.episode.get("ep").draft.clipGroups[1], nodeId = take.nodeId, segmentId = group.segmentId!;
    const get = () => f.db.getCanvasProject(f.projectId)!;
    const clips = () => (get().nodes as any[]).find(n => n.id === nodeId).metadata.segments as any[];
    const live = () => clips().find(s => s.id === segmentId)!;
    const siblingId = "other-clip-in-this-node";
    const sibling = { id: siblingId, status: "loading", progress: 0.5, runtimeTaskId: "other-child", parentTaskId: "other-job", prompt: "other input" };
    f.db.applyCanvasProjectOperations(f.projectId, Number(get().revision), [
        { type: "add_h3_segment", nodeId, segment: sibling },
        { type: "update_node", id: nodeId, metadata: { status: "loading", runtimeTaskId: "other-job" } },
    ], { runtimeWrite: true });
    const authoredPrompt = "integrated_multimodal_description:\n[Shot 1] An old shot.\n\noverall_soundscape:\nN/A\n\nnon_diegetic_music:\nN/A";
    const original = structuredClone(f.episode.get("ep").draft.director!.source) as Record<string, any>;
    const shot = original.shots.find((s: any) => s.id === "s2");
    Object.assign(shot, { duration_frames: 168, visual: "original action", camera: "original camera", utterance_refs: [{ utteranceId: "original-line", role: "speaker", localStartFrame: 0, localEndFrame: 96, textStart: 0, textEnd: 4 }] });
    original.utterances = [...(original.utterances || []), { id: "original-line", speakerName: "旁白", text: "原版对白", start: { shotId: "s2", localFrame: 0 }, end: { shotId: "s2", localFrame: 96 } }];
    f.db.updateGenerationLog(take.generationLogId, { params: { submission: { authoredPrompt, shotSnapshot: archiveClipShots(original, group) } } });
    const app = express(); app.use(express.json()); registerDramaProductionRoutes(app, f.episode);
    registerCanvasProjectHttpRoutes(app, { db: f.db, stores: f.stores, events: f.events, getSelectionRealtime: () => undefined, logger: createLogger("history-regression") });
    registerGenerationLogHttpRoutes(app, { db: f.db, stores: f.stores, events: f.events });
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    t.after(() => { server.closeAllConnections(); server.close(); });
    const receiptOrigin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const receiptUrl = (id: string, seg = segmentId) => receiptOrigin + "/generation-logs/" + encodeURIComponent(id)
        + "/selection-receipt?" + new URLSearchParams({ projectId: f.projectId, nodeId, segmentId: seg, storageKey: take.storageKey });
    assert.equal((await (await fetch(receiptUrl(take.generationLogId))).json()).exists, true);
    assert.equal((await (await fetch(receiptUrl("pruned"))).json()).exists, false);
    assert.equal((await fetch(receiptUrl(take.generationLogId, siblingId))).status, 409);
    const setCurrent = async () => {
        const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/drama/episodes/ep/production/ops`,
            { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ operationId: crypto.randomUUID(),
                expectedRevision: f.episode.get("ep").revision, ops: [{ ...take, canvasRevision: Number(get().revision) }] }) });
        assert.equal(response.status, 200, await response.text());
    };
    await setCurrent(); // another Clip running does not lock this target
    const siblingBefore = structuredClone(clips().find(s => s.id === siblingId));
    const parent = f.db.createTask("actual-parent", "canvas-h3-run", { runPlan: { project: { nodes: get().nodes } } }, {});
    const binding = { projectId: f.projectId, nodeId, segmentId, generationLogId: "late-log" };
    const child = f.db.createTask("actual-child", "canvas-video", { prompt: "in-flight input", params: { canvasInputHash: "original-hash" } },
        { parentTaskId: parent.id, canvasBinding: binding });
    f.db.updateTask(child.id, { status: "running" });
    f.db.applyCanvasProjectOperations(f.projectId, Number(get().revision), [{ type: "update_h3_segment", nodeId, segmentId,
        patch: { status: "loading", runtimeTaskId: child.id, parentTaskId: parent.id, prompt: "in-flight input" } }], { runtimeWrite: true });
    await setCurrent();
    assert.equal(live().runtimeTaskId, child.id); assert.equal(live().status, "loading");
    assert.equal(f.db.getTask(child.id)!.input.prompt, "in-flight input");
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const production = (await (await fetch(origin + "/drama/episodes/ep/production")).json()).production;
    const canvas = (await (await fetch(origin + "/canvas/projects/" + f.projectId)).json()).project;
    const selectedClip = canvas.nodes.find((n: any) => n.id === nodeId).metadata.segments.find((s: any) => s.id === segmentId);
    assert.equal(selectedClip.prompt, authoredPrompt);
    assert.equal(selectedClip.storyboardShots.find((s: any) => s.id === "s2").duration, 7);
    const restoredShot = production.draft.director.source.shots.find((s: any) => s.id === "s2");
    assert.equal(restoredShot.visual, "original action"); assert.equal(restoredShot.camera, "original camera");
    assert.deepEqual(restoredShot.utterance_refs, shot.utterance_refs);
    assert.ok(production.draft.director.source.utterances.some((u: any) => u.text === "原版对白"));

    const media = { url: "/media/video%3Alate", storageKey: "video:late", mimeType: "video/mp4" };
    const finished = f.db.updateTask(child.id, { status: finalStatus, progress: 1 });
    for (let n = 0; n < 2; n++) {
        const writer = n === 0 ? f.db : new BackendDatabase(path.join(f.directory, "db.sqlite"));
        try { assert.ok(writer.writeBackH3Task(writer.getTask(finished.id)!, binding, finalStatus === "succeeded" ? media : null)); }
        finally { if (writer !== f.db) writer.close(); }
        assert.equal(live().resultStorageKey, take.storageKey); assert.equal(live().generationLogId, take.generationLogId);
        assert.equal(live().prompt, authoredPrompt); assert.equal(live().status, "success"); assert.equal(live().runtimeTaskId, "");
        assert.equal(live().duration, 7); assert.equal(live().inputOutdated, false);
        assert.deepEqual(clips().find(s => s.id === siblingId), siblingBefore);
        assert.equal(live().results.filter((r: any) => r.taskId === child.id).length, finalStatus === "succeeded" ? 1 : 0);
    }
});
test("Studio restores a matching take without requiring generation, but does not certify altered settings", async t => {
    const f = await historyFixture(t), op = f.result("segment", "seg2", "video:freshness-history");
    const baseline = f.episode.get("ep"), group = baseline.draft.clipGroups[1];
    const shotSnapshot = archiveClipShots(baseline.draft.director!.source, group)!;
    const addr = { nodeId: op.nodeId, segmentId: group.segmentId! };
    const canvas = () => f.db.getCanvasProject(f.projectId)!;
    const active = () => (canvas().nodes as any[]).find(n => n.id === addr.nodeId).metadata.segments.find((c: any) => c.id === addr.segmentId);
    const patch = (values: object) => f.db.applyCanvasProjectOperations(f.projectId, Number(canvas().revision),
        [{ type: "update_h3_segment", ...addr, patch: values }], { runtimeWrite: true });
    const original = h3Prompt("The visitor returns.");
    patch({ prompt: original, noiseSeedMode: "fixed", seed: 123, noiseSeed: 123 });
    const planner = new H3RunPlanner(f.stores), derived = planner.projectWithDerivedStoryboard(f.projectId, canvas()).project!;
    const segmentIndex = (derived.nodes as any[]).find(n => n.id === addr.nodeId).metadata.segments.findIndex((c: any) => c.id === addr.segmentId);
    const cache = new H3RunPlanner(f.stores, { project: derived, defaults: planner.clips.defaults() }).clips;
    const { outputFingerprint } = cache.cacheState({ projectId: f.projectId }, { ...addr, segmentIndex }, {}, new Map());

    const parent = f.db.createTask("freshness-parent", "canvas-h3-run", { projectId: f.projectId,
        runPlan: { version: 1, project: derived, plans: [{ ...addr, segmentIndex, shotSnapshot }], defaults: planner.clips.defaults() } }, {});
    f.db.updateTask(parent.id, { status: "succeeded" });
    const childId = "history:seg2";
    f.db.db.prepare("UPDATE tasks SET params_json=? WHERE id=?").run(JSON.stringify({ parentTaskId: parent.id }), childId);
    f.db.db.prepare("UPDATE production_task_bindings SET task_id=? WHERE task_id=?").run(parent.id, childId);
    const event = { ...addr, childTaskId: childId, output: { storageKey: op.storageKey }, fingerprint: outputFingerprint };
    f.db.addTaskEvent(parent.id, "clip_completed", { ...event, childTaskId: "wrong-child", fingerprint: "b".repeat(64) });
    f.db.addTaskEvent(parent.id, "clip_completed", event);
    f.db.updateGenerationLog(op.generationLogId, { params: { submission: { authoredPrompt: original, shotSnapshot } } });

    const changed = structuredClone(baseline.draft);
    (changed.director!.source.shots as any[])[0].visual = "Other Clip changed";
    (changed.director!.source.shots as any[])[1].duration_frames = 144;
    (changed.director!.source.shots as any[])[1].visual = "Current edit of this Clip";
    changed.director!.sourceHash = directorHash(changed.director!.source);
    f.db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id='ep'").run(JSON.stringify(withoutDirectorProjection(changed)));
    patch({ prompt: h3Prompt("Something different."), duration: 6, storyboardShots: [{ id: "s2", duration: 6 }], inputOutdated: true,
        productionClipProjection: { ...active().productionClipProjection, sourceHash: changed.director!.sourceHash } });

    const app = express(); app.use(express.json()); registerDramaProductionRoutes(app, f.episode);
    const listener = app.listen(0, "127.0.0.1"); await once(listener, "listening");
    t.after(() => { listener.closeAllConnections(); listener.close(); });
    const url = "http://127.0.0.1:" + (listener.address() as { port: number }).port + "/drama/episodes/ep/production";
    const request = async (body?: object) => {
        const response = await fetch(url + (body ? "/ops" : ""), body ? { method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body) } : undefined);
        const receipt = await response.json();
        assert.equal(response.status, 200, JSON.stringify(receipt).slice(0, 1000));
        return receipt.production;
    };
    const select = () => request({ operationId: crypto.randomUUID(), expectedRevision: f.episode.get("ep").revision, ops: [{ ...op, canvasRevision: canvas().revision }] });
    const status = async () => (await request()).draft.director.source.segments.find((segment: any) => segment.id === op.targetId).state.videoStatus;
    await select();
    assert.equal(active().prompt, original);
    assert.equal(active().inputOutdated, false);
    assert.equal(active().cacheFingerprint, outputFingerprint);
    assert.equal(await status(), "ready");
    const restored = f.episode.get("ep").draft.director!;
    assert.notEqual(restored.sourceHash, baseline.draft.director!.sourceHash);
    assert.equal((restored.source.shots as any[])[0].visual, "Other Clip changed");
    assert.equal((restored.source.shots as any[])[1].duration_frames, 120);
    assert.deepEqual(observedSegmentLook(active().productionClipProjection, "no-per-shot-look"), { sourceHash: restored.sourceHash });

    // The old restore left its original source hash in the editor fallback.
    // Selecting the same take repairs metadata without picking a new video.
    patch({ productionClipProjection: { ...active().productionClipProjection, sourceHash: baseline.draft.director!.sourceHash } });
    await select();
    assert.equal(active().productionClipProjection.sourceHash, restored.sourceHash);
    const verifiedRevision = canvas().revision;
    await select();
    assert.equal(canvas().revision, verifiedRevision);

    patch({ seed: 321, noiseSeed: 321 });
    const mismatch = await select();
    assert.equal(active().prompt, original);
    assert.equal(active().cacheFingerprint, "");
    assert.equal(await status(), "unverified");
    assert.match(mismatch.writeDiagnostics[0].message, /没有通过该版本的输入核对/);
    assert.equal(h3SegmentCompleted(active()), false, "manual selection is not proof for skip-completed");
    assert.equal(h3SourceMediaProblem(active(), () => true), undefined, "a restored take is still archived media that a dependent Clip can continue from");

    patch({ seed: 123, noiseSeed: 123 });
    const archived = f.db.getGenerationLog(op.generationLogId)!;
    f.db.updateGenerationLog(archived.id, { params: { submission: { ...archived.params.submission as object,
        editableReferences: [{ token: "Picture 1", storageKey: "image:historical-outfit", role: "character_identity" }],
    } } });
    patch({ productionClipProjection: { ...active().productionClipProjection, sourceHash: baseline.draft.director!.sourceHash } });
    const changedReference = await select();
    assert.equal(await status(), "stale");
    assert.match(changedReference.writeDiagnostics[0].message, /参考素材与历史版本不同/);
    assert.deepEqual(observedSegmentLook(active().productionClipProjection, "no-per-shot-look"), { sourceHash: restored.sourceHash },
        "valid present-day look selectors remain editable even if the video has mismatched historical references");
    f.db.updateGenerationLog(archived.id, { params: archived.params });
    await select();
    assert.equal(await status(), "ready");
    const beforeEdit = canvas();
    f.db.applyCanvasProjectOperations(f.projectId, Number(beforeEdit.revision), [
        { type: "update_h3_segment", ...addr, patch: { prompt: h3Prompt("Later real user edit.") } },
    ]);
    assert.notEqual(await status(), "ready", "later actual input edits still invalidate the selected take");
});

test("canvas snapshot history selects into an unpublished draft and preserves published history", async t => {
    for (const withoutPublished of [false, true]) {
        const f = await historyFixture(t), op = f.result("segment", "seg2", `video:canvas-${withoutPublished}`);
        const task = f.db.getTask("history:seg2")!;
        f.db.db.prepare("UPDATE tasks SET input_json=? WHERE id=?").run(JSON.stringify({ ...task.input, params: { canvasInputHash: "a".repeat(64), canvasInputDefaults: {}, canvasProductionTarget: { inputBasis: "canvas", projectId: f.projectId, nodeId: op.nodeId, kind: "segment", owner: { kind: "episode", id: "ep" } } } }), task.id);
        const before = f.episode.get("ep");
        const changed = structuredClone(before.draft);
        (changed.director!.source as any).shots[0].visual += " current draft edit";
        changed.director!.sourceHash = directorHash(changed.director!.source);
        f.db.db.prepare("UPDATE episode_productions SET draft_json=?, published_json=?, published_version=? WHERE episode_id=?").run(JSON.stringify(withoutDirectorProjection(changed)), withoutPublished ? null : JSON.stringify(withoutDirectorProjection(before.published!)), withoutPublished ? 0 : before.publishedVersion, "ep");
        const current = f.episode.get("ep"), immutableTask = f.db.getTask(task.id);
        const request = { operationId: "select-canvas-snapshot", expectedRevision: current.revision, ops: [op] };
        assert.equal((await f.episode.preflight("ep", { action: "edit", request })).valid, true);
        const selected = await f.episode.edit("ep", request);
        assert.equal(selected.draft.clipGroups[1].selectedResult?.generationLogId, op.generationLogId);
        assert.equal(selected.draft.clipGroups[1].inputOutdated, false);
        assert.deepEqual(selected.published, current.published);
        assert.equal(selected.publishedVersion, current.publishedVersion);
        assert.deepEqual(selected.draft.director!.source, current.draft.director!.source);
        assert.deepEqual(f.db.getTask(task.id), immutableTask);
        assert.equal((await f.episode.edit("ep", request)).replayed, true);
    }
});

test("manual legacy history selection works after draft edits without snapshot or publication", async t => {
    for (const withoutPublished of [false, true]) {
        const f = await historyFixture(t), op = f.result("segment", "seg2", "video:legacy");
        const before = f.episode.get("ep");
        const changed = structuredClone(before.draft); (changed.director!.source as any).shots[0].visual += " current draft edit"; changed.director!.sourceHash = directorHash(changed.director!.source);
        f.db.db.prepare("UPDATE episode_productions SET draft_json=?, published_json=?, published_version=? WHERE episode_id=?").run(JSON.stringify(withoutDirectorProjection(changed)), withoutPublished ? null : JSON.stringify(withoutDirectorProjection(before.published!)), withoutPublished ? 0 : before.publishedVersion, "ep");
        const current = f.episode.get("ep"), originalTask = f.db.getTask("history:seg2");
        const request = { operationId: "select-legacy-history", expectedRevision: current.revision, ops: [op] };
        assert.equal((await f.episode.preflight("ep", { action: "edit", request })).valid, true);
        const selected = await f.episode.edit("ep", request);
        assert.equal(selected.draft.clipGroups[1].selectedResult?.generationLogId, op.generationLogId);
        assert.equal(selected.draft.clipGroups[1].inputOutdated, false);
        assert.deepEqual(selected.published, current.published);
        assert.equal(selected.publishedVersion, current.publishedVersion);
        assert.deepEqual(selected.draft.director!.source, current.draft.director!.source);
        assert.deepEqual(f.db.getTask("history:seg2"), originalTask);
        assert.equal((await f.episode.edit("ep", request)).replayed, true);
    }
});

test("canvas keyframe history selects without publication and keeps review pending", async t => {
    const f = await historyFixture(t), op = f.result("keyframe", "s1", "image:canvas-frame");
    const task = f.db.getTask("history:s1")!;
    f.db.db.prepare("UPDATE tasks SET input_json=? WHERE id=?").run(JSON.stringify({ ...task.input, params: { canvasInputHash: "a".repeat(64), canvasInputDefaults: {}, canvasProductionTarget: { inputBasis: "canvas", projectId: f.projectId, nodeId: op.nodeId, kind: "keyframe", owner: { kind: "episode", id: "ep" } } } }), task.id);
    f.db.db.prepare("UPDATE episode_productions SET published_json=NULL, published_version=0 WHERE episode_id=?").run("ep");
    const current = f.episode.get("ep");
    const selected = await f.episode.edit("ep", { operationId: "select-canvas-frame", expectedRevision: current.revision, ops: [op] });
    assert.equal(selected.draft.keyframes.s1.storageKey, op.storageKey);
    assert.equal(selected.draft.keyframeReviews.s1, undefined);
    assert.equal(selected.published, null);
    assert.equal(selected.publishedVersion, 0);
});

async function batchHistoryFixture(t: test.TestContext, kind: "asset" | "keyframe" | "segment", withSnapshot = true) {
    const f = await historyFixture(t), targetId = kind === "segment" ? "seg2" : kind === "keyframe" ? "s1" : "ROLE";
    const op = f.result(kind, targetId, `media:batch-${kind}`), current = f.episode.get("ep");
    const childId = `history:${targetId}`, child = f.db.getTask(childId)!;
    const parent = f.db.createTask("history-batch-parent", "canvas-h3", { projectId: f.projectId, nodeId: op.nodeId, segmentId: child.segmentId }, {});
    f.db.updateTask(parent.id, { status: "succeeded" });
    f.db.db.prepare("UPDATE tasks SET params_json=? WHERE id=?").run(JSON.stringify({ parentTaskId: parent.id }), childId);
    f.db.db.prepare("DELETE FROM production_task_bindings WHERE task_id=?").run(childId);
    const entry = { kind: kind === "segment" ? "h3" : "image", id: `${kind === "keyframe" ? "frame" : kind}:${targetId}`, taskId: parent.id, projectId: f.projectId, nodeId: op.nodeId, segmentId: child.segmentId, status: "succeeded" };
    f.db.db.prepare(`INSERT INTO episode_production_batches
        (run_id,episode_id,idempotency_key,request_hash,version,source_revision,status,targets_json,plan_json,settings_json,submitted_json,created_at,updated_at,execution_snapshot_json)
        VALUES ('history-batch','ep','history-batch','fixture',?,?,'succeeded','[]','{}','{}',?,?,?,?)`)
        .run(current.publishedVersion, current.revision, JSON.stringify([entry]), current.updatedAt, current.updatedAt, withSnapshot ? JSON.stringify({ sourceHash: current.draft.director!.sourceHash }) : null);
    return { ...f, op, entry, parent, childId };
}

test("batch history selects exact successful child media without a native binding and preserves provenance", async t => {
    for (const kind of ["segment", "keyframe", "asset"] as const) for (const withSnapshot of [true, false]) {
        const f = await batchHistoryFixture(t, kind, withSnapshot), before = f.episode.get("ep");
        const originalTask = f.db.getTask(f.childId), originalBatch = f.episode.getBatch("ep", "history-batch");
        const changed = structuredClone(before.draft); (changed.director!.source as any).shots[0].visual += " current draft edit"; changed.director!.sourceHash = directorHash(changed.director!.source);
        f.db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id='ep'").run(JSON.stringify(withoutDirectorProjection(changed)));
        const request = { operationId: "select-batch-history", expectedRevision: before.revision, ops: [f.op] };
        const canvasBefore = f.db.getCanvasProject(f.projectId);
        assert.equal((await f.episode.preflight("ep", { action: "edit", request })).valid, true);
        assert.deepEqual(f.db.getCanvasProject(f.projectId), canvasBefore);
        const selected = await f.episode.edit("ep", request);
        const result = kind === "segment" ? selected.draft.clipGroups[1] : selected.draft.director!.assets[kind === "keyframe" ? "FRAME" : "ROLE"];
        const provenance = result.selectedResult as { taskId: string; sourceHash: string };
        assert.equal(provenance.taskId, f.parent.id);
        assert.equal(provenance.sourceHash, before.draft.director!.sourceHash);
        assert.equal(result.inputOutdated, kind !== "segment");
        assert.deepEqual(selected.published, before.published);
        assert.deepEqual(f.db.getTask(f.childId), originalTask);
        assert.deepEqual(f.episode.getBatch("ep", "history-batch"), originalBatch);
        assert.equal(f.db.db.prepare("SELECT COUNT(*) AS count FROM production_task_bindings").get()!.count, 0);
        assert.equal((await f.episode.edit("ep", request)).replayed, true);
    }
});

test("formal video history accepts bare target IDs in both batch and versioned run receipts", async t => {
    for (const storage of ["batch", "run"]) {
        const f = await batchHistoryFixture(t, "segment"), before = f.episode.get("ep");
        const submitted = JSON.stringify([{ ...f.entry, id: f.op.targetId }]);
        if (storage === "batch") {
            f.db.db.prepare("UPDATE episode_production_batches SET submitted_json=? WHERE run_id='history-batch'").run(submitted);
        } else {
            f.db.db.prepare("DELETE FROM episode_production_batches WHERE run_id='history-batch'").run();
            f.db.db.prepare(`INSERT OR REPLACE INTO episode_production_runs
                (episode_id,version,status,plan_json,submitted_json,updated_at) VALUES ('ep',?,'succeeded','{}',?,?)`)
                .run(before.publishedVersion, submitted, before.updatedAt);
        }
        const selected = await f.episode.edit("ep", { operationId: crypto.randomUUID(), expectedRevision: before.revision, ops: [f.op] });
        assert.equal(selected.draft.clipGroups[1].selectedResult?.generationLogId, f.op.generationLogId);
        assert.equal(selected.draft.clipGroups[1].selectedResult?.sourceHash, before.draft.director!.sourceHash);
    }
});

test("H3 batch history requires the exact frozen owner, Clip and successful child", async t => {
    const f = await historyFixture(t);
    const op = f.result("segment", "seg2", "video:orphan");
    const childId = "history:seg2", segmentId = f.db.getTask(childId)!.segmentId!;
    f.db.db.prepare("DELETE FROM production_task_bindings WHERE task_id=?").run(childId);
    for (const variant of ["owner", "clip", "child", "wrong-output", "wrong-event-child", "valid", "completed"]) {
        const parent = f.db.createTask("parent-" + variant, "canvas-h3-run", {
            projectId: f.projectId, runPlan: { version: 1,
                plans: [{ nodeId: op.nodeId, segmentId, numbering: { segmentId: op.targetId } }],
                project: { nodes: [{ id: op.nodeId, metadata: {
                    productionOwnerKind: "episode", productionOwnerId: variant === "owner" ? "ep2" : "ep",
                    segments: [{ id: variant === "clip" ? "wrong" : segmentId,
                        productionClipProjection: { targetId: op.targetId, sourceHash: "previous" } }],
                } }] },
            },
        }, {});
        const hasReceipt = variant === "completed" || variant.startsWith("wrong-");
        f.db.updateTask(parent.id, { status: hasReceipt ? "succeeded" : "cancelled", result: { currentChildTaskId: variant === "valid" || variant === "owner" || variant === "clip" ? childId : "other" } });
        if (hasReceipt) f.db.addTaskEvent(parent.id, "clip_completed", {
            nodeId: op.nodeId, segmentId, childTaskId: variant === "wrong-event-child" ? "other" : childId,
            output: { storageKey: variant === "wrong-output" ? "video:wrong" : op.storageKey },
        });
        f.db.db.prepare("UPDATE tasks SET params_json=? WHERE id=?").run(JSON.stringify({ parentTaskId: parent.id }), childId);
        const request = { operationId: crypto.randomUUID(), expectedRevision: f.episode.get("ep").revision,
            ops: [{ ...op, canvasRevision: Number(f.db.getCanvasProject(f.projectId)!.revision) }] };
        if (variant !== "valid" && variant !== "completed") {
            await assert.rejects(async () => await f.episode.edit("ep", request), /历史任务不属于/);
            continue;
        }
        const selected = await f.episode.edit("ep", request);
        assert.equal(selected.draft.clipGroups[1].selectedResult?.generationLogId, op.generationLogId);
        assert.equal(selected.draft.clipGroups[1].inputOutdated, false);
        assert.equal((await f.episode.edit("ep", request)).replayed, true);
    }
});

test("batch history rejects wrong owner, task, target, node, Clip and kind without changing the canvas", async t => {
    const f = await batchHistoryFixture(t, "segment"), before = f.episode.get("ep"), canvasBefore = f.db.getCanvasProject(f.projectId);
    for (const patch of [{ taskId: "other-task" }, { id: "segment:seg1" }, { projectId: "other-project" }, { nodeId: "other-node" }, { segmentId: "other-clip" }, { kind: "image" }]) {
        f.db.db.prepare("UPDATE episode_production_batches SET submitted_json=? WHERE run_id='history-batch'").run(JSON.stringify([{ ...f.entry, ...patch }]));
        await assert.rejects(async () => await f.episode.edit("ep", { operationId: crypto.randomUUID(), expectedRevision: before.revision, ops: [f.op] }), /历史任务不属于/);
        assert.deepEqual(f.episode.get("ep"), before); assert.deepEqual(f.db.getCanvasProject(f.projectId), canvasBefore);
    }
    f.db.db.prepare("UPDATE episode_production_batches SET episode_id='ep2', submitted_json=? WHERE run_id='history-batch'").run(JSON.stringify([f.entry]));
    await assert.rejects(async () => await f.episode.edit("ep", { operationId: "wrong-batch-owner", expectedRevision: before.revision, ops: [f.op] }), /历史任务不属于/);
});

test("history selection restores exact dispatcher takes without a production binding, and completed native takes with a lingering submitted binding", async t => {
    const f = await historyFixture(t);
    const before = f.episode.get("ep"), group = before.draft.clipGroups[1];
    const a = f.result("segment", "seg2", "video:history-a", "legacy-dispatch");
    const b = f.result("segment", "seg2", "video:history-b", "lagging-native");
    const prompt = "The archived authored H3 prompt.";
    const snapshot = { version: 1, targetId: "seg2", fpsNum: 24, fpsDen: 1, shots: [
        { id: "s2", frames: 144, content: { title: "Take A", visual: "Original arrangement", camera: "pan" } },
    ] };
    const taskBinding = { projectId: f.projectId, nodeId: a.nodeId, segmentId: group.segmentId, generationLogId: a.generationLogId };
    f.db.db.prepare("UPDATE tasks SET kind='canvas-video', params_json=? WHERE id='legacy-dispatch'").run(JSON.stringify({ canvasBinding: taskBinding }));
    f.db.db.prepare("DELETE FROM production_task_bindings WHERE task_id='legacy-dispatch'").run();
    f.db.db.prepare("UPDATE production_task_bindings SET status='submitted' WHERE task_id='lagging-native'").run();
    const setSubmission = (snap: object, numbering: string) => f.db.updateGenerationLog(a.generationLogId, { params: { submission: {
        authoredPrompt: prompt, shotSnapshot: snap, numbering: { segmentId: numbering },
    } } });
    const select = (op: typeof a) => f.episode.edit("ep", { operationId: crypto.randomUUID(), expectedRevision: f.episode.get("ep").revision,
        ops: [{ ...op, canvasRevision: Number(f.db.getCanvasProject(f.projectId)!.revision) }] });
    setSubmission(snapshot, "seg1");
    await assert.rejects(async () => await select(a), /历史任务不属于/);
    setSubmission(snapshot, "seg2");
    f.db.db.prepare("UPDATE tasks SET params_json=? WHERE id='legacy-dispatch'").run(JSON.stringify({
        canvasBinding: { ...taskBinding, generationLogId: b.generationLogId },
    }));
    await assert.rejects(async () => await select(a), /历史任务不属于/);
    f.db.db.prepare("UPDATE tasks SET params_json=? WHERE id='legacy-dispatch'").run(JSON.stringify({ canvasBinding: taskBinding }));
    assert.equal((await select(b)).draft.clipGroups[1].selectedResult?.generationLogId, b.generationLogId);
    const selected = await select(a);
    const physical = (f.db.getCanvasProject(f.projectId)!.nodes as any[]).find(node => node.id === a.nodeId).metadata.segments
        .find((item: any) => item.id === group.segmentId);
    assert.equal(physical.resultStorageKey, a.storageKey);
    assert.equal(physical.prompt, prompt);
    const shot = (selected.draft.director!.source.shots as any[]).find(item => item.id === "s2");
    assert.equal(shot.visual, "Original arrangement");
    assert.equal(shot.camera, "pan");
    assert.equal(shot.duration_frames, 144);
    assert.equal(f.db.db.prepare("SELECT status FROM production_task_bindings WHERE task_id='lagging-native'").get()?.status, "submitted");
});

test("Studio HTTP restores the exact legacy unnumbered H3 take and rejects conflicting provenance", async t => {
    const f = await historyFixture(t), op = f.result("segment", "seg2", "video:legacy-18");
    const childId = "history:seg2", segmentId = f.db.getTask(childId)!.segmentId!;
    f.db.db.prepare("DELETE FROM production_task_bindings WHERE task_id=?").run(childId);
    const server = express(); server.use(express.json()); registerDramaProductionRoutes(server, f.episode);
    const listener = server.listen(0, "127.0.0.1"); await once(listener, "listening");
    t.after(() => { listener.closeAllConnections(); listener.close(); });
    const url = `http://127.0.0.1:${(listener.address() as { port: number }).port}/drama/episodes/ep/production/ops`;
    const current = () => f.episode.get("ep");
    const active = () => (f.db.getCanvasProject(f.projectId)!.nodes as any[]).find(n => n.id === op.nodeId).metadata.segments.find((c: any) => c.id === segmentId);
    const binding = { projectId: f.projectId, nodeId: op.nodeId, segmentId, generationLogId: op.generationLogId };
    const snapshot = { version: 1, targetId: op.targetId, fpsNum: 24, fpsDen: 1, shots: [{ id: "s2", frames: 144,
        content: { title: "Archived title", visual: "V18 frozen shot", camera: "pan" } }] };
    const variants = ["foreign-episode", "foreign-project", "other-clip", "wrong-number", "duplicate-plan", "foreign-native-binding",
        "missing-receipt", "foreign-log", "wrong-child", "wrong-key", "legacy-v18", "legacy-input-owner", "partial-child-binding", "no-shot-text"];
    for (const variant of variants) {
        const before = current(), canvasBefore = f.db.getCanvasProject(f.projectId)!;
        const parentId = "h3-" + variant;
        const inputOnly = variant === "legacy-input-owner";
        const child = f.db.getTask(childId)!;
        const dispatchBinding = variant === "foreign-log" ? { ...binding, generationLogId: "other" }
            : variant === "partial-child-binding" ? { generationLogId: op.generationLogId } : binding;
        f.db.db.prepare("UPDATE tasks SET kind='canvas-video',input_json=?,params_json=? WHERE id=?").run(
            JSON.stringify({ ...child.input, parentTaskId: inputOnly ? parentId : undefined }),
            JSON.stringify(inputOnly ? {} : { parentTaskId: parentId, canvasBinding: dispatchBinding }), childId);
        const clip = { id: segmentId, prompt: "Archived " + variant, sourceShotId: "s2", duration: 6, storyboardShots: [{ id: "s2", duration: 6 }],
            productionClipProjection: { targetId: variant === "other-clip" ? "seg1" : op.targetId, sourceHash: "historical-source" } };
        const plan = { nodeId: op.nodeId, segmentId, numbering: variant === "wrong-number" ? { segmentId: "seg1" } : null,
            shotSnapshot: variant === "no-shot-text" ? undefined : snapshot };
        f.db.createTask(parentId, "canvas-h3-run", { projectId: variant === "foreign-project" ? "foreign" : f.projectId,
            runPlan: { version: 1, plans: variant === "duplicate-plan" ? [plan, plan] : [plan],
                project: { nodes: [{ id: op.nodeId, metadata: { productionOwnerKind: "episode",
                    productionOwnerId: variant === "foreign-episode" ? "other" : "ep", segments: [clip] } }] } } }, {});
        f.db.updateTask(parentId, { status: "succeeded" });
        if (variant !== "missing-receipt") f.db.addTaskEvent(parentId, "clip_completed", {
            nodeId: op.nodeId, segmentId, childTaskId: variant === "wrong-child" ? "other" : childId,
            output: { storageKey: variant === "wrong-key" ? "video:other" : op.storageKey },
        });
        if (variant === "foreign-native-binding") f.db.db.prepare("INSERT INTO production_task_bindings(task_id,owner_kind,owner_id,version,source_hash,target_kind,target_id,project_id,node_id,targets_json,status) VALUES (?,'episode','different',1,'h','segment',?,?,?,'[]','bound')").run(parentId,op.targetId,f.projectId,op.nodeId);
        const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ expectedRevision: before.revision, operationId: crypto.randomUUID(), ops: [{ ...op, canvasRevision: canvasBefore.revision }] }) });
        const body = await response.json();
        if (!["legacy-v18", "legacy-input-owner", "partial-child-binding", "no-shot-text"].includes(variant)) {
            assert.equal(response.status, 400, variant);
            assert.deepEqual(current(), before, variant);
            assert.deepEqual(f.db.getCanvasProject(f.projectId), canvasBefore, variant);
            continue;
        }
        assert.equal(response.status, 200, variant + ": " + JSON.stringify(body).slice(0, 1000));
        assert.equal(active().prompt, clip.prompt); assert.equal(active().resultStorageKey, op.storageKey);
        const shot = (current().draft.director!.source.shots as any[]).find(s => s.id === "s2");
        assert.equal(shot.duration_frames, 144);
        assert.equal(shot.camera, "pan"); assert.equal(shot.visual, "V18 frozen shot");
        const restored = current().draft.clipGroups.find(g => g.id === op.targetId)?.selectedResult;
        assert.equal(restored?.generationLogId, op.generationLogId); assert.equal(restored?.taskId, parentId);
        const incomplete = body.production.writeDiagnostics?.some((warning: any) => warning.code === "HISTORY_INPUT_SNAPSHOT_INCOMPLETE") === true;
        assert.equal(incomplete, true, "legacy v1 content and timing-only archives cannot attest complete shot/dialogue restoration");
    }
});

test("batch history resolves a shared parent by exact Clip and rolls back a mixed-operation failure", async t => {
    const f = await batchHistoryFixture(t, "segment"), before = f.episode.get("ep"), canvasBefore = f.db.getCanvasProject(f.projectId);
    const entries = [{ ...f.entry, id: "segment:seg1", segmentId: before.draft.clipGroups[0].segmentId }, f.entry];
    f.db.db.prepare("UPDATE episode_production_batches SET submitted_json=? WHERE run_id='history-batch'").run(JSON.stringify(entries));
    const originalBatch = f.episode.getBatch("ep", "history-batch");
    const failed = { operationId: "failed-batch-history", expectedRevision: before.revision, ops: [f.op, { type: "bind_director_asset", assetId: "MISSING", nodeId: "missing" }] };
    await assert.rejects(async () => await f.episode.edit("ep", failed), /MISSING/);
    assert.deepEqual(f.episode.get("ep"), before); assert.deepEqual(f.db.getCanvasProject(f.projectId), canvasBefore);
    assert.deepEqual(f.episode.getBatch("ep", "history-batch"), originalBatch);
    assert.equal(f.db.getCanvasOperationReceipt(f.projectId, "failed-batch-history:result:segment:seg2").committed, false);
    const selected = await f.episode.edit("ep", { operationId: "shared-parent-history", expectedRevision: before.revision, ops: [f.op] });
    assert.equal(selected.draft.clipGroups[0].selectedResult, undefined);
    assert.equal(selected.draft.clipGroups[1].selectedResult?.generationLogId, f.op.generationLogId);
});

test("archived H3 video results return to their scene Clips with original task provenance and no new task", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const d = director();
    Object.values(d.shotInputs).forEach(input => { input.assetIds = []; input.keyframePolicy = "none"; delete input.keyframeAssetId; });
    d.sourceHash = directorHash(d.source);
    d.artifacts = d.artifacts.map(artifact => ({ ...artifact, sourceHash: d.sourceHash, receipt: { ...artifact.receipt, sourceHash: d.sourceHash } }));
    save(f.episode, "ep", d);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const prepared = await runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1", "segment:seg2"], "prepare-scene-video-targets");
    const targetGroup = prepared.draft.clipGroups.find(group => group.id === "seg1")!;
    const targetNodeId = targetGroup.nodeId!, segmentId = targetGroup.segmentId!;
    const targetNode = (f.db.getCanvasProject(projectId)!.nodes as any[]).find(node => node.id === targetNodeId)!;
    const targetClip = structuredClone(targetNode.metadata.segments.find((segment: any) => segment.id === segmentId));
    assert.ok(targetClip.productionClipProjection);


    const oldNodeId = targetNodeId, storageKey = "video:restored-scene-result";
    const filePath = path.join(f.directory, "restored-scene-result.mp4"); fs.writeFileSync(filePath, "verified archived video bytes");
    f.db.upsertMediaFile({ storageKey, filePath, mimeType: "video/mp4", bytes: fs.statSync(filePath).size, width: 16, height: 9, durationMs: 5000, createdAt: new Date().toISOString() });
    const task = f.db.createTask("archived-scene-result-task", "comfyui:minimax-h3", { projectId, nodeId: oldNodeId, segmentId }, { model: "fixture" });
    f.db.updateTask(task.id, { status: "succeeded", result: { media: [{ storageKey, mimeType: "video/mp4" }] } });
    const oldLog = f.db.createGenerationLog({ projectId, nodeId: oldNodeId, segmentId, status: "success", platform: "h3", model: "fixture", runtimeTaskId: task.id, references: [], inputCounts: {}, startedAt: new Date().toISOString(), durationMs: 0, outputs: [{ storageKey, mimeType: "video/mp4" }], params: {} });
    const oldClip = { ...targetClip, status: "success", progress: 1, result: `/media/${encodeURIComponent(storageKey)}`, resultStorageKey: storageKey, results: [{ url: `/media/${encodeURIComponent(storageKey)}`, storageKey, mimeType: "video/mp4" }] };
    let project = f.db.getCanvasProject(projectId)!;
    f.db.applyCanvasProjectOperations(projectId, Number(project.revision), [
        { type: "update_node", id: oldNodeId, metadata: { productionArchiveLabel: "旧版 H3 Clips；保留原视频、结果和任务历史" } },
        { type: "update_h3_segment", nodeId: oldNodeId, segmentId, patch: oldClip },
    ], { runtimeWrite: true });
    const published = await publish(f.episode, "ep");
    assert.equal(published.published!.clipGroups.find(group => group.id === targetGroup.id)!.nodeId, oldNodeId);
    const beforeMove = f.episode.get("ep");
    await f.episode.edit("ep", { operationId: "move-seg1-to-current-room", expectedRevision: beforeMove.revision,
        ops: [{ type: "patch_director_source", entity: "shot", id: "s1", patch: { source_scene_id: "night" } }] });
    project = f.db.getCanvasProject(projectId)!;
    f.db.applyCanvasProjectOperations(projectId, Number(project.revision), [{ type: "update_h3_segment", nodeId: oldNodeId, segmentId,
        patch: { productionClipProjection: null } }], { runtimeWrite: true });
    project = f.db.getCanvasProject(projectId)!;
    const currentSceneNode = (project.nodes as any[]).find(node => node.id !== oldNodeId && node.metadata?.productionSceneId === "night" && Array.isArray(node.metadata?.segments))!;
    f.db.applyCanvasProjectOperations(projectId, Number(project.revision), [{ type: "add_h3_segment", nodeId: currentSceneNode.id, segment: structuredClone(targetClip) }], { runtimeWrite: true });
    let current = f.episode.get("ep"); project = f.db.getCanvasProject(projectId)!;
    const activeNodeId = current.draft.clipGroups.find(group => group.id === targetGroup.id)!.nodeId!;
    assert.notEqual(activeNodeId, oldNodeId);
    const oldNodeBefore = (project.nodes as any[]).find(node => node.id === oldNodeId), oldClipBefore = structuredClone(oldNodeBefore.metadata.segments[0]);
    const oldTaskBefore = f.db.getTask(task.id);
    const request = { operationId: "restore-archived-scene-results", expectedRevision: current.revision, ops: [{ type: "restore_archived_scene_results", sourceNodeId: oldNodeId, expectedCanvasRevision: Number(project.revision) }] };
    assert.equal((await f.episode.preflight("ep", { action: "edit", request })).valid, true);
    assert.deepEqual(f.db.getCanvasProject(projectId), project, "restore preflight must not change the canvas");
    const restored = await f.episode.edit("ep", request);
    const after = f.db.getCanvasProject(projectId)!, nodes = after.nodes as any[];
    const activeNode = nodes.find(node => node.id === activeNodeId), activeClip = activeNode.metadata.segments.find((segment: any) => segment.id === segmentId);
    const archiveNode = nodes.find(node => node.id === oldNodeId);
    assert.equal(restored.publishedVersion, published.publishedVersion, "restoring draft playback must not republish or rewrite the published mapping");
    assert.equal(activeClip.status, "success"); assert.equal(activeClip.resultStorageKey, storageKey);
    assert.equal(activeClip.archivedResultOrigin.generationLogId, oldLog.id);
    assert.equal(restored.draft.clipGroups.find(group => group.id === targetGroup.id)!.selectedResult?.sourceNodeId, oldNodeId);
    assert.deepEqual(archiveNode.metadata.segments[0], oldClipBefore, "archived source output stays unchanged");
    assert.deepEqual(f.db.getTask(task.id), oldTaskBefore);
    assert.deepEqual(f.db.getGenerationLog(oldLog.id), oldLog);
    assert.equal(f.stores.tasks.list().length, 1, "restoration does not create a generation task");
    assert.equal((await f.episode.edit("ep", request)).replayed, true);
    assert.deepEqual(f.db.getCanvasProject(projectId), after);
});
async function approve(f: ReturnType<typeof fixture>, projectId: string, revision: number) {
    const storageKey = `image:role-${revision}`, filePath = path.join(f.directory, `role-${revision}.png`);
    fs.writeFileSync(filePath, Buffer.from(`reference bytes ${revision}`));
    f.db.upsertMediaFile({ storageKey, filePath, bytes: fs.statSync(filePath).size, mimeType: "image/png", width: 8, height: 8, durationMs: null, createdAt: new Date().toISOString() });
    const sha256 = crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
    const project = f.db.getCanvasProject(projectId)!;
    const exists = (project.nodes as any[]).some(node => node.id === "role");
    f.db.applyCanvasProjectOperations(projectId, Number(project.revision), [exists ? { type: "update_node", id: "role", metadata: { storageKey } } : { type: "add_node", id: "role", nodeType: "image", title: "Character", position: { x: 0, y: 0 }, width: 300, height: 300, metadata: { storageKey } }]);
    const d = director(); d.assets.ROLE = { nodeId: "role", version: "v1", status: "generated", storageKey, sha256 };
    save(f.shared, projectId, d); const published = await publish(f.shared, projectId);
    const current = f.shared.get(projectId);
    const review = { operationId: crypto.randomUUID(), expectedRevision: current.revision, ops: [{ type: "review_director_asset", assetId: "ROLE", nodeId: "role", version: published.publishedVersion, sourceHash: d.sourceHash, storageKey, sha256, verdict: "approved", evidence: "Reviewed exact archived image" }] };
    assert.equal((await f.shared.preflight(projectId, { action: "edit", request: review })).valid, true);
    const before = listApprovedSharedAssets(f.db, "drama").length;
    assert.equal(listApprovedSharedAssets(f.db, "drama").length, before, "preflight does not publish shared versions");
    await f.shared.edit(projectId, review);
    const reviewed = f.shared.get(projectId).published!.director!;
    registerSharedAssetVersion(f.db, projectId, published.publishedVersion, "ROLE", reviewed);
    return listApprovedSharedAssets(f.db, "drama")[0];
}

test("first target preparation creates only the unbound episode canvas and replays its receipt", async t => {
    const f = fixture(t); seedUnboundEpisode(f);
    let submitted = 0;
    const runner = new EpisodeProductionRunner(f.episode, f.stores, { start() { submitted++; throw new Error("No generation"); } } as unknown as CanvasGenerationService);
    const revision = f.episode.get("ep").revision;
    assert.equal(f.db.getDramaEpisode("ep")!.canvasId, null);
    const prepared = await runner.prepareTargets("ep", revision, ["asset:ROLE"], "first-unbound");
    const canvasId = f.db.getDramaEpisode("ep")!.canvasId!;
    assert.ok(canvasId); assert.ok(prepared.layoutReceipt);
    const project = structuredClone(f.db.getCanvasProject(canvasId));
    assert.equal((await runner.prepareTargets("ep", revision, ["asset:ROLE"], "first-unbound")).replayed, true);
    assert.deepEqual(f.db.getCanvasProject(canvasId), project);
    assert.equal(submitted, 0);
    await assert.rejects(() => runner.prepareTargets("ep", prepared.revision, ["scene:morning"], "first-unbound"), /operationId/);
});

test("first target preparation rejects invalid requests before reserving an operation or creating a canvas", async t => {
    const f = fixture(t); seedUnboundEpisode(f);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const revision = f.episode.get("ep").revision;
    for (const [index, targets] of [["ROLE"], ["unknown:ROLE"], ["scene:missing"], ["frame:missing"], ["asset:missing"]].entries()) {
        const operationId = "invalid-unbound-" + index;
        await assert.rejects(() => runner.prepareTargets("ep", revision, targets, operationId));
        assert.equal(f.db.db.prepare("SELECT 1 FROM production_preparations WHERE operation_id=?").get(operationId), undefined);
        assert.equal(f.db.getDramaEpisode("ep")!.canvasId, null);
    }
    await assert.rejects(() => runner.prepareTargets("ep", revision - 1, ["asset:ROLE"], "stale-unbound"));
    assert.equal(f.db.getDramaEpisode("ep")!.canvasId, null);
});

test("first target preparation recovers an accepted layout failure on the same seeded canvas", async t => {
    const f = fixture(t); seedUnboundEpisode(f);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const revision = f.episode.get("ep").revision, original = f.episode.ensureLayoutPlan.bind(f.episode);
    f.episode.ensureLayoutPlan = () => { throw new Error("injected layout failure"); };
    await assert.rejects(() => runner.prepareTargets("ep", revision, ["asset:ROLE"], "recover-unbound"), /injected/);
    const canvasId = f.db.getDramaEpisode("ep")!.canvasId;
    assert.ok(canvasId);
    f.episode.ensureLayoutPlan = original;
    assert.ok((await runner.prepareTargets("ep", revision, ["asset:ROLE"], "recover-unbound")).layoutReceipt);
    assert.equal(f.db.getDramaEpisode("ep")!.canvasId, canvasId);
});

test("first target preparation preserves foreign seeds and refuses missing fixed bindings", async t => {
    const f = fixture(t); seedUnboundEpisode(f);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const seedId = "production-episode-" + crypto.createHash("sha256").update("ep").digest("hex").slice(0, 24);
    f.db.createCanvasProject({ id: seedId, title: "User canvas", nodes: [], connections: [] });
    const foreign = structuredClone(f.db.getCanvasProject(seedId));
    await assert.rejects(() => runner.prepareTargets("ep", f.episode.get("ep").revision, ["asset:ROLE"], "foreign-seed"), /身份冲突/);
    assert.deepEqual(f.db.getCanvasProject(seedId), foreign);
    assert.equal(f.db.getDramaEpisode("ep")!.canvasId, null);
    f.db.createCanvasProject({ id: "missing-original", title: "Original bound canvas", nodes: [], connections: [] });
    f.db.updateDramaEpisode("ep", { canvasId: "missing-original" });
    const originalGet = f.db.getCanvasProject.bind(f.db);
    f.db.getCanvasProject = id => id === "missing-original" ? null : originalGet(id);
    await assert.rejects(() => runner.prepareTargets("ep", f.episode.get("ep").revision, ["asset:ROLE"], "missing-fixed"), /恢复原画布/);
    assert.equal(f.db.db.prepare("SELECT 1 FROM production_preparations WHERE operation_id=?").get("missing-fixed"), undefined);
    assert.deepEqual(f.db.getCanvasProject(seedId), foreign);
});

test("preparation receipt write failure rolls back bindings and nodes before recovering the original operation", async t => {
    const f = fixture(t); seedUnboundEpisode(f);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const revision = f.episode.get("ep").revision;
    const prepare = f.db.db.prepare.bind(f.db.db);
    f.db.db.prepare = ((sql: string) => {
        if (sql.startsWith("UPDATE production_preparations SET receipt_json")) throw new Error("injected receipt write failure");
        return prepare(sql);
    }) as typeof f.db.db.prepare;
    await assert.rejects(() => runner.prepareTargets("ep", revision, ["asset:ROLE"], "atomic-preparation"), /receipt write failure/);
    f.db.db.prepare = prepare;
    assert.equal(f.episode.get("ep").revision, revision);
    const canvasId = f.db.getDramaEpisode("ep")!.canvasId!;
    assert.equal((f.db.getCanvasProject(canvasId)!.nodes as any[]).length, 0);
    const recovered = await runner.prepareTargets("ep", revision, ["asset:ROLE"], "atomic-preparation");
    assert.ok(recovered.layoutReceipt);
    assert.equal((await runner.prepareTargets("ep", revision, ["asset:ROLE"], "atomic-preparation")).replayed, true);
});

test("first target preparation rejects shared-scope assets and cross-owner operation reuse before creating a canvas", async t => {
    const f = fixture(t), d = director();
    (d.source.asset_plan as any[])[0].canvas_scope = "shared"; d.sourceHash = directorHash(d.source);
    d.artifacts = d.artifacts.map(artifact => ({ ...artifact, status: "stale" }));
    seedUnboundEpisode(f, "ep", d);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    await assert.rejects(() => runner.prepareTargets("ep", f.episode.get("ep").revision, ["asset:ROLE"], "shared-unbound"), /共享/);
    assert.equal(f.db.getDramaEpisode("ep")!.canvasId, null);
    assert.equal(f.db.db.prepare("SELECT 1 FROM production_preparations WHERE operation_id=?").get("shared-unbound"), undefined);
    save(f.episode, "ep2", director());
    await runner.prepareTargets("ep2", f.episode.get("ep2").revision, ["asset:ROLE"], "owner-bound-operation");
    await assert.rejects(() => runner.prepareTargets("ep", f.episode.get("ep").revision, ["asset:ROLE"], "owner-bound-operation"), /operationId/);
    assert.equal(f.db.getDramaEpisode("ep")!.canvasId, null);
});

test("saving a newly created formal scene materializes exactly one H3 node immediately", t => {
    const f = fixture(t), { project } = ensureProductionCanvas(f.db, "episode", "ep");
    const d = director();
    d.source.script_scenes = [
        { id: "occ-a", scene_id: "room", scene_name: "Morning", text: "Morning scene", beat_ids: ["beat-a"] },
        { id: "occ-b", scene_id: "room", scene_name: "Night", text: "Night scene", beat_ids: ["beat-b"] },
    ];
    d.source.shots = [];
    d.source.segments = [];
    d.shotInputs = {};
    d.assets = {};
    d.artifacts = [];
    d.sourceHash = directorHash(d.source);

    const saved = save(f.episode, "ep", d);
    const nodes = f.db.getCanvasProject(project.id)!.nodes as any[];
    const sceneVideos = nodes.filter(node => node.type === "minimax-h3:video" && node.metadata?.productionSceneId);
    assert.deepEqual(sceneVideos.map(node => node.metadata.productionSceneId).sort(), ["occ-a", "occ-b"]);
    assert.equal(new Set(sceneVideos.map(node => node.id)).size, 2);
    assert.ok(sceneVideos.every(node => Array.isArray(node.metadata.segments) && node.metadata.segments.length === 0));
    assert.equal(saved.revision, 1);
});

test("the director addScene bare block (unique scene_id, no beat_ids) materializes its own H3 node", t => {
    const f = fixture(t), { project } = ensureProductionCanvas(f.db, "episode", "ep");
    const d = director();
    // Mirrors director-panel.tsx addScene: a lone block with its own scene_id and no beats.
    const addedId = "scene-bare";
    const nextSource = { ...d.source, script_scenes: [...(d.source.script_scenes as any[]), { id: addedId, scene_id: addedId, scene_name: "Untitled scene", kind: "action", text: "" }] };
    d.source = nextSource as any;
    d.sourceHash = directorHash(nextSource);
    d.artifacts = d.artifacts.map(item => ({ ...item, sourceHash: d.sourceHash, receipt: { ...item.receipt, sourceHash: d.sourceHash } }));

    const saved = save(f.episode, "ep", d);
    const nodes = f.db.getCanvasProject(project.id)!.nodes as any[];
    const sceneVideos = nodes.filter(node => node.type === "minimax-h3:video" && node.metadata?.productionSceneId);
    assert.ok(sceneVideos.some(node => node.metadata.productionSceneId === addedId), "new bare scene owns an H3 node");
    const bareNode = sceneVideos.find(node => node.metadata.productionSceneId === addedId)!;
    assert.equal(productionLayoutStableId("production-h3-scene", "ep", addedId), bareNode.id, "stable H3 node id");
    assert.equal(saved.revision, 1);
});

test("preparing an existing empty scene materializes its canonical H3 node", async t => {
    const f = fixture(t), { project } = ensureProductionCanvas(f.db, "episode", "ep");
    const d = director();
    (d.source.shots as any[])[0].source_scene_id = "morning";
    (d.source.shots as any[])[1].source_scene_id = "night";
    (d.source.script_scenes as any[]).push({ id: "dawn", scene_id: "room", scene_name: "Dawn", text: "No shots yet", beat_ids: ["b3"] });
    d.sourceHash = directorHash(d.source);
    d.artifacts = d.artifacts.map(item => ({ ...item, sourceHash: d.sourceHash, receipt: { ...item.receipt, sourceHash: d.sourceHash } }));
    const saved = save(f.episode, "ep", d);
    const expectedNodeId = productionLayoutStableId("production-h3-scene", "ep", "dawn");
    const expectedGroupId = productionLayoutStableId("production-scene", "ep", "dawn");
    const legacyProject = f.db.getCanvasProject(project.id)!;
    assert.ok((legacyProject.nodes as any[]).some(node => node.id === expectedNodeId), "the scene was created with its H3 node before it became a legacy repair target");
    assert.ok(!(legacyProject.nodes as any[]).some(node => node.id === expectedGroupId), "scene preparation no longer creates a wrapper group");
    replaceStoredProject(f.db, { ...legacyProject, nodes: (legacyProject.nodes as any[]).filter(node => node.id !== expectedNodeId && node.id !== expectedGroupId) });
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);

    await runner.prepareTargets("ep", saved.revision, ["scene:dawn"], "prepare-existing-empty-scene");

    const nodes = f.db.getCanvasProject(project.id)!.nodes as any[];
    const sceneGroups = nodes.filter(node => node.type === "group" && node.metadata?.productionSceneId === "dawn");
    assert.equal(sceneGroups.length, 0, "empty scene preparation creates no group wrapper");
    const h3 = nodes.filter(node => node.type === "minimax-h3:video" && node.metadata?.productionSceneId === "dawn");
    assert.equal(h3.length, 1);
    assert.equal(h3[0].id, expectedNodeId);
    assert.deepEqual(h3[0].metadata.segments, []);
    assert.equal(h3[0].metadata.productionOwnerId, "ep");
});

test("new scene Clips materialize one H3 segment whose storyboard cells use stable Shot IDs", t => {
    const f = fixture(t), { project } = ensureProductionCanvas(f.db, "episode", "ep");
    const d = director();
    (d.source.shots as any[])[0].source_scene_id = "morning";
    (d.source.shots as any[])[1].source_scene_id = "night";
    d.shotInputs = { s1: { keyframePolicy: "none", assetIds: [] }, s2: { keyframePolicy: "none", assetIds: [] } };
    d.sourceHash = directorHash(d.source);
    d.artifacts = d.artifacts.map(item => ({ ...item, sourceHash: d.sourceHash, receipt: { ...item.receipt, sourceHash: d.sourceHash } }));

    const saved = save(f.episode, "ep", d);
    const nodes = (f.db.getCanvasProject(project.id)!.nodes as any[]).filter(node => node.type === "minimax-h3:video");
    assert.equal(nodes.length, 2);
    const clipByScene = new Map(nodes.map(node => [node.metadata.productionSceneId, node.metadata.segments[0]]));
    assert.deepEqual((clipByScene.get("morning").storyboardShots || []).map((shot: any) => shot.id), ["s1"]);
    assert.deepEqual((clipByScene.get("night").storyboardShots || []).map((shot: any) => shot.id), ["s2"]);
    assert.ok(nodes.every(node => node.metadata.segments.length === 1 && node.metadata.segments[0].productionClipProjection));
    assert.equal(saved.draft.clipGroups.every(group => Boolean(group.nodeId && group.segmentId)), true);
});

test("preparing a scene restores its existing Clip H3 node and segment", async t => {
    const f = fixture(t), { project } = ensureProductionCanvas(f.db, "episode", "ep");
    const d = director();
    (d.source.shots as any[])[0].source_scene_id = "morning";
    (d.source.shots as any[])[1].source_scene_id = "night";
    d.shotInputs = { s1: { keyframePolicy: "none", assetIds: [] }, s2: { keyframePolicy: "none", assetIds: [] } };
    d.sourceHash = directorHash(d.source);
    d.artifacts = d.artifacts.map(item => ({ ...item, sourceHash: d.sourceHash, receipt: { ...item.receipt, sourceHash: d.sourceHash } }));
    save(f.episode, "ep", d);

    const morningGroup = f.episode.get("ep").draft.clipGroups.find(group => group.shotIds.includes("s1"))!;
    const originalNodeId = morningGroup.nodeId!;
    const revision = Number(f.db.getCanvasProject(project.id)!.revision);
    f.stores.projects.applyOperations(project.id, revision, [{ type: "delete_node", id: originalNodeId }], { runtimeWrite: true });

    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const productionRevision = f.episode.get("ep").revision;
    const prepared = await runner.prepareTargets("ep", productionRevision, ["scene:morning"], "restore-scene-h3");
    const restored = (f.db.getCanvasProject(project.id)!.nodes as any[]).find(node => node.id === originalNodeId);
    assert.ok(restored, "scene preparation should recreate the existing scene H3 node");
    assert.equal(restored.metadata.productionSceneId, "morning");
    assert.deepEqual(restored.metadata.segments.map((segment: any) => segment.id), [morningGroup.segmentId]);
    assert.equal(restored.metadata.segments[0].productionClipProjection.targetId, morningGroup.id);
    assert.ok(prepared.layoutReceipt?.created.find(item => item.target === "scene:morning")?.nodeIds.includes(originalNodeId));
    assert.equal(f.stores.tasks.list().length, 0, "preparing nodes must not submit media generation");
    const projectAfterPreparation = f.db.getCanvasProject(project.id);
    assert.equal((await runner.prepareTargets("ep", productionRevision, ["scene:morning"], "restore-scene-h3")).replayed, true);
    assert.deepEqual(f.db.getCanvasProject(project.id), projectAfterPreparation, "replaying the same scene preparation must not duplicate or rewrite nodes");
});

test("confirmed scene deletion is 30-day restorable with its H3 node and exact source IDs", async t => {
    const f = fixture(t), { project } = ensureProductionCanvas(f.db, "episode", "ep");
    const d = director();
    (d.source.shots as any[])[0].source_scene_id = "morning";
    (d.source.shots as any[])[1].source_scene_id = "night";
    (d.source.shots as any[])[0].utterance_refs = [{ utteranceId: "U1", role: "speaker", localStartFrame: 0, localEndFrame: 60, textStart: 0, textEnd: "归档对白".length }];
    (d.source as any).utterances = [{ id: "U1", speakerName: "Narrator", text: "归档对白", start: { shotId: "s1", localFrame: 0 }, end: { shotId: "s1", localFrame: 60 } }];
    d.sourceHash = directorHash(d.source);
    d.artifacts = d.artifacts.map(item => ({ ...item, sourceHash: d.sourceHash, receipt: { ...item.receipt, sourceHash: d.sourceHash } }));
    save(f.episode, "ep", d);
    const beforeProject = f.db.getCanvasProject(project.id)!;
    const beforeNodes = beforeProject.nodes as any[];
    const morningNode = beforeNodes.find(node => node.metadata?.productionSceneId === "morning");
    assert.ok(morningNode);
    const current = f.episode.get("ep");
    await assert.rejects(async () => await f.episode.edit("ep", { operationId: "archive-missing-confirm", expectedRevision: current.revision, ops: [{ type: "archive_director_scene", sceneId: "morning", expectedCanvasRevision: Number(beforeProject.revision), confirmed: false } as any] }), /confirmed|true/);

    const removed = await f.episode.edit("ep", { operationId: "archive-morning", expectedRevision: current.revision, ops: [{ type: "archive_director_scene", sceneId: "morning", expectedCanvasRevision: Number(beforeProject.revision), confirmed: true }] });
    assert.deepEqual((removed.draft.director!.source.shots as any[]).map(shot => shot.id), ["s2"]);
    assert.deepEqual((removed.draft.director!.source.segments as any[]).map(segment => segment.id), ["seg2"]);
    assert.deepEqual(removed.draft.clipGroups.map(group => group.id), ["seg2"]);
    assert.deepEqual((removed.draft.director!.source as any).utterances, []);
    assert.deepEqual(((removed.draft.director!.source.shots as any[])[0]).utterance_refs || [], []);
    assert.equal((f.db.getCanvasProject(project.id)!.nodes as any[]).some(node => node.id === morningNode.id), false);
    const archive = f.episode.listArchivedScenes("ep")[0];
    assert.equal(archive.sceneId, "morning");
    assert.equal(archive.shotCount, 1);
    assert.equal(archive.clipCount, 1);
    assert.equal(Date.parse(archive.expiresAt) - Date.parse(archive.deletedAt), 30 * 24 * 60 * 60 * 1000);

    const currentCanvas = f.db.getCanvasProject(project.id)!;
    const restored = await f.episode.edit("ep", { operationId: "restore-morning", expectedRevision: removed.revision, ops: [{ type: "restore_director_scene", archiveId: archive.archiveId, expectedCanvasRevision: Number(currentCanvas.revision) }] as any });
    assert.deepEqual((restored.draft.director!.source.shots as any[]).map(shot => shot.id).sort(), ["s1", "s2"]);
    assert.deepEqual((restored.draft.director!.source as any).utterances.map((utterance: any) => utterance.id), ["U1"]);
    assert.deepEqual(((restored.draft.director!.source.shots as any[]).find(shot => shot.id === "s1")).utterance_refs, [{ utteranceId: "U1", role: "speaker", localStartFrame: 0, localEndFrame: 60, textStart: 0, textEnd: "归档对白".length }]);
    assert.equal(restored.draft.clipGroups.length, 2);
    assert.ok((f.db.getCanvasProject(project.id)!.nodes as any[]).some(node => node.id === morningNode.id));
    assert.equal(f.episode.listArchivedScenes("ep").some(item => item.archiveId === archive.archiveId), false);

    const restoredCanvas = f.db.getCanvasProject(project.id)!;
    const archivedAgain = await f.episode.edit("ep", { operationId: "archive-morning-again", expectedRevision: restored.revision,
        ops: [{ type: "archive_director_scene", sceneId: "morning", expectedCanvasRevision: Number(restoredCanvas.revision), confirmed: true }] });
    const expired = f.episode.listArchivedScenes("ep")[0];
    f.db.db.prepare("UPDATE production_scene_archives SET expires_at=? WHERE archive_id=?").run(new Date(Date.now() - 1000).toISOString(), expired.archiveId);
    assert.equal(f.episode.listArchivedScenes("ep").some(item => item.archiveId === expired.archiveId), false);
    await assert.rejects(async () => await f.episode.edit("ep", { operationId: "restore-expired-morning", expectedRevision: archivedAgain.revision,
        ops: [{ type: "restore_director_scene", archiveId: expired.archiveId, expectedCanvasRevision: Number(f.db.getCanvasProject(project.id)!.revision) }] as any }), /30 天还原期限/);
});

test("async source validation runs outside SQLite transactions and rolls back simulated scene-archive side effects", async t => {
    const f = fixture(t), { project } = ensureProductionCanvas(f.db, "episode", "ep");
    const d = director();
    (d.source.shots as any[])[0].source_scene_id = "morning";
    (d.source.shots as any[])[1].source_scene_id = "night";
    d.sourceHash = directorHash(d.source);
    save(f.episode, "ep", d);
    const canvas = f.db.getCanvasProject(project.id)!;
    const morningNode = (canvas.nodes as any[]).find(node => node.metadata?.productionSceneId === "morning");
    assert.ok(morningNode);
    const service = new EpisodeProductionService(f.db, f.events, f.directory);
    let called = false;
    (service as any).sourceDiagnostics = async () => {
        called = true;
        assert.equal(f.db.db.isTransaction, false, "external Python validation must not hold a SQLite transaction");
        assert.equal((f.db.db.prepare("SELECT count(*) AS n FROM production_scene_archives").get() as any).n, 0, "simulation archive writes must already be rolled back");
        assert.ok((f.db.getCanvasProject(project.id)!.nodes as any[]).some(node => node.id === morningNode.id), "simulated canvas deletion must already be rolled back");
        throw new Error("synthetic source validation rejection");
    };
    const current = service.get("ep");
    await assert.rejects(service.edit("ep", { operationId: "reject-archive-after-validation", expectedRevision: current.revision, ops: [{
        type: "archive_director_scene", sceneId: "morning", expectedCanvasRevision: Number(canvas.revision), confirmed: true,
    }] as any }), /synthetic source validation rejection/);
    assert.equal(called, true);
    assert.equal(service.get("ep").revision, current.revision);
    assert.equal(service.listArchivedScenes("ep").length, 0);
});

test("async publication replays its receipt without rerunning source validation", async t => {
    const f = fixture(t);
    save(f.episode, "ep", director());
    const service = new EpisodeProductionService(f.db, f.events, f.directory);
    let validations = 0;
    (service as any).validateSource = async () => { validations += 1; };
    const input = { operationId: "async-publish-replay", expectedRevision: 1, stage: "director" as const };
    const first = await service.publish("ep", input);
    assert.equal(first.replayed, false);
    assert.equal(validations, 1);
    const replayed = await service.publish("ep", input);
    assert.equal(replayed.replayed, true);
    assert.equal(validations, 1);
});

test("deleting a Clip removes its owned Shots as a unit but keeps the scene H3 node", async t => {
    const f = fixture(t), { project } = ensureProductionCanvas(f.db, "episode", "ep");
    const d = director();
    (d.source.shots as any[])[0].source_scene_id = "morning";
    (d.source.shots as any[])[1].source_scene_id = "night";
    d.sourceHash = directorHash(d.source);
    d.artifacts = d.artifacts.map(item => ({ ...item, sourceHash: d.sourceHash, receipt: { ...item.receipt, sourceHash: d.sourceHash } }));
    save(f.episode, "ep", d);
    const beforeProject = f.db.getCanvasProject(project.id)!;
    const morningNode = (beforeProject.nodes as any[]).find(node => node.metadata?.productionSceneId === "morning");
    const current = f.episode.get("ep");
    const deleteOp = { type: "delete_director_clip" as const, segmentId: "seg1", expectedCanvasRevision: Number(beforeProject.revision), confirmed: true as const };
    await assert.rejects(async () => f.episode.edit("ep", {
        operationId: "reject-stale-clip-deletion", expectedRevision: current.revision - 1, ops: [deleteOp],
    }), ProductionConflictError);
    assert.deepEqual(f.episode.get("ep").draft.clipGroups.map(group => group.id), ["seg1", "seg2"]);
    assert.equal(f.db.getCanvasProject(project.id)!.revision, beforeProject.revision);
    const result = await f.episode.edit("ep", { operationId: "delete-last-shot-by-clip", expectedRevision: current.revision,
        ops: [deleteOp] });
    assert.deepEqual((result.draft.director!.source.shots as any[]).map(shot => shot.id), ["s2"]);
    assert.deepEqual(result.draft.clipGroups.map(group => group.id), ["seg2"]);
    const afterNode = (f.db.getCanvasProject(project.id)!.nodes as any[]).find(node => node.id === morningNode.id);
    assert.ok(afterNode, "a surviving scene remains represented by its H3 node");
    assert.ok(!Array.isArray(afterNode.metadata.segments) || afterNode.metadata.segments.length === 0);
});

test("production context resolves every owner without materializing its canvas", t => {
    const f = fixture(t);
    const episode = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const shared = ensureProductionCanvas(f.db, "shared-assets", "drama").project.id;
    f.db.createCanvasProject({ id: "free", nodes: [], connections: [] });
    const fullReads = t.mock.method(f.db, "getCanvasProject");
    assert.deepEqual(productionCanvasContext(f.db, episode), {
        role: "episode", canvasId: episode, episodeId: "ep", dramaId: "drama",
        sharedAssetCanvasId: shared, owner: { kind: "episode", id: "ep" },
    });
    assert.deepEqual(productionCanvasContext(f.db, shared), {
        role: "shared-assets", canvasId: shared, dramaId: "drama", sharedAssetCanvasId: shared, owner: { kind: "canvas", id: shared },
    });
    assert.deepEqual(productionCanvasContext(f.db, "free"), { role: "ordinary", canvasId: "free" });
    f.db.db.prepare("INSERT INTO canvas_productions (project_id, revision, draft_json, published_version, updated_at) VALUES (?, 1, ?, 0, ?)")
        .run("free", JSON.stringify(emptyEpisodeProduction()), new Date().toISOString());
    assert.deepEqual(productionCanvasContext(f.db, "free"), { role: "standalone", canvasId: "free", owner: { kind: "canvas", id: "free" } });
    assert.throws(() => productionCanvasContext(f.db, "missing"), /画布不存在/);
    assert.throws(() => productionCanvasContext(f.db, episode, null), /画布不存在/);
    assert.equal(fullReads.mock.callCount(), 0);
});

test("fixed episode and shared canvases: repeated preparation, ownership, initial binding and protected deletion", t => {
    const f = fixture(t);
    const a = ensureProductionCanvas(f.db, "episode", "ep"), b = ensureProductionCanvas(f.db, "episode", "ep");
    assert.equal(a.project.id, b.project.id); assert.equal(b.created, false);
    const shared = ensureProductionCanvas(f.db, "shared-assets", "drama");
    assert.equal(ensureProductionCanvas(f.db, "shared-assets", "drama").project.id, shared.project.id);
    assert.equal(productionCanvasContext(f.db, a.project.id).owner?.id, "ep");
    assert.equal(productionCanvasContext(f.db, shared.project.id).role, "shared-assets");
    assert.throws(() => f.db.updateDramaEpisode("ep", { canvasId: shared.project.id }), /不允许|已属于|已有/);
    assert.throws(() => f.db.updateDramaEpisode("ep", { canvasId: null }), /不允许/);
    assert.throws(() => f.db.upsertDramaEpisode({ dramaId: "drama", episodeNumber: 1, title: "changed", synopsis: "", canvasId: null }), /不允许/);
    assert.equal(f.db.upsertDramaEpisode({ dramaId: "drama", episodeNumber: 1, title: "changed", synopsis: "" }).canvasId, a.project.id);
    assert.throws(() => f.db.updateDramaEpisode("ep2", { canvasId: shared.project.id }), /其他制作/);
    assert.throws(() => f.db.deleteCanvasProject(a.project.id), /仍绑定/);
    assert.throws(() => f.db.deleteCanvasProject(shared.project.id), /仍绑定/);
    f.db.deleteDramaEpisode("ep"); assert.equal(f.db.deleteCanvasProject(a.project.id), 1);
});

test("target preparation is recoverable, preserves layout, reuses frame IDs, and separates repeat visits to one environment", async t => {
    const f = fixture(t), { project } = ensureProductionCanvas(f.db, "episode", "ep");
    save(f.episode, "ep", director());
    let submissions = 0;
    await f.episode.edit("ep", { operationId: "category-models", expectedRevision: f.episode.get("ep").revision, ops: [{ type: "set_settings", patch: { imageModelsByKind: { keyframe: "frame-model" } } }] });
    const runner = new EpisodeProductionRunner(f.episode, f.stores, { start() { submissions++; throw new Error("Must not generate"); } } as unknown as CanvasGenerationService);
    const revision = f.episode.get("ep").revision;
    const prepared = await runner.prepareTargets("ep", revision, ["frame:s1", "segment:seg1", "segment:seg2"], "prepare-1");
    const nodes = f.db.getCanvasProject(project.id)!.nodes as any[];
    assert.equal(nodes.filter(node => node.type === "minimax-h3:video").length, 2);
    assert.equal(nodes.filter(node => node.type === "group" && node.metadata?.productionSceneId).length, 0, "scene preparation creates no wrapper groups");
    assert.notEqual(prepared.draft.clipGroups[0].nodeId, prepared.draft.clipGroups[1].nodeId);
    const frame = nodes.find(node => node.id === prepared.draft.director!.assets.FRAME.nodeId);
    assert.equal(frame.metadata.model, "frame-model");
    f.db.applyCanvasProjectOperations(project.id, Number(f.db.getCanvasProject(project.id)!.revision), [{ type: "update_node", id: frame.id, patch: { position: { x: 123, y: 456 }, width: 222 } }]);
    assert.equal((await runner.prepareTargets("ep", revision, ["frame:s1", "segment:seg1", "segment:seg2"], "prepare-1")).revision, prepared.revision);
    assert.deepEqual((f.db.getCanvasProject(project.id)!.nodes as any[]).find(node => node.id === frame.id).position, { x: 123, y: 456 });
    assert.equal(submissions, 0); assert.equal(f.episode.get("ep").publishedVersion, 0);
    await assert.rejects(() => runner.prepareTargets("ep", revision, ["asset:ROLE"], "prepare-1"), /不同.*请求/);
});

test("selecting an episode shared-entity image is the sole adoption source and ignores legacy adopted pointers", async t => {
    const f = fixture(t), sharedCanvas = ensureProductionCanvas(f.db, "shared-assets", "drama").project.id;
    const episodeCanvas = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const selectedKey = "image:selected-hongxiao", legacyKey = "image:legacy-approved-hongxiao";
    const saveMedia = (storageKey: string, filename: string, bytes: string) => {
        const filePath = path.join(f.directory, filename), content = Buffer.from(bytes);
        fs.writeFileSync(filePath, content);
        f.db.upsertMediaFile({ storageKey, filePath, bytes: content.length, mimeType: "image/png", width: 32, height: 48, durationMs: null, createdAt: new Date().toISOString() });
        return crypto.createHash("sha256").update(content).digest("hex");
    };
    const selectedHash = saveMedia(selectedKey, "selected-hongxiao.png", "selected episode image");
    const legacyHash = saveMedia(legacyKey, "legacy-hongxiao.png", "old adopted image");
    const sourceNodeId = "shared-hongxiao-source", localNodeId = entityNodeId({ kind: "episode", id: "ep" }, "character", "ROLE"), oldProjectionId = "legacy-adopted-hongxiao";
    const source = { dramaId: "drama", assetId: "ROLE", sourceProjectId: sharedCanvas, sourceNodeId };
    f.db.applyCanvasProjectOperations(sharedCanvas, Number(f.db.getCanvasProject(sharedCanvas)!.revision), [{
        type: "add_node", id: sourceNodeId, nodeType: "character", title: "红绡", position: { x: 0, y: 0 }, width: 300, height: 400,
        metadata: { characterImages: [{ storageKey: selectedKey, name: "共享角色图" }], characterPrimaryIndex: 0 },
    }]);
    f.db.upsertAssetRecord({ id: "ROLE", kind: "character", title: "红绡", coverUrl: "", tags: [], folderId: null, dramaId: "drama", source: "production-shared", note: null, data: {},
        metadata: { projectId: sharedCanvas, nodeId: sourceNodeId, sharedAssetSource: source }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    f.db.applyCanvasProjectOperations(episodeCanvas, Number(f.db.getCanvasProject(episodeCanvas)!.revision), [{
        type: "add_node", id: localNodeId, nodeType: "character", title: "红绡", position: { x: 0, y: 0 }, width: 300, height: 400,
        metadata: { characterImages: [{ storageKey: selectedKey, name: "本集选择图" }], characterPrimaryIndex: 0 },
    }]);
    f.db.applyCanvasProjectOperations(episodeCanvas, Number(f.db.getCanvasProject(episodeCanvas)!.revision), [{
        type: "add_node", id: oldProjectionId, nodeType: "image", title: "旧采用投影", position: { x: 400, y: 0 }, width: 300, height: 400,
        metadata: { storageKey: legacyKey, productionAssetId: "ROLE", sharedAssetOrigin: { dramaId: "drama", assetId: "asset-hongxiao-v1", sourceProjectId: sharedCanvas, sourceNodeId: "old-human-image-node" } },
    }], { runtimeWrite: true });

    const d = director();
    const plan = (d.source.asset_plan as any[])[0];
    Object.assign(plan, { id: "ROLE", kind: "character", entity_id: "ROLE", canvas_scope: "shared", sharedSource: source });
    d.source.character_registry = [{ id: "ROLE", name: "红绡", description: "角色", appearance: "" }];
    const binding = { id: "picture:SUB_ROLE", assetId: "ROLE", sourceNode: { projectId: episodeCanvas, nodeId: localNodeId },
        selection: { mode: "selected_result", resultId: `${localNodeId}:character-image:${selectedKey}` }, provides: ["identity"], retain: ["character identity"],
        exclude: ["pose"], applicableState: {}, defaultFor: ["identity"] };
    const subject = { id: "SUB_ROLE", kind: "character", entityRef: { ownerKind: "episode", ownerId: "ep", kind: "character", id: "ROLE" }, pictureBindings: [binding] };
    d.source.subject_registry = [subject as any];
    // This is a consuming reference, not a design-only image on a text-only Clip.
    Object.assign((d.source.segments as any[])[0], { mode: "Ref2VA", mode_lock: "Ref2VA" });
    d.artifacts = d.artifacts.filter(artifact => artifact.targetId !== "seg1"); // no T2VA receipt applies to this re-bound Clip
    d.source.shots[0].subject_usages = [{ subjectId: subject.id, presentation: "visible", pictureBindingIds: [binding.id], referencePurpose: ["identity"], continuityFactIds: [], stateRequirements: [] }];
    (d.assets as any).ROLE = { nodeId: oldProjectionId, version: "old-v1", status: "generated", storageKey: legacyKey, sha256: legacyHash,
        sharedSource: { dramaId: "drama", assetId: "asset-hongxiao-v1", sourceProjectId: sharedCanvas, sourceNodeId: "old-human-image-node" } };
    d.sourceHash = directorHash(d.source);
    save(f.episode, "ep", d);
    const stored = JSON.parse(String(f.db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id='ep'").get()?.draft_json));
    stored.director.assets.ROLE.sharedSource = { dramaId: "drama", assetId: "asset-hongxiao-v1", sourceProjectId: sharedCanvas, sourceNodeId: "old-human-image-node" };
    f.db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id='ep'").run(JSON.stringify(stored));
    const latest = f.episode.get("ep");
    const edited = await f.episode.edit("ep", { operationId: "select-shared-hongxiao-picture", expectedRevision: latest.revision,
        ops: [{ type: "upsert_director_subject", subject: subject as any }] });
    const saved = edited.draft.director!;
    assert.deepEqual((saved.source.asset_plan as any[])[0].sharedSource, source, "the authored plan remains the only shared source pointer");
    assert.equal(Object.hasOwn(saved.assets.ROLE as object, "sharedSource"), false, "legacy adopted pointer is removed on the same source edit");
    assert.equal(saved.assets.ROLE.nodeId, localNodeId, "the selected episode entity is the active media node");

    const resolved = f.episode.resolveSubjectPictureInputs("ep", saved, undefined, true);
    assert.equal(resolved.assets.ROLE.nodeId, localNodeId);
    assert.equal(resolved.assets.ROLE.storageKey, selectedKey, "the saved Subject selection resolves to the image shown in the episode UI");
    assert.equal(resolved.assets.ROLE.sha256, selectedHash);
    assert.equal(Object.hasOwn(resolved.assets.ROLE as object, "sharedSource"), false);
    assert.equal(f.episode.get("ep").publishedVersion, 0, "source selection does not publish or require a second adoption step");
    assert.equal(f.db.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='drama_asset_adoptions'").get(), undefined);
    assert.equal(f.db.db.prepare("SELECT COUNT(*) AS count FROM drama_asset_adoptions_legacy_archive").get()?.count, 0);

    const invalid = structuredClone(saved);
    const invalidSubject = (invalid.source.subject_registry as Array<Record<string, any>>).find(item => item.id === subject.id)!;
    invalidSubject.pictureBindings[0].sourceNode = { projectId: episodeCanvas, nodeId: oldProjectionId };
    assert.throws(() => f.episode.resolveSubjectPictureInputs("ep", invalid, undefined, true), (error: any) => error.diagnostics?.[0]?.code === "SHARED_ASSET_BINDING_INVALID");
});
test("promoting an already reviewed episode asset preserves its source and adds a provenance-backed shared approval", async t => {
    const f = fixture(t), sourceCanvas = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const filePath = path.join(f.directory, "promoted-role.png"), bytes = Buffer.from("previously reviewed role image");
    fs.writeFileSync(filePath, bytes);
    const storageKey = "image:promoted-role", sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    f.db.upsertMediaFile({ storageKey, filePath, bytes: bytes.length, mimeType: "image/png", width: 8, height: 8, durationMs: null, createdAt: new Date().toISOString() });
    f.db.applyCanvasProjectOperations(sourceCanvas, Number(f.db.getCanvasProject(sourceCanvas)!.revision), [{ type: "add_node", id: "episode-role", nodeType: "image", title: "Character", position: { x: 80, y: 120 }, width: 300, height: 300, metadata: { storageKey } }]);
    const d = director();
    (d.source.asset_plan as Array<Record<string, unknown>>)[0].canvas_scope = "shared";
    d.sourceHash = directorHash(d.source);
    d.artifacts = d.artifacts.map(item => ({ ...item, status: "stale" }));
    d.assets.ROLE = { nodeId: "episode-role", version: "v8", storageKey, sha256, status: "generated", selectedResult: { taskId: "original-image-task" } };
    save(f.episode, "ep", d);
    const published = await publish(f.episode, "ep");
    const originalNodeBefore = structuredClone((f.db.getCanvasProject(sourceCanvas)!.nodes as any[]).find(node => node.id === "episode-role"));
    const reviewed = await f.episode.edit("ep", { operationId: "review-before-promotion", expectedRevision: f.episode.get("ep").revision, ops: [{ type: "review_director_asset",
        assetId: "ROLE", version: published.publishedVersion, sourceHash: d.sourceHash, nodeId: "episode-role", storageKey, sha256, verdict: "approved", evidence: "Reviewed the original archived character image" }] });
    // Review records provenance locally; copying into the shared library requires explicit promotion.
    const preview = f.episode.previewSharedAssetPromotion("ep", "ROLE", reviewed.revision);
    assert.equal(preview.storageKey, storageKey); assert.equal(preview.sha256, sha256); assert.equal(preview.approvedId, null);
    assert.equal(preview.sourceGenerationTaskId, "original-image-task");
    const promoted = f.episode.promoteExistingSharedAsset("ep", { assetId: "ROLE", expectedRevision: reviewed.revision, expectedSourceCanvasRevision: preview.sourceCanvasRevision,
        expectedSharedCanvasRevision: preview.sharedCanvasRevision, operationId: "promote-role" });
    assert.equal(promoted.replayed, false);
    const sharedCanvasId = promoted.canvasId;
    const approved = listApprovedSharedAssets(f.db, "drama").find(asset => asset.assetId === "ROLE")!;
    assert.equal(approved.storageKey, storageKey); assert.equal(approved.sha256, sha256);
    assert.equal(approved.snapshot.metadata.sharedPromotionOrigin.sourceNodeId, "episode-role");
    const sharedProject = f.db.getCanvasProject(sharedCanvasId)!;
    const importedNode = (sharedProject.nodes as any[]).find(node => node.id === promoted.nodeId);
    assert.equal(importedNode.metadata.storageKey, storageKey);
    assert.deepEqual(importedNode.metadata.sharedPromotionOrigin, { episodeId: "ep", sourceCanvasId: sourceCanvas, sourceNodeId: "episode-role", sourceVersion: published.publishedVersion,
        sourceGenerationTaskId: "original-image-task", sourceStorageKey: storageKey, sourceSha256: sha256 });
    assert.throws(() => f.db.applyCanvasProjectOperations(sharedCanvasId, Number(sharedProject.revision), [{ type: "update_node", id: promoted.nodeId, metadata: { sharedPromotionOrigin: {} } }]), /接入来源由 Backend 登记/);
    assert.deepEqual((f.db.getCanvasProject(sourceCanvas)!.nodes as any[]).find(node => node.id === "episode-role"), originalNodeBefore);
    await approve(f, sharedCanvasId, 2);
    assert.throws(() => f.episode.previewSharedAssetPromotion("ep", "ROLE", reviewed.revision), /其他媒体版本/);
});

test("a completed old task binds only its original publication after a shared-input publication advances", async t => {
    const f = fixture(t), canvasId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    save(f.episode, "ep", director());
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    await runner.prepareTargets("ep", f.episode.get("ep").revision, ["frame:s1"], "prepare-frame");
    const first = await publish(f.episode, "ep"), frameId = first.published!.director!.assets.FRAME.nodeId!;
    const makeMedia = (id: string) => {
        const filePath = path.join(f.directory, `${id}.png`); fs.writeFileSync(filePath, id);
        f.db.upsertMediaFile({ storageKey: `image:${id}`, filePath, bytes: id.length, mimeType: "image/png", width: 8, height: 8, durationMs: null, createdAt: new Date().toISOString() });
        f.db.applyCanvasProjectOperations(canvasId, Number(f.db.getCanvasProject(canvasId)!.revision), [{ type: "update_node", id: frameId, metadata: { storageKey: `image:${id}` } }], { runtimeWrite: true });
        return `image:${id}`;
    };
    const firstKey = makeMedia("first");
    f.episode.bindRuntime("ep", first.publishedVersion, { shotId: "s1", nodeId: frameId, storageKey: firstKey });
    const second = await publish(f.episode, "ep");
    const frozen = structuredClone(second.published);
    const lateKey = makeMedia("late-old-task");
    const revisionBeforeLate = f.episode.get("ep").revision;
    f.episode.bindRuntime("ep", first.publishedVersion, { shotId: "s1", nodeId: frameId, storageKey: lateKey });
    assert.equal(f.episode.get("ep").revision, revisionBeforeLate + 1, "晚到历史回写必须推进 revision，迁移/回滚才能识别为基线已变化");
    assert.deepEqual(withoutDirectorProjection(f.episode.get("ep").published), withoutDirectorProjection(frozen));
    assert.equal(f.episode.version("ep", first.publishedVersion).snapshot.keyframes.s1.storageKey, lateKey);
    assert.equal(f.episode.get("ep").publishedVersion, second.publishedVersion);
});

test("native image controls use the original node and expose an exact task without accepting stale command edits", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    save(f.episode, "ep", director());
    await f.episode.edit("ep", { operationId: "native-image-model", expectedRevision: f.episode.get("ep").revision, ops: [{ type: "set_settings", patch: { imageModel: "fixture" } }] });
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    await runner.prepareTargets("ep", f.episode.get("ep").revision, ["asset:ROLE"], "prepare-native");
    const published = await publish(f.episode, "ep"), nodeId = published.published!.director!.assets.ROLE.nodeId!;
    const observer = new NativeProductionGeneration(f.db, f.stores, f.episode, f.shared, f.events);
    const prepared = observer.prepare({ mode: "image", projectId, nodeId, prompt: published.published!.director!.artifacts.find(artifact => artifact.targetId === "ROLE")!.prompt, model: "fixture" });
    assert.equal(prepared.command.params?.writeBackToTarget, true);
    assert.throws(() => observer.prepare({ ...prepared.command, prompt: "uncompiled edit" }), /正式图像产物/);
    const task = f.stores.tasks.create("native-task", "canvas-image", prepared.command, { canvasBinding: { projectId, nodeId } });
    const unsubscribe = observer.start();
    observer.submitted(task.id, prepared.context);
    assert.equal(f.episode.get("ep").draft.director?.workflow.currentWork?.taskId, task.id);
    assert.equal(f.episode.workflowReadiness("ep").presentation?.taskId, task.id);
    const filePath = path.join(f.directory, "native.png");
    const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==", "base64");
    fs.writeFileSync(filePath, image);
    f.db.upsertMediaFile({ storageKey: "image:native", filePath, bytes: image.length, mimeType: "image/png", width: 1, height: 1, durationMs: null, createdAt: new Date().toISOString() });
    f.db.applyCanvasProjectOperations(projectId, Number(f.db.getCanvasProject(projectId)!.revision), [{ type: "update_node", id: nodeId, metadata: { storageKey: "image:native" } }], { runtimeWrite: true });
    f.stores.tasks.update(task.id, { status: "succeeded", result: { media: [{ storageKey: "image:native" }] } });
    await f.events.publish({ type: "task.updated", entityId: task.id, payload: { status: "succeeded" } });
    assert.equal(f.episode.get("ep").draft.director!.assets.ROLE.status, "generated");
    assert.equal(f.episode.get("ep").draft.director!.assets.ROLE.storageKey, "image:native");
    assert.equal(f.episode.get("ep").draft.director!.assets.ROLE.generationTaskId, task.id);
    assert.equal(f.episode.get("ep").draft.director!.assets.ROLE.sha256, crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex"));
    assert.deepEqual(withoutDirectorProjection(f.episode.get("ep").published), withoutDirectorProjection(published.published), "current canvas generation preserves the canonical published snapshot");
    const readiness = () => f.episode.workflowReadiness("ep");
    const targetStatus = () => readiness().targets.find(target => target.id === "asset:ROLE")!.status;
    assert.equal(targetStatus(), "complete");
    assert.equal(readiness().presentation?.status, "complete");
    assert.notEqual(f.episode.workflowReadiness("ep", "published").targets.find(target => target.id === "asset:ROLE")!.status, "complete", "draft media cannot complete the published target");
    assert.equal(f.db.db.prepare("SELECT status FROM production_task_bindings WHERE task_id=?").get(task.id)?.status, "bound");

    fs.writeFileSync(filePath, "tampered output bytes");
    assert.notEqual(targetStatus(), "complete", "a matching database digest cannot certify changed bytes");
    assert.notEqual(readiness().presentation?.status, "complete");
    fs.writeFileSync(filePath, image);
    assert.equal(targetStatus(), "complete");
    assert.equal(readiness().presentation?.status, "complete");

    const bindMedia = (storageKey: string) => f.db.applyCanvasProjectOperations(projectId, Number(f.db.getCanvasProject(projectId)!.revision), [
        { type: "update_node", id: nodeId, metadata: { storageKey } },
    ], { runtimeWrite: true });
    f.db.upsertMediaFile({ storageKey: "image:replacement", filePath, bytes: image.length, mimeType: "image/png", width: 1, height: 1, durationMs: null, createdAt: new Date().toISOString() });
    bindMedia("image:replacement");
    assert.notEqual(targetStatus(), "complete", "another valid archived image is not the original task's active binding");
    assert.notEqual(readiness().presentation?.status, "complete");
    bindMedia("image:native");
    assert.equal(targetStatus(), "complete");
    assert.equal(readiness().presentation?.status, "complete");

    const activeNode = structuredClone((f.db.getCanvasProject(projectId)!.nodes as any[]).find(node => node.id === nodeId));
    f.db.applyCanvasProjectOperations(projectId, Number(f.db.getCanvasProject(projectId)!.revision), [{ type: "delete_node", id: nodeId }], { runtimeWrite: true });
    assert.notEqual(targetStatus(), "complete", "archived bytes cannot complete a deleted target node");
    assert.notEqual(readiness().presentation?.status, "complete");
    f.db.applyCanvasProjectOperations(projectId, Number(f.db.getCanvasProject(projectId)!.revision), [{
        type: "add_node", id: nodeId, nodeType: activeNode.type, title: activeNode.title,
        position: activeNode.position, width: activeNode.width, height: activeNode.height, metadata: activeNode.metadata,
    }], { runtimeWrite: true });
    assert.equal(targetStatus(), "complete");
    assert.equal(readiness().presentation?.status, "complete");
    assert.deepEqual(withoutDirectorProjection(f.episode.get("ep").published), withoutDirectorProjection(published.published));
    unsubscribe();
});

test("native H3 tracking follows the active Clip while a pending decision keeps presentation priority", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const d = director();
    d.source.script_scenes = [{ id: "sequence", scene_id: "room", scene_name: "Sequence", text: "Both shots share this scene", beat_ids: ["b1", "b2"] }];
    Object.values(d.shotInputs).forEach(input => { input.assetIds = []; input.keyframePolicy = "none"; delete input.keyframeAssetId; });
    d.sourceHash = directorHash(d.source); d.artifacts.forEach(artifact => { artifact.sourceHash = d.sourceHash; artifact.receipt.sourceHash = d.sourceHash; });
    save(f.episode, "ep", d);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const clipReady = await runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1", "segment:seg2"], "prepare-h3");
    assert.equal(clipReady.referenceSync?.[0].status, "ready", JSON.stringify(clipReady.referenceSync));
    const preparedGroup = clipReady.draft.clipGroups[0];
    const storedClip = (f.db.getCanvasProject(projectId)!.nodes as any[]).find(node => node.id === preparedGroup.nodeId).metadata.segments.find((clip: any) => clip.id === preparedGroup.segmentId);
    assert.ok(storedClip.productionClipProjection);
    assert.equal(storedClip.productionClipProjection.inputHash, clipInputHash(storedClip), JSON.stringify(clipReady.referenceSync));
    const current = await publish(f.episode, "ep"), groups = current.published!.clipGroups;
    const nodeId = groups[0].nodeId!, first = groups[0].segmentId!, second = groups[1].segmentId!;
    f.stores.projects.applyOperations(projectId, Number(f.db.getCanvasProject(projectId)!.revision), [{ type: "update_h3_segment", nodeId, segmentId: first, patch: { prompt: h3Prompt("Manual Clip edit.") } }], { operationId: "native-manual-prompt" });
    const observer = new NativeProductionGeneration(f.db, f.stores, f.episode, f.shared, f.events);
    const prepared = observer.prepare({ mode: "video", operation: "h3-run", projectId, nodeId, segmentId: first, runFromCurrent: true, endSegmentId: second });
    const task = f.stores.tasks.create("native-h3", "canvas-h3", { projectId, nodeId, segmentId: first }, { canvasBinding: { projectId, nodeId, segmentId: first } });
    observer.submitted(task.id, prepared.context);
    f.db.applyCanvasProjectOperations(projectId, Number(f.db.getCanvasProject(projectId)!.revision), [
        { type: "update_h3_segment", nodeId, segmentId: first, patch: { status: "success", parentTaskId: task.id } },
        { type: "update_h3_segment", nodeId, segmentId: second, patch: { status: "loading", parentTaskId: task.id } },
    ], { runtimeWrite: true });
    const presentation = f.episode.workflowReadiness("ep").presentation!;
    assert.equal(presentation.taskId, task.id); assert.equal(presentation.segmentId, second); assert.equal(presentation.targetId, "seg2");
    const decisionInput = f.episode.get("ep");
    const work = decisionInput.draft.director!.workflow.currentWork!;
    await f.episode.edit("ep", { operationId: "pending-decision", expectedRevision: decisionInput.revision, ops: [{ type: "set_director_workflow", patch: {
        pendingDecisions: [{ id: "identity-choice", workId: work.workId, module: "assets", targetKind: "asset", targetId: "ROLE", prompt: "Choose the identity reference", choices: ["Keep", "Replace"], sourceHash: decisionInput.draft.director!.sourceHash, sourceRevision: decisionInput.revision, status: "pending" }],
    } }] });
    const decisionPresentation = f.episode.workflowReadiness("ep").presentation!;
    assert.equal(decisionPresentation.targetId, "ROLE"); assert.equal(decisionPresentation.action, "author");
    assert.equal(decisionPresentation.taskId, undefined, "the active native task must not take focus from a formal decision");
});

test("each formal scene owns one H3 node and keeps its clips and frames in the same area", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    save(f.episode, "ep", director());
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const prepared = await runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1", "segment:seg2"], "scene-h3-layout");
    const groups = prepared.draft.clipGroups;
    assert.notEqual(groups[0].nodeId, groups[1].nodeId, "two scene occurrences sharing one environment still need separate H3 nodes");
    const nodes = f.db.getCanvasProject(projectId)!.nodes as any[];
    const scenes = new Map(["morning", "night"].map(sceneId => [sceneId, nodes.find(node => node.type === "group" && node.metadata?.productionSceneId === sceneId)]));
    for (const [index, sceneId] of ["morning", "night"].entries()) {
        const group = scenes.get(sceneId)!;
        const h3 = nodes.find(node => node.id === groups[index].nodeId);
        assert.equal(group, undefined, `scene ${sceneId} has no wrapper group`);
        assert.equal(h3.metadata.groupId, undefined, "scene H3 node stays independent");
        assert.match(h3.title, sceneId === "morning" ? /Morning/ : /Night/);
    }
    assert.equal(f.stores.tasks.list().length, 0, "scene H3 layout preparation must not generate media");
});

test("scene H3 preparation inherits saved layout and preserves materialized and reserved geometry", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    f.db.setSetting("plugin:minimax-h3:defaults:v1", { layout: { width: 3572.6, height: 2145, panes: { minimaxPreviewH: 1303 } } });
    save(f.episode, "ep", director());
    const reserved = f.episode.ensureLayoutPlan("ep");
    f.db.setSetting("plugin:minimax-h3:defaults:v1", { layout: { width: 4200, height: 2800 } });
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const prepared = await runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1", "segment:seg2"], "scene-h3-layout");
    const groups = prepared.draft.clipGroups;
    assert.notEqual(groups[0].nodeId, groups[1].nodeId, "two scene occurrences sharing one environment still need separate H3 nodes");
    const nodes = f.db.getCanvasProject(projectId)!.nodes as any[];
    const scenes = new Map(["morning", "night"].map(sceneId => [sceneId, nodes.find(node => node.type === "group" && node.metadata?.productionSceneId === sceneId)]));
    for (const [index, sceneId] of ["morning", "night"].entries()) {
        const group = scenes.get(sceneId)!;
        const h3 = nodes.find(node => node.id === groups[index].nodeId);
        assert.equal(h3.width, 3573);
        assert.equal(h3.height, 2145);
        assert.equal(group, undefined, `scene ${sceneId} has no wrapper group`);
        assert.equal(h3.metadata.groupId, undefined, "scene H3 node stays independent");
        assert.match(h3.title, sceneId === "morning" ? /Morning/ : /Night/);
    }
    const recompiled = f.episode.ensureLayoutPlan("ep");
    for (const unit of reserved.units.filter(unit => unit.area === "video")) {
        assert.deepEqual(recompiled.units.find(item => item.id === unit.id)!.members, unit.members);
    }
    assert.equal(f.stores.tasks.list().length, 0, "scene H3 layout preparation must not generate media");
});

test("Clip synchronization also assigns unbound segments to their scene H3 nodes", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const d = director();
    Object.values(d.shotInputs).forEach(input => { input.assetIds = []; input.keyframePolicy = "none"; delete input.keyframeAssetId; });
    d.sourceHash = directorHash(d.source);
    d.artifacts.forEach(artifact => { artifact.sourceHash = d.sourceHash; artifact.receipt.sourceHash = d.sourceHash; });
    save(f.episode, "ep", d);
    const published = await publish(f.episode, "ep"), runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    await runner.syncClips("ep", published.publishedVersion);
    const synced = f.episode.get("ep").published!.clipGroups;
    assert.notEqual(synced[0].nodeId, synced[1].nodeId);
    const nodes = f.db.getCanvasProject(projectId)!.nodes as any[];
    for (const group of synced) {
        const sceneId = group.id === "seg1" ? "morning" : "night";
        const sceneGroup = nodes.find(item => item.type === "group" && item.metadata?.productionSceneId === sceneId);
        const node = nodes.find(item => item.id === group.nodeId);
        assert.equal(sceneGroup, undefined, "Clip sync does not recreate scene wrapper groups");
        assert.equal(node.metadata.productionSceneId, sceneId);
        assert.equal(node.metadata.productionOwnerId, "ep");
    }
});

test("MCP readiness surfaces a blocked Segment before paging and only offers direct writing after binding", async t => {
    const f = fixture(t), d = director();
    d.artifacts = [];
    d.workflow.currentWork = { workId: "previous-focus", module: "model", action: "author", targetKind: "segment", targetId: "retired-after-regroup", inputRevision: 0, sourceHash: d.sourceHash };
    seedUnboundEpisode(f, "ep", d);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const app = express(); app.use(express.json()); app.get("/plugins/mcp", (_req, res) => res.json({ ok: true, plugins: [] }));
    app.post("/mcp/observability/events", (_req, res) => res.json({ ok: true }));
    registerDramaProductionRoutes(app, f.episode, runner);
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as any).port}`;
    const routes = registerBackendMcpHttpRoutes(app, { url, token: "fixture", port: 0, origins: [] });
    const client = new Client({ name: "readiness-recovery", version: "1" });
    t.after(async () => { await client.close(); await routes.closeAll(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    await client.connect(new StreamableHTTPClientTransport(new URL(url + "/mcp?profile=full")));
    const call = async (name: string, input: Record<string, unknown>) => {
        const response: any = await client.callTool({ name, arguments: { kind: "episode", id: "ep", ...input } });
        const value = JSON.parse(response.content[0].text);
        assert.ok(!response.isError, JSON.stringify(value));
        return value;
    };
    const read = async (input: Record<string, unknown> = {}) => (await call("production_get_readiness", { pageSize: 1, ...input })).readiness;
    const summary = await read(), priority = summary.firstBlockedTarget;
    assert.equal(priority.id, "segment:seg1");
    assert.match(priority.blocker, /production_prepare_targets.*segment:seg1/);
    assert.doesNotMatch(priority.blocker, /set_director_clip_prompt/);
    assert.equal(summary.presentation, undefined, "a retired work focus must not advertise a fake live blocker");
    assert.equal(f.episode.get("ep").draft.director!.workflow.currentWork!.targetId, "retired-after-regroup", "readiness never edits history");
    assert.equal(f.db.getDramaEpisode("ep")!.canvasId, null, "a read does not prepare targets");
    const oldCursor = structuredClone(d);
    oldCursor.workflow.currentWork = { ...oldCursor.workflow.currentWork!, targetId: "segment:retired-after-regroup" };
    delete oldCursor.workflow.currentWork.targetKind;
    seedUnboundEpisode(f, "ep2", oldCursor);
    assert.equal(f.episode.workflowReadiness("ep2").presentation, undefined, "prefixed legacy cursors can omit targetKind");
    let page = await read({ view: "targets" });
    const ids = page.targets.map((row: any) => row.id);
    assert.notEqual(ids[0], priority.id, "the independent summary must not reorder paginated targets");
    while (page.nextCursor) {
        page = await read({ view: "targets", cursor: page.nextCursor });
        ids.push(...page.targets.map((row: any) => row.id));
        assert.ok(page.targets.every((row: any) => !Object.hasOwn(row, "compileInput")));
    }
    assert.deepEqual(ids, f.episode.workflowReadiness("ep").targets.map(row => row.id));
    await call("production_prepare_targets", { operationId: "materialize-current-segment", expectedRevision: summary.revision, targets: [priority.id] });
    const prepared = await read();
    assert.equal(prepared.firstBlockedTarget.id, priority.id);
    assert.match(prepared.firstBlockedTarget.blocker, /set_director_clip_prompt/);
    const prompt = h3Prompt("The visitor opens the door and looks up.");
    await call("production_edit", { expectedRevision: prepared.revision, operationId: "write-prepared-segment", ops: [{
        type: "set_director_clip_prompt", shotId: "s1", prompt, confirmed: true, allowDirectClipEdit: true, reason: "测试物化后定向写回正式段落",
    }] });
    const current = f.episode.get("ep").draft.clipGroups.find(row => row.id === priority.targetId)!;
    const canvas = f.db.getCanvasProject(f.db.getDramaEpisode("ep")!.canvasId!)!;
    const clip = (canvas.nodes as any[]).find(node => node.id === current.nodeId).metadata.segments.find((row: any) => row.id === current.segmentId);
    assert.equal(clip.prompt, prompt);
    const after = f.episode.workflowReadiness("ep").targets.find(row => row.id === priority.id)!;
    assert.doesNotMatch(after.blockers.join(";"), /production_prepare_targets|set_director_clip_prompt/);
    assert.equal(f.stores.tasks.list().length, 0);
});

test("draft readiness blocks a Segment without an executable Clip prompt and guides write-back instead of the retired compile gate", async t => {
    const f = referenceClipFixture(t), projectId = f.projectId;
    const before = f.episode.get("ep");
    await f.episode.edit("ep", { operationId: "stale-compiled-segment", expectedRevision: before.revision,
        ops: [{ type: "patch_director_source", entity: "shot", id: "s1", patch: { visual: "A new entrance makes the compiled Segment prompt outdated." } }] });
    assert.equal(f.episode.get("ep").draft.director!.artifacts.find(item => item.targetId === "seg1")!.status, "stale");
    const group = f.episode.get("ep").draft.clipGroups.find(item => item.id === "seg1")!;
    // A prior valid projection can already contain a prompt. Exercise an
    // actually empty canvas field rather than relying on projection failure.
    f.db.applyCanvasProjectOperations(projectId, undefined, [{ type: "update_h3_segment", nodeId: group.nodeId!, segmentId: group.segmentId!, patch: { prompt: "" } }], { runtimeWrite: true });
    const target = f.episode.workflowReadiness("ep").targets.find(item => item.id === "segment:seg1")!;
    assert.equal(target.status, "blocked", JSON.stringify({ target, artifact: f.episode.get("ep").draft.director!.artifacts.find(item => item.targetId === "seg1") }));
    // 新口径：stale artifact 不再硬拦；缺可执行正文才拦，且文案指引起 set_director_clip_prompt 回写。
    assert.match(target.blockers.join("; "), /缺少可执行 H3 正文|set_director_clip_prompt/);
    // 正例：画布段写入可执行正文后，即使 artifact 仍 stale，"缺正文"指引也应消失。
    const project = f.db.getCanvasProject(projectId)!;
    f.db.applyCanvasProjectOperations(projectId, Number(project.revision || 0), [{ type: "update_h3_segment", nodeId: group.nodeId!, segmentId: group.segmentId!, patch: { prompt: h3Prompt("A visitor enters.") } }], { runtimeWrite: true });
    const afterPrompt = f.episode.workflowReadiness("ep").targets.find(item => item.id === "segment:seg1")!;
    assert.doesNotMatch(afterPrompt.blockers.join("; "), /缺少可执行 H3 正文|set_director_clip_prompt/);
    assert.ok(f.db.getCanvasProject(projectId));
});

test("new Segment preparation rejects a scene-spanning clip until it is split", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const d = director();
    d.source.scene_registry = [{ id: "room", name: "Room" }, { id: "room2", name: "Second location" }];
    (d.source.script_scenes as any[])[1].scene_id = "room2";
    (d.source.shots as any[]).find(shot => shot.id === "s2").scene_id = "room2";
    (d.source.segments as any[])[0].shot_ids = ["s1", "s2"];
    d.source.segments = [d.source.segments[0]];
    d.boundaries = [];
    d.sourceHash = directorHash(d.source);
    d.artifacts = d.artifacts.filter(artifact => artifact.targetId !== "seg2").map(artifact => ({ ...artifact, status: "stale" }));
    save(f.episode, "ep", d);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const readiness = f.episode.workflowReadiness("ep").targets.find(target => target.id === "segment:seg1")!;
    assert.match(readiness.blockers.join("; "), /跨越多个正式场次/);
    await assert.rejects(() => runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1"], "cross-scene-segment"), /跨越多个场次/);
    assert.equal(f.db.db.prepare("SELECT 1 FROM production_preparations WHERE operation_id=?").get("cross-scene-segment"), undefined);
    assert.ok(f.db.getCanvasProject(projectId));
});


test("asset preparation uses a compact zone and repeat preparation preserves manually moved nodes", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const d = director();
    d.source.script_scenes = Array.from({ length: 12 }, (_, i) => ({ id: `block-${i}`, scene_id: "room", scene_name: `Scene ${i}`, text: `Script ${i}`, beat_ids: [`b${i}`] }));
    d.sourceHash = directorHash(d.source);
    d.artifacts = d.artifacts.map(artifact => ({ ...artifact, status: "stale" }));
    save(f.episode, "ep", d);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    await runner.prepareTargets("ep", f.episode.get("ep").revision, ["asset:ROLE"], "compact-asset");
    const nodeId = f.episode.get("ep").draft.director!.assets.ROLE.nodeId;
    const node = () => (f.db.getCanvasProject(projectId)!.nodes as any[]).find(node => node.id === nodeId);
    assert.deepEqual(node().position, f.db.getProductionLayoutPlan(projectId)!.units.find(unit => unit.id === "asset:ROLE")!.members[0].position);
    f.db.applyCanvasProjectOperations(projectId, undefined, [{ type: "update_node", id: nodeId, patch: { position: { x: 200, y: 100 }, width: 480 } }]);
    await runner.prepareTargets("ep", f.episode.get("ep").revision, ["asset:ROLE"], "compact-asset-again");
    assert.deepEqual(node().position, { x: 200, y: 100 });
    assert.equal(node().width, 480);
    assert.equal((f.db.getCanvasProject(projectId)!.nodes as any[]).filter(node => node.id === nodeId).length, 1);
});


test("scene arrangement fits resized images and attached prompts and replays without moving other scenes", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    save(f.episode, "ep", director());
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    await runner.prepareTargets("ep", f.episode.get("ep").revision, ["frame:s1"], "layout-frame");
    const project = f.db.getCanvasProject(projectId)!, frame = (project.nodes as any[]).find(node => node.metadata?.productionShotId === "s1");
    f.db.applyCanvasProjectOperations(projectId, undefined, [{ type: "update_node", id: frame.id, patch: { width: 900, height: 900 } }, { type: "add_node", id: "frame-prompt", nodeType: "config", width: 520, height: 300, metadata: { prompt: "keep this prompt", productionShotId: "s1", productionSceneId: "morning" } }]);
    const otherScripts = (f.db.getCanvasProject(projectId)!.nodes as any[]).filter(node => node.metadata?.productionScriptId && node.metadata?.productionScriptSceneId !== "morning").map(node => [node.id, node.position]);
    const revision = f.episode.get("ep").revision;
    await runner.arrangeScene("ep", "morning", revision, "layout-arrange");
    const after = f.db.getCanvasProject(projectId)!, nodes = after.nodes as any[], image = nodes.find(node => node.id === frame.id), prompt = nodes.find(node => node.id === "frame-prompt");
    const sceneBounds = f.episode.ensureLayoutPlan("ep").units.find(unit => unit.id === "scene:morning")!.bounds;
    assert.equal(prompt.position.x, image.position.x);
    assert.ok(prompt.position.y >= image.position.y + image.height + 60);
    assert.ok(prompt.position.y + prompt.height <= sceneBounds.position.y + sceneBounds.size.height);
    assert.ok(image.position.x + image.width <= sceneBounds.position.x + sceneBounds.size.width);
    assert.equal(prompt.metadata.prompt, "keep this prompt");
    assert.deepEqual(nodes.filter(node => node.metadata?.productionScriptId && node.metadata?.productionScriptSceneId !== "morning").map(node => [node.id, node.position]), otherScripts);
    await runner.arrangeScene("ep", "morning", revision, "layout-arrange");
    assert.equal(f.db.getCanvasProject(projectId)!.revision, after.revision);
});

test("whole-plan layout stays stable when formal targets are prepared in different orders", async t => {
    const scenarios: Array<{ order: string[]; nodes: Record<string, { x: number; y: number }> }> = [];
    for (const [index, order] of [["asset-first", ["asset:ROLE", "frame:s1"]], ["frame-first", ["frame:s1", "asset:ROLE"]]] as Array<[string, string[]]>) {
        const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
        const d = director();
        d.source.script_scenes = [{ id: "morning", scene_id: "room", scene_name: "Morning", text: "Morning".repeat(400), beat_ids: ["b1"] }, { id: "night", scene_id: "room", scene_name: "Night", text: "Night".repeat(400), beat_ids: ["b2"] }];
        d.sourceHash = directorHash(d.source);
        d.artifacts = d.artifacts.map(artifact => ({ ...artifact, status: "stale" }));
        save(f.episode, "ep", d);
        const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
        for (const [step, target] of order.entries()) {
            const prepared = await runner.prepareTargets("ep", f.episode.get("ep").revision, [target], `${index}:${step}:${target}`);
            assert.ok(prepared.layoutReceipt?.planHash);
            assert.ok(prepared.layoutReceipt?.algorithmVersion);
            assert.ok(prepared.layoutReceipt!.canvasRevision >= 0);
        }
        const layout = f.db.getProductionLayoutPlan(projectId)!;
        const role = f.episode.get("ep").draft.director!.assets.ROLE.nodeId!;
        const frame = f.episode.get("ep").draft.director!.assets.FRAME.nodeId!;
        assert.ok(layout.units.some(unit => unit.id === "keyframe-asset:FRAME" && unit.targets.includes("frame:s1") && unit.members.some(member => member.role === "keyframe")));
        assert.ok(layout.units.some(unit => unit.id === "frame-prompt:s1" && unit.members.some(member => member.role === "prompt")));
        const roleNode = (f.db.getCanvasProject(projectId)!.nodes as any[]).find(node => node.id === role);
        const frameNode = (f.db.getCanvasProject(projectId)!.nodes as any[]).find(node => node.id === frame);
        assert.ok(roleNode.metadata.productionLayoutUnitId);
        assert.ok(frameNode.metadata.productionLayoutUnitId);
        scenarios.push({ order, nodes: { ROLE: roleNode.position, FRAME: frameNode.position } });
        assert.equal(f.stores.tasks.list().length, 0, "layout preparation must not submit media");
    }
    assert.deepEqual(scenarios[0].nodes, scenarios[1].nodes);
});

test("scene preparation does not create projected script text nodes", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const d = director();
    d.source.script_scenes = [{ id: "morning", scene_id: "room", scene_name: "Morning", text: "New script projection", beat_ids: ["b1"] }];
    d.sourceHash = directorHash(d.source);
    d.artifacts = d.artifacts.map(artifact => ({ ...artifact, status: "stale" }));
    save(f.episode, "ep", d);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const prepared = await runner.prepareTargets("ep", f.episode.get("ep").revision, ["scene:morning"], "prepare-scene-receipt");
    const projected = (f.db.getCanvasProject(projectId)!.nodes as any[]).filter(node => node.metadata?.productionScriptId);
    assert.equal(projected.length, 0);
    assert.ok([...prepared.layoutReceipt!.created, ...prepared.layoutReceipt!.reused].some(item => item.target === "scene:morning"));
});

function referenceClipFixture(t: test.TestContext) {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const file = path.join(f.directory, "approved.png"); fs.writeFileSync(file, "approved identity");
    const sha256 = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    f.db.upsertMediaFile({ storageKey: "approved.png", filePath: file, mimeType: "image/png", bytes: 17, width: 8, height: 8, durationMs: null, createdAt: new Date().toISOString() });
    f.stores.projects.applyOperations(projectId, 0, [{ type: "add_node", id: "identity", nodeType: "image", metadata: { storageKey: "approved.png" } }], { runtimeWrite: true });
    const d = director(); d.assets.ROLE = { nodeId: "identity", storageKey: "approved.png", sha256, version: "v1", status: "approved", evidence: "Reviewed identity" };
    Object.values(d.shotInputs).forEach(input => { input.keyframePolicy = "none"; delete input.keyframeAssetId; });
    (d.source.segments as any[])[0].mode = "I2VA";
    d.sourceHash = directorHash(d.source);
    d.artifacts.forEach(artifact => { artifact.sourceHash = d.sourceHash; artifact.receipt.sourceHash = d.sourceHash; });
    const artifact = d.artifacts.find(a => a.targetId === "seg1")!;
    artifact.prompt = artifact.prompt.replace("Complete seg1", "<Picture 1> Complete seg1"); artifact.sha256 = promptHash(artifact.prompt); artifact.receipt.promptHash = artifact.sha256;
    artifact.references = [{ label: "<Picture 1>", nodeId: "identity", storageKey: "approved.png", sha256, role: "reference" }];
    save(f.episode, "ep", d);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    return { ...f, projectId, runner, d, file };
}

function twoReferenceClipFixture(t: test.TestContext) {
    const f = referenceClipFixture(t);
    const extraFile = path.join(f.directory, "approved-2.png"); fs.writeFileSync(extraFile, "approved second identity");
    const extraSha256 = crypto.createHash("sha256").update(fs.readFileSync(extraFile)).digest("hex");
    f.db.upsertMediaFile({ storageKey: "approved-2.png", filePath: extraFile, mimeType: "image/png", bytes: 24, width: 8, height: 8, durationMs: null, createdAt: new Date().toISOString() });
    const project = f.db.getCanvasProject(f.projectId)!;
    f.stores.projects.applyOperations(f.projectId, project.revision, [{ type: "add_node", id: "identity-2", nodeType: "image", metadata: { storageKey: "approved-2.png" } }], { runtimeWrite: true });
    const projectedData = f.episode.get("ep").draft;
    const director = projectedData.director!, artifact = director.artifacts.find(item => item.kind === "h3" && item.targetId === "seg1")!;
    (director.source.segments as any[])[0].mode = "Ref2VA";
    director.sourceHash = directorHash(director.source);
    for (const item of director.artifacts) { item.sourceHash = director.sourceHash; item.receipt.sourceHash = director.sourceHash; }
    artifact.prompt = "subject_definitions:\n<Subject 1> Shenyan is from <Picture 1>.\n<Subject 2> Hongxiao is from <Picture 2>.\n\nsummary:\nTwo references.\n\ndetailed_description:\n<Picture 1> Shenyan; <Picture 2> Hongxiao.\n\noverall_soundscape:\nN/A\n\nnon_diegetic_music:\nN/A";
    artifact.sha256 = promptHash(artifact.prompt); artifact.receipt.promptHash = artifact.sha256;
    artifact.references.push({ label: "<Picture 2>", nodeId: "identity-2", storageKey: "approved-2.png", sha256: extraSha256, role: "reference" });
    for (const item of director.artifacts) { item.sourceHash = director.sourceHash; item.receipt.sourceHash = director.sourceHash; item.status = "ready"; }
    return { ...f, projectedData };
}
test("formal Shot composition references rebase Picture ordinals to H3 submission order", t => {
    const f = twoReferenceClipFixture(t), data = f.projectedData;
    const artifact = data.director!.artifacts.find(item => item.kind === "h3" && item.targetId === "seg1")!;
    (data.director!.source as any).subject_registry = [
        { id: "SUB_SHENYAN", pictureBindings: [{ id: "bind-shenyan", assetId: "asset-shenyan", sourceNode: { nodeId: "identity" } }] },
        { id: "SUB_HONGXIAO", pictureBindings: [{ id: "bind-hongxiao", assetId: "asset-hongxiao", sourceNode: { nodeId: "identity-2" } }] },
        { id: "SUB_ROOM", pictureBindings: [{ id: "bind-room", assetId: "asset-room", sourceNode: { nodeId: "scene-reference" } }] },
    ];
    const canvas = f.db.getCanvasProject(f.projectId)!;
    f.stores.projects.applyOperations(f.projectId, Number(canvas.revision), [
        { type: "add_node", id: "composition-reference", nodeType: "image", metadata: { storageKey: "image:composition" } },
        { type: "add_node", id: "scene-reference", nodeType: "image", metadata: { storageKey: "image:scene" } },
    ], { runtimeWrite: true });
    const group = data.clipGroups.find(item => item.id === "seg1")!;
    const projectWithReferences = f.db.getCanvasProject(f.projectId)!;
    const oldProjection = productionClipProjection(projectWithReferences, data, group, group.segmentId!);
    assert.equal(oldProjection.result.status, "ready", JSON.stringify(oldProjection.result));
    const oldCharacterReferences = oldProjection.segment!.referenceBindings.map((reference, index) => ({ ...reference,
        role: "character_identity", subjectId: index === 0 ? "SUB_SHENYAN" : "SUB_HONGXIAO",
        pictureBindingId: index === 0 ? "bind-shenyan" : "bind-hongxiao" }));
    const oldSceneReference = { id: "manual-scene", assetId: "asset-room", label: "Room", role: "scene", tags: [], enabled: true,
        usage: "reference", mediaType: "image", sourceNodeId: "scene-reference", storageKey: "image:scene", subjectId: "SUB_ROOM", pictureBindingId: "bind-room" };
    const existing = { ...oldProjection.segment!, referenceBindings: [...oldCharacterReferences, oldSceneReference] };
    (data.director!.source.shots as any[]).find(shot => shot.id === "s1").reference_requirements = [{
        id: "composition-shot-reference", asset_id: "composition-shot-reference", asset_version: "node:composition-reference", purpose: "构图参考",
        sourceNode: { projectId: f.projectId, nodeId: "composition-reference" }, selection: { mode: "node_selection" },
        retain: ["主体空间关系"], exclude: ["主体动作姿势"], requiredForSubmission: true,
    }];
    (data.director!.source.shots as any[]).find(shot => shot.id === "s1").subject_usages = [
        { subjectId: "SUB_SHENYAN", presentation: "visible", pictureBindingIds: ["bind-shenyan"] },
        { subjectId: "SUB_HONGXIAO", presentation: "visible", pictureBindingIds: ["bind-hongxiao"] },
        { subjectId: "SUB_ROOM", presentation: "state_context", pictureBindingIds: ["bind-room"] },
    ];
    artifact.prompt = [
        "subject_definitions:",
        "<Picture 2> is the composition reference for [Shot 1].",
        "<Subject 1> Shenyan is from <Picture 1>.",
        "<Subject 2> Hongxiao is from <Picture 3>.",
        "<Subject 3> The room is from <Picture 4>.",
        "",
        "summary:",
        "A continuous scene.",
        "",
        "detailed_description:",
        "[Shot 1] <Picture 2> controls composition; Shenyan <Picture 1>, Hongxiao <Picture 3>, room <Picture 4>.",
        "",
        "overall_soundscape:",
        "N/A",
        "",
        "non_diegetic_music:",
        "N/A",
    ].join("\n");
    artifact.sha256 = promptHash(artifact.prompt);
    artifact.receipt.promptHash = artifact.sha256;
    artifact.references[0] = { ...artifact.references[0], assetId: "asset-shenyan", subjectId: "SUB_SHENYAN" };
    artifact.references.splice(1, 0, { label: "<Picture 2>", assetId: "asset-composition", nodeId: "composition-reference", storageKey: "image:composition", role: "other" });
    artifact.references[2] = { ...artifact.references[2], label: "<Picture 3>", assetId: "asset-hongxiao", subjectId: "SUB_HONGXIAO" };
    artifact.references.push({ label: "<Picture 4>", assetId: "asset-room", nodeId: "scene-reference", storageKey: "image:scene", role: "environment", subjectId: "SUB_ROOM" });

    const updatedProject = f.db.getCanvasProject(f.projectId)!;
    const referencePlan = productionClipProjection(updatedProject, data, group, group.segmentId!, existing, true);
    const submissionNodeOrder = ["identity", "identity-2", "scene-reference", "composition-reference"];
    existing.referenceOrder = submissionNodeOrder.map(nodeId => referencePlan.segment?.referenceBindings.find(binding => binding.sourceNodeId === nodeId)?.id || "").filter(Boolean);
    assert.equal(existing.referenceOrder.length, submissionNodeOrder.length);
    const projected = productionClipProjection(updatedProject, data, group, group.segmentId!, existing, true);
    assert.equal(projected.result.status, "ready", JSON.stringify(projected.result));
    assert.match(projected.segment?.prompt || "", /<Picture 4> is the composition reference/);
    assert.match(projected.segment?.prompt || "", /<Subject 1> Shenyan is from <Picture 1>/);
    assert.match(projected.segment?.prompt || "", /<Subject 2> Hongxiao is from <Picture 2>/);
    assert.match(projected.segment?.prompt || "", /<Subject 3> The room is from <Picture 3>/);
    assert.equal(projected.segment?.referenceBindings.length, 4, JSON.stringify(projected.segment?.referenceBindings));
    assert.ok(projected.segment?.referenceBindings.some(binding => binding.sourceNodeId === "composition-reference"), "formal Shot composition reference reaches the H3 Clip projection");
    assert.ok(projected.segment?.referenceBindings.some(binding => binding.sourceNodeId === "scene-reference"), "an unrelated manual scene binding is preserved");
    assert.deepEqual(projected.segment?.referenceBindings.map(binding => binding.sourceNodeId), ["identity", "identity-2", "scene-reference", "composition-reference"]);
});
test("the first successful compilation fills a blank legacy Clip Prompt without overwriting a non-empty manual Prompt", t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const d = director();
    Object.values(d.shotInputs).forEach(input => { input.keyframePolicy = "none"; delete input.keyframeAssetId; });
    save(f.episode, "ep", d);
    const current = f.episode.get("ep"), group = current.draft.clipGroups[0];
    const project = f.db.getCanvasProject(projectId)!;
    const blank = { id: group.segmentId!, taskMode: "t2v", prompt: "", duration: 5 };
    const first = productionClipProjection(project, current.draft, group, group.segmentId!, blank);
    assert.equal(first.result.status, "ready", JSON.stringify(first.result));
    assert.equal(first.segment?.prompt, d.artifacts.find(item => item.kind === "h3" && item.targetId === group.id)?.prompt);

    const manual = productionClipProjection(project, current.draft, group, group.segmentId!, { ...blank, prompt: "Manual canvas Prompt stays in use." });
    assert.equal(manual.result.status, "ready", JSON.stringify(manual.result));
    assert.equal(manual.segment?.prompt, "Manual canvas Prompt stays in use.");
    assert.ok(manual.result.diagnostics.some(item => item.code === "MANUAL_INPUT_CONFLICT"));
});
// Manual groups in these projection tests still obey the canvas character
// source contract. Their disabled state keeps them unrelated to the active prompt.
function manualProjectionCharacter() {
    const outfit = { id: "manual-outfit", role: "character_identity", storageKey: "image:manual-outfit",
        url: "/media/manual-outfit.png", enabled: false };
    const metadata = { characterAssetId: "manual-asset", characterImages: [outfit] };
    return {
        node: { id: "manual-character", type: "character", metadata },
        group: { id: "manual-group", characterNodeId: "manual-character", characterAssetId: "manual-asset",
            subjectId: "MANUAL_SUBJECT", outfitEnabled: false, outfits: [outfit] },
    };
}

test("adopting updated storyboard fields preserves manual H3 character groups", t => {
    const data = emptyEpisodeProduction() as any;
    const source: any = { version: 2, prompt_assembly: { version: 2 }, brief: "manual H3 projection fixture", fps_num: 24, fps_den: 1,
        subject_registry: [], character_registry: [], scene_registry: [{ id: "ROOM", name: "Room" }], script_scenes: [{ id: "SCENE", scene_id: "ROOM", text: "A scene" }],
        shots: [{ id: "S1", scene_id: "ROOM", timeline_id: "main", story_order: 0, duration_frames: 120, visual: "A person enters.", camera: { framing: "MS", attention_subject_ids: [] }, subject_usages: [], keyframes: [], utterance_refs: [] }],
        segments: [{ id: "G", shot_ids: ["S1"], mode: "T2VA" }], utterances: [], asset_plan: [], asset_cards: [],
        ledger: { contract_version: 2, facts: [], timelines: [{ id: "main" }], initial: [], events: [], requirements: [], coverage: [] } };
    const sourceHash = directorHash(source), prompt = "integrated_multimodal_description:\n[Shot 1] A person enters.\n\noverall_soundscape:\nN/A\n\nnon_diegetic_music:\nN/A";
    data.director = { schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "test", runtimeId: "test", version: "4.3.9" }, source, sourceHash,
        artifacts: [{ id: "h3-G", targetId: "G", kind: "h3", prompt, sha256: promptHash(prompt), sourceHash, status: "ready", references: [], receipt: { sourceHash, promptHash: promptHash(prompt) } }],
        assets: {}, shotInputs: {}, boundaries: [], executionAuthorized: false, unresolved: [], modules: {}, workflow: {} };
    projectDirector(data);
    const group = data.clipGroups.find((item: any) => item.id === "G");
    const manual = manualProjectionCharacter();
    const project = { nodes: [manual.node] } as any;
    const baseline = productionClipProjection(project, data, group, "clip-G");
    assert.equal(baseline.result.status, "ready", JSON.stringify(baseline.result));
    const manualGroups = { [manual.group.id]: manual.group };
    const existing = { ...baseline.segment!, h3CharacterGroups: manualGroups };
    const projected = productionClipProjection(project, data, group, "clip-G", existing);
    assert.equal(projected.result.status, "ready", JSON.stringify(projected.result));
    assert.deepEqual(projected.segment?.h3CharacterGroups, manualGroups);
    const adoption = adoptedDirectorFields(existing, projected.segment!.productionClipProjection, ["storyboardShots"]);
    assert.ok(Object.hasOwn(adoption.patch, "storyboardShots"));
    assert.ok(Object.hasOwn(adoption.patch, "duration"), "storyboard frame durations stay in sync");
    assert.equal(Object.hasOwn(adoption.patch, "h3CharacterGroups"), false, "manual character groups are an independent field");
});
test("an exact compiler Prompt repairs incomplete references without replacing other manual Clip fields", t => {
    const f = referenceClipFixture(t);
    const initial = f.episode.get("ep"), director = initial.draft.director!;
    director.sourceHash = directorHash(director.source);
    for (const artifact of director.artifacts) {
        artifact.sourceHash = director.sourceHash;
        artifact.receipt.sourceHash = director.sourceHash;
        artifact.status = "ready";
    }
    director.artifacts.find(item => item.kind === "h3" && item.targetId === "seg1")!.references[0].role = "environment";
    save(f.episode, "ep", director, new Set(director.artifacts.map(artifact => artifact.targetId)));
    const current = f.episode.get("ep"), group = current.draft.clipGroups.find(item => item.id === "seg1")!;
    const project = f.db.getCanvasProject(f.projectId)!;
    const baseline = productionClipProjection(project, current.draft, group, group.segmentId!);
    assert.equal(baseline.result.status, "ready", JSON.stringify(baseline.result));
    assert.equal(baseline.segment?.referenceBindings[0].role, "scene", "environment-purpose references use the canvas scene role");
    const manual = manualProjectionCharacter();
    project.nodes = [...project.nodes, manual.node];
    const manualGroups = { [manual.group.id]: manual.group };
    const incomplete = { ...baseline.segment!, referenceBindings: [], h3CharacterGroups: manualGroups };

    const repaired = productionClipProjection(project, current.draft, group, group.segmentId!, incomplete);
    assert.equal(repaired.result.status, "ready", JSON.stringify(repaired.result));
    assert.equal(repaired.segment?.prompt, baseline.segment?.prompt);
    assert.deepEqual(repaired.segment?.referenceBindings, baseline.segment?.referenceBindings);
    assert.deepEqual(repaired.segment?.h3CharacterGroups, manualGroups, "repairing the missing prompt slot preserves unrelated manual fields");
    assert.ok(!repaired.result.diagnostics.some(item => item.code === "MANUAL_INPUT_CONFLICT" && item.message.includes("referenceBindings")));

    const manuallyRewrittenPrompt = { ...incomplete, prompt: "Manual Prompt remains authored." };
    const preserved = productionClipProjection(project, current.draft, group, group.segmentId!, manuallyRewrittenPrompt);
    assert.equal(preserved.segment?.prompt, manuallyRewrittenPrompt.prompt);
    assert.deepEqual(preserved.segment?.referenceBindings, []);
});

test("fresh compiled Picture tags follow a manually reordered reference list by binding identity", t => {
    const f = twoReferenceClipFixture(t), current = f.projectedData, group = current.clipGroups.find(item => item.id === "seg1")!;
    const project = f.db.getCanvasProject(f.projectId)!;
    const compiled = productionClipProjection(project, current, group, group.segmentId!);
    assert.equal(compiled.result.status, "ready", JSON.stringify(compiled.result));
    const existing = compiled.segment!;
    delete existing.productionClipProjection;
    existing.referenceBindings = [...existing.referenceBindings].reverse();
    existing.referenceOrder = existing.referenceBindings.map(binding => String(binding.id || "")).filter(Boolean);

    const refreshed = productionClipProjection(project, current, group, group.segmentId!, existing, true);
    assert.equal(refreshed.result.status, "ready", JSON.stringify(refreshed.result));
    assert.deepEqual(refreshed.segment?.referenceBindings.map(binding => binding.storageKey), ["approved-2.png", "approved.png"]);
    assert.match(refreshed.segment?.prompt || "", /<Subject 1> Shenyan is from <Picture 2>/);
    assert.match(refreshed.segment?.prompt || "", /<Subject 2> Hongxiao is from <Picture 1>/);
});

test("legacy entity IDs on H3 references resolve by exact source node and explicit Shot binding", t => {
    const f = referenceClipFixture(t), initial = f.episode.get("ep"), director = initial.draft.director!;
    const subjectId = "SUB_ROLE", pictureBindingId = "picture:SUB_ROLE:identity";
    director.source.character_registry = [{ id: "ROLE", name: "Character" }];
    director.source.subject_registry = [{ id: subjectId, kind: "character",
        entityRef: { ownerKind: "episode", ownerId: "ep", kind: "character", id: "ROLE" },
        pictureBindings: [{ id: pictureBindingId, assetId: "ROLE", sourceNode: { projectId: f.projectId, nodeId: "identity" },
            selection: { mode: "node_selection" }, provides: ["identity"], retain: [], exclude: [], applicableState: {}, defaultFor: ["identity"] }] }];
    const shot = (director.source.shots as any[]).find(item => item.id === "s1");
    shot.subject_usages = [{ subjectId, presentation: "visible", referencePurpose: ["identity"], continuityFactIds: [],
        pictureBindingMode: "explicit", pictureBindingIds: [pictureBindingId] }];
    const artifact = director.artifacts.find(item => item.kind === "h3" && item.targetId === "seg1")!;
    artifact.references = [{ ...artifact.references[0], assetId: "ROLE", subjectId: "production-entity-legacy", nodeId: "identity", storageKey: "approved.png" }];
    director.sourceHash = directorHash(director.source);
    for (const item of director.artifacts) {
        item.sourceHash = director.sourceHash;
        item.receipt.sourceHash = director.sourceHash;
        item.status = "ready";
    }
    save(f.episode, "ep", director);
    const current = f.episode.get("ep"), group = current.draft.clipGroups.find(item => item.id === "seg1")!;
    const project = f.db.getCanvasProject(f.projectId)!;
    const projected = productionClipProjection(project, current.draft, group, group.segmentId!);
    assert.equal(projected.result.status, "ready", JSON.stringify(projected.result));
    assert.equal(projected.segment?.referenceBindings.length, 1);
    assert.equal(projected.segment?.referenceBindings[0].subjectId, "production-entity-legacy");
});
test("legacy character-group display names normalize through the exact source node and unused groups stay inactive", t => {
    const f = referenceClipFixture(t), initial = f.episode.get("ep"), director = initial.draft.director!;
    const subjectId = "SUB_ROLE", pictureBindingId = "picture:SUB_ROLE:identity";
    director.source.character_registry = [{ id: "ROLE", name: "Character" }];
    director.source.subject_registry = [{ id: subjectId, kind: "character",
        entityRef: { ownerKind: "episode", ownerId: "ep", kind: "character", id: "ROLE" },
        pictureBindings: [{ id: pictureBindingId, assetId: "ROLE", sourceNode: { projectId: f.projectId, nodeId: "identity" },
            selection: { mode: "node_selection" }, provides: ["identity"], retain: [], exclude: [], applicableState: {}, defaultFor: ["identity"] }] }];
    director.sourceHash = directorHash(director.source);
    for (const artifact of director.artifacts) {
        artifact.sourceHash = director.sourceHash;
        artifact.receipt.sourceHash = director.sourceHash;
        artifact.status = "ready";
    }
    const current = initial, group = current.draft.clipGroups.find(item => item.id === "seg1")!;
    const project = f.db.getCanvasProject(f.projectId)!;
    const baseline = productionClipProjection(project, current.draft, group, group.segmentId!);
    assert.equal(baseline.result.status, "ready", JSON.stringify(baseline.result));
    const legacyCharacterGroup = { id: "group-role", characterName: "Character", characterNodeId: "identity", subjectId: "Character Display Name",
        outfitEnabled: true, outfits: [{ id: "outfit-role", name: "Identity", role: "character_identity", pictureBindingId,
            url: "/media/approved.png", storageKey: "approved.png", mimeType: "image/png", enabled: true }] };
    const existing = { ...baseline.segment!, h3CharacterGroups: { "group-role": legacyCharacterGroup } };

    const projected = productionClipProjection(project, current.draft, group, group.segmentId!, existing);
    assert.equal(projected.result.status, "ready", JSON.stringify(projected.result));
    assert.equal(projected.segment?.h3CharacterGroups?.["group-role"]?.subjectId, subjectId, "display names are replaced by the registered stable Subject ID");
    assert.equal(projected.segment?.h3CharacterGroups?.["group-role"]?.outfitEnabled, false, "a formal group is not restored as manual after unused Shot references are reconciled");
    assert.deepEqual(projected.segment?.referenceBindings.map((ref: any) => [ref.sourceNodeId, ref.storageKey, ref.groupId]), [
        ["identity", "approved.png", undefined],
    ], "the old prompt still uses its exact standalone archived input, not a reactivated group");
    (director.source.shots as any[]).find(shot => shot.id === "s1").subject_usages = [];
    director.sourceHash = directorHash(director.source);
    for (const artifact of director.artifacts) {
        artifact.sourceHash = director.sourceHash;
        artifact.receipt.sourceHash = director.sourceHash;
    }
    const explicitEmpty = productionClipProjection(project, current.draft, group, group.segmentId!, existing);
    assert.equal(explicitEmpty.result.referenceCount, 0, "an explicit empty Subject selection wins over legacy artifact fallback");
});
test("a changed formal Prompt marks the existing Clip input outdated", t => {
    const f = referenceClipFixture(t);
    const current = f.episode.get("ep"), group = current.draft.clipGroups.find(item => item.id === "seg1")!;
    const project = f.db.getCanvasProject(f.projectId)!;
    const segmentId = "clip-existing-video";
    const director = current.draft.director!;
    director.sourceHash = directorHash(director.source);
    for (const artifact of director.artifacts) {
        artifact.sourceHash = director.sourceHash;
        artifact.receipt.sourceHash = director.sourceHash;
        artifact.status = "ready";
    }
    const baseline = productionClipProjection(project, current.draft, group, segmentId);
    assert.equal(baseline.result.status, "ready", JSON.stringify(baseline.result));
    const existing = { ...baseline.segment!, resultStorageKey: "video:existing", status: "success", inputOutdated: false };

    const unchanged = productionClipProjection(project, current.draft, group, segmentId, existing);
    assert.equal(unchanged.result.status, "ready", JSON.stringify(unchanged.result));
    assert.equal(unchanged.segment?.inputOutdated, false);

    const changed = structuredClone(current.draft), changedGroup = changed.clipGroups.find(item => item.id === group.id)!;
    const artifact = changed.director!.artifacts.find(item => item.targetId === group.id)!;
    const prompt = artifact.prompt.replace("Complete seg1", "Complete seg1 with the refreshed environment binding");
    assert.notEqual(prompt, artifact.prompt);
    artifact.prompt = prompt;
    artifact.sha256 = promptHash(prompt);
    artifact.receipt.promptHash = artifact.sha256;
    const projected = productionClipProjection(project, changed, changedGroup, segmentId, existing);
    assert.equal(projected.result.status, "ready");
    assert.equal(projected.segment?.inputOutdated, true);
    assert.equal(changedGroup.inputOutdated, true);
});
test("first and repeated Clip preparation persist approved references and identical frozen receipts", async t => {
    const f = referenceClipFixture(t), revision = f.episode.get("ep").revision;
    const first = await f.runner.prepareTargets("ep", revision, ["segment:seg1"], "reference-first");
    assert.equal(first.referenceSync?.[0].status, "ready", JSON.stringify(first.referenceSync));
    assert.equal(first.referenceSync?.[0].referenceCount, 1);
    const group = first.draft.clipGroups.find(group => group.id === "seg1")!;
    const read = () => (f.db.getCanvasProject(f.projectId)!.nodes as any[]).find(node => node.id === group.nodeId).metadata.segments.find((clip: any) => clip.id === group.segmentId);
    assert.equal(read().referenceBindings[0].storageKey, "approved.png");
    assert.equal(read().productionClipProjection.inputHash, clipInputHash(read()));
    assert.deepEqual((await f.runner.prepareTargets("ep", revision, ["segment:seg1"], "reference-first")).referenceSync, first.referenceSync);
    assert.equal((await f.runner.prepareTargets("ep", first.revision, ["segment:seg1"], "reference-again")).referenceSync?.[0].status, "ready");
    const canvas = f.db.getCanvasProject(f.projectId)!;
    const projection = structuredClone(read().productionClipProjection);
    const handRewritten = "subject_definitions:\n<Subject 1> hand rewritten subject.\n\nsummary:\n[Ref2VA] hand rewritten summary.\n\nretention_analysis:\n<Picture 1> (shots): fully_preserved\n\ndetailed_description:\n[Shot 1] hand rewritten detail.\n\noverall_soundscape:\nN/A\n\nnon_diegetic_music:\nN/A";
    const edit = f.stores.projects.applyOperations(f.projectId, Number(canvas.revision), [{ type: "update_h3_segment", nodeId: group.nodeId, segmentId: group.segmentId, patch: { prompt: handRewritten } }], { operationId: "manual-edit" });
    assert.equal(read().prompt, handRewritten);
    assert.deepEqual(read().productionClipProjection, projection);
    assert.equal(edit.revision, Number(canvas.revision) + 1);
    const prepared = await f.runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1"], "preserve-manual-edit");
    assert.equal(prepared.referenceSync?.[0].status, "ready");
    assert.deepEqual(read().productionClipProjection, projection, "unchanged formal inputs do not rewrite the manual edit baseline");
    assert.equal(read().prompt, handRewritten, "recompilation must retain the edited Clip prompt");
});
test("technically verified unreviewed references can be used without being marked approved", async t => {
    const f = referenceClipFixture(t);
    const candidate = structuredClone(f.d); candidate.assets.ROLE.status = "generated";
    save(f.episode, "ep", candidate);
    const draft = await f.runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1"], "reference-unreviewed");
    assert.equal(draft.referenceSync?.[0].status, "ready");
    const group = draft.draft.clipGroups.find(group => group.id === "seg1")!;
    const read = () => (f.db.getCanvasProject(f.projectId)!.nodes as any[]).find(node => node.id === group.nodeId).metadata.segments.find((clip: any) => clip.id === group.segmentId);
    assert.equal(read().referenceBindings.length, 1);
    assert.equal(f.episode.get("ep").draft.director!.assets.ROLE.status, "generated");
    candidate.assets.ROLE.status = "approved"; save(f.episode, "ep", candidate);
    assert.equal(read().referenceBindings.length, 1, "compilation/source apply projects existing Clip in the same transaction");
    const before = structuredClone(read());
    f.stores.projects.applyOperations(f.projectId, Number(f.db.getCanvasProject(f.projectId)!.revision), [{ type: "update_h3_segment", nodeId: group.nodeId, segmentId: group.segmentId, patch: { status: "running" } }], { runtimeWrite: true });
    const busy = await f.runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1"], "reference-busy");
    assert.equal(busy.referenceSync?.[0].status, "blocked"); assert.equal(read().prompt, before.prompt);
    assert.deepEqual(read().referenceBindings, before.referenceBindings);
});
test("a late invalid node or H3 field rolls back a mixed batch and its revision", t => {
    const f = referenceClipFixture(t); const project = f.db.getCanvasProject(f.projectId)!;
    assert.throws(() => f.stores.projects.applyOperations(f.projectId, Number(project.revision), [
        { type: "update_node", id: "identity", patch: { title: "must roll back" } },
        { type: "update_node", id: "identity", patch: { widht: 100 } },
    ], { operationId: "late-invalid" }));
    assert.equal(f.db.getCanvasProject(f.projectId)!.revision, project.revision);
    assert.deepEqual(f.db.getCanvasProject(f.projectId)!.nodes, project.nodes);
});

test("manual Clip edits remain usable and can be reconciled through the authored source", async t => {
    const f = referenceClipFixture(t);
    const prepared = await f.runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1"], "conflict-prepare");
    const group = prepared.draft.clipGroups.find(group => group.id === "seg1")!;
    f.stores.projects.applyOperations(f.projectId, Number(f.db.getCanvasProject(f.projectId)!.revision), [{ type: "update_h3_segment", nodeId: group.nodeId, segmentId: group.segmentId, patch: { title: "Reviewed entrance" } }], { operationId: "manual-title" });
    const blocked = await f.runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1"], "conflict-read");
    assert.equal(blocked.referenceSync?.[0].status, "ready", JSON.stringify(blocked.referenceSync));
    assert.equal((f.db.getCanvasProject(f.projectId)!.nodes as any[]).find(node => node.id === group.nodeId).metadata.segments.find((clip: any) => clip.id === group.segmentId).title, "Reviewed entrance");
    const candidate = structuredClone(f.episode.get("ep").draft.director!);
    (candidate.source.shots as any[])[0].title = "Reviewed entrance"; candidate.sourceHash = directorHash(candidate.source);
    candidate.artifacts.forEach(a => { a.sourceHash = candidate.sourceHash; a.receipt.sourceHash = candidate.sourceHash; });
    save(f.episode, "ep", candidate);
    const ready = await f.runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1"], "conflict-resolved");
    assert.equal(ready.referenceSync?.[0].status, "ready", JSON.stringify(ready.referenceSync));
});

test("adopt user soft-light preserves canonical prompt bytes and survives formal Clip projection", async t => {
    const f = referenceClipFixture(t);
    const prepared = await f.runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1"], "style-prepare");
    const group = prepared.draft.clipGroups.find(group => group.id === "seg1")!;
    const prompt = prepared.draft.director!.artifacts.find(artifact => artifact.targetId === "seg1")!.prompt;
    f.stores.projects.applyOperations(f.projectId, Number(f.db.getCanvasProject(f.projectId)!.revision), [{ type: "update_h3_segment", nodeId: group.nodeId, segmentId: group.segmentId, patch: { styleTemplateId: "soft-light" } }], { operationId: "manual-soft-light" });
    const request = { operationId: "adopt-soft-light", expectedRevision: f.episode.get("ep").revision, ops: [{ type: "adopt_director_clip_style", targetId: "seg1", nodeId: group.nodeId!, segmentId: group.segmentId!, canvasRevision: Number(f.db.getCanvasProject(f.projectId)!.revision), styleTemplateId: "soft-light" }] };
    await assert.rejects(async () => await f.episode.edit("ep", { ...request, operationId: "stale-adopt", ops: [{ ...request.ops[0], canvasRevision: request.ops[0].canvasRevision - 1 }] }), /画布版本/);
    const adopted = await f.episode.edit("ep", request);
    assert.equal((adopted.draft.director!.source.segments as any[])[0].styleTemplateId, "soft-light");
    assert.equal(adopted.draft.director!.artifacts.find(artifact => artifact.targetId === "seg1")!.prompt, prompt);
    assert.equal((await f.episode.edit("ep", request)).replayed, true);
    const compiled = structuredClone(adopted.draft.director!);
    compiled.artifacts.forEach(artifact => { artifact.status = "ready"; artifact.sourceHash = compiled.sourceHash; artifact.receipt.sourceHash = compiled.sourceHash; });
    save(f.episode, "ep", compiled);
    const ready = await f.runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1"], "style-sync");
    assert.equal(ready.referenceSync?.find(sync => sync.targetId === "seg1")?.status, "ready", JSON.stringify(ready.referenceSync));
    const clip = (f.db.getCanvasProject(f.projectId)!.nodes as any[]).find(node => node.id === group.nodeId).metadata.segments.find((clip: any) => clip.id === group.segmentId);
    assert.equal(clip.styleTemplateId, "soft-light"); assert.equal(clip.prompt, prompt);
    const runtime = resolveH3Runtime({ ...clip, h3ParameterPolicy: "defaults" }, {}, {}, { styleTemplateId: "cold-xianxia", videoSteps: 17 });
    assert.equal(runtime.params.styleTemplateId, "soft-light"); assert.equal(runtime.sources.styleTemplateId, "clip"); assert.equal(runtime.params.steps, 17);
    assert.equal(resolveH3Runtime({ ...clip, styleTemplateId: null, h3ParameterPolicy: "defaults" }, {}, {}, { styleTemplateId: "cold-xianxia" }).params.styleTemplateId, null);
    const undeclaredStyleClip = structuredClone(clip); delete undeclaredStyleClip.styleTemplateId;
    assert.equal(resolveH3Runtime({ ...undeclaredStyleClip, productionClipProjection: { ...clip.productionClipProjection, styleTemplateDeclared: false }, h3ParameterPolicy: "defaults" }, {}, {}, { styleTemplateId: "cold-xianxia" }).params.styleTemplateId, "cold-xianxia");
});

test("a new approved reference version projects only current Clips and retains the published input", async t => {
    const f = referenceClipFixture(t);
    const prepared = await f.runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1"], "version-first");
    const original = await publish(f.episode, "ep");
    const file = path.join(f.directory, "identity-v2.png"); fs.writeFileSync(file, "new reviewed identity");
    const sha256 = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    f.db.upsertMediaFile({ storageKey: "identity-v2.png", filePath: file, mimeType: "image/png", bytes: 21, width: 8, height: 8, durationMs: null, createdAt: new Date().toISOString() });
    f.stores.projects.applyOperations(f.projectId, Number(f.db.getCanvasProject(f.projectId)!.revision), [{ type: "update_node", id: "identity", metadata: { storageKey: "identity-v2.png" } }]);
    const candidate = structuredClone(f.episode.get("ep").draft.director!);
    (candidate.source.asset_plan as any[]).find(plan => plan.asset_id === "ROLE").version = "v2";
    candidate.assets.ROLE = { ...candidate.assets.ROLE, version: "v2", storageKey: "identity-v2.png", sha256 };
    candidate.sourceHash = directorHash(candidate.source);
    candidate.artifacts.forEach(a => { a.sourceHash = candidate.sourceHash; a.receipt.sourceHash = candidate.sourceHash; });
    const artifact = candidate.artifacts.find(a => a.targetId === "seg1")!;
    artifact.references[0] = { ...artifact.references[0], storageKey: "identity-v2.png", sha256 };
    save(f.episode, "ep", candidate, new Set(candidate.artifacts.map(artifact => artifact.targetId)));
    const group = prepared.draft.clipGroups.find(group => group.id === "seg1")!;
    const clip = (f.db.getCanvasProject(f.projectId)!.nodes as any[]).find(node => node.id === group.nodeId).metadata.segments.find((clip: any) => clip.id === group.segmentId);
    assert.equal(clip.referenceBindings[0].storageKey, "identity-v2.png");
    assert.equal(f.episode.version("ep", original.publishedVersion).snapshot.director!.artifacts.find(a => a.targetId === "seg1")!.references[0].storageKey, "approved.png");
    candidate.artifacts.forEach(a => { a.status = "stale"; }); save(f.episode, "ep", candidate);
    const stale = await f.runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1"], "version-stale");
    assert.equal(stale.referenceSync?.[0].status, "blocked");
    assert.equal(clip.referenceBindings[0].storageKey, "identity-v2.png");
});

test("formal outgoing flags survive projection and defaults; terminal Clip closes the chain", async t => {
    const f = referenceClipFixture(t);
    const boundary = { from: "seg1", to: "seg2", tailFrame: false, motionContext: true, reason: "Keep one uninterrupted camera take across the generation boundary" };
    const before = f.episode.get("ep");
    await f.episode.edit("ep", { operationId: "outgoing-flags", expectedRevision: before.revision, ops: [{ type: "set_director_boundary", boundary }] });
    const compiled = structuredClone(f.d);
    compiled.boundaries[0] = boundary;
    save(f.episode, "ep", compiled, new Set(compiled.artifacts.map(artifact => artifact.targetId)));
    const current = f.episode.get("ep"), project = f.db.getCanvasProject(f.projectId)!;
    const head = buildProductionClip(project, current.draft, current.draft.clipGroups[0], "head");
    const tail = buildProductionClip(project, current.draft, current.draft.clipGroups[1], "tail");
    assert.equal(head.tailFrameContinuation, false); assert.equal(head.motionContextEnabled, true);
    const resolved = resolveH3Runtime({ ...head, h3ParameterPolicy: "defaults" }, {}, { motionContextEnabled: false, tailFrameContinuation: false }, { motionContextEnabled: false, tailFrameContinuation: false });
    assert.equal(resolved.params.motionContextEnabled, true); assert.equal(resolved.params.tailFrameContinuation, false);
    const prepared = await f.runner.prepareTargets("ep", current.revision, ["segment:seg1", "segment:seg2"], "enabled-flags");
    const group = prepared.draft.clipGroups[0]; await publish(f.episode, "ep");
    const observer = new NativeProductionGeneration(f.db, f.stores, f.episode, f.shared, f.events);
    const manual = observer.prepare({ mode: "video", operation: "h3-run", projectId: f.projectId, nodeId: group.nodeId!, segmentId: group.segmentId!, params: { motionContextEnabled: false } });
    assert.equal(manual.command.params?.motionContextEnabled, false);
    assert.equal(current.draft.director!.boundaries[0].motionContext, true);
    assert.equal(tail.tailFrameContinuation, false); assert.equal(tail.motionContextEnabled, false);
    const conflict = structuredClone(current.draft);
    conflict.director!.boundaries[0].tailFrame = true;
    assert.throws(() => buildProductionClip(project, conflict, conflict.clipGroups[0], "invalid"), /CONTINUITY_MODES_CONFLICT/);
    const resetBoundary = { from: "seg1", to: "seg2", tailFrame: false, motionContext: false, reason: "Independent generation boundary" };
    const currentAfterConflict = f.episode.get("ep");
    await f.episode.edit("ep", { operationId: "reset-outgoing-boundary", expectedRevision: currentAfterConflict.revision, ops: [{ type: "set_director_boundary", boundary: resetBoundary }] });
    const refreshed = structuredClone(f.d); refreshed.boundaries[0] = resetBoundary;
    save(f.episode, "ep", refreshed, new Set(refreshed.artifacts.map(artifact => artifact.targetId)));
    const blocked = await f.runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1"], "missing-boundary");
    assert.equal(blocked.referenceSync?.[0].status, "ready");
});

test("saving a formal boundary synchronizes its two outgoing flags onto the scene H3 Clip", async t => {
    const f = referenceClipFixture(t), current = f.episode.get("ep"), group = current.draft.clipGroups[0];
    const canvas = f.db.getCanvasProject(f.projectId)!;
    f.stores.projects.applyOperations(f.projectId, Number(canvas.revision), [{
        type: "update_h3_segment", nodeId: group.nodeId!, segmentId: group.segmentId!, patch: { tailFrameContinuation: true, motionContextEnabled: false },
    }], { operationId: "manual-boundary-flags" });

    const beforeBoundaryEdit = f.episode.get("ep");
    await f.episode.edit("ep", { operationId: crypto.randomUUID(), expectedRevision: beforeBoundaryEdit.revision, ops: [{ type: "set_director_boundary", boundary: {
        from: "seg1", to: "seg2", tailFrame: false, motionContext: true, reason: "Keep this boundary continuous.",
    } }] });

    const updatedCanvas = f.db.getCanvasProject(f.projectId)!;
    const node = (updatedCanvas.nodes as any[]).find(item => item.id === group.nodeId);
    const segment = node.metadata.segments.find((item: any) => item.id === group.segmentId);
    assert.equal(segment.tailFrameContinuation, false);
    assert.equal(segment.motionContextEnabled, true);
});

test("tail frame toggle is stored on the predecessor and does not toggle the consumer or start a task", async t => {
    const f = referenceClipFixture(t);
    const readPair = () => {
        const record = f.episode.get("ep");
        const canvas = f.db.getCanvasProject(f.projectId)!;
        return ["seg1", "seg2"].map(id => {
            const group = record.draft.clipGroups.find(group => group.id === id)!;
            const node = (canvas.nodes as any[]).find(item => item.id === group.nodeId);
            return node.metadata.segments.find((item: any) => item.id === group.segmentId);
        });
    };
    const taskCount = () => (f.db.db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n;
    const beforeTaskCount = taskCount();
    for (const enabled of [true, false]) {
        const current = f.episode.get("ep");
        await f.episode.edit("ep", { operationId: crypto.randomUUID(), expectedRevision: current.revision, ops: [{
            type: "set_director_boundary",
            boundary: { from: "seg1", to: "seg2", tailFrame: enabled, motionContext: false, videoContinuation: false, reason: "Toggle only this boundary" },
        }] });
        const [preceding, consuming] = readPair();
        assert.equal(preceding.tailFrameContinuation, enabled);
        assert.notEqual(consuming.tailFrameContinuation, true);
        assert.equal(f.episode.get("ep").draft.director!.boundaries.find(edge => edge.from === "seg1")?.tailFrame, enabled);
        assert.equal(taskCount(), beforeTaskCount);
    }
});

test("switching incoming tail-frame to video continuation only stales the consumer", async t => {
    const f = referenceClipFixture(t);
    const groups = f.episode.get("ep").draft.clipGroups;
    const getClip = (group: typeof groups[number]) => {
        const node = (f.db.getCanvasProject(f.projectId)!.nodes as any[]).find(row=>row.id===group.nodeId);
        return node.metadata.segments.find((row:any)=>row.id===group.segmentId);
    };
    const apply = async (tailFrame:boolean,videoContinuation:boolean) => {
        await f.episode.edit("ep",{operationId:crypto.randomUUID(),expectedRevision:f.episode.get("ep").revision,ops:[{type:"set_director_boundary",
            boundary:{from:"seg1",to:"seg2",tailFrame,motionContext:false,videoContinuation,reason:"Change incoming continuity"}}]});
    };
    await apply(true,false);
    for (const group of groups.slice(0,2)) {
        const project=f.db.getCanvasProject(f.projectId)!;
        f.stores.projects.applyOperations(f.projectId,Number(project.revision),[{type:"update_h3_segment",nodeId:group.nodeId!,segmentId:group.segmentId!,
            patch:{status:"success",resultStorageKey:"video:"+group.id,inputOutdated:false,result:"/media/video:"+group.id}}],{runtimeWrite:true});
    }
    const previous=structuredClone(getClip(groups[0]));
    const consumer=structuredClone(getClip(groups[1]));
    const tasks=Number((f.db.db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as any).n);
    await apply(false,true);
    const changed=getClip(groups[0]),next=getClip(groups[1]);
    assert.equal(changed.videoContinuation,true);
    assert.equal(changed.tailFrameContinuation,false);
    assert.equal(changed.inputOutdated,false);
    assert.equal(changed.resultStorageKey,previous.resultStorageKey);
    assert.equal(changed.prompt,previous.prompt);
    assert.deepEqual(changed.referenceBindings,previous.referenceBindings);
    assert.equal(next.inputOutdated,true);
    assert.equal(next.resultStorageKey,consumer.resultStorageKey);
    assert.equal(Number((f.db.db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as any).n),tasks);
    // Repeating the same edge must not invalidate a subsequently selected consumer.
    const project=f.db.getCanvasProject(f.projectId)!;
    f.stores.projects.applyOperations(f.projectId,Number(project.revision),[{type:"update_h3_segment",nodeId:groups[1].nodeId!,segmentId:groups[1].segmentId!,patch:{inputOutdated:false}}],{runtimeWrite:true});
    await apply(false,true);
    assert.equal(getClip(groups[0]).inputOutdated,false);
    assert.equal(getClip(groups[1]).inputOutdated,false);
});

test("formal continuity can change between archived Clips without changing their selected videos or authoring", async t => {
    const f = referenceClipFixture(t);
    const groups = f.episode.get("ep").draft.clipGroups.slice(0, 2);
    const clip = (i:number) => (f.db.getCanvasProject(f.projectId)!.nodes as any[]).find(n=>n.id===groups[i].nodeId).metadata.segments.find((c:any)=>c.id===groups[i].segmentId);
    for (const group of groups) {
        let canvas=f.db.getCanvasProject(f.projectId)!;
        f.stores.projects.applyOperations(f.projectId, Number(canvas.revision), [{type:"update_h3_segment", nodeId:group.nodeId!, segmentId:group.segmentId!,patch:{resultStorageKey:"video:"+group.id,status:"success",inputOutdated:false}}],{runtimeWrite:true});
        canvas=f.db.getCanvasProject(f.projectId)!;
        f.stores.projects.applyOperations(f.projectId,Number(canvas.revision),[{type:"update_h3_segment",nodeId:group.nodeId!,segmentId:group.segmentId!,patch:{archived:true}}]);
    }
    const before=groups.map((_,i)=>structuredClone(clip(i)));
    const count=()=>Number((f.db.db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as any).n);
    const tasks=count();
    for(const [tailFrame,videoContinuation,motionContext] of [[true,false,false],[false,true,false],[false,false,true],[false,false,false]]) {
        await f.episode.edit("ep",{operationId:crypto.randomUUID(),expectedRevision:f.episode.get("ep").revision,ops:[{type:"set_director_boundary",boundary:{from:"seg1",to:"seg2",tailFrame,videoContinuation,motionContext,reason:"Explicit continuation edit"}}]});
        assert.equal(clip(0).tailFrameContinuation,tailFrame);
        assert.equal(clip(0).videoContinuation,videoContinuation);
        assert.equal(clip(0).motionContextEnabled,motionContext);
        assert.equal(clip(0).inputOutdated,false);
        assert.equal(clip(1).inputOutdated,true);
        for (let i=0;i<2;i++) {
            assert.equal(clip(i).archived,true);
            assert.equal(clip(i).resultStorageKey,before[i].resultStorageKey);
            assert.equal(clip(i).prompt,before[i].prompt);
            assert.deepEqual(clip(i).referenceBindings,before[i].referenceBindings);
        }
    }
    assert.equal(count(),tasks);
    await assert.rejects(async()=>f.episode.edit("ep",{operationId:crypto.randomUUID(),expectedRevision:f.episode.get("ep").revision,ops:[{type:"set_director_boundary",boundary:{from:"seg1",to:"seg2",tailFrame:true,motionContext:false,videoContinuation:true,reason:"invalid"}}]}),/互斥/);
});

test("removing a shared asset still used by Shots is rejected when its Subject is drama-owned", async t => {
    // Shared assets adopted from the drama canvas register their Subject against `drama`/`canvas`
    // instead of the episode. Matching the removal guard on the owner kind let those registrations
    // through, so the asset disappeared while the Shots kept an orphan picture binding and the whole
    // production contract became unwritable. The guard must match the stable entity identity.
    const f = fixture(t), sharedCanvas = ensureProductionCanvas(f.db, "shared-assets", "drama").project.id;
    ensureProductionCanvas(f.db, "episode", "ep");
    const canvasId = f.db.getDramaEpisode("ep")!.canvasId!;
    const sourceNodeId = "shared-person";
    f.db.applyCanvasProjectOperations(sharedCanvas, Number(f.db.getCanvasProject(sharedCanvas)!.revision), [{ type: "add_node", id: sourceNodeId,
        nodeType: "character", title: "Shared character", position: { x: 0, y: 0 }, width: 240, height: 320,
        metadata: { characterImages: [{ storageKey: "image:shared-role", name: "Identity" }], characterPrimaryIndex: 0 } }], { runtimeWrite: true });
    const sharedAsset = f.db.listSharedAssetRecordsForProject(sharedCanvas).find(asset => sourceOf(asset)?.sourceNodeId === sourceNodeId)!;
    const sharedSource = sourceOf(sharedAsset)!;
    const d = director(), bindingId = "picture:SUB_ROLE:shared";
    d.source.character_registry = [{ id: "ROLE", name: "Character" }];
    d.source.asset_plan = [...(d.source.asset_plan as any[]), { id: "SHARED_ROLE", kind: "character", entity_id: "ROLE", asset_name: "Character", version: "v1", depends_on: [],
        sharedSource }];
    d.source.subject_registry = [{ id: "SUB_ROLE", kind: "character", entityRef: { ownerKind: "drama", ownerId: "drama", kind: "character", id: "ROLE" },
        pictureBindings: [{ id: bindingId, assetId: "SHARED_ROLE", sourceNode: { projectId: canvasId, nodeId: entityNodeId({ kind: "episode", id: "ep" }, "character", "ROLE") },
            selection: { mode: "node_selection" }, provides: ["identity"], retain: [], exclude: [], applicableState: {}, defaultFor: ["identity"] }] }];
    const shot = (d.source.shots as any[]).find(item => item.id === "s1");
    shot.subject_usages = [{ subjectId: "SUB_ROLE", presentation: "visible", pictureBindingMode: "explicit", pictureBindingIds: [bindingId] }];
    d.sourceHash = directorHash(d.source);
    save(f.episode, "ep", d);

    await assert.rejects(async () => await f.episode.edit("ep", { operationId: "remove-still-referenced-shared", expectedRevision: f.episode.get("ep").revision,
        ops: [{ type: "remove_shared_director_asset", id: "SHARED_ROLE" }] }), /SUBJECT_STILL_REFERENCED/);
});

test("archiving an episode makes it read-only and rejects every non-archive write", async t => {
    const f = fixture(t);
    ensureProductionCanvas(f.db, "episode", "ep");
    const saved = save(f.episode, "ep", director());
    await publish(f.episode, "ep");
    assert.equal(f.episode.get("ep").archivedAt, null);

    const beforeArchive = f.episode.get("ep");
    const archived = await f.episode.edit("ep", { operationId: "archive-episode", expectedRevision: beforeArchive.revision, ops: [{ type: "set_archived", archived: true }] });
    assert.ok(archived.archivedAt, "archiving records a timestamp");
    assert.ok(f.episode.get("ep").archivedAt, "archived state persists");
    const archivedRevision = f.episode.get("ep").revision;

    await assert.rejects(async () => await f.episode.edit("ep", { operationId: "archived-settings", expectedRevision: archivedRevision, ops: [{ type: "set_settings", patch: { h3Model: "blocked" } }] }), /归档/);
    await assert.rejects(async () => await publish(f.episode, "ep"), /归档/);
    assert.throws(() => f.episode.restore("ep", 1, "archived-restore", archivedRevision), /归档/);
    await assert.rejects(async () => await f.episode.startBatch("ep", { runId: "archived-run", idempotencyKey: "archived-key", expectedRevision: archivedRevision, targets: ["segment:seg1"] }), /归档/);
    // The record-level toggle must be the only op; unarchive mixed with an edit is refused up front.
    await assert.rejects(async () => await f.episode.edit("ep", { operationId: "archived-mixed", expectedRevision: archivedRevision, ops: [{ type: "set_archived", archived: false }, { type: "set_settings", patch: {} }] }), /单独提交/);

    // Replaying the archive receipt stays valid and never rewrites the row again.
    const replayed = await f.episode.edit("ep", { operationId: "archive-episode", expectedRevision: beforeArchive.revision, ops: [{ type: "set_archived", archived: true }] });
    assert.equal(replayed.replayed, true);
    assert.equal(f.episode.get("ep").revision, archivedRevision);

    const unarchived = await f.episode.edit("ep", { operationId: "unarchive-episode", expectedRevision: archivedRevision, ops: [{ type: "set_archived", archived: false }] });
    assert.equal(unarchived.archivedAt, null);
    assert.equal(f.episode.get("ep").archivedAt, null);
    await f.episode.edit("ep", { operationId: "post-unarchive-settings", expectedRevision: f.episode.get("ep").revision, ops: [{ type: "set_settings", patch: { h3Model: "allowed" } }] });
    assert.equal(f.episode.get("ep").draft.settings.h3Model, "allowed");
    assert.equal(saved.revision > 0, true);
});

test("shared-canvas updates stop syncing into an archived episode and resume after unarchiving", async t => {
    const f = fixture(t), shared = ensureProductionCanvas(f.db, "shared-assets", "drama");
    const episodeCanvas = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    f.db.applyCanvasProjectOperations(shared.project.id, undefined, [{ type: "add_node", id: "shared-character", nodeType: "character", title: "共享人物", position: { x: 0, y: 0 }, width: 240, height: 320,
        metadata: { productionEntity: { ownerKind: "canvas", ownerId: shared.project.id, kind: "character", entityId: "CANON_CHARACTER" }, characterName: "共享人物", characterImages: [{ id: "old-image", storageKey: "image:old", url: "/media/old.png", name: "身份图" }], characterPrimaryIndex: 0 } }], { runtimeWrite: true });
    save(f.episode, "ep", director());
    const current = f.episode.get("ep");
    const sharedSource = { dramaId: "drama", assetId: f.db.listSharedAssetRecordsForProject(shared.project.id).find(a => sourceOf(a)?.sourceNodeId === "shared-character")!.id, sourceProjectId: shared.project.id, sourceNodeId: "shared-character" };
    const createAsset: any = { type: "create_manual_director_asset", assetPlan: { id: "SHARED_CHARACTER", kind: "character", asset_name: "共享人物", entity_id: "CHAR_SHARED", version: "v1", description: "角色身份", purpose: "共享角色", depends_on: [], status: "planned", canvas_scope: "episode", sharedSource },
        assetCard: { id: "SHARED_CHARACTER", asset_id: "SHARED_CHARACTER", asset_kind: "character", asset_version: "v1", prompt: "", references: [] }, registryKind: "character",
        registryEntity: { id: "CHAR_SHARED", name: "共享人物", description: "角色身份", appearance: "角色身份" },
        subject: { id: "SUB_SHARED", kind: "character", entityRef: { ownerKind: "episode", ownerId: "ep", kind: "character", id: "CHAR_SHARED" }, pictureBindings: [] } };
    const added = await f.episode.edit("ep", { operationId: "add-shared-character-for-archive-sync", expectedRevision: current.revision, ops: [createAsset] });
    const entityNode = (f.db.getCanvasProject(episodeCanvas)!.nodes as any[]).find(node => node.metadata?.productionEntity?.entityId === "CHAR_SHARED");
    const pictureBinding = added.draft.director!.source.subject_registry.find((subject: any) => subject.id === "SUB_SHARED")!.pictureBindings[0];
    const clip = { id: "shared-clip", prompt: "Keep <Picture 1> as the identity reference.", duration: 5, taskMode: "ref2va", status: "success", resultStorageKey: "video:old",
        referenceBindings: [{ id: "shared-ref", assetId: "shared-ref", label: "<Picture 1>", role: "character_identity", tags: [], enabled: false, usage: "reference", mediaType: "image", sourceNodeId: entityNode.id, subjectId: "SUB_SHARED", pictureBindingId: pictureBinding.id, storageKey: "image:old" }],
        h3CharacterGroups: { character: { id: "character", characterNodeId: entityNode.id, subjectId: "SUB_SHARED", characterName: "共享人物", characterAssetId: sharedSource.assetId, outfits: [{ id: "outfit", name: "身份图", role: "character_identity", enabled: true, sourceNodeId: entityNode.id, subjectId: "SUB_SHARED", pictureBindingId: pictureBinding.id, storageKey: "image:old", url: "/media/old.png" }] } },
        productionClipProjection: { fieldHashes: {} } };
    f.db.applyCanvasProjectOperations(episodeCanvas, undefined, [{ type: "add_node", id: "h3-shared", nodeType: "minimax-h3:video", title: "H3", position: { x: 600, y: 0 }, width: 620, height: 500,
        metadata: { ...createH3NodeMetadata({}, { segments: [clip] }), productionOwnerKind: "episode", productionOwnerId: "ep" } }]);
    const segment = () => ((f.db.getCanvasProject(episodeCanvas)!.nodes as any[]).find(node => node.id === "h3-shared").metadata.segments as any[])[0];
    assert.equal(segment().referenceBindings[0].storageKey, "image:old");

    await f.episode.edit("ep", { operationId: "archive-shared-episode", expectedRevision: f.episode.get("ep").revision, ops: [{ type: "set_archived", archived: true }] });
    f.db.applyCanvasProjectOperations(shared.project.id, undefined, [{ type: "update_node", id: "shared-character", metadata: { characterImages: [{ id: "blocked-image", storageKey: "image:blocked", url: "/media/blocked.png", name: "被拦截" }], characterPrimaryIndex: 0 } }]);
    assert.equal(segment().referenceBindings[0].storageKey, "image:old", "archived episodes keep their frozen shared references");
    assert.equal(segment().h3CharacterGroups.character.outfits[0].storageKey, "image:old");

    // Direct user canvas edits on the archived episode are refused too.
    assert.throws(() => f.db.applyCanvasProjectOperations(episodeCanvas, undefined, [{ type: "update_node", id: "h3-shared", patch: { title: "blocked" } }]), /归档/);

    await f.episode.edit("ep", { operationId: "unarchive-shared-episode", expectedRevision: f.episode.get("ep").revision, ops: [{ type: "set_archived", archived: false }] });
    f.db.applyCanvasProjectOperations(shared.project.id, undefined, [{ type: "update_node", id: "shared-character", metadata: { characterImages: [{ id: "new-image", storageKey: "image:new", url: "/media/new.png", name: "新版身份图" }], characterPrimaryIndex: 0 } }]);
    assert.equal(segment().referenceBindings[0].storageKey, "image:new", "unarchiving resumes shared-canvas synchronization");
});

test("共享绑定会顶掉同实体的本地副本绑定，含没有 entity_id 的导入记录", () => {
    // 本地导入共享资产时只登记了 canvas_scope，assetId 与 entity_id 都对不上共享记录。
    // 旧判据按 assetId 比对，于是旧绑定留在原地，Clip 里出现两条指向同一张图的参考。
    const director = { source: { asset_plan: [
        { id: "SHARED_ROLE", kind: "character", entity_id: "ROLE" },
        { id: "LOCAL_COPY", kind: "character" },
        { id: "OTHER_ROLE", kind: "character", entity_id: "OTHER" },
    ], shots: [] }, assets: {} } as any;
    const bindings = [
        { id: "legacy-copy", assetId: "LOCAL_COPY", sourceNode: { nodeId: "image-copy" }, selection: { mode: "latest_success" }, provides: ["identity"] },
        { id: "legacy-tail", assetId: "LOCAL_COPY", sourceNode: { nodeId: "image-tail" }, selection: { mode: "latest_success" }, provides: ["tail"] },
        { id: "other-role", assetId: "OTHER_ROLE", sourceNode: { nodeId: "image-other" }, selection: { mode: "latest_success" }, provides: ["identity"] },
        { id: "variant", assetId: "LOCAL_COPY", sourceNode: { nodeId: "image-copy" }, selection: { mode: "selected_result", resultId: "r1" }, provides: ["identity"] },
        { id: "already-shared", assetId: "SHARED_ROLE", sourceNode: { nodeId: "entity-node" }, selection: { mode: "node_selection" }, provides: ["identity"] },
    ];
    const ids = legacySharedBindingIds(director, bindings, "SHARED_ROLE", "ROLE", "entity-node", "identity");
    assert.deepEqual([...ids].sort(), ["legacy-copy"], "只顶掉占用同一用途的本地副本，服装变体/其他用途/其他角色保留");
});

test("set_director_clip_prompt 用 shotId 解析所在 Clip：免读画布、免修订号打包改镜+改词", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const d = director();
    Object.values(d.shotInputs).forEach(input => { input.assetIds = []; input.keyframePolicy = "none"; delete input.keyframeAssetId; });
    d.sourceHash = directorHash(d.source);
    d.artifacts = d.artifacts.map(artifact => ({ ...artifact, sourceHash: d.sourceHash, receipt: { ...artifact.receipt, sourceHash: d.sourceHash } }));
    save(f.episode, "ep", d);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const prepared = await runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1"], "prepare-shotid-prompt");
    const group = prepared.draft.clipGroups.find(item => item.id === "seg1")!;
    const shotId = String((d.source.segments as any[]).find(segment => segment.id === "seg1")!.shot_ids[0]);
    const after = await f.episode.edit("ep", { operationId: "shotid-prompt-batch", ops: [
        { type: "patch_director_source", entity: "shot", id: shotId, patch: { title: "雨夜官道" } },
        { type: "set_director_clip_prompt", shotId, prompt: "subject_definitions:\n<Subject 1> 雨夜官道马车车夫。\n\nsummary:\n[Ref2VA] 雨夜官道，马车侧翻。\n\nretention_analysis:\n<Picture 1> (shots): fully_preserved\n\ndetailed_description:\n[Shot 1] 师爷说：走。\n\noverall_soundscape:\n雨声\n\nnon_diegetic_music:\nN/A", confirmed: true, allowDirectClipEdit: true, reason: '既有测试的授权回写需要显式直改放行' },
    ] });
    assert.equal(after.revision, prepared.revision + 1);
    assert.equal((after.draft.director!.source.shots as any[]).find(item => item.id === shotId)?.title, "雨夜官道");
    const node = (f.db.getCanvasProject(projectId)!.nodes as any[]).find(item => item.id === group.nodeId)!;
    const clip = node.metadata.segments.find((item: any) => item.id === group.segmentId)!;
    assert.match(clip.prompt, /subject_definitions:/);
    assert.match(clip.prompt, /马车侧翻/);
});

test("set_director_clip_prompt 授权回写落状态表终态：ready + 画布段带当前源哈希与人工标记", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const d = director();
    Object.values(d.shotInputs).forEach(input => { input.assetIds = []; input.keyframePolicy = "none"; delete input.keyframeAssetId; });
    d.sourceHash = directorHash(d.source);
    d.artifacts = d.artifacts.map(artifact => ({ ...artifact, sourceHash: d.sourceHash, receipt: { ...artifact.receipt, sourceHash: d.sourceHash } }));
    save(f.episode, "ep", d);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const prepared = await runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1"], "prepare-prompt-state");
    const group = prepared.draft.clipGroups.find(item => item.id === "seg1")!;
    const shotId = String((d.source.segments as any[]).find(segment => segment.id === "seg1")!.shot_ids[0]);
    const hashAtWrite = f.episode.get("ep").draft.director!.sourceHash;
    const completePrompt = "subject_definitions:\n<Subject 1> 夜雨长街灯笼高悬。\n\nsummary:\n[Ref2VA] 夜雨长街。\n\nretention_analysis:\n<Picture 1> (shots): fully_preserved\n\ndetailed_description:\n[Shot 1] 灯笼高悬，行人稀少。\n\noverall_soundscape:\n雨声\n\nnon_diegetic_music:\nN/A";
    const written = await f.episode.edit("ep", { operationId: "prompt-state-write", ops: [
        { type: "set_director_clip_prompt", shotId, prompt: completePrompt, confirmed: true, allowDirectClipEdit: true, reason: '既有测试的授权回写需要显式直改放行' },
    ] });
    const row = f.db.db.prepare("SELECT prompt_status, prompt_error FROM episode_segment_prompt_states WHERE episode_id=? AND segment_id=?").get("ep", "seg1") as { prompt_status: string; prompt_error: string | null } | undefined;
    assert.equal(row?.prompt_status, "ready", "授权回写的撰写终态必须落状态表；段卡不得在新鲜写入后继续误报过期");
    const node = (f.db.getCanvasProject(projectId)!.nodes as any[]).find(item => item.id === group.nodeId)!;
    const clip = node.metadata.segments.find((item: any) => item.id === group.segmentId)!;
    assert.equal(clip.promptCustom, true, "显式授权的人工回写应带人工标记");
    assert.equal(clip.promptSourceHash, hashAtWrite, "画布段应记录写入时库内状态下的源稿哈希（提交收尾的规范化重算不在写入路径内）");
});

test("adoptCompiledPrompts 显式采用编译正文：源稿改动后画布跟走并清除人工标记", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const d = director();
    Object.values(d.shotInputs).forEach(input => { input.assetIds = []; input.keyframePolicy = "none"; delete input.keyframeAssetId; });
    d.sourceHash = directorHash(d.source);
    d.artifacts = d.artifacts.map(artifact => ({ ...artifact, sourceHash: d.sourceHash, receipt: { ...artifact.receipt, sourceHash: d.sourceHash } }));
    save(f.episode, "ep", d);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const prepared = await runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1"], "prepare-adopt");
    const group = prepared.draft.clipGroups.find(item => item.id === "seg1")!;
    const shotId = String((d.source.segments as any[]).find(segment => segment.id === "seg1")!.shot_ids[0]);
    const compiled = d.artifacts.find(artifact => artifact.targetId === "seg1" && artifact.status === "ready")?.prompt;
    assert.ok(compiled, "fixture 应有 seg1 的 ready 编译产物");
    const clipOf = () => ((f.db.getCanvasProject(projectId)!.nodes as any[]).find(item => item.id === group.nodeId)!.metadata.segments as any[]).find((item: any) => item.id === group.segmentId)!;
    const manualPrompt = "subject_definitions:\n<Subject 1> 夜雨长街灯笼高悬。\n\nsummary:\n[Ref2VA] 夜雨长街。\n\nretention_analysis:\n<Subject 1> (shots): fully_preserved\n\ndetailed_description:\n[Shot 1] 人工改笔的旧稿正文。\n\noverall_soundscape:\n雨声\n\nnon_diegetic_music:\nN/A";
    await f.episode.edit("ep", { operationId: "manual-pin", ops: [
        { type: "set_director_clip_prompt", shotId, prompt: manualPrompt, confirmed: true, allowDirectClipEdit: true, reason: "既有测试的授权回写需要显式直改放行" },
    ] });
    assert.equal(clipOf().promptCustom, true);
    assert.equal(clipOf().promptSourceHash, f.episode.get("ep").draft.director!.sourceHash);
    // 源稿改一个字段：产物随之过期（与真实链路一致，先重编译再采用）
    await f.episode.edit("ep", { operationId: "patch-title", ops: [
        { type: "patch_director_source", entity: "shot", id: shotId, patch: { title: "雨夜官道" } },
    ] });
    save(f.episode, "ep", f.episode.get("ep").draft.director!);
    const current = f.episode.get("ep").draft.director!;
    save(f.episode, "ep", { ...current, artifacts: current.artifacts.map(artifact => ({ ...artifact, status: "ready", sourceHash: current.sourceHash, receipt: { ...artifact.receipt, sourceHash: current.sourceHash } })) });
    // 显式采用：一次提交，画布正文回到编译产物，人工标记不留残
    const after = await f.episode.edit("ep", { operationId: "adopt-compiled", adoptCompiledPrompts: ["seg1"], ops: [
        { type: "patch_director_source", entity: "shot", id: shotId, patch: { title: "雨夜官道" } },
    ] });
    assert.equal((after.draft.director!.source.shots as any[]).find(item => item.id === shotId)?.title, "雨夜官道");
    const clip = clipOf();
    assert.equal(clip.prompt, compiled, "采用后画布正文 = 当前编译产物");
    assert.equal(clip.promptCustom, false, "人工标记必须随采用清除");
    assert.equal(clip.promptSourceHash, "", "旧稿哈希钉必须清空，后续同步才会继续跟随源稿");
});

const directPromptForMerge = (body: string) => `subject_definitions:\n<Subject 1> 夜雨长街。\n\nsummary:\n[Ref2VA] 夜雨长街。\n\nretention_analysis:\n<Picture 1> (shots): fully_preserved\n\ndetailed_description:\n[Shot 1] ${body}\n\noverall_soundscape:\n雨声\n\nnon_diegetic_music:\nN/A`;

function threeShotMergeSource() {
    const d = director(), source = d.source as Record<string, any>;
    const shotIds = ["shot22", "shot23", "shot24"];
    source.shots = shotIds.map((id, story_order) => ({
        ...source.shots[0], id, story_order, source_scene_id: "morning", duration_frames: [96, 120, 120][story_order],
    }));
    source.segments = [
        { ...source.segments[0], id: "seg12", mode: "Ref2VA", shot_ids: shotIds.slice(0, 1) },
        { ...source.segments[1], id: "old-seg", mode: "Ref2VA", shot_ids: shotIds.slice(1) },
    ];
    d.artifacts = []; d.assets = {}; d.shotInputs = {}; d.boundaries = []; source.asset_plan = [];
    return { d, source, shotIds };
}

test("formal prompt schedule rejects extra Shots, misplaced cuts and atomic replacements without changing the original", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const { d, shotIds } = threeShotMergeSource();
    const initial = await save(f.episode, "ep", d);
    const group = initial.draft.clipGroups.find(group => group.id === "old-seg")!;
    const prompt = directPromptForMerge("0–5s Hold as in [Shot 2].\n[Shot 2] At 00:05.000, covering 00:05.000–00:10.000. Turn.");
    const op = { type: "set_director_clip_prompt", shotId: shotIds[1], prompt, confirmed: true, allowDirectClipEdit: true, reason: "校对正式两镜时间与镜号顺序" };
    const saved = await f.episode.edit("ep", { operationId: "valid-two", ops: [op] });
    const original = f.db.getCanvasProject(projectId)!;
    const state = () => f.db.db.prepare("SELECT * FROM episode_segment_prompt_states WHERE episode_id='ep' AND segment_id='old-seg'").get();
    const priorState = state();
    const extra = prompt.replace("Turn.", "Turn.\n[Shot 3] Walk.");
    for (const [i, edit] of [{ ...op, prompt: extra }, { ...op, prompt: undefined, replacements: [{ oldText: "At 00:05.000", newText: "At 00:06.000" }] }].entries()) {
        await assertThrowsOrRejects(() => f.episode.edit("ep", { operationId: "bad-schedule-" + i, ops: [edit] }), /CLIP_SHOT_SCHEDULE_MISMATCH/);
    }
    assert.throws(() => f.db.applyCanvasProjectOperations(projectId, Number(original.revision), [{
        type: "update_h3_segment", nodeId: group.nodeId!, segmentId: group.segmentId!, patch: { prompt: extra, promptCustom: true },
    }]), /CLIP_SHOT_SCHEDULE_MISMATCH/);
    assert.deepEqual(f.db.getCanvasProject(projectId), original);
    assert.equal(f.episode.get("ep").revision, saved.revision);
    assert.deepEqual(state(), priorState);
    // Simulate a previously stored inconsistency. The read-only readiness check must diagnose it, not repair it.
    f.db.applyCanvasProjectOperations(projectId, Number(original.revision), [{
        type: "update_h3_segment", nodeId: group.nodeId!, segmentId: group.segmentId!, patch: { prompt: extra },
    }], { runtimeWrite: true });
    const legacy = f.db.getCanvasProject(projectId);
    const item = f.episode.workflowReadiness("ep").targets.find(item => item.targetId === "old-seg");
    assert.ok(item?.blockers.some(reason => reason.includes("CLIP_SHOT_SCHEDULE_MISMATCH")));
    assert.deepEqual(f.db.getCanvasProject(projectId), legacy);
    assert.equal(f.stores.tasks.list().length, 0);
});

const writeMergedPrompt = (shotId: string) => ({
    type: "set_director_clip_prompt", shotId, prompt: directPromptForMerge("镜22垫步。\n[Shot 2] 镜23逼近。\n[Shot 3] 镜24回望。"),
    confirmed: true, allowDirectClipEdit: true, reason: "为合并后的三个镜头写入完整正文",
});

test("prompt write materializes a drifted regroup and preserves the superseded take outside the active timeline", async t => {
    const f = fixture(t);
    const projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const { d, source, shotIds } = threeShotMergeSource();
    // Keep a current formal neighbor on the same node, plus a real historic
    // physical row from before the source regroup. Only the requested group is repaired.
    source.shots.push({ ...source.shots[0], id: "neighbor-shot", story_order: 3 });
    source.segments.push({ ...source.segments[0], id: "neighbor", shot_ids: ["neighbor-shot"] });
    const before = await save(f.episode, "ep", d);
    const old = before.draft.clipGroups.find(group => group.id === "old-seg")!;
    const missing = before.draft.clipGroups.find(group => group.id === "seg12")!;
    const neighbor = before.draft.clipGroups.find(group => group.id === "neighbor")!;
    assert.ok(old.nodeId && old.segmentId && missing.nodeId && missing.segmentId && neighbor.nodeId && neighbor.segmentId);
    const read = () => f.db.getCanvasProject(projectId)!;
    const locate = (nodeId: string, segmentId: string) => (read().nodes as any[]).find(node => node.id === nodeId)?.metadata.segments.find((clip: any) => clip.id === segmentId);
    const previousResult = { status: "success", resultStorageKey: "video:before-merge", result: "/media/before-merge.mp4",
        runtimeTaskId: "previous-task", generationLogId: "previous-log", cacheFingerprint: "previous-fingerprint", tailFrameAnchor: { storageKey: "image:old-tail" } };
    f.db.applyCanvasProjectOperations(projectId, Number(read().revision), [
        { type: "update_h3_segment", nodeId: old.nodeId, segmentId: old.segmentId, patch: previousResult },
        { type: "delete_h3_segment", nodeId: missing.nodeId, segmentId: missing.segmentId },
        { type: "update_h3_segment", nodeId: neighbor.nodeId, segmentId: neighbor.segmentId, patch: { prompt: "邻段手写正文" } },
    ], { runtimeWrite: true });
    // Imported historical drift: store source that was already regrouped,
    // deliberately bypassing today's source→canvas transaction for the fixture.
    const stored = f.episode.get("ep").draft;
    const currentSource = stored.director!.source as Record<string, any>;
    currentSource.segments[0].shot_ids = shotIds;
    currentSource.segments.splice(1, 1);
    stored.director!.sourceHash = directorHash(currentSource);
    f.db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id='ep'").run(JSON.stringify(withoutDirectorProjection(stored)));
    const setOldStatus = (status: string) => f.db.applyCanvasProjectOperations(projectId, Number(read().revision), [
        { type: "update_h3_segment", nodeId: old.nodeId!, segmentId: old.segmentId!, patch: { status } },
    ], { runtimeWrite: true });
    setOldStatus("running");
    const occupiedCanvas = read();
    await assertThrowsOrRejects(() => f.episode.edit("ep", {
        operationId: "occupied-old-clip", ops: [writeMergedPrompt(shotIds[0])],
    }), /正在执行任务/);
    assert.deepEqual(read(), occupiedCanvas);
    setOldStatus("success");
    const snapshot = read(), oldRow = locate(old.nodeId, old.segmentId), neighborRow = locate(neighbor.nodeId, neighbor.segmentId);
    const request = { operationId: "fix-formal-regroup", ops: [{ ...writeMergedPrompt(shotIds[0]), canvasRevision: Number(snapshot.revision) }] };
    const invalid = { ...request, operationId: "invalid-prompt-rolls-back", ops: [{ ...request.ops[0], prompt: "不完整的正文" }] };
    await assertThrowsOrRejects(() => f.episode.edit("ep", invalid), /六段|缺少|section/i);
    assert.deepEqual(read(), snapshot);
    const stale = { ...request, operationId: "stale-physical-address", ops: [{
        ...request.ops[0], shotId: undefined, nodeId: old.nodeId, segmentId: old.segmentId,
    }] };
    await assertThrowsOrRejects(() => f.episode.edit("ep", stale), /未绑定当前制作稿段/);
    assert.deepEqual(read(), snapshot);

    await f.episode.edit("ep", request);
    const after = f.episode.get("ep");
    const merged = after.draft.clipGroups.find(group => group.id === "seg12")!;
    assert.equal(merged.segmentId, missing.segmentId);
    assert.notEqual(merged.segmentId, old.segmentId);
    const row = locate(merged.nodeId!, merged.segmentId!);
    assert.deepEqual(row.storyboardShots.map((shot: any) => shot.id), shotIds);
    assert.equal(row.duration, 14);
    assert.equal(row.prompt, request.ops[0].prompt);
    assert.equal(row.resultStorageKey, undefined);
    assert.equal(row.tailFrameAnchor, undefined);
    assert.equal(locate(old.nodeId, old.segmentId), undefined);
    const neighborAfter = locate(neighbor.nodeId, neighbor.segmentId);
    assert.equal(neighborAfter.prompt, neighborRow.prompt);
    assert.deepEqual(neighborAfter.storyboardShots, neighborRow.storyboardShots);
    assert.deepEqual(neighborAfter.referenceBindings, neighborRow.referenceBindings);
    const archived = (read().nodes as any[]).filter(node => node.metadata?.productionArchiveLabel);
    assert.equal(archived.length, 1);
    assert.deepEqual(archived[0].metadata.segments, [oldRow]);
    assert.equal((f.db.db.prepare("SELECT prompt_status FROM episode_segment_prompt_states WHERE episode_id='ep' AND segment_id='seg12'").get() as any).prompt_status, "ready");
    const committed = read();
    assert.equal((await f.episode.edit("ep", request)).replayed, true);
    assert.deepEqual(read(), committed);
    assert.equal(f.stores.tasks.list().length, 0);
});

test("prepare_targets repairs imported regroup drift, reports physical Clip rows, and preserves the old take", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const { d, shotIds } = threeShotMergeSource();
    const before = await save(f.episode, "ep", d), [missing, old] = before.draft.clipGroups;
    const read = () => f.db.getCanvasProject(projectId)!;
    const receipt = { status: "success", resultStorageKey: "video:old-cut", runtimeTaskId: "old-task" };
    f.db.applyCanvasProjectOperations(projectId, Number(read().revision), [
        { type: "update_h3_segment", nodeId: old.nodeId!, segmentId: old.segmentId!, patch: receipt },
        { type: "delete_h3_segment", nodeId: missing.nodeId!, segmentId: missing.segmentId! },
    ], { runtimeWrite: true });
    const saved = f.episode.get("ep").draft, source = saved.director!.source as Record<string, any>;
    source.segments[0].shot_ids = shotIds;
    source.segments.splice(1, 1);
    saved.director!.sourceHash = directorHash(source);
    f.db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id='ep'").run(JSON.stringify(withoutDirectorProjection(saved)));
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const prepare = (op: string) => runner.prepareTargets("ep", before.revision, ["segment:seg12"], op);
    // A duplicate stale target is not a licence to retire either copy.
    const oldNode = (read().nodes as any[]).find(n => n.id === old.nodeId);
    const originalRow = oldNode.metadata.segments.find((c: any) => c.id === old.segmentId);
    f.db.applyCanvasProjectOperations(projectId, Number(read().revision), [
        { type: "add_h3_segment", nodeId: old.nodeId!, segment: { ...originalRow, id: "duplicate-old" } },
    ], { runtimeWrite: true });
    const conflict = read();
    await assert.rejects(() => prepare("ambiguous-old"), e => (e as any).code === "CLIP_PROJECTION_CONFLICT"
        && (e as any).details.targetId === "old-seg");
    assert.deepEqual(read(), conflict);
    f.db.applyCanvasProjectOperations(projectId, Number(read().revision), [
        { type: "delete_h3_segment", nodeId: old.nodeId!, segmentId: "duplicate-old" },
    ], { runtimeWrite: true });
    const untouched = read(), originalPrepare = f.db.db.prepare.bind(f.db.db);
    f.db.db.prepare = ((sql: string) => {
        if (sql.startsWith("UPDATE production_preparations SET receipt_json")) throw new Error("injected Clip receipt failure");
        return originalPrepare(sql);
    }) as typeof f.db.db.prepare;
    try { await assert.rejects(() => prepare("prepare-drift"), /injected Clip receipt failure/); }
    finally { f.db.db.prepare = originalPrepare; }
    assert.deepEqual(read(), untouched);
    assert.equal(f.episode.get("ep").revision, before.revision);
    const first = await prepare("prepare-drift");
    const active = (read().nodes as any[]).filter(n => !n.metadata?.productionArchiveLabel).flatMap(n => n.metadata.segments || []);
    assert.deepEqual(active.map(c => [c.id, c.sourceShotId, c.duration, c.resultStorageKey]), [[missing.segmentId, shotIds.join("~"), 14, undefined]]);
    const archive = (read().nodes as any[]).find(n => n.metadata?.productionArchiveLabel);
    assert.equal(archive.metadata.segments[0].resultStorageKey, receipt.resultStorageKey);
    assert.equal(archive.metadata.segments[0].runtimeTaskId, receipt.runtimeTaskId);
    const rows = first.layoutReceipt!.clips!;
    assert.deepEqual(rows, [
        { state: "created", targetId: "seg12", nodeId: missing.nodeId, segmentId: missing.segmentId },
        { state: "retired", targetId: "old-seg", nodeId: old.nodeId, segmentId: old.segmentId, archiveNodeId: archive.id },
    ]);
    const compact = productionWriteReceipt({ ok: true, production: first, layoutReceipt: first.layoutReceipt, mediaSubmitted: false },
        { tool: "production_prepare_targets", input: { kind: "episode", id: "ep" } }) as any;
    assert.equal(compact.mediaSubmitted, false);
    assert.deepEqual(compact.layoutReceipt.clips, rows);
    assert.equal(first.referenceSync?.[0]?.status, "blocked", "new Shot coverage is not a ready prompt or an authorization to generate");
    const snapshot = read(), replay = await prepare("prepare-drift");
    assert.deepEqual(replay.layoutReceipt, first.layoutReceipt);
    assert.deepEqual(read(), snapshot);
    const reuse = await runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg12"], "prepare-again");
    assert.deepEqual(reuse.layoutReceipt?.clips, [{ ...rows[0], state: "reused" }]);
    const request = { operationId: "write-first-merged-prompt", ops: [{
        type: "set_director_clip_prompt", shotId: shotIds[0], prompt: directPromptForMerge("Establish the street.\n[Shot 2] Track forward.\n[Shot 3] Turn back."), confirmed: true,
    }] };
    const written = await f.episode.edit("ep", request);
    assert.equal((await f.episode.edit("ep", request)).revision, written.revision);
    const finalNodes = read().nodes as any[];
    assert.equal(finalNodes.find(n => n.id === missing.nodeId).metadata.segments[0].prompt, request.ops[0].prompt);
    assert.equal(finalNodes.find(n => n.id === archive.id).metadata.segments[0].resultStorageKey, receipt.resultStorageKey);
    assert.equal(f.stores.tasks.list().length, 0);
});

test("prepare_targets reconstructs a missing Clip row from the current Shot partition even without an orphan row", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const { d, shotIds } = threeShotMergeSource();
    const before = await save(f.episode, "ep", d), [neighbor, missing] = before.draft.clipGroups;
    const read = () => f.db.getCanvasProject(projectId)!;
    const row = (g: typeof missing) => (read().nodes as any[]).find(n => n.id === g.nodeId)?.metadata.segments.find((s: any) => s.id === g.segmentId);
    const originalNeighbor = row(neighbor);
    f.db.applyCanvasProjectOperations(projectId, Number(read().revision), [
        { type: "delete_h3_segment", nodeId: missing.nodeId!, segmentId: missing.segmentId! },
    ], { runtimeWrite: true });
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const receipt = await runner.prepareTargets("ep", before.revision, ["segment:old-seg"], "recover-deleted-only");
    assert.equal(receipt.layoutReceipt?.clips?.[0]?.state, "created");
    assert.equal(row(missing)?.sourceShotId, shotIds.slice(1).join("~"));
    assert.deepEqual(row(missing).storyboardShots.map((s: any) => [s.id, s.duration]), [[shotIds[1], 5], [shotIds[2], 5]]);
    assert.equal(row(missing).duration, 10);
    assert.equal(row(missing).prompt, "");
    assert.deepEqual(row(neighbor), originalNeighbor);
    assert.equal(f.stores.tasks.list().length, 0);
});

test("prepare and prompt authoring both repair stale Shot timing even when the segment total still matches", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const { d, source, shotIds } = threeShotMergeSource();
    source.segments[0].shot_ids = shotIds;
    source.segments.splice(1, 1);
    const before = await save(f.episode, "ep", d), [group] = before.draft.clipGroups;
    const read = () => f.db.getCanvasProject(projectId)!;
    const row = () => (read().nodes as any[]).find(n => n.id === group.nodeId)?.metadata.segments.find((s: any) => s.id === group.segmentId);
    const drift = (storageKey: string) => f.db.applyCanvasProjectOperations(projectId, Number(read().revision), [
        { type: "update_h3_segment", nodeId: group.nodeId!, segmentId: group.segmentId!, patch: {
            duration: 14, storyboardShots: shotIds.map((id, i) => ({ id, duration: [5, 4, 5][i] })),
            status: "success", resultStorageKey: storageKey, tailFrameAnchor: { storageKey: "image:old-tail" },
        } },
    ], { runtimeWrite: true });
    const expectFixed = (storageKey: string) => {
        const active = row();
        assert.equal(active.sourceShotId, shotIds.join("~"));
        assert.deepEqual(active.storyboardShots.map((slot: any) => [slot.id, slot.duration]), shotIds.map((id, i) => [id, [4, 5, 5][i]]));
        assert.equal(active.duration, 14);
        assert.equal(active.resultStorageKey, undefined);
        assert.equal(active.tailFrameAnchor, undefined);
        assert.ok(active.results.some((take: any) => take.storageKey === storageKey));
    };
    drift("video:old-prepare");
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    await runner.prepareTargets("ep", before.revision, ["segment:seg12"], "repair-slot-timing");
    expectFixed("video:old-prepare");
    drift("video:old-author");
    // A physical address must keep its original target/version. It may not mark stale timing ready.
    const snapshot = read(), current = f.episode.get("ep");
    const byAddress = { ...writeMergedPrompt(shotIds[0]), shotId: undefined, nodeId: group.nodeId, segmentId: group.segmentId };
    await assertThrowsOrRejects(() => f.episode.edit("ep", { operationId: "write-to-stale-timeline", ops: [byAddress] }), /production_prepare_targets/);
    assert.equal(f.episode.get("ep").revision, current.revision);
    assert.deepEqual(read(), snapshot);
    await f.episode.edit("ep", { operationId: "write-despite-wrong-cut", ops: [writeMergedPrompt(shotIds[0])] });
    expectFixed("video:old-author");
    assert.equal(row().prompt, writeMergedPrompt(shotIds[0]).prompt);
    assert.equal(f.stores.tasks.list().length, 0);
});

test("regrouping cannot silently drop a Shot owned by the retained target", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const { d, shotIds } = threeShotMergeSource();
    const before = await save(f.episode, "ep", d), snapshot = f.db.getCanvasProject(projectId);
    const op = { type: "set_director_segment_group", segmentId: "old-seg", shotIds: [shotIds[1]], removeSegmentIds: [] };
    await assertThrowsOrRejects(() => f.episode.edit("ep", { operationId: "drop-owned-shot", ops: [op] }), /每个输出 Shot 必须且只能归属一个 Clip/);
    assert.equal(f.episode.get("ep").revision, before.revision);
    assert.deepEqual(f.db.getCanvasProject(projectId), snapshot);
    assert.equal(f.episode.operationReceipt("ep", "drop-owned-shot"), undefined);
});

test("a Clip with the right Shot IDs but stale duration repairs before the prompt is marked ready", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const { d, source, shotIds } = threeShotMergeSource();
    source.segments[0].shot_ids = shotIds;
    source.segments.splice(1, 1);
    const before = await save(f.episode, "ep", d);
    const [clip] = before.draft.clipGroups;
    const read = () => f.db.getCanvasProject(projectId)!;
    const take = { status: "success", duration: 9, resultStorageKey: "video:wrong-duration",
        tailFrameAnchor: { storageKey: "image:old-tail" } };
    f.db.applyCanvasProjectOperations(projectId, Number(read().revision), [
        { type: "update_h3_segment", nodeId: clip.nodeId!, segmentId: clip.segmentId!, patch: take },
    ], { runtimeWrite: true });
    await f.episode.edit("ep", { operationId: "repair-clip-duration-before-prompt", ops: [writeMergedPrompt(shotIds[0])] });
    const actual = (read().nodes as any[]).find(node => node.id === clip.nodeId)?.metadata.segments.find((row: any) => row.id === clip.segmentId);
    assert.equal(actual.sourceShotId, shotIds.join("~"));
    assert.equal(actual.duration, 14);
    assert.equal(actual.prompt, writeMergedPrompt(shotIds[0]).prompt);
    assert.equal(actual.resultStorageKey, undefined);
    assert.equal(actual.tailFrameAnchor, undefined);
    assert.deepEqual(actual.results.map((row: any) => [row.storageKey, row.duration]), [["video:wrong-duration", 9]]);
    assert.equal((f.db.db.prepare("SELECT prompt_status FROM episode_segment_prompt_states WHERE episode_id='ep' AND segment_id='seg12'").get() as any).prompt_status, "ready");
    assert.equal(f.stores.tasks.list().length, 0);
});

test("a standalone merge projects the new membership immediately without waiting for prompt authoring", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const { d, shotIds } = threeShotMergeSource();
    const before = await save(f.episode, "ep", d);
    const read = () => f.db.getCanvasProject(projectId)!;
    const old = before.draft.clipGroups[1];
    f.db.applyCanvasProjectOperations(projectId, Number(read().revision), [
        { type: "update_h3_segment", nodeId: old.nodeId!, segmentId: old.segmentId!, patch: { status: "success", resultStorageKey: "video:old-cut" } },
    ], { runtimeWrite: true });
    const committed = await f.episode.edit("ep", { operationId: "merge-only", expectedRevision: before.revision, ops: [
        { type: "set_director_segment_group", segmentId: "seg12", shotIds, removeSegmentIds: ["old-seg"] },
    ] });
    const groups = f.episode.get("ep").draft.clipGroups;
    assert.deepEqual(groups.map(group => group.shotIds), [shotIds]);
    const [group] = groups;
    const rows = (read().nodes as any[]).filter(node => !node.metadata?.productionArchiveLabel).flatMap(node => node.metadata?.segments || []);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, group.segmentId);
    assert.deepEqual(rows[0].storyboardShots.map((shot: any) => shot.id), shotIds);
    assert.equal(rows[0].duration, 14);
    assert.equal(rows[0].prompt, "");
    assert.equal(rows[0].resultStorageKey, undefined);
    assert.equal(committed.revision, before.revision + 1);
    assert.equal(f.stores.tasks.list().length, 0);
});

test("Clip merge and prompt write commit together, with ordered Shot timing and no old active results", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const { d, shotIds } = threeShotMergeSource();
    const before = await save(f.episode, "ep", d);
    const read = () => f.db.getCanvasProject(projectId)!;
    const [first, second] = before.draft.clipGroups;
    const videoOperations = [first, second].map((group, index) => ({
        type: "update_h3_segment" as const, nodeId: group.nodeId!, segmentId: group.segmentId!,
        patch: { status: "success", resultStorageKey: `video:old${index}`, cacheFingerprint: "previous", runtimeTaskId: `old-task-${index}` },
    }));
    f.db.applyCanvasProjectOperations(projectId, Number(read().revision), videoOperations, { runtimeWrite: true });
    await f.episode.edit("ep", { operationId: "merge-and-write", expectedRevision: before.revision, ops: [
        { type: "set_director_segment_group", segmentId: "seg12", shotIds, removeSegmentIds: ["old-seg"] }, writeMergedPrompt(shotIds[0]),
    ] });
    const [merged] = f.episode.get("ep").draft.clipGroups;
    const nodes = read().nodes as any[];
    const active = nodes.filter(node => !node.metadata?.productionArchiveLabel).flatMap(node => node.metadata?.segments || []);
    assert.equal(active.length, 1);
    assert.deepEqual(active[0].storyboardShots.map((shot: any) => shot.id), shotIds);
    assert.equal(active[0].id, merged.segmentId);
    assert.equal(active[0].id, first.segmentId);
    assert.equal(active[0].duration, 14);
    assert.equal(active[0].prompt, writeMergedPrompt(shotIds[0]).prompt);
    assert.equal(active[0].resultStorageKey, undefined);
    assert.equal(active[0].runtimeTaskId, undefined);
    assert.equal(active[0].cacheFingerprint, undefined);
    assert.deepEqual(active[0].results.map((result: any) => result.storageKey), ["video:old0"]);
    assert.deepEqual(nodes.filter(node => node.metadata?.productionArchiveLabel).flatMap(node => node.metadata.segments.map((clip: any) => clip.resultStorageKey)), ["video:old1"]);
    assert.equal((f.db.db.prepare("SELECT prompt_status FROM episode_segment_prompt_states WHERE episode_id='ep' AND segment_id='seg12'").get() as any).prompt_status, "ready");
    assert.equal(f.stores.tasks.list().length, 0);
});

test("direct prompt batch rolls back the canvas, episode state and receipt together; replay never re-applies a prompt (nine clip HTTP/CLI intent coverage)", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const d = director();
    const shotIds = Array.from({ length: 9 }, (_, index) => `batch-shot-${index + 1}`);
    (d.source as any).shots = shotIds.map((id, index) => ({ ...(d.source.shots as any[])[0], id, story_order: index }));
    (d.source as any).segments = shotIds.map((id, index) => ({ ...(d.source.segments as any[])[0], id: `batch-clip-${index + 1}`, shot_ids: [id] }));
    d.shotInputs = Object.fromEntries(shotIds.map(id => [id, { assetIds: [], keyframePolicy: "none" as const }]));
    d.artifacts = [];
    for (const input of Object.values(d.shotInputs)) {
        input.assetIds = []; input.keyframePolicy = "none"; delete input.keyframeAssetId;
    }
    save(f.episode, "ep", d);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const before = await runner.prepareTargets("ep", f.episode.get("ep").revision, shotIds.map((_, index) => `segment:batch-clip-${index + 1}`), "prepare-direct-write");
    const canvas = () => f.db.getCanvasProject(projectId)!;
    const state = () => f.db.db.prepare("SELECT * FROM episode_segment_prompt_states WHERE episode_id='ep' ORDER BY segment_id").all();
    const firstPreparedGroup = before.draft.clipGroups.find(group => group.id === "batch-clip-1")!;
    f.db.applyCanvasProjectOperations(projectId, Number(canvas().revision), [{ type: "update_h3_segment", nodeId: firstPreparedGroup.nodeId!, segmentId: firstPreparedGroup.segmentId!, patch: {
        status: "success", resultStorageKey: "video:old-batch-take", referenceBindings: [{ id: "ref-preserved", storageKey: "image:old-reference", enabled: false }],
    } }], { runtimeWrite: true });
    const oldCanvas = canvas(), oldState = state();
    const observed: number[] = [];
    f.db.onCanvasCommit(commit => observed.push(commit.revision));
    const canvasBaseline = Number(oldCanvas.revision);
    const ops = shotIds.map((shotId, index) => ({ type: "set_director_clip_prompt", confirmed: true, shotId,
        prompt: directPromptForMerge(`批量正文${index + 1}`), canvasRevision: canvasBaseline,
        allowDirectClipEdit: true, reason: "测试九段正式片段的原子写回与重放" }));
    const operationId = "write-nine-prompts";
    await assertThrowsOrRejects(() => f.episode.edit("ep", { operationId, ops: [...ops.slice(0, 8), { ...ops[8], shotId: "missing" }] }), /missing/);
    assert.deepEqual(canvas(), oldCanvas);
    assert.deepEqual(state(), oldState);
    assert.deepEqual(observed, []);
    assert.equal(f.episode.get("ep").revision, before.revision);
    assert.equal(f.db.db.prepare("SELECT 1 FROM episode_production_operations WHERE operation_id=?").get(operationId), undefined);

    const request = { operationId, expectedRevision: before.revision, ops };
    // A revision that became stale before the transaction starts must remain a real conflict.
    f.db.applyCanvasProjectOperations(projectId, canvasBaseline, [{ type: "update_h3_segment", nodeId: firstPreparedGroup.nodeId!, segmentId: firstPreparedGroup.segmentId!, patch: { prompt: "external edit" } }], { runtimeWrite: true });
    const afterExternalEdit = canvas();
    await assertThrowsOrRejects(() => f.episode.edit("ep", { ...request, operationId: "stale-nine-prompts" }), /画布版本已变化/);
    assert.deepEqual(canvas(), afterExternalEdit);
    assert.equal(f.episode.get("ep").revision, before.revision);
    const app = express(); app.use(express.json());
    let reopenCalls = 0;
    registerDramaProductionRoutes(app, f.episode, undefined, undefined, f.events, undefined, () => { reopenCalls++; });
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    const baseUrl = `http://127.0.0.1:${(server.address() as any).port}/drama/episodes/ep/production`;
    const contextResponse = await fetch(baseUrl + "/context");
    const initialContext = await contextResponse.json() as any;
    assert.equal(contextResponse.status, 200);
    assert.equal(initialContext.context.canvasRevision, Number(afterExternalEdit.revision));
    assert.equal(initialContext.context.clips.length, 9);
    const unifiedCheckout=await(await fetch(baseUrl+"?view=checkout")).json() as any;
    assert.deepEqual(initialContext.context.clips.map((clip:any)=>clip.promptBasis),unifiedCheckout.production.clips.map((clip:any)=>clip.promptBasis));
    const httpRequest = { ...request, ops: initialContext.context.clips.map((clip: any, index: number) => ({
        type: "set_director_clip_prompt", confirmed: true, shotId: clip.shotId,
        prompt: directPromptForMerge(`HTTP批量正文${index + 1}`), canvasRevision: initialContext.context.canvasRevision,
        allowDirectClipEdit: true, reason: "HTTP 九段人工提示词批量编辑测试",
    })) };
    const postEditOnly = async () => {
        const response = await fetch(baseUrl + "/ops?intent=edit_only", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(httpRequest) });
        return { status: response.status, body: await response.json() as any };
    };
    const firstHttp = await postEditOnly();
    assert.equal(firstHttp.status, 200, JSON.stringify(firstHttp.body));
    assert.deepEqual(firstHttp.body, { ok: true, operationId, revision: before.revision + 1, replayed: false, count: 9 });
    assert.equal(reopenCalls, 0, "edit_only must not reopen pipeline work");
    const committed = f.episode.get("ep");
    const afterCanvas = canvas(), afterState = state(), deltas = [...observed];
    assert.ok(deltas.length >= 2);
    assert.equal(afterState.length, 9);
    assert.ok(afterState.every(row => row.prompt_status === "ready"));
    const firstAfter = (afterCanvas.nodes as any[]).find(node => node.id === firstPreparedGroup.nodeId)!.metadata.segments.find((item: any) => item.id === firstPreparedGroup.segmentId);
    assert.equal(firstAfter.resultStorageKey, "video:old-batch-take");
    assert.deepEqual(firstAfter.referenceBindings, [{ id: "ref-preserved", storageKey: "image:old-reference", enabled: false }]);
    assert.equal(firstAfter.status, "success");
    const readbackResponse = await fetch(baseUrl + "/context");
    const readback = await readbackResponse.json() as any;
    assert.equal(readback.context.productionRevision, committed.revision);
    assert.equal(readback.context.clips.length, 9);
    assert.equal(readback.context.clips[0].prompt, httpRequest.ops[0].prompt);
    assert.deepEqual(readback.context.clips[0].references, [{ id: "ref-preserved", storageKey: "image:old-reference", enabled: false }]);
    assert.deepEqual(readback.context.clips[0].selectedResult, { storageKey: "video:old-batch-take" });
    const replayHttp = await postEditOnly();
    assert.deepEqual(replayHttp.body, { ok: true, operationId, revision: committed.revision, replayed: true, count: 9 });
    assert.equal(reopenCalls, 0, "replay must not reopen pipeline work");
    assert.deepEqual(canvas(), afterCanvas);
    assert.deepEqual(state(), afterState);
    assert.deepEqual(observed, deltas);
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-episode-http-"));
    t.after(() => fs.rmSync(workspaceRoot, { recursive: true, force: true }));
    const workspace = path.join(workspaceRoot, "episode");
    const cli = await import(new URL("../../../scripts/canvas-episode.mjs", import.meta.url).href) as {
        runEpisode(argv: string[], api: (route: string, body?: unknown) => Promise<any>): Promise<any>;
    };
    const api = async (route: string, body?: unknown) => {
        const response = await fetch(`http://127.0.0.1:${(server.address() as any).port}${route}`, {
            method: body ? "POST" : "GET", headers: { "content-type": "application/json" },
            ...(body ? { body: JSON.stringify(body) } : {}),
        });
        const result = await response.json() as any;
        if (!response.ok) throw Object.assign(new Error(result.error?.message || result.error || response.statusText), { status: response.status, committed: result.committed });
        return result;
    };
    await cli.runEpisode(["checkout", "ep", workspace], api);
    for (let index = 0; index < 9; index++) fs.writeFileSync(path.join(workspace, `${String(index + 1).padStart(3, "0")}.md`), directPromptForMerge(`CLI 批量正文${index + 1}`));
    const cliResult = await cli.runEpisode(["apply", workspace, "--edit-only"], api);
    assert.equal(cliResult.changed, 9);
    assert.equal(cliResult.remaining.length, 0);
    assert.equal(reopenCalls, 0, "CLI edit_only calls must not reopen pipeline work");
    const cliContextResponse = await fetch(baseUrl + "/context?clipIds=batch-clip-1");
    const cliContext = await cliContextResponse.json() as any;
    assert.equal(cliContext.context.clips[0].prompt, directPromptForMerge("CLI 批量正文1"));
    assert.deepEqual(cliContext.context.clips[0].references, [{ id: "ref-preserved", storageKey: "image:old-reference", enabled: false }]);
    assert.deepEqual(cliContext.context.clips[0].selectedResult, { storageKey: "video:old-batch-take" });
    assert.equal(f.stores.tasks.list().length, 0);
});

test("a canvas-owned prompt never changes an unrelated episode with the same ID", async t => {
    const f = fixture(t);
    f.db.createCanvasProject({ id: "ep", title: "Standalone", nodes: [], connections: [], viewport: { x: 0, y: 0, k: 1 } });
    const d = director();
    for (const input of Object.values(d.shotInputs)) {
        input.assetIds = []; input.keyframePolicy = "none"; delete input.keyframeAssetId;
    }
    save(f.shared, "ep", d);
    const runner = new EpisodeProductionRunner(f.shared, f.stores, {} as CanvasGenerationService);
    await runner.prepareTargets("ep", f.shared.get("ep").revision, ["segment:seg1"], "prepare-standalone-prompt");
    const written = await f.shared.edit("ep", { operationId: "standalone-prompt", ops: [
        { type: "set_director_clip_prompt", shotId: "s1", prompt: directPromptForMerge("画布专用正文"), confirmed: true, allowDirectClipEdit: true, reason: "测试画布制作稿的状态隔离" },
    ] });
    const group = written.draft.clipGroups.find(g => g.id === "seg1")!;
    const node = (f.db.getCanvasProject("ep")!.nodes as any[]).find(item => item.id === group.nodeId);
    assert.equal(node.metadata.segments.find((item: any) => item.id === group.segmentId).prompt, directPromptForMerge("画布专用正文"));
    assert.equal(f.db.db.prepare("SELECT 1 FROM episode_segment_prompt_states WHERE episode_id='ep'").get(), undefined);
    assert.equal(f.episode.get("ep").revision, 0);
});

test("first Studio prompt: resolve preparation from the source, reject wrong dialogue, save and replay without override", async t => {
    const f = fixture(t), d = director();
    d.artifacts = [];
    (d.source.shots as any[])[0].dialogues = [{ speaker: "访客", text: "请开门。" }];
    d.sourceHash = directorHash(d.source);
    seedUnboundEpisode(f, "ep", d);
    const request = { operationId: "first-draft-prompt", ops: [{ type: "set_director_clip_prompt", shotId: "s1", prompt: h3Prompt("<d>[Chinese] 请开门。</d>"), confirmed: true }] };
    const failure = async (op: typeof request) => {
        const result: any = await Promise.resolve().then(() => f.episode.edit("ep", op)).catch(e => e);
        assert.ok(result.diagnostics?.[0], "expected rejected operation");
        return result.diagnostics[0];
    };
    const missing = await failure(request);
    assert.equal(missing.code, "CLIP_NOT_ON_CANVAS");
    assert.equal(missing.suggestedAction.tool, "production_prepare_targets");
    const args = missing.suggestedAction.input;
    assert.equal(args.kind, "episode");
    assert.equal(args.id, "ep");
    assert.deepEqual(args.targets, ["segment:seg1"]);
    assert.equal(f.db.getDramaEpisode("ep")!.canvasId, null);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    await runner.prepareTargets(args.id, args.expectedRevision, args.targets, args.operationId);
    const projectId = f.db.getDramaEpisode("ep")!.canvasId!;
    const canvas = () => f.db.getCanvasProject(projectId)!;
    const before = canvas();
    const group = f.episode.get("ep").draft.clipGroups.find(g => g.id === "seg1")!;
    const clip = () => (canvas().nodes as any[]).find(n => n.id === group.nodeId).metadata.segments.find((c: any) => c.id === group.segmentId);
    assert.equal(clip().prompt, "");
    const wrong = { ...request.ops[0], prompt: h3Prompt("<d>[Chinese] 关门。</d>") };
    assert.equal((await failure({ operationId: "wrong-source-dialogue", ops: [wrong] })).code, "CLIP_DIALOGUE_MISMATCH");
    assert.deepEqual(canvas(), before);
    const wrote: any = await f.episode.edit("ep", request);
    assert.notEqual(wrote.source, "direct_clip_edit");
    assert.equal(clip().prompt, request.ops[0].prompt);
    const saved = canvas();
    assert.equal((await f.episode.edit("ep", request)).replayed, true);
    assert.deepEqual(canvas(), saved);
    assert.equal((await failure({ ...request, operationId: "needs-override" })).code, "DIRECT_CLIP_EDIT_BLOCKED");
    assert.equal(f.stores.tasks.list().length, 0);
});

for (const evidence of ["published", "stored take", "inactive result", "ambiguous"] as const) {
    test(`first Studio prompt: an empty editor with ${evidence} stays protected`, async t => {
        const f = fixture(t), d = director();
        d.artifacts = [];
        const projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
        const saved = await save(f.episode, "ep", d);
        const group = saved.draft.clipGroups.find(g => g.id === "seg1")!;
        const canvas = () => f.db.getCanvasProject(projectId)!;
        if (evidence === "inactive result") {
            f.db.applyCanvasProjectOperations(projectId, Number(canvas().revision), [{ type: "update_h3_segment",
                nodeId: group.nodeId!, segmentId: group.segmentId!, patch: { results: [{ storageKey: "video:previous" }] } }], { runtimeWrite: true });
        } else if (evidence === "stored take") {
            recordTake(f.db, { episodeId: "ep", ownerId: "seg1", kind: "video", storageKey: "video:historical", taskId: "old" });
        } else if (evidence === "published") {
            // A frozen release can exist even though the editor has no current video or prompt.
            const snapshot = JSON.stringify(withoutDirectorProjection(saved.draft));
            f.db.db.prepare("UPDATE episode_productions SET published_json=?,published_version=1 WHERE episode_id='ep'").run(snapshot);
            f.db.db.prepare("INSERT INTO episode_production_versions (episode_id,version,stage,snapshot_json,impact_json,created_at) VALUES ('ep',1,'director',?,'{}',?)").run(snapshot, new Date().toISOString());
        } else {
            const node = (canvas().nodes as any[]).find(n => n.id === group.nodeId);
            const duplicate = { ...node.metadata.segments.find((c: any) => c.id === group.segmentId), id: "duplicate" };
            f.db.applyCanvasProjectOperations(projectId, Number(canvas().revision), [{ type: "add_h3_segment", nodeId: group.nodeId!, segment: duplicate }], { runtimeWrite: true });
            assert.equal(f.episode.resolveDirectorSegmentRuntime("ep", "seg1").status, "ambiguous");
        }
        const before = canvas();
        const request = { operationId: "guard-empty", ops: [{ type: "set_director_clip_prompt", shotId: "s1", prompt: h3Prompt("访客开门。"), confirmed: true }] };
        const err: any = await Promise.resolve().then(() => f.episode.edit("ep", request)).catch(e => e);
        assert.ok(["DIRECT_CLIP_EDIT_BLOCKED", "CLIP_TARGET_AMBIGUOUS"].includes(err.diagnostics?.[0]?.code), JSON.stringify({code:err.code, diagnostics:err.diagnostics, message:err.message, revision:err.revision}));
        assert.deepEqual(canvas(), before);
        assert.equal(f.stores.tasks.list().length, 0);
    });
}

test("first Studio prompt: publishing another Clip does not lock a new Clip", async t => {
    const f = fixture(t), d = director(); d.artifacts = [];
    const projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const saved = await save(f.episode, "ep", d);
    const release = withoutDirectorProjection(saved.draft);
    release.director!.source.segments = (release.director!.source.segments as any[]).filter(s => s.id !== "seg1");
    release.director!.sourceHash = directorHash(release.director!.source);
    const snapshot = JSON.stringify(release);
    f.db.db.prepare("UPDATE episode_productions SET published_json=?,published_version=1 WHERE episode_id='ep'").run(snapshot);
    f.db.db.prepare("INSERT INTO episode_production_versions (episode_id,version,stage,snapshot_json,impact_json,created_at) VALUES ('ep',1,'director',?,'{}',?)").run(snapshot, new Date().toISOString());
    const group = f.episode.get("ep").draft.clipGroups.find(g => g.id === "seg1")!;
    const prompt = h3Prompt("The traveller returns.");
    await f.episode.edit("ep", { operationId: "new-clip-after-publication", ops: [
        { type: "set_director_clip_prompt", nodeId: group.nodeId, segmentId: group.segmentId, prompt, confirmed: true },
    ] });
    const node = (f.db.getCanvasProject(projectId)!.nodes as any[]).find(n => n.id === group.nodeId);
    assert.equal(node.metadata.segments.find((c: any) => c.id === group.segmentId).prompt, prompt);
    assert.deepEqual(f.db.db.prepare("SELECT snapshot_json FROM episode_production_versions WHERE episode_id='ep'").get()?.snapshot_json, snapshot);
});

test('set_director_clip_prompt 直改熔断：正式 Clip 无放行被拒、显式放行标 direct_clip_edit', async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, 'episode', 'ep').project.id;
    const d = director();
    Object.values(d.shotInputs).forEach(input => { input.assetIds = []; input.keyframePolicy = 'none'; delete input.keyframeAssetId; });
    d.sourceHash = directorHash(d.source);
    d.artifacts = d.artifacts.map(artifact => ({ ...artifact, sourceHash: d.sourceHash, receipt: { ...artifact.receipt, sourceHash: d.sourceHash } }));
    save(f.episode, 'ep', d);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const prepared = await runner.prepareTargets('ep', f.episode.get('ep').revision, ['segment:seg1'], 'prepare-direct-guard');
    const group = prepared.draft.clipGroups.find(item => item.id === 'seg1')!;
    const shotId = String((d.source.segments as any[]).find(segment => segment.id === 'seg1')!.shot_ids[0]);
    const nodeOf = () => (f.db.getCanvasProject(projectId)!.nodes as any[]).find(item => item.id === group.nodeId)!;
    const clipOf = () => nodeOf().metadata.segments.find((item: any) => item.id === group.segmentId)!;
    const seedPrompt = "subject_definitions:\n<Subject 1> 夜雨长街。\n\nsummary:\n[Ref2VA] 夜雨长街熔断种子。\n\nretention_analysis:\n<Picture 1> (shots): fully_preserved\n\ndetailed_description:\n[Shot 1] 熔断种子正文：夜雨长街。\n\noverall_soundscape:\n雨声\n\nnon_diegetic_music:\nN/A";
    await f.episode.edit('ep', { operationId: 'seed-guard-prompt', ops: [
        { type: 'set_director_clip_prompt', shotId, prompt: seedPrompt, confirmed: true, allowDirectClipEdit: true, reason: '测试种子写入需要显式直改放行' },
    ] });
    assert.equal(clipOf().prompt, seedPrompt);
    // 无放行直改被拒（熔断），且回执零写入
    const blocked: any = await Promise.resolve().then(() => f.episode.edit('ep', { operationId: 'guard-blocked', ops: [
        { type: 'set_director_clip_prompt', shotId, replacements: [{ oldText: '熔断种子正文', newText: '熔断污染正文' }], confirmed: true },
    ] })).catch((e: any) => e);
    assert.equal(blocked.diagnostics?.[0]?.code, 'DIRECT_CLIP_EDIT_BLOCKED');
    assert.equal(blocked.diagnostics?.[0]?.suggestedAction?.tool, 'production_edit');
    assert.equal(clipOf().prompt, seedPrompt, '熔断拒绝须零写入');
    // 显式放行通过且回执标 source=direct_clip_edit
    const allowed: any = await f.episode.edit('ep', { operationId: 'guard-allowed', ops: [
        { type: 'set_director_clip_prompt', shotId, replacements: [{ oldText: '熔断种子正文', newText: '熔断放行正文' }], confirmed: true, allowDirectClipEdit: true, reason: '用户明确要求直改该段正文措辞' },
    ] });
    assert.equal(allowed.source, 'direct_clip_edit');
    assert.equal(clipOf().prompt, seedPrompt.replace('熔断种子正文', '熔断放行正文'));
});

test('set_director_clip_prompt replacements 原子补丁：唯一命中写入、0/多命中拒写、revision CAS', async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, 'episode', 'ep').project.id;
    const d = director();
    Object.values(d.shotInputs).forEach(input => { input.assetIds = []; input.keyframePolicy = 'none'; delete input.keyframeAssetId; });
    d.sourceHash = directorHash(d.source);
    d.artifacts = d.artifacts.map(artifact => ({ ...artifact, sourceHash: d.sourceHash, receipt: { ...artifact.receipt, sourceHash: d.sourceHash } }));
    save(f.episode, 'ep', d);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const prepared = await runner.prepareTargets('ep', f.episode.get('ep').revision, ['segment:seg1'], 'prepare-replacements');
    const group = prepared.draft.clipGroups.find(item => item.id === 'seg1')!;
    const shotId = String((d.source.segments as any[]).find(segment => segment.id === 'seg1')!.shot_ids[0]);
    const nodeOf = () => (f.db.getCanvasProject(projectId)!.nodes as any[]).find(item => item.id === group.nodeId)!;
    const clipOf = () => nodeOf().metadata.segments.find((item: any) => item.id === group.segmentId)!;
    // 先整段写入一段已知六段式正文
    const seedPrompt = "subject_definitions:\n<Subject 1> 夜雨长街。\n\nsummary:\n[Ref2VA] 雨夜长街灯笼高悬，雨夜长街行人稀少。\n\nretention_analysis:\n<Picture 1> (shots): fully_preserved\n\ndetailed_description:\n[Shot 1] 雨夜长街灯笼高悬，雨夜长街行人稀少。台词：灯笼高悬处集合。\n\noverall_soundscape:\n雨声\n\nnon_diegetic_music:\nN/A";
    await f.episode.edit('ep', { operationId: 'seed-prompt-repl2', ops: [
        { type: 'set_director_clip_prompt', shotId, prompt: seedPrompt, confirmed: true, allowDirectClipEdit: true, reason: '既有测试的授权回写需要显式直改放行' },
    ] });
    const canvasRevision = Number(f.db.getCanvasProject(projectId)!.revision);
    // 唯一命中：写入且只改该处（补丁改台词后六段仍完整通过）
    await f.episode.edit('ep', { operationId: 'patch-repl2-ok', ops: [
        { type: 'set_director_clip_prompt', shotId, replacements: [{ oldText: '灯笼高悬处集合', newText: '灯笼低垂处集合' }], expectedRevision: canvasRevision, confirmed: true, allowDirectClipEdit: true, reason: '既有测试的授权回写需要显式直改放行' },
    ] });
    assert.equal(clipOf().prompt, seedPrompt.replace('灯笼高悬处集合', '灯笼低垂处集合'));
    assert.equal(clipOf().promptCustom, true);
    // 0 命中拒写
    const zeroError: any = await Promise.resolve().then(() => f.episode.edit('ep', { operationId: 'patch-repl2-zero', ops: [
        { type: 'set_director_clip_prompt', shotId, replacements: [{ oldText: '不存在的文本', newText: 'x' }], confirmed: true, allowDirectClipEdit: true, reason: '既有测试的授权回写需要显式直改放行' },
    ] })).catch((e: any) => e);
    assert.match(JSON.stringify(zeroError.diagnostics || zeroError.message || zeroError), /命中/);
    // 多命中拒写
    const multiError: any = await Promise.resolve().then(() => f.episode.edit('ep', { operationId: 'patch-repl2-multi', ops: [
        { type: 'set_director_clip_prompt', shotId, replacements: [{ oldText: '雨夜长街', newText: 'x' }], confirmed: true, allowDirectClipEdit: true, reason: '既有测试的授权回写需要显式直改放行' },
    ] })).catch((e: any) => e);
    assert.match(JSON.stringify(multiError.diagnostics || multiError.message || multiError), /命中/);
    assert.equal(clipOf().prompt, seedPrompt.replace('灯笼高悬处集合', '灯笼低垂处集合'));
    // revision CAS 冲突拒写
    const staleError: any = await Promise.resolve().then(() => f.episode.edit('ep', { operationId: 'patch-repl2-stale', ops: [
        { type: 'set_director_clip_prompt', shotId, replacements: [{ oldText: '灯笼低垂处集合', newText: '灯笼高悬处集合' }], expectedRevision: canvasRevision - 1, confirmed: true, allowDirectClipEdit: true, reason: '既有测试的授权回写需要显式直改放行' },
    ] })).catch((e: any) => e);
    assert.match(JSON.stringify(staleError.diagnostics || staleError.code || staleError.message || staleError), /版本冲突|REVISION_CONFLICT/);
    assert.equal(clipOf().prompt, seedPrompt.replace('灯笼高悬处集合', '灯笼低垂处集合'));
});

test('set_director_clip_prompt 六段闸：309 字摘要写正式段被拒且段上正文未变，六段完整正文通过', async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, 'episode', 'ep').project.id;
    const d = director();
    Object.values(d.shotInputs).forEach(input => { input.assetIds = []; input.keyframePolicy = 'none'; delete input.keyframeAssetId; });
    d.sourceHash = directorHash(d.source);
    d.artifacts = d.artifacts.map(artifact => ({ ...artifact, sourceHash: d.sourceHash, receipt: { ...artifact.receipt, sourceHash: d.sourceHash } }));
    save(f.episode, 'ep', d);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const prepared = await runner.prepareTargets('ep', f.episode.get('ep').revision, ['segment:seg1'], 'prepare-six-gate');
    const group = prepared.draft.clipGroups.find(item => item.id === 'seg1')!;
    const shotId = String((d.source.segments as any[]).find(segment => segment.id === 'seg1')!.shot_ids[0]);
    const nodeOf = () => (f.db.getCanvasProject(projectId)!.nodes as any[]).find(item => item.id === group.nodeId)!;
    const clipOf = () => nodeOf().metadata.segments.find((item: any) => item.id === group.segmentId)!;
    const seedPrompt = "subject_definitions:\n<Subject 1> 夜雨长街。\n\nsummary:\n[Ref2VA] 夜雨长街种子。\n\nretention_analysis:\n<Picture 1> (shots): fully_preserved\n\ndetailed_description:\n[Shot 1] 种子正文：夜雨长街。\n\noverall_soundscape:\n雨声\n\nnon_diegetic_music:\nN/A";
    await f.episode.edit('ep', { operationId: 'seed-six-gate', ops: [
        { type: 'set_director_clip_prompt', shotId, prompt: seedPrompt, confirmed: true, allowDirectClipEdit: true, reason: '测试种子写入需要显式直改放行' },
    ] });
    assert.equal(clipOf().prompt, seedPrompt);
    assert.equal(clipOf().promptCustom, true);
    // 309 字中文摘要覆盖正式段：被拒，段上正文与人工标记未变
    const summary309 = '雨夜官道，马车侧翻，众人惊呼，镜头缓推。'.repeat(12).slice(0, 309);
    const rejected: any = await Promise.resolve().then(() => f.episode.edit('ep', { operationId: 'six-gate-reject', ops: [
        { type: 'set_director_clip_prompt', shotId, prompt: summary309, confirmed: true, allowDirectClipEdit: true, reason: '模拟摘要覆盖正式段的直改放行' },
    ] })).catch((e: any) => e);
    assert.match(JSON.stringify(rejected.diagnostics || rejected.message || rejected), /PROMPT_INCOMPLETE_H3_SIX_SECTION/);
    assert.equal(clipOf().prompt, seedPrompt, '六段闸拒绝时段上正文未变');
    // replacements 把六段删成残稿：同样被拒
    const stripped: any = await Promise.resolve().then(() => f.episode.edit('ep', { operationId: 'six-gate-reject-repl', ops: [
        { type: 'set_director_clip_prompt', shotId, replacements: [{ oldText: 'non_diegetic_music:\nN/A', newText: '背景音乐略' }], confirmed: true, allowDirectClipEdit: true, reason: '模拟补丁删段的直改放行' },
    ] })).catch((e: any) => e);
    assert.match(JSON.stringify(stripped.diagnostics || stripped.message || stripped), /PROMPT_INCOMPLETE_H3_SIX_SECTION/);
    assert.equal(clipOf().prompt, seedPrompt);
    // 六段完整正文通过
    const completePrompt = seedPrompt.replace('种子正文：夜雨长街。', '新版正文：夜雨长街灯笼低垂。');
    await f.episode.edit('ep', { operationId: 'six-gate-pass', ops: [
        { type: 'set_director_clip_prompt', shotId, prompt: completePrompt, confirmed: true, allowDirectClipEdit: true, reason: '六段完整正文的直改放行' },
    ] });
    assert.equal(clipOf().prompt, completePrompt);
});

test("repartition materializes an unbound episode in the source commit and replays without reopening work", async t => {
    const f = fixture(t), d = director(), src = d.source as Record<string, any>, ids = ["s1", "s2"];
    src.shots = ids.map((id, story_order) => ({ ...src.shots[0], id, story_order, source_scene_id: "morning", duration_frames: 120 }));
    src.segments = [{ ...src.segments[0], shot_ids: ids }];
    // Imported episodes may have a valid script occurrence but no typed scene or bound canvas.
    src.scene_registry = []; src.subject_registry = []; src.asset_plan = [];
    d.shotInputs = {}; d.artifacts = []; d.assets = {};
    const before = await save(f.episode, "ep", d);
    assert.equal(f.episode.episodeInfo("ep").canvasId, null);
    const neverGenerate = { run: () => { throw new Error("unexpected media submission"); } } as unknown as CanvasGenerationService;
    const runner = new EpisodeProductionRunner(f.episode, f.stores, neverGenerate);
    let wakes = 0;
    const app = express(); app.use(express.json());
    registerDramaProductionRoutes(app, f.episode, runner, undefined, f.events, undefined, () => { wakes++; });
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    const url = `http://127.0.0.1:${(server.address() as any).port}/drama/episodes/ep/production/ops`;
    const request = { operationId: "atomic-split", expectedRevision: before.revision, ops: [{
        type: "repartition_director_clips", shotIds: ids,
        segments: ids.map(id => ({ shot_ids: [id], executionProfileSourceId: "seg1" })),
    }] };
    const post = async (input: unknown) => {
        const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
        return { status: response.status, body: await response.json() as any };
    };
    const apply = f.db.applyCanvasProjectOperations.bind(f.db);
    const failure = t.mock.method(f.db, "applyCanvasProjectOperations", (...args: Parameters<typeof apply>) => {
        if (args[3]?.operationId?.endsWith(":atomic-split:projection")) throw new Error("fixture canvas projection failure");
        return apply(...args);
    });
    const rollback = await post(request);
    failure.mock.restore();
    assert.notEqual(rollback.status, 200);
    assert.match(rollback.body.error, /fixture canvas projection failure/);
    assert.equal(f.episode.get("ep").revision, before.revision);
    assert.equal(f.episode.episodeInfo("ep").canvasId, null);
    assert.equal(f.episode.operationReceipt("ep", request.operationId), undefined);
    assert.equal(wakes, 0);
    const original = await post(request);
    assert.equal(original.status, 200, JSON.stringify(original.body));
    const committed = f.episode.get("ep");
    assert.equal(committed.revision, before.revision + 1, "source and canvas belong to one production commit");
    assert.deepEqual(committed.draft.clipGroups.map(group => group.shotIds), [["s1"], ["s2"]]);
    assert.ok(committed.draft.clipGroups.every(group => group.nodeId && group.segmentId));
    const canvasId = f.episode.episodeInfo("ep").canvasId!;
    const canvasBefore = f.db.getCanvasProject(canvasId);
    // Ignore the first response (as if the client disconnected) and repeat the same command.
    const replay = await post(request);
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.production.replayed, true);
    assert.equal(replay.body.production.revision, committed.revision);
    assert.deepEqual(f.db.getCanvasProject(canvasId), canvasBefore);
    assert.equal(f.episode.get("ep").revision, committed.revision);
    assert.equal(wakes, 1);
    assert.equal(f.stores.tasks.list().length, 0);
    const changed = await post({ ...request, ops: [{ ...request.ops[0], segments: [{ shot_ids: ids, executionProfileSourceId: "seg1" }] }] });
    assert.notEqual(changed.status, 200);
    assert.match(changed.body.error, /operationId 已用于不同/);
});

test("repartition split of a produced pair keeps one canvas row per new Clip when one Shot is a solo offscreen close-up", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const d = director(), source = d.source as Record<string, any>;
    // 现场形状：镜 A 单人近景（一人出镜、另一人画外），镜 B 双人中景；时长不同。
    source.character_registry = [{ id: "CHAR_LU", name: "陆沉" }, { id: "CHAR_MU", name: "慕璃" }];
    source.subject_registry = [
        { id: "CHAR_LU", kind: "character", entityRef: { ownerKind: "episode", ownerId: "ep", kind: "character", id: "CHAR_LU" }, pictureBindings: [] },
        { id: "CHAR_MU", kind: "character", entityRef: { ownerKind: "episode", ownerId: "ep", kind: "character", id: "CHAR_MU" }, pictureBindings: [] },
        { id: "room", kind: "scene", entityRef: { ownerKind: "episode", ownerId: "ep", kind: "scene", id: "room" }, pictureBindings: [] },
    ];
    source.shots = [
        { ...source.shots[0], id: "s1", story_order: 0, source_scene_id: "morning", duration_frames: 120,
            characters: ["CHAR_LU"], offscreen_character_ids: ["CHAR_MU"],
            dialogues: [{ speaker: "慕璃", text: "画外追问。" }],
            subject_usages: [
                { subjectId: "CHAR_LU", presentation: "visible", pictureBindingMode: "default", pictureBindingIds: [], referencePurpose: ["identity"] },
                { subjectId: "room", presentation: "state_context", pictureBindingMode: "default", pictureBindingIds: [], referencePurpose: ["environment"] }] },
        { ...source.shots[0], id: "s2", story_order: 1, source_scene_id: "morning", duration_frames: 168,
            characters: ["CHAR_LU", "CHAR_MU"], offscreen_character_ids: [],
            dialogues: [{ speaker: "慕璃", text: "收尾句。" }],
            subject_usages: [
                { subjectId: "CHAR_LU", presentation: "visible", pictureBindingMode: "default", pictureBindingIds: [], referencePurpose: ["identity"] },
                { subjectId: "CHAR_MU", presentation: "visible", pictureBindingMode: "default", pictureBindingIds: [], referencePurpose: ["identity"] },
                { subjectId: "room", presentation: "state_context", pictureBindingMode: "default", pictureBindingIds: [], referencePurpose: ["environment"] }] },
    ];
    source.segments = [{ ...source.segments[0], shot_ids: ["s1", "s2"] }];
    d.shotInputs = { s1: { assetIds: ["ROLE"], keyframePolicy: "none" }, s2: { assetIds: ["ROLE"], keyframePolicy: "none" } };
    d.artifacts = []; d.assets = {}; source.asset_plan = [];
    const before = await save(f.episode, "ep", d);
    await f.episode.publish("ep", { operationId: crypto.randomUUID(), expectedRevision: f.episode.get("ep").revision, stage: "director" });
    const old = f.episode.get("ep").draft.clipGroups[0];
    assert.deepEqual(old.shotIds, ["s1", "s2"]);
    // 旧段已出 12s 成片，两镜各有画布图像槽（live 现场 clip-23a030a8fe08dc5f803b13ec 的形状）。
    f.db.applyCanvasProjectOperations(projectId, Number(f.db.getCanvasProject(projectId)!.revision), [
        { type: "update_h3_segment", nodeId: old.nodeId!, segmentId: old.segmentId!, patch: {
            status: "success", resultStorageKey: "video:old", duration: 12,
            referenceBindings: [{ id: "bind-lu", mediaType: "image", role: "character", storageKey: "image:lu" }, { id: "bind-mu", mediaType: "image", role: "character", storageKey: "image:mu" }],
            referenceOrder: ["bind-lu", "bind-mu"],
            storyboardShots: [{ id: "s1", duration: 5, referenceBindingId: "bind-lu" }, { id: "s2", duration: 7, referenceBindingId: "bind-mu" }],
        } },
    ], { runtimeWrite: true });
    const current = f.episode.get("ep");
    const saved = await f.episode.edit("ep", { operationId: "split-solo-plus-pair", expectedRevision: current.revision, ops: [{
        type: "repartition_director_clips", shotIds: ["s1", "s2"],
        segments: [{ shot_ids: ["s1"] }, { shot_ids: ["s2"] }],
    }] });
    assert.deepEqual(saved.draft.clipGroups.map(group => group.shotIds), [["s1"], ["s2"]]);
    const rows = (f.db.getCanvasProject(projectId)!.nodes as any[])
        .flatMap(node => (node.metadata?.segments || []).map((s: any) => ({ node: node.id, id: s.id, src: s.sourceShotId, target: s.productionClipProjection?.targetId, dur: s.duration, results: (s.results || []).map((item: any) => item.storageKey), resultStorageKey: s.resultStorageKey })));
    assert.equal(rows.length, 2, "两个新分组各自 materialize 一条画布段落，不共享也不互相覆盖");
    for (const group of saved.draft.clipGroups) {
        const row = rows.find(item => item.target === group.id);
        assert.ok(row, `分组 ${group.id} 缺少画布段落`);
        assert.equal(row.src, group.shotIds.join("~"), `分组 ${group.id} 的 sourceShotId 未被兄弟分组覆盖`);
    }
    const durationOf = (shotIds: string[]) => rows.find(item => item.target === saved.draft.clipGroups.find(group => group.shotIds.join("~") === shotIds.join("~"))!.id)!.dur;
    assert.deepEqual([durationOf(["s1"]), durationOf(["s2"])], [5, 7]);
    // 旧段的成片进入版本历史，不再占用活动段身份。
    const retired = rows.find(item => item.id === old.segmentId)!;
    assert.deepEqual(retired.results, ["video:old"]);
    assert.equal(retired.resultStorageKey, undefined);
});

test("MCP storyboard and dialogue retry retain the authored request and the original committed revision", async t => {
    const f = fixture(t), d = director(), source = d.source as Record<string, any>;
    source.shots[0] = { ...source.shots[0], source_scene_id: "morning", dialogues: [{ speaker: "甲", text: "旧台词。" }] };
    source.shots[1] = { ...source.shots[1], source_scene_id: "night" };
    d.artifacts = [];
    await save(f.episode, "ep", d);
    const app = express(); app.use(express.json()); app.get("/plugins/mcp", (_req, res) => res.json({ ok: true, plugins: [] }));
    app.post("/mcp/observability/events", (_req, res) => res.json({ ok: true }));
    registerDramaProductionRoutes(app, f.episode);
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as any).port}`;
    const routes = registerBackendMcpHttpRoutes(app, { url, token: "fixture", port: 0, origins: [] });
    const client = new Client({ name: "orchestrated-write-replay", version: "1" });
    t.after(async () => { await client.close(); await routes.closeAll(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    await client.connect(new StreamableHTTPClientTransport(new URL(url + "/mcp?profile=full")));
    const call = async (name: string, input: Record<string, unknown>) => {
        const result: any = await client.callTool({ name, arguments: input });
        return { error: result.isError === true, value: JSON.parse(result.content[0].text) };
    };
    const initial = f.episode.get("ep").revision;
    const lines = { kind: "episode", id: "ep", operationId: "replace-lines", expectedRevision: initial, lines: [{ shotId: "s1", kind: "spoken", oldText: "旧台词。", newText: "新台词。" }] };
    const firstLines = await call("production_patch_lines", lines);
    assert.equal(firstLines.value.applied, true, JSON.stringify(firstLines));
    const next = initial + 1;
    assert.equal(f.episode.get("ep").revision, next);
    assert.equal(firstLines.value.sourceSaved, true);
    const storyboard = { kind: "episode", id: "ep", operationId: "replace-shots", expectedRevision: next,
        mode: "replace", chapterId: "ch1", scene: { sourceSceneId: "morning", environmentId: "room", beats: [{ title: "推门", action: "甲推开木门", seconds: 5 }] } };
    const firstShots = await call("production_write_storyboard", storyboard);
    assert.equal(firstShots.error, false, JSON.stringify(firstShots));
    assert.equal(firstShots.value.production.revision, next + 1);
    const replayShots = await call("production_write_storyboard", storyboard);
    assert.equal(replayShots.value.replayed, true, JSON.stringify(replayShots));
    assert.equal(replayShots.value.production.revision, next + 1);
    assert.ok(!Object.hasOwn(replayShots.value.production, "draft"), "replay keeps the small receipt");
    // The original Shot was replaced by the storyboard write. Recovery still verifies
    // the committed line command rather than pretending the historical text is still live.
    const replayLines = await call("production_patch_lines", lines);
    assert.equal(replayLines.value.replayed, true, JSON.stringify(replayLines));
    assert.equal(replayLines.value.revision, next);
    assert.equal(replayLines.value.applied, true);
    const alteredLines = await call("production_patch_lines", { ...lines, lines: [{ ...lines.lines[0], newText: "另一个请求。" }] });
    assert.equal(alteredLines.error, true, JSON.stringify(alteredLines));
    assert.equal(alteredLines.value.error.code, "IDEMPOTENCY_CONFLICT");
    const alteredShots = await call("production_write_storyboard", { ...storyboard, scene: { ...storyboard.scene, beats: [{ ...storyboard.scene.beats[0], action: "甲关门" }] } });
    assert.equal(alteredShots.error, true, JSON.stringify(alteredShots));
    assert.equal(alteredShots.value.error.code, "IDEMPOTENCY_CONFLICT");
    assert.equal(f.episode.get("ep").revision, next + 1);

    const raced = await fetch(url + "/drama/episodes/ep/production/ops", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ operationId: "raced-intent", expectedRevision: next,
            orchestrationIntentHash: "e".repeat(64), ops: [{ type: "set_settings", patch: { parallelScenes: true } }] }),
    });
    assert.equal(raced.status, 409, "an intervening write after planning cannot be overwritten");
    assert.equal(f.episode.operationReceipt("ep", "raced-intent"), undefined);
    f.db.db.prepare("DELETE FROM episode_production_operations WHERE episode_id=? AND operation_id=?").run("ep", lines.operationId);
    const pruned = await call("production_patch_lines", lines);
    assert.equal(pruned.error, true, JSON.stringify(pruned));
    assert.equal(pruned.value.error.code, "OPERATION_RECEIPT_UNAVAILABLE");
    assert.match(pruned.value.error.message, /已提交但原回执已清理/);
    assert.equal(f.episode.get("ep").revision, next + 1);
    assert.equal(f.stores.tasks.list().length, 0);
});

test("cutpoint decisions bind to the currently selected adjacent takes without touching the canvas", async t => {
    const f = fixture(t);
    const projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const d = director();
    d.artifacts = [];
    await save(f.episode, "ep", d);
    const preparation = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const ready = await preparation.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1", "segment:seg2"], "cutpoint-fixture");
    const [left, right] = ["seg1", "seg2"].map(id => {
        const clip = ready.draft.clipGroups.find(group => group.id === id)!;
        assert.ok(clip.nodeId && clip.segmentId);
        return { targetId: id, nodeId: clip.nodeId, segmentId: clip.segmentId, storageKey: `video:${id}`, generationLogId: `log-${id}` };
    });
    const seed = (sides: typeof left[]) => f.db.applyCanvasProjectOperations(projectId, f.db.getCanvasProjectRevision(projectId)!, sides.map(side => ({
        type: "update_h3_segment", nodeId: side.nodeId, segmentId: side.segmentId,
        patch: { status: "success", resultStorageKey: side.storageKey, generationLogId: side.generationLogId, results: [{ storageKey: side.storageKey, generationLogId: side.generationLogId }] },
    })), { runtimeWrite: true });
    seed([left, right]);
    const canvasRevision = f.db.getCanvasProjectRevision(projectId);
    const op = { type: "set_final_cutpoint_review", left, right, decision: "usable" };
    const write = (operationId: string, operation: unknown) => Promise.resolve().then(() => f.episode.edit("ep", { operationId, ops: [operation] }));
    const saved = await write("cutpoint-review", op);
    assert.deepEqual(saved.draft.director!.workflow.finalCutpointReviews, [{ left, right, decision: "usable" }]);
    assert.equal(f.db.getCanvasProjectRevision(projectId), canvasRevision);
    assert.equal((await write("cutpoint-review", op)).revision, saved.revision);
    const mismatch = (e: any) => e.diagnostics?.some((item: any) => item.code === "CUTPOINT_INPUT_CHANGED");
    await assert.rejects(write("cutpoint-reversed", { ...op, left: right, right: left }), mismatch);
    const replacement = { ...right, generationLogId: "new-log-same-key" };
    seed([replacement]);
    await assert.rejects(write("cutpoint-old-take", { ...op, decision: "revise" }), mismatch);
    await write("cutpoint-new-take", { ...op, right: replacement, decision: "revise" });
    assert.deepEqual(f.episode.get("ep").draft.director!.workflow.finalCutpointReviews, [{ left, right: replacement, decision: "revise" }]);
});

test("cutpoint evidence rejects same-key media changes after viewing and only binds explicit exact evidence", async t => {
    const f=fixture(t), projectId=ensureProductionCanvas(f.db,"episode","ep").project.id;
    const d=director(); d.artifacts=[];
    await save(f.episode,"ep",d);
    const runner=new EpisodeProductionRunner(f.episode,f.stores,{} as CanvasGenerationService);
    const ready=await runner.prepareTargets("ep",f.episode.get("ep").revision,["segment:seg1","segment:seg2"],"exact-cutpoint-fixture");
    const sides=["seg1","seg2"].map(id=>{
        const clip=ready.draft.clipGroups.find(group=>group.id===id)!;
        const filePath=path.join(f.directory,id+".mp4");
        const storageKey="video:"+id;
        fs.writeFileSync(filePath,Buffer.from("fixture-"+id));
        f.db.upsertMediaFile({storageKey,filePath,mimeType:"video/mp4",bytes:fs.statSync(filePath).size,width:16,height:16,durationMs:5000,createdAt:new Date().toISOString()});
        return {targetId:id,nodeId:clip.nodeId!,segmentId:clip.segmentId!,storageKey,generationLogId:""};
    });
    f.db.applyCanvasProjectOperations(projectId,f.db.getCanvasProjectRevision(projectId)!,sides.map(side=>({
        type:"update_h3_segment",nodeId:side.nodeId,segmentId:side.segmentId,
        patch:{status:"success",resultStorageKey:side.storageKey,results:[{storageKey:side.storageKey}]},
    })),{runtimeWrite:true});
    const {auditDirectorPrompts}=await import("./director-prompt-audit.js");
    const read=()=>auditDirectorPrompts(f.episode,"ep").continuity[0];
    const old=read(); assert.ok(old?.basis);
    const op={type:"set_final_cutpoint_review",left:sides[0],right:sides[1],decision:"usable"};
    const write=(operationId:string,basis?:string)=>Promise.resolve().then(()=>f.episode.edit("ep",{operationId,ops:[{...op,...(basis?{expectedEvidenceBasis:basis}:{})}]}));
    await write("legacy-cutpoint");
    assert.equal(read().status,"not_checked");
    await write("exact-cutpoint",old.basis!);
    assert.equal(read().status,"reviewed_usable");
    fs.writeFileSync(path.join(f.directory,"seg2.mp4"),Buffer.from("changed-seg2"));
    assert.equal(read().status,"not_checked");
    await assert.rejects(write("stale-cutpoint",old.basis!), (e:any)=>e.diagnostics?.some((item:any)=>item.code==="CUTPOINT_INPUT_CHANGED"));
    const current=read(); assert.ok(current.basis);
    await write("new-cutpoint",current.basis!);
    assert.equal(read().status,"reviewed_usable");
});

test("formal MCP prompt save rejects verified wearer/picture conflicts atomically and stores corrected editable prose", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const d = director();
    Object.values(d.shotInputs).forEach(input => { input.assetIds = []; input.keyframePolicy = "none"; delete input.keyframeAssetId; });
    save(f.episode, "ep", d);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const prepared = await runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1"], "prepare-ref-guard");
    const { nodeId, segmentId } = prepared.draft.clipGroups.find(g => g.id === "seg1")!;
    const ref = (id: string, label: string, role: string, subjectId: string, usage = "reference") => ({
        id, assetId: id, enabled: true, label, role, subjectId, usage, mediaType: "image", storageKey: "image:" + id,
    });
    const refs = [ref("sc", "澜河河底", "scene", "ENV"), ref("kf", "首帧", "keyframe", "ANCHOR", "first_frame"), ref("mu", "慕璃", "character_identity", "MU")];
    const prompt = directPromptForMerge("<Subject 2> enters <Subject 1> from <Picture 2>.").replace("<Subject 1> 夜雨长街。", "<Subject 1> is the submerged riverbed from <Picture 1>.\n<Subject 2> is 慕璃 from <Picture 3>.");
    const bad = prompt.replace("慕璃 from <Picture 3>", "慕璃 from <Picture 2>");
    f.db.applyCanvasProjectOperations(projectId, undefined, [{ type: "update_h3_segment", nodeId: nodeId!, segmentId: segmentId!,
        patch: { taskMode: "ref2va", referenceBindings: refs, referenceOrder: refs.map(r => r.id), prompt: bad } }], { runtimeWrite: true });
    const before = f.db.getCanvasProject(projectId)!, revision = f.episode.get("ep").revision;
    const op = { type: "set_director_clip_prompt", nodeId, segmentId, confirmed: true, allowDirectClipEdit: true, reason: "核对画布主体及首帧后提交本段正式提示词" };
    await assert.rejects(async () => f.episode.edit("ep", { operationId: "bad-ref-write", ops: [{ ...op, prompt: bad }] }), (e: any) => {
        assert.equal(e.diagnostics?.[0]?.code, "prompt_subject_reference_conflict", e.message);
        assert.deepEqual(e.diagnostics[0].suggestedAction.input, { projectId, nodeId, segmentId }); return true;
    });
    assert.deepEqual(f.db.getCanvasProject(projectId), before);
    assert.equal(f.episode.get("ep").revision, revision);
    assert.ok(f.episode.diagnoseBindings("ep", "seg1").integrity.issues.some(i => i.code === "prompt_subject_reference_conflict" && i.nodeId === nodeId));
    await f.episode.edit("ep", { operationId: "good-ref-write", ops: [{ ...op, replacements: [{ oldText: "慕璃 from <Picture 2>", newText: "慕璃 from <Picture 3>" }] }] });
    const actual = (f.db.getCanvasProject(projectId)!.nodes as any[]).find(n => n.id === nodeId).metadata.segments.find((s: any) => s.id === segmentId);
    assert.equal(actual.prompt, prompt);
    assert.ok(!f.episode.diagnoseBindings("ep", "seg1").integrity.issues.some(i => i.code === "prompt_subject_reference_conflict"));
});

test("atomically saves a Shot patch, addressed H3 references and final authored Picture tags", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const d = director();
    (d.source.segments as any[])[0].mode = "Ref2VA";
    d.artifacts = [];
    for (const input of Object.values(d.shotInputs)) {
        input.assetIds = []; input.keyframePolicy = "none"; delete input.keyframeAssetId;
    }
    await save(f.episode, "ep", d);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const base = await runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1", "segment:seg2"], "prepare-atomic-clip");
    const canvas = () => f.db.getCanvasProject(projectId)!;
    const group = base.draft.clipGroups.find(item => item.id === "seg1")!;
    const live = (targetId = "seg1") => ((canvas().nodes as any[]).flatMap(n => n.metadata?.segments ?? [])).find(row => row.productionClipProjection?.targetId === targetId);
    const refs = ["a", "b"].map(id => ({ id, assetId: id, label: id, storageKey: `image:${id}`, role: "character_identity", subjectId: id === "a" ? "ACTOR_A" : "ACTOR_B", mediaType: "image", usage: "reference", enabled: true }));
    const oldBody = h3Prompt("A visitor steadies the object shown in <Picture 1>.");
    f.db.applyCanvasProjectOperations(projectId, Number(canvas().revision), [{
        type: "update_h3_segment", nodeId: group.nodeId!, segmentId: group.segmentId!,
        patch: { prompt: oldBody, promptSourceHash: base.draft.director!.sourceHash, referenceBindings: refs, referenceOrder: ["a", "b"],
            resultStorageKey: "video:prior", results: [{ storageKey: "video:prior", prompt: oldBody }] },
    }], { operationId: "seed-atomic-clip-canvas", runtimeWrite: true });
    const address = { projectId, nodeId: group.nodeId!, segmentId: group.segmentId!, expectedCanvasRevision: Number(canvas().revision) };
    const events: number[] = [];
    f.db.onCanvasCommit(commit => events.push(commit.revision));
    const state = () => f.db.db.prepare("SELECT * FROM episode_segment_prompt_states WHERE episode_id='ep' ORDER BY segment_id").all();
    const first = { type: "patch_director_source", entity: "shot", id: "s1", patch: { visual: "She puts down the second object.", duration_frames: 144 } };
    const reference = { type: "set_segment_reference_policy", canvasEdit: address, segmentId: "seg1", mode: "manual", order: ["b", "a"], disabled: ["a"] };
    const sameIdNewOwner = { ...reference, order: ["a", "b"], disabled: [], additionsMode: "replace",
        additions: [{ ...refs[0], subjectId: "ACTOR_REPLACEMENT" }], excluded: [] };
    assert.equal(compileReferenceSubmission(canvas(), live()).subjectMap.find(subject => subject.pictures.includes(1))?.id, "ACTOR_A");
    const prompt = { type: "set_director_clip_prompt", shotId: "s1", confirmed: true, allowDirectClipEdit: true,
        reason: "Explicitly update the edited Clip.", canvasRevision: address.expectedCanvasRevision };
    const nextBody = h3Prompt("A visitor sets the replacement shown in <Picture 1> onto the table.");
    const request = { operationId: "atomic-clip-save", expectedRevision: base.revision, ops: [first, reference, { ...prompt, prompt: nextBody }] };
    const beforeCanvas = canvas(), beforeState = state(), other = live("seg2");
    const assertRolledBack = (id: string) => {
        assert.equal(f.episode.get("ep").revision, base.revision);
        assert.deepEqual(canvas(), beforeCanvas);
        assert.deepEqual(state(), beforeState);
        assert.deepEqual(events, []);
        assert.equal(f.db.db.prepare("SELECT 1 FROM episode_production_operations WHERE operation_id=?").get(id), undefined);
    };
    for (const [id, ops, error] of [
        ["atomic-retarget", [first, reference, { ...prompt, prompt: oldBody }], /CLIP_PICTURE_CONFLICT/],
        ["atomic-new-wearer", [first, sameIdNewOwner, { ...prompt, prompt: oldBody }], /CLIP_PICTURE_CONFLICT.*ACTOR_A/],
        ["atomic-malformed", [first, reference, { ...prompt, prompt: "incomplete" }], /PROMPT_INCOMPLETE_H3_SIX_SECTION/],
        ["atomic-foreign-shot", [{ ...first, id: "s2" }, reference, { ...prompt, prompt: nextBody }], /同一 Clip/],
    ] as const) {
        await assertThrowsOrRejects(() => f.episode.edit("ep", { ...request, operationId: id, ops }), error);
        assertRolledBack(id);
    }
    await assertThrowsOrRejects(() => f.episode.edit("ep", { ...request, operationId: "atomic-stale", expectedRevision: base.revision - 1 }), /版本/);
    assertRolledBack("atomic-stale");
    await assertThrowsOrRejects(() => f.episode.edit("ep", { ...request, operationId: "atomic-canvas-stale", ops: [first,
        { ...reference, canvasEdit: { ...address, expectedCanvasRevision: address.expectedCanvasRevision - 1 } }, { ...prompt, prompt: nextBody },
    ] }), /画布版本/);
    assertRolledBack("atomic-canvas-stale");

    // The real MCP adapter and HTTP production endpoint must commit the same
    // batch in one request. Keep historical compilation support out of this path.
    const app = express(), productionRequests: string[] = [];
    app.use(express.json());
    app.use((req, _res, next) => {
        if (req.path.startsWith("/drama/episodes/ep/production")) productionRequests.push(`${req.method} ${req.path}`);
        next();
    });
    app.get("/plugins/mcp", (_req, res) => res.json({ ok: true, plugins: [] }));
    app.post("/mcp/observability/events", (_req, res) => res.json({ ok: true }));
    registerDramaProductionRoutes(app, f.episode, runner, undefined, f.events);
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as any).port}`;
    const routes = registerBackendMcpHttpRoutes(app, { url, token: "fixture", port: 0, origins: [] });
    const client = new Client({ name: "atomic-clip-save", version: "1" });
    t.after(async () => { await client.close(); await routes.closeAll(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    await client.connect(new StreamableHTTPClientTransport(new URL(url + "/mcp?profile=full")));
    const call = async () => {
        const reply = await client.callTool({ name: "production_edit", arguments: { kind: "episode", id: "ep", ...request } });
        const entry = (reply.content as Array<{ type: string; text?: string }>).find(item => item.type === "text");
        assert.notEqual(reply.isError, true, entry?.text);
        return JSON.parse(entry?.text || "{}");
    };
    const legacyJobs = () => f.db.db.prepare("SELECT count(*) AS total FROM production_compilation_jobs").get();
    const oldJobCount = legacyJobs();
    const result = await call();
    const saved = f.episode.get("ep"), clip = live();
    assert.equal(result.production.revision, base.revision + 1);
    assert.deepEqual(productionRequests, ["POST /drama/episodes/ep/production/ops"]);
    assert.equal((saved.draft.director!.source.shots as any[])[0].visual, first.patch.visual);
    assert.deepEqual((saved.draft.director!.source.segments as any[])[0].referenceOverrides.disabled, ["a"]);
    assert.match(clip.prompt, /replacement shown in <Picture 1>/);
    assert.equal(clip.promptSourceHash, saved.draft.director!.sourceHash);
    assert.equal(clip.duration, 6);
    assert.deepEqual(clip.storyboardShots.map((shot: any) => [shot.id, shot.duration]), [["s1", 6]]);
    assert.equal(clip.inputOutdated, true);
    assert.deepEqual(clip.results, [{ storageKey: "video:prior", prompt: oldBody }]);
    assert.deepEqual(compileReferenceSubmission(canvas(), clip).references.map(ref => [ref.id, ref.ordinal]), [["b", 1]]);
    assert.deepEqual(live("seg2"), other, "the sibling Clip is not rewritten");
    assert.equal((state().find((row: any) => row.segment_id === "seg1") as any).prompt_status, "ready");
    assert.equal(f.stores.tasks.list().length, 0);
    const committed = canvas(), revisions = [...events];
    assert.equal((await call()).production.replayed, true);
    assert.deepEqual(canvas(), committed);
    assert.deepEqual(events, revisions);
    assert.deepEqual(productionRequests, Array(2).fill("POST /drama/episodes/ep/production/ops"));
    assert.deepEqual(legacyJobs(), oldJobCount);
    assert.deepEqual(f.episode.clipRefreshStore("ep").byEditAll(request.operationId), []);
});


test("duration-only Shot patch projects new boundary timecodes into the saved Clip prompt", async t => {
    const f = fixture(t), projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const d = director();
    d.artifacts = [];
    for (const input of Object.values(d.shotInputs)) { input.assetIds = []; input.keyframePolicy = "none"; delete input.keyframeAssetId; }
    await save(f.episode, "ep", d);
    const runner = new EpisodeProductionRunner(f.episode, f.stores, {} as CanvasGenerationService);
    const base = await runner.prepareTargets("ep", f.episode.get("ep").revision, ["segment:seg1"], "prepare-duration-prompt");
    const group = base.draft.clipGroups.find(item => item.id === "seg1")!;
    const canvas = () => f.db.getCanvasProject(projectId)!;
    const live = () => ((canvas().nodes as any[]).find(n => n.id === group.nodeId)!.metadata.segments as any[]).find(s => s.id === group.segmentId)!;
    const prompt = h3Prompt("00:00.000-00:05.000. A visitor holds still.");
    f.db.applyCanvasProjectOperations(projectId, Number(canvas().revision), [{ type: "update_h3_segment", nodeId: group.nodeId!, segmentId: group.segmentId!,
        patch: { prompt, promptCustom: true } }], { runtimeWrite: true });
    const saved = await f.episode.edit("ep", { operationId: "grow-first-shot", expectedRevision: f.episode.get("ep").revision,
        ops: [{ type: "patch_director_source", entity: "shot", id: "s1", patch: { duration_frames: 144 } }] });
    assert.equal(live().duration, 6);
    assert.equal(live().prompt, prompt.replace("00:05.000", "00:06.000"));
    assert.equal(live().promptCustom, true);
    assert.equal(formalClipScheduleIssue(saved.draft.director!.source, "seg1", live().prompt), undefined);
    f.db.applyCanvasProjectOperations(projectId, Number(canvas().revision), [{type:"update_h3_segment",nodeId:group.nodeId!,segmentId:group.segmentId!,patch:{archived:true}}]);
    const archivedRevision=f.episode.get("ep").revision;
    await assert.rejects(async()=>f.episode.edit("ep",{operationId:"archived-shot-change",expectedRevision:archivedRevision,ops:[{type:"patch_director_source",entity:"shot",id:"s1",patch:{duration_frames:168}}]}),/段已归档/);
    assert.equal(live().duration,6);
    assert.equal(f.episode.get("ep").revision,archivedRevision);
    f.db.applyCanvasProjectOperations(projectId, Number(canvas().revision), [{type:"update_h3_segment",nodeId:group.nodeId!,segmentId:group.segmentId!,patch:{archived:false}}]);
    await f.episode.edit("ep",{operationId:"unarchived-shot-change",expectedRevision:f.episode.get("ep").revision,ops:[{type:"patch_director_source",entity:"shot",id:"s1",patch:{duration_frames:168}}]});
    assert.equal(live().duration,7);
});

test("live formal picture on a verified historical source follows canonical bytes; explicit archived pin and unrelated source do not", t=>{
    const f=fixture(t), ep=ensureProductionCanvas(f.db,"episode","ep").project.id;
    const png=(key:string,text:string)=>{
        const bytes=Buffer.from(text),filePath=path.join(f.directory,key.replace(":","-")+".png");fs.writeFileSync(filePath,bytes);
        f.db.upsertMediaFile({storageKey:key,filePath,bytes:bytes.length,mimeType:"image/png",width:8,height:8,durationMs:null,createdAt:"now",sha256:crypto.createHash("sha256").update(bytes).digest("hex")});
    };
    png("image:old","old archived bytes");png("image:current","current authoritative bytes");
    const a=f.db.upsertAsset({id:"canonical",kind:"character",title:"Role",coverUrl:"",tags:[],folderId:null,dramaId:"drama",source:"studio",note:null,data:{description:"Role",images:[{storageKey:"image:current"}]},metadata:{},createdAt:"now",updatedAt:"now"});
    const canonical=sourceOf(a)!,p=canonical.sourceProjectId;
    f.db.applyCanvasProjectOperations(p,undefined,[{type:"add_node",id:"historical-card",nodeType:"character",title:"Role",metadata:{directorNodeRole:"projection",characterImages:[{storageKey:"image:old"}],characterPrimaryIndex:0}}],{runtimeWrite:true});
    const source={...canonical,assetId:"historical-directory",sourceNodeId:"historical-card"};
    f.db.upsertAssetRecord({...a,id:source.assetId,data:{},metadata:{sharedAssetSource:source}});
    f.db.db.prepare("INSERT INTO shared_asset_aliases VALUES('drama','character','asset','','historical-directory','canonical','fixture')").run();
    f.db.db.prepare("INSERT INTO shared_asset_aliases VALUES('drama','character','node',?,'historical-card','canonical','fixture')").run(p);
    const d=director();
    Object.assign(d.source.asset_plan[0],{id:"ROLE",kind:"character",entity_id:"ROLE",canvas_scope:"shared",sharedSource:source});
    d.source.character_registry=[{id:"ROLE",name:"Role",description:"Role",appearance:"Role"}];
    const binding={id:"pic",assetId:"ROLE",sourceNode:{projectId:p,nodeId:"historical-card"},selection:{mode:"node_selection"},provides:["identity"],retain:[],exclude:[],applicableState:{},defaultFor:["identity"]};
    d.source.subject_registry=[{id:"SUB",kind:"character",entityRef:{ownerKind:"episode",ownerId:"ep",kind:"character",id:"ROLE"},pictureBindings:[binding]} as any];
    Object.assign(d.source.segments[0],{mode:"Ref2VA",mode_lock:"Ref2VA"});
    d.source.shots[0].subject_usages=[{subjectId:"SUB",presentation:"visible",pictureBindingIds:["pic"],referencePurpose:["identity"],continuityFactIds:[],stateRequirements:[]}];
    const resolved=f.episode.resolveSubjectPictureInputs("ep",d,["seg1"],true);
    assert.equal(resolved.assets.ROLE.storageKey,"image:current");
    assert.equal(resolved.assets.ROLE.selectedResult?.nodeId,canonical.sourceNodeId);
    assert.equal((resolved.source.subject_registry[0] as any).pictureBindings[0].sourceNode.nodeId,"historical-card");
    const pinned=structuredClone(d);(pinned.source.subject_registry[0] as any).pictureBindings[0].selection={mode:"selected_result",resultId:"image:old"};
    assert.equal(f.episode.resolveSubjectPictureInputs("ep",pinned,["seg1"],true).assets.ROLE.storageKey,"image:old");
    const wrong=structuredClone(d);(wrong.source.asset_plan[0] as any).sharedSource={...source,assetId:"not-the-source"};
    assert.throws(()=>f.episode.resolveSubjectPictureInputs("ep",wrong,["seg1"],true),/历史来源无法验证/);
    // Node card remains historical and no backend task was submitted.
    assert.equal(f.db.getTask("anything"),null);
    assert.equal(ep,f.db.getDramaEpisode("ep")?.canvasId);
});

test("formal edit rejects direct Shot duration patch over 15 seconds without changing source or canvas", async t=>{
    const f=fixture(t), projectId=ensureProductionCanvas(f.db,"episode","ep").project.id;
    const d=director();d.artifacts=[];
    await save(f.episode,"ep",d);
    const before=f.episode.get("ep"), canvasBefore=f.db.getCanvasProject(projectId);
    await assert.rejects(async()=>f.episode.edit("ep",{operationId:"overlong-shot",expectedRevision:before.revision,ops:[{
        type:"patch_director_source",entity:"shot",id:"s1",patch:{duration_frames:23*24}
    }]}),/23\.00 秒超过 15 秒/);
    assert.equal(f.episode.get("ep").revision,before.revision);
    assert.deepEqual(f.episode.get("ep").draft.director?.source,before.draft.director?.source);
    assert.equal(f.db.getCanvasProject(projectId)?.revision,canvasBefore?.revision);
    const result=await f.episode.edit("ep",{operationId:"exact-15",expectedRevision:before.revision,ops:[{
        type:"patch_director_source",entity:"shot",id:"s1",patch:{duration_frames:360}
    }]});
    assert.equal(result.draft.clipGroups.find(x=>x.id==="seg1")?.shotIds[0],"s1");
});

test("episode checkout and nine prompt edits: one MCP read, one atomic HTTP write, no automatic production", async t => {
    const f=fixture(t), projectId=ensureProductionCanvas(f.db,"episode","ep").project.id;
    const d=director();
    const seed=d.source.shots as any[];
    d.source.shots=Array.from({length:9},(_,i)=>({...seed[0],id:"s"+(i+1),story_order:i,title:"镜"+(i+1)}));
    d.source.segments=Array.from({length:9},(_,i)=>({id:"seg"+(i+1),timeline_id:"main",shot_ids:["s"+(i+1)],mode:"T2VA"}));
    d.shotInputs=Object.fromEntries(Array.from({length:9},(_,i)=>["s"+(i+1),{assetIds:[],keyframePolicy:"none" as const}]));
    d.artifacts=[];d.boundaries=[];
    await save(f.episode,"ep",d);
    const runner=new EpisodeProductionRunner(f.episode,f.stores,{} as CanvasGenerationService);
    await runner.prepareTargets("ep",f.episode.get("ep").revision,Array.from({length:9},(_,i)=>"segment:seg"+(i+1)),"prepare-nine");
    const app=express();app.use(express.json());
    const requests:string[]=[];let reopened=0;
    let responseBytes=0;
    app.use((req,res,next)=>{
        if(req.path.startsWith("/drama/episodes/")){
            requests.push(req.method+" "+req.path);
            const json=res.json.bind(res);
            res.json=(value:unknown)=>{responseBytes+=Buffer.byteLength(JSON.stringify(value));return json(value);};
        }
        next();
    });
    app.get("/plugins/mcp",(_req,res)=>res.json({ok:true,plugins:[]}));
    app.post("/mcp/observability/events",(_req,res)=>res.json({ok:true}));
    registerDramaProductionRoutes(app,f.episode,runner,undefined,f.events,undefined,()=>{reopened++;});
    const {registerDramaManagementHttpRoutes}=await import("../server/drama-management-http-routes.js");
    registerDramaManagementHttpRoutes(app,{db:f.db,stores:f.stores,events:f.events,renameEpisodeTitle:undefined});
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");
    const url="http://127.0.0.1:"+(server.address() as any).port;
    const routes=registerBackendMcpHttpRoutes(app,{url,token:"fixture",port:0,origins:[]});
    const client=new Client({name:"checkout-test",version:"1"});
    t.after(async()=>{await client.close();await routes.closeAll();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
    await client.connect(new StreamableHTTPClientTransport(new URL(url+"/mcp?profile=full")));
    const call=async(name:string,args:Record<string,unknown>)=>{
        const res=await client.callTool({name,arguments:{kind:"episode",id:"ep",...args}});const body=JSON.parse((res.content as any[])[0].text);
        assert.notEqual(res.isError,true,JSON.stringify(body));return body;
    };
    const snap=()=>call("production_get",{view:"checkout"}).then(r=>r.production);
    const before=await snap();
    assert.equal(before.clips.length,9);assert.equal(before.shots.length,9);assert.equal(before.owner.id,"ep");
    assert.ok(before.clips.every((clip:any)=>clip.bindingStatus==="resolved" && /^[a-f0-9]{64}$/.test(clip.promptBasis)));
    assert.equal(before.clips[0].clipNumber,1);assert.equal(before.clips[8].clipNumber,9);
    assert.deepEqual(requests,["GET /drama/episodes/ep/production"]);
    const body={operationId:"nine-atomic",expectedRevision:before.revision,editOnly:true,ops:before.clips.map((clip:any,i:number)=>({
        type:"set_director_clip_prompt",nodeId:clip.nodeId,segmentId:clip.segmentId,expectedPromptBasis:clip.promptBasis,
        prompt:directPromptForMerge("第"+(i+1)+"段新正文"),confirmed:true,allowDirectClipEdit:true,reason:"批量编辑工作区正式提示词"
    }))};
    const result=await call("production_edit",body);
    assert.equal(result.mediaAuthorized,false);assert.equal(result.mediaSubmitted,false);assert.equal(reopened,0);
    assert.deepEqual(requests,["GET /drama/episodes/ep/production","POST /drama/episodes/ep/production/ops"]);
    assert.equal(result.production.revision,before.revision+1);
    const after=await snap();assert.ok(after.clips.every((clip:any,i:number)=>clip.prompt.includes("第"+(i+1)+"段新正文")));
    assert.equal(f.stores.tasks.list().length,0);
    const replay=await call("production_edit",body);assert.equal(replay.production.replayed,true);
    assert.deepEqual(await snap(),after);
    const post=(body:unknown)=>fetch(url+"/drama/episodes/ep/production/ops",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    const mixed=after.clips.map((clip:any,i:number)=>({...body.ops[i],expectedPromptBasis:i===8?before.clips[i].promptBasis:clip.promptBasis,prompt:directPromptForMerge("冲突测试"+i)}));
    const rejected=await post({operationId:"reject-nine",editOnly:true,ops:mixed});
    assert.equal(rejected.status,409);
    const conflict:any=await rejected.json();assert.equal(conflict.code,"CLIP_PROMPT_BASIS_CHANGED");assert.equal(conflict.diagnostics[0].targetId,"seg9");
    assert.deepEqual(await snap(),after,"last Clip conflict rolls back the other eight");
    assert.equal(f.db.db.prepare("SELECT 1 FROM episode_production_operations WHERE operation_id='reject-nine'").get(),undefined);
    assert.equal(reopened,0);assert.equal(f.stores.tasks.list().length,0);
    // Unrelated viewport/node metadata and task progress are not authored fields.
    f.db.applyCanvasProjectOperations(projectId,after.canvasRevision,[{type:"update_node",id:after.clips[0].nodeId,patch:{position:{x:999,y:101}}}]);
    const moved=await snap();assert.notEqual(moved.canvasRevision,after.canvasRevision);
    assert.deepEqual(moved.clips.map((c:any)=>c.promptBasis),after.clips.map((c:any)=>c.promptBasis));
    const legacy=moved.clips.map((clip:any,i:number)=>{const {expectedPromptBasis,...op}=body.ops[i];return {...op,canvasRevision:moved.canvasRevision,prompt:directPromptForMerge("旧版本号同批编辑"+i)};});
    const accepted=await post({operationId:"legacy-nine",editOnly:true,ops:legacy});
    assert.equal(accepted.status,200,await accepted.text());
    const latest=await snap();
    assert.ok(latest.clips.every((clip:any,i:number)=>clip.prompt.includes("旧版本号同批编辑"+i)));
    const chunkUrl=url+"/drama/episodes/ep/production?view=checkout&targetIds=seg1&chunkBytes=500";
    let page:any=(await (await fetch(chunkUrl)).json()).production, text=page.chunk.text;
    const digest=page.chunk.sha256;
    let cursor=page.chunk.nextCursor;
    while(cursor){page=(await (await fetch(chunkUrl+"&cursor="+encodeURIComponent(cursor))).json()).production;assert.equal(page.chunk.sha256,digest);text+=page.chunk.text;cursor=page.chunk.nextCursor;}
    assert.equal(crypto.createHash("sha256").update(text).digest("hex"),digest);
    assert.equal(JSON.parse(text).clips.length,1);
    assert.equal(JSON.parse(text).clips[0].prompt,latest.clips[0].prompt);
    const head:any=(await(await fetch(chunkUrl)).json()).production;
    const scoped=await post({operationId:"after-unrelated-move",editOnly:true,ops:[{...body.ops[0],expectedPromptBasis:latest.clips[0].promptBasis,prompt:directPromptForMerge("更新段一")} ]});
    assert.equal(scoped.status,200,await scoped.text());
    assert.equal((await fetch(chunkUrl+"&cursor="+encodeURIComponent(head.chunk.nextCursor))).status,409);
    assert.equal(reopened,0);assert.equal(f.stores.tasks.list().length,0);
    // Execute the built installed CLI as a separate process against this real service.
    const {execFile}=await import("node:child_process");const {promisify}=await import("node:util");
    const {fileURLToPath}=await import("node:url");const cli=fileURLToPath(new URL("../../../canvas-agent/dist/canvas-cli.js",import.meta.url));
    const invoke=async(args:string[])=>JSON.parse((await promisify(execFile)(process.execPath,[cli,...args],{env:{...process.env,INFINITE_CANVAS_BACKEND_URL:url,INFINITE_CANVAS_BACKEND_TOKEN:"fixture"},maxBuffer:4*1024*1024})).stdout);
    const project=await invoke(["project","inspect","--drama","drama"]);
    assert.equal(project.project.drama.name,"Drama");assert.equal(project.production.total,2);
    assert.equal(project.assetCoverage.coverage.dramaId,"drama");
    const projectWorkspace=path.join(f.directory,"project-workspace");
    const projectCheckout=await invoke(["project","checkout","--drama","drama","--dir",projectWorkspace,"--episodes","ep"]);
    assert.equal(projectCheckout.mediaCopied,false);assert.equal(projectCheckout.episodes[0].episodeId,"ep");
    assert.equal(projectCheckout.episodes.length,1);
    const epWorkspace=path.join(projectWorkspace,projectCheckout.episodes[0].directory);
    assert.equal((await invoke(["diff",epWorkspace])).changes.length,0);
    assert.ok(fs.existsSync(path.join(epWorkspace,"clips/009/references.json")));
    assert.ok(fs.existsSync(path.join(epWorkspace,"final/result.json")));
    const workspace=path.join(f.directory,"cli-workspace");
    assert.equal((await invoke(["episode","checkout","--episode","ep","--dir",workspace])).editableClips,9);
    fs.writeFileSync(path.join(workspace,"clips/001/prompt.md"),directPromptForMerge("CLI 第一段"));
    fs.writeFileSync(path.join(workspace,"clips/009/prompt.md"),directPromptForMerge("CLI 第九段"));
    assert.equal((await invoke(["diff",workspace])).changes.length,2);
    assert.equal((await invoke(["apply",workspace,"--edit-only"])).mediaAuthorized,false);
    const byCli=await snap();assert.match(byCli.clips[0].prompt,/CLI 第一段/);assert.match(byCli.clips[8].prompt,/CLI 第九段/);
    const mixedWorkspace=path.join(f.directory,"mixed-workspace");
    await invoke(["episode","checkout","--episode","ep","--dir",mixedWorkspace]);
    const shotFile=path.join(mixedWorkspace,"clips/001/shots.json");
    const localShots=JSON.parse(fs.readFileSync(shotFile,"utf8"));
    localShots[0].source.visual="Workspace cinematic closeup";
    fs.writeFileSync(shotFile,JSON.stringify(localShots));
    fs.writeFileSync(path.join(mixedWorkspace,"clips/001/prompt.md"),directPromptForMerge("混合原子正文"));
    const previous=await snap();
    assert.equal((await invoke(["diff",mixedWorkspace])).shotChanges.length,1);
    const mixedResult=await invoke(["apply",mixedWorkspace,"--edit-only"]);
    assert.equal(mixedResult.mediaAuthorized,false);
    const afterMixed=await snap();assert.equal(afterMixed.shots.find((s:any)=>s.id==="s1").visual,"Workspace cinematic closeup");
    assert.match(afterMixed.clips[0].prompt,/混合原子正文/);
    assert.equal(afterMixed.clips[8].prompt,previous.clips[8].prompt);
    assert.equal(afterMixed.revision,previous.revision+1);
    const staleBody={operationId:"workspace-stale",editOnly:true,workspaceClipBases:[{targetId:"seg1",nodeId:previous.clips[0].nodeId,segmentId:previous.clips[0].segmentId,basis:previous.clips[0].promptBasis}],
        ops:[{type:"patch_director_source",entity:"shot",id:"s1",patch:{visual:"Do not overwrite"}}]};
    assert.equal((await post(staleBody)).status,409);
    assert.deepEqual(await snap(),afterMixed);
    const foreignBody={...staleBody,operationId:"workspace-foreign",workspaceClipBases:[{...staleBody.workspaceClipBases[0],basis:afterMixed.clips[0].promptBasis}],ops:[{type:"patch_director_source",entity:"shot",id:"s9",patch:{visual:"Do not overwrite"}}]};
    assert.equal((await post(foreignBody)).status,409);
    assert.deepEqual(await snap(),afterMixed);
    const review=await invoke(["episode","review","--episode","ep","--target","seg9"]);
    assert.equal(review.clips.length,1);assert.equal(review.clips[0].targetId,"seg9");assert.equal(review.semanticVerified,false);assert.equal(review.mediaSubmitted,false);
    const originalSubmission=await invoke(["episode","submission","--episode","ep","--target","seg9"]);
    assert.equal(originalSubmission.basis,"unavailable");
    assert.equal(reopened,0);assert.equal(f.stores.tasks.list().length,0);
    console.log(JSON.stringify({checkoutCalls:1,applyCalls:1,clips:9,checkoutBytes:Buffer.byteLength(JSON.stringify(before)),receiptBytes:Buffer.byteLength(JSON.stringify(result))}));
    // Opt-in A/B/C/D benchmark on the exact same fixture; no provider calls.
    // Keep the default CI path small and do not assert noisy wall-clock targets.
    if(process.env.CANVAS_EPISODE_BENCHMARK==="1"){
        const results:Record<string,unknown>[]=[];
        const base=url+"/drama/episodes/ep/production";
        const payload=(i:number,group:string)=>directPromptForMerge("基准 "+group+" "+String(i).padStart(2,"0"));
        const measure=async(group:string,work:()=>Promise<number>)=>{
            requests.length=0;responseBytes=0;const started=performance.now();
            const toolOutputBytes=await work();
            results.push({group,backendCalls:requests.length,backendResponseBytes:responseBytes,toolOutputBytes,elapsedMs:Math.round(performance.now()-started)});
            assert.equal(requests.length,group==="A"||group==="B"?18:2);
        };
        const readSingle=(i:number)=>({targetId:"seg"+i,view:"clip_workbench" as const,includeContext:true,includeRuntime:true});
        const operation=(w:any,i:number,group:string)=>{
            const wb=w.workbench??JSON.parse(w.chunk.text);
            const input=wb.runtime.canvasInputs.find((row:any)=>row.targetId==="seg"+i);
            assert.equal(wb.runtime.canvasAssociation.status,"resolved");
            assert.ok(input?.nodeId&&input?.segmentId);
            return {operationId:"benchmark-"+group+"-"+i,expectedRevision:w.revision,editOnly:true,ops:[{
                type:"set_director_clip_prompt",nodeId:input.nodeId,segmentId:input.segmentId,canvasRevision:input.canvasRevision,
                prompt:payload(i,group),confirmed:true,allowDirectClipEdit:true,reason:"Benchmark explicit edit only"}]};
        };
        await measure("A",async()=>{
            let bytes=0;
            for(let i=1;i<=9;i++){
                const read=await call("production_get_workbench",readSingle(i));bytes+=Buffer.byteLength(JSON.stringify(read));
                const receipt=await call("production_edit",operation(read.production,i,"A"));bytes+=Buffer.byteLength(JSON.stringify(receipt));
            }
            return bytes;
        });
        await measure("B",async()=>{
            let bytes=0;
            for(let i=1;i<=9;i++){
                const read=await(await fetch(base+"?view=clip_workbench&targetIds=seg"+i+"&includeContext=true&includeRuntime=true&chunkBytes=32768")).json() as any;
                bytes+=Buffer.byteLength(JSON.stringify(read));
                const receipt=await post(operation(read.production,i,"B"));assert.equal(receipt.status,200);
                bytes+=Buffer.byteLength(await receipt.text());
            }
            return bytes;
        });
        await measure("C",async()=>{
            const snap=await call("production_get",{view:"checkout"});
            const p=snap.production;
            const receipt=await call("production_edit",{operationId:"benchmark-C",expectedRevision:p.revision,editOnly:true,ops:p.clips.map((clip:any,i:number)=>({
                ...body.ops[i],expectedPromptBasis:clip.promptBasis,prompt:payload(i+1,"C")}))});
            return Buffer.byteLength(JSON.stringify(snap))+Buffer.byteLength(JSON.stringify(receipt));
        });
        await measure("D",async()=>{
            const dir=path.join(f.directory,"benchmark-workspace");
            const checked=await invoke(["episode","checkout","--episode","ep","--dir",dir]);
            for(let i=1;i<=9;i++)fs.writeFileSync(path.join(dir,"clips",String(i).padStart(3,"0"),"prompt.md"),payload(i,"D"));
            const applied=await invoke(["apply",dir,"--edit-only"]);
            return Buffer.byteLength(JSON.stringify(checked))+Buffer.byteLength(JSON.stringify(applied));
        });
        console.log("EPISODE_BENCHMARK "+JSON.stringify(results));
        assert.equal(reopened,0);assert.equal(f.stores.tasks.list().length,0);
    }

});

test("agent direct authored blank episode preserves full source, explicit references, timed dialogue and batch prompts through MCP and HTTP", async t => {
    const f=fixture(t);
    f.episode=new EpisodeProductionService(f.db,f.events,f.directory);
    let wakes=0;
    const app=express(); app.use(express.json());
    app.get("/plugins/mcp", (_req,res)=>res.json({ok:true,plugins:[]}));
    app.post("/mcp/observability/events", (_req,res)=>res.json({ok:true}));
    const runner=new EpisodeProductionRunner(f.episode,f.stores,{} as CanvasGenerationService);
    registerDramaProductionRoutes(app,f.episode,runner,undefined,f.events,undefined,()=>{wakes++;});
    const server=app.listen(0,"127.0.0.1"); await once(server,"listening");
    const url=`http://127.0.0.1:${(server.address() as any).port}`;
    const routes=registerBackendMcpHttpRoutes(app,{url,token:"fixture",port:0,origins:[]});
    const client=new Client({name:"agent-direct-test",version:"1"});
    t.after(async()=>{await client.close();await routes.closeAll();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
    await client.connect(new StreamableHTTPClientTransport(new URL(url+"/mcp?profile=full")));
    const call=async(name:string,value:Record<string,unknown>)=>{
        const result:any=await client.callTool({name,arguments:{kind:"episode",id:"ep",...value}});
        return {error:result.isError===true,value:JSON.parse(result.content[0].text)};
    };
    const post=async(value:unknown)=>{
        const response=await fetch(url+"/drama/episodes/ep/production/ops",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(value)});
        return {status:response.status,body:await response.json() as any};
    };
    const init=await call("production_edit",{operationId:"author-init",expectedRevision:f.episode.get("ep").revision,editOnly:true,agentAuthored:true,ops:[
        {type:"set_director_brief",brief:"原创测试：静默展示空房间，然后谈话"},
        {type:"patch_director_source",entity:"environment",id:"ROOM",patch:{name:"屋内",description:"石墙、木桌"}},
        {type:"patch_director_source",entity:"scene",id:"SC1",patch:{scene_name:"屋内",text:"空房间。甲推门，甲说你好。乙画外说再见。"}},
        {type:"set_director_scene_environment",sceneId:"SC1",environmentId:"ROOM"},
        {type:"patch_director_source",entity:"character",id:"A",patch:{name:"甲",description:"旅行者"}},
        {type:"patch_director_source",entity:"character",id:"B",patch:{name:"乙",description:"远方声音"}},
        {type:"create_manual_director_asset",assetPlan:{id:"CUP",kind:"prop",asset_name:"茶杯",version:"v1",description:"白瓷",purpose:"道具",depends_on:[],status:"planned"},assetCard:{id:"CUP",asset_id:"CUP",asset_kind:"prop",asset_version:"v1",prompt:"白瓷茶杯",references:[]}},
    ]});
    assert.equal(init.error,false,JSON.stringify(init));
    const start=f.episode.get("ep").revision;
    assert.equal(f.db.getSetting("drama.agent.executionOnly.ep"),true);
    const storyboard={operationId:"direct-story",expectedRevision:start,chapterId:"test-ch",timingPolicy:"authored",executionMode:"T2VA",clipSeconds:8,
        scene:{sourceSceneId:"SC1",environmentId:"ROOM",beats:[
            {title:"空镜",action:"甲留下茶杯，空房间，窗外雨声。",seconds:3,audio:"环境雨声",characterIds:[],propIds:[]},
            {title:"动镜",action:"甲推门进入，轻放茶杯。",seconds:5,characterIds:["A"],propIds:["CUP"]},
            {title:"对话",action:"甲转头倾听，乙不出镜。",seconds:6,characterIds:["A"],offscreenCharacterIds:["B"],dialogues:[
                {speaker:"甲",text:"你好。",localStartFrame:0,localEndFrame:70},
                {speaker:"乙",text:"再见。",voiceover:true,localStartFrame:72,localEndFrame:144},
            ]},
        ]}};
    const preview=await call("production_write_storyboard",{...storyboard,dryRun:true});
    assert.equal(preview.error,false,JSON.stringify(preview));assert.equal(f.episode.get("ep").revision,start);
    const storyboardFile=path.join(f.directory,"authored-storyboard.json");
    fs.writeFileSync(storyboardFile,JSON.stringify({...storyboard,dryRun:true}));
    const {execFile}=await import("node:child_process");
    const {promisify}=await import("node:util");
    const cli=await promisify(execFile)(process.execPath,[path.resolve(import.meta.dirname,"../../../canvas-agent/dist/canvas-cli.js"),
        "episode","write-storyboard","--episode","ep","--input",storyboardFile],
        {env:{...process.env,INFINITE_CANVAS_BACKEND_URL:url,INFINITE_CANVAS_BACKEND_TOKEN:"fixture"}});
    assert.equal(JSON.parse(cli.stdout).dryRun,true);
    assert.equal(f.episode.get("ep").revision,start);
    const result=await call("production_write_storyboard",storyboard);
    assert.equal(result.error,false,JSON.stringify(result));
    const d=f.episode.get("ep").draft.director!, src=d.source as Record<string,any>;
    assert.equal(f.episode.get("ep").revision,start+1);
    assert.deepEqual(src.shots.map((shot:any)=>shot.duration_frames),[72,120,144]);
    assert.deepEqual(src.shots.map((shot:any)=>shot.characters),[[],["A"],["A"]]);
    assert.deepEqual(src.shots[0].subject_usages.map((usage:any)=>usage.presentation),["state_context"]);
    assert.deepEqual(src.shots[1].subject_usages.map((usage:any)=>usage.presentation),["visible","state_context","visible"]);
    assert.deepEqual(src.shots[2].subject_usages.map((usage:any)=>usage.presentation),["visible","offscreen_voice","state_context"]);
    assert.deepEqual(src.utterances.map((line:any)=>[line.text,line.voiceover,line.start.localFrame,line.end.localFrame]),[
        ["你好。",false,0,70],["再见。",true,72,144],
    ]);
    const replay=await call("production_write_storyboard",storyboard);
    assert.equal(replay.value.replayed,true,JSON.stringify(replay));
    assert.equal(f.episode.get("ep").revision,start+1);
    // Actual formal H3 prompt editing, through the same public API, in one
    // revision. No text service is configured on this fixture.
    const groups=f.episode.get("ep").draft.clipGroups;
    assert.equal(groups.length,2);
    const promptFor=(index:number)=>index===0?h3Prompt("An empty room.\n[Shot 2] The visitor sets down a cup."):h3Prompt("The visitor says <d>[Chinese]你好。</d> The distant voice says <d>[Chinese]再见。</d>");
    const batch={operationId:"direct-prompts",expectedRevision:start+1,editOnly:true,agentAuthored:true,
        ops:groups.map((group,index)=>({type:"set_director_clip_prompt",shotId:group.shotIds[0],prompt:promptFor(index),confirmed:true}))};
    const saved=await post(batch);assert.equal(saved.status,200,JSON.stringify(saved.body));
    const active=f.episode.get("ep");
    assert.equal(active.revision,start+2);
    const project=f.db.getCanvasProject(f.episode.episodeInfo("ep").canvasId!)!;
    for(const [index,group] of active.draft.clipGroups.entries()){
        const node=(project.nodes as any[]).find(node=>node.id===group.nodeId);
        assert.equal(node.metadata.segments.find((segment:any)=>segment.id===group.segmentId).prompt,promptFor(index));
    }
    assert.equal(wakes,0);
    assert.equal(f.stores.tasks.list().length,0);
    const now=new Date().toISOString();
    const existing=f.db.db.prepare("SELECT 1 FROM drama_pipelines WHERE drama_id='drama'").get();
    if(!existing) f.db.db.prepare("INSERT INTO drama_pipelines(drama_id,status,review_mode,media_mode,revision,created_at,updated_at) VALUES('drama','running','auto','automatic',0,?,?)").run(now,now);
    f.db.db.prepare("INSERT INTO drama_pipeline_jobs(id,drama_id,episode_id,kind,stage,status,priority,attempt,dedupe_key,label,payload_json,attempts_json,created_at,updated_at) VALUES('old-job','drama','ep','script','script','running',0,1,'old-job','old-job','{}','[]',?,?)").run(now,now);
    const blocked=await post({operationId:"agent-stale-old-job",expectedRevision:start+2,editOnly:true,agentAuthored:true,
        ops:[{type:"patch_director_source",entity:"shot",id:src.shots[0].id,patch:{visual:"must not overwrite"}}]});
    assert.notEqual(blocked.status,200);assert.match(JSON.stringify(blocked.body),/EXECUTION_ONLY_OLD_JOB_PENDING/);
    assert.equal(f.episode.get("ep").revision,start+2);
    assert.equal(wakes,0);assert.equal(f.stores.tasks.list().length,0);
});

test("F16 HTTP: historical inherited video remains selectable after local replacement, with exact receipt and CAS", async t => {
    const f = await historyFixture(t), dest = f.episode.get("ep"), group = dest.draft.clipGroups[1];
    const nodeId = group.nodeId!, segmentId = group.segmentId!, sourceCanvas = ensureProductionCanvas(f.db,"episode","ep2").project.id;
    const sourceSnap = structuredClone(dest.draft), revision = 4;
    const now = new Date().toISOString();
    const movedSnapshot = structuredClone(sourceSnap);
    const old = sourceSnap.director!;
    old.source = {...old.source, segments:(old.source.segments as any[]).filter(s=>s.id!==group.id)};
    old.sourceHash = directorHash(old.source);
    f.db.db.prepare("INSERT INTO episode_production_versions(episode_id,version,stage,snapshot_json,impact_json,created_at) VALUES(?,?,?,?,?,?)")
        .run("ep2",revision,"director",JSON.stringify(movedSnapshot),"{}",now);
    f.db.db.prepare("INSERT INTO episode_productions(episode_id,revision,draft_json,published_version,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(episode_id) DO UPDATE SET draft_json=excluded.draft_json")
        .run("ep2",revision,JSON.stringify(sourceSnap),revision,now);
    const originKey="video:original-split", pathName=path.join(f.directory,"old-split.mp4"), content=Buffer.from("archived split"), digest=crypto.createHash("sha256").update(content).digest("hex");
    fs.writeFileSync(pathName,content);
    f.db.upsertMediaFile({storageKey:originKey,filePath:pathName,mimeType:"video/mp4",bytes:content.length,width:8,height:8,durationMs:5000,createdAt:now,sha256:digest});
    const originalTask=f.db.createTask("source-split","canvas-video",{projectId:sourceCanvas,nodeId:"source-node",segmentId:"source-segment"},{});
    const originalLog=f.db.createGenerationLog({projectId:sourceCanvas,nodeId:"source-node",segmentId:"source-segment",runtimeTaskId:originalTask.id,status:"success",platform:"h3",
        references:[],inputCounts:{},startedAt:now,durationMs:1000,outputs:[{storageKey:originKey,mimeType:"video/mp4",sha256:digest}],
        params:{submission:{shotSnapshot:{targetId:group.id,shots:group.shotIds.map(id=>({id}))}}}});
    f.db.updateTask(originalTask.id,{status:"succeeded",result:{media:[{storageKey:originKey,mimeType:"video/mp4",sha256:digest}]}});
    const get=()=>f.db.getCanvasProject(f.projectId)!;
    const live=(id=segmentId)=>(get().nodes as any[]).flatMap(n=>n.metadata?.segments||[]).find(s=>s.id===id);
    const take={storageKey:originKey,generationLogId:originalLog.id,taskId:originalTask.id};
    const local1=f.result("segment","seg1","video:local-one");
    const local2=f.result("segment","seg2","video:local-two");
    const local1Group=dest.draft.clipGroups[0];
    const amend=(target:any,patch:Record<string,unknown>)=>f.db.applyCanvasProjectOperations(f.projectId,Number(get().revision),
        [{type:"update_h3_segment",nodeId:target.nodeId,segmentId:target.segmentId,patch}],{runtimeWrite:true});
    amend(local1Group,{status:"success",resultStorageKey:local1.storageKey,generationLogId:local1.generationLogId,results:[{storageKey:local1.storageKey,generationLogId:local1.generationLogId,taskId:"history:seg1"}]});
    amend(group,{status:"success",resultStorageKey:originKey,generationLogId:originalLog.id,results:[take]});
    const input={sourceEpisodeId:"ep2",sourceVersion:revision};
    const preview=previewMediaInheritance(f.db,"ep",input);
    assert.equal(preview.blockedCount,0,JSON.stringify(preview));
    applyMediaInheritance(f.db,"ep",{...input,expectedPlanHash:preview.planHash,operationId:"historical-inheritance"});
    amend(group,{status:"success",resultStorageKey:local2.storageKey,generationLogId:local2.generationLogId,results:[take,{storageKey:local2.storageKey,generationLogId:local2.generationLogId,taskId:"history:seg2"}]});
    const address={episodeId:"ep",projectId:f.projectId,nodeId,segmentId,targetId:group.id,storageKey:originKey,generationLogId:originalLog.id};
    assert.ok(findVerifiedInheritedClipCandidate(f.db,address));
    assert.equal(findVerifiedInheritedClip(f.db,address),null);
    const app=express(); app.use(express.json()); registerDramaProductionRoutes(app,f.episode);
    registerGenerationLogHttpRoutes(app,{db:f.db,stores:f.stores,events:f.events});
    const server=app.listen(0,"127.0.0.1"); await once(server,"listening"); t.after(()=>{server.closeAllConnections();server.close()});
    const host="http://127.0.0.1:"+(server.address() as {port:number}).port;
    const receipt=()=>fetch(host+"/generation-logs/"+originalLog.id+"/selection-receipt?"+new URLSearchParams({projectId:f.projectId,nodeId,segmentId,storageKey:originKey}));
    assert.deepEqual(await (await receipt()).json(),{ok:true,exists:true,inherited:true});
    const select=(canvasRevision=Number(get().revision))=>fetch(host+"/drama/episodes/ep/production/ops",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({
        operationId:crypto.randomUUID(),expectedRevision:f.episode.get("ep").revision,ops:[{type:"select_director_result",targetKind:"segment",targetId:group.id,nodeId,storageKey:originKey,generationLogId:originalLog.id,canvasRevision}]})});
    const before=structuredClone(live()), formalBefore=structuredClone(f.episode.get("ep").draft.director!.source);
    fs.writeFileSync(pathName,Buffer.alloc(content.length));
    assert.equal((await receipt()).status,409); assert.notEqual((await select()).status,200);
    fs.writeFileSync(pathName,content);
    f.db.db.prepare("UPDATE tasks SET status='cancelled' WHERE id=?").run(originalTask.id);
    assert.equal((await receipt()).status,409); assert.notEqual((await select()).status,200);
    f.db.db.prepare("UPDATE tasks SET status='succeeded' WHERE id=?").run(originalTask.id);
    amend(group,{status:"loading"});
    assert.equal((await receipt()).status,409); assert.notEqual((await select()).status,200);
    amend(group,{status:"success"});
    assert.notEqual((await select(Number(get().revision)-1)).status,200);
    assert.equal(live().resultStorageKey,local2.storageKey);
    const response=await select(), body=await response.json();
    assert.equal(response.status,200,JSON.stringify(body));
    assert.equal(live().resultStorageKey,originKey); assert.equal(live().generationLogId,originalLog.id);
    assert.equal(live().prompt,before.prompt); assert.deepEqual(live().storyboardShots,before.storyboardShots);
    assert.equal(live().inputOutdated,true); assert.equal(live().results.length,2);
    assert.deepEqual(f.episode.get("ep").draft.director!.source,formalBefore);
    assert.equal(f.db.getGenerationLog(originalLog.id)!.projectId,sourceCanvas);
    assert.ok(findVerifiedInheritedClip(f.db,address),"the newly selected inherited video must pass the composer proof");
});
