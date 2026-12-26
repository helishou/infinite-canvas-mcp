import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { registerDramaProductionRoutes } from "../server/drama-production-routes.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compilationHash, compilationScopeInput } from "@basketikun/canvas-agent/drama/compilation-scope";
import { directorSceneWorkSchema, dramaProductionPlanSchema, type DirectorProduction } from "@basketikun/canvas-agent/drama/production-contract";
import { mergeSceneSource, SceneWorkCoordinator } from "./scene-work.js";
import { BackendDatabase } from "../db.js";
import { EpisodeProductionService } from "./production.js";
import { promptHash } from "./director.js";
import { resolveAchengEngine } from "@basketikun/canvas-agent/skills/acheng";
import { EpisodeProductionRunner } from "./production-runner.js";
import { createStores } from "../stores/index.js";
import { compileH3Submission } from "../canvas/h3-clip-compilation.js";
import type { H3Segment } from "../canvas/h3-run-input.js";
import type { CanvasGenerationService } from "../canvas/generation-service.js";
import { ensureProductionCanvas } from "./production-canvas.js";
import { validateSharedAssetSourceIdentity } from "./shared-assets.js";

function waitForState<T>(read: () => T, ready: (value: T) => boolean, label: string, timeoutMs = 3000): Promise<T> {
    return new Promise((resolve, reject) => {
        const deadline = Date.now() + timeoutMs;
        const poll = () => {
            const value = read();
            if (ready(value)) { resolve(value); return; }
            if (Date.now() >= deadline) { reject(new Error(`Timed out waiting for ${label}: ${JSON.stringify(value)}`)); return; }
            setTimeout(poll, 10);
        };
        poll();
    });
}

function fixture(t: test.TestContext) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "scene-work-"));
    const db = new BackendDatabase(path.join(root, "test.sqlite"));
    db.upsertCanvasFolder({ id: "drama", name: "Drama", isDrama: true, createdAt: new Date().toISOString() });
    db.createCanvasProject({ id: "canvas", title: "Canvas", nodes: [], connections: [] });
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "Episode", synopsis: "", fullPlot: "", canvasId: "canvas" });
    const service = new EpisodeProductionService(db, undefined, root, false, () => {});
    const source = { version: 2, prompt_assembly: { version: 2 }, brief: "confirmed", fps_num: 24, fps_den: 1, subject_registry: [], character_registry: [], scene_registry: [], script_scenes: [{ id: "A", scene_id: "ROOM", beat_ids: ["a"] }, { id: "B", scene_id: "ROOM", beat_ids: ["b"] }], shots: [], segments: [], utterances: [], asset_plan: [], asset_cards: [], ledger: { contract_version: 2, facts: [], timelines: [], initial: [], events: [], requirements: [], coverage: [] } };
    const director: DirectorProduction = { schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "test", runtimeId: "test", version: "test" }, source, sourceHash: compilationHash(source), modules: {}, artifacts: [], assets: {}, shotInputs: {}, boundaries: [], workflow: {}, unresolved: [], executionAuthorized: false };
    service.edit("ep", { operationId: "seed", expectedRevision: 0, ops: [{ type: "set_director_production", director }, { type: "set_settings", patch: { parallelScenes: true, reviewPolicy: { mode: "manual", shared: "manual", scene: "manual" } } }] });
    const coordinator = new SceneWorkCoordinator(service, undefined, "ep", { run: async () => { throw new Error("model must not run before shared review"); } });
    t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
    return { root, db, service, director, coordinator };
}

function compilableFixture(t: test.TestContext, firstMode: "T2VA" | "Ref2VA" = "T2VA") {
    const value = fixture(t), current = value.service.get("ep"), director = structuredClone(current.draft.director!);
    director.source.scene_registry = [{ id: "ROOM", name: "Room" }];
    director.source.ledger.timelines = ["A", "B"].map(id => ({ id: `timeline-${id}`, start_frame: 0 }));
    director.source.shots = ["A", "B"].map((id, index) => ({ id: `S${id}`, source_scene_id: id, scene_id: "ROOM", story_beat_ids: [id.toLowerCase()],
        timeline_id: `timeline-${id}`, story_order: index, duration_frames: 120, visual: `Scene ${id} action.`, camera: { framing: "MS", attention_subject_ids: [] }, subject_usages: [], keyframes: [], utterance_refs: [] }));
    director.source.segments = ["A", "B"].map(id => ({ id: `SEG-${id}`, timeline_id: `timeline-${id}`, shot_ids: [`S${id}`], mode: id === "A" ? firstMode : "T2VA" }));

    director.sourceHash = compilationHash(director.source);
    value.service.edit("ep", { operationId: "seed-compilable-source", expectedRevision: current.revision, ops: [{ type: "set_director_production", director }] });
    value.director = director;
    return value;
}

function reviewFixture(t: test.TestContext) {
    const value = fixture(t), { root, service, director, db, coordinator } = value;
    director.source.shots = [{ id: "SA", source_scene_id: "A", scene_id: "ROOM", story_beat_ids: ["a"], timeline_id: "timeline-A", story_order: 0, duration_frames: 120,
        visual: "look", camera: { framing: "MS", attention_subject_ids: [] }, subject_usages: [], keyframes: [], utterance_refs: [] }];
    director.source.segments = [{ id: "SEG-A", timeline_id: "timeline-A", shot_ids: ["SA"], mode: "T2VA" }];
    director.source.asset_plan = ["K1", "K2"].map(id => ({ id, asset_id: id, asset_name: id, kind: "prop", canvas_scope: "episode", shot_ids: ["SA"], version: "v1" }));
    director.shotInputs = { SA: { keyframePolicy: "none", assetIds: [] } };
    director.sourceHash = compilationHash(director.source);
    for (const id of ["K1", "K2"]) {
        const storageKey = `image:${id}`, filePath = path.join(root, `${id}.png`); fs.writeFileSync(filePath, id);
        db.upsertMediaFile({ storageKey, filePath, mimeType: "image/png", bytes: 2, width: 8, height: 8, durationMs: null, createdAt: new Date().toISOString() });
        db.applyCanvasProjectOperations("canvas", undefined, [{ type: "add_node", id, nodeType: "image", position: { x: 0, y: 0 }, metadata: { storageKey } }]);
        director.assets[id] = { nodeId: id, version: "v1", status: "generated", storageKey, sha256: promptHash(id) };
        const prompt = `image ${id}`;
        director.artifacts.push({ id, targetId: id, kind: "image", status: "ready", prompt, sha256: promptHash(prompt), sourceHash: director.sourceHash, references: [], receipt: { promptHash: promptHash(prompt), sourceHash: director.sourceHash, engineRuntimeId: director.engine.runtimeId, validator: "fixture" } });
    }
    service.edit("ep", { operationId: "images", expectedRevision: 1, ops: [{ type: "set_director_production", director }] });
    service.publish("ep", { operationId: "images-published", expectedRevision: 2, stage: "director" });
    coordinator.start("ep", { operationId: "start-A", expectedRevision: service.get("ep").revision, sceneIds: ["A"], generateMedia: false });
    const current = service.get("ep"), work = Object.values(current.draft.director!.workflow.sceneWorks!)[0];
    service.edit("ep", { operationId: "paused-review", expectedRevision: current.revision, ops: [{ type: "set_director_workflow", patch: { sceneWorks: { [work.workId]: { ...work, stage: "review", status: "paused" } } } }] }, undefined, true);
    const reviewInputHash = () => (coordinator.inspect("ep").works[0] as { reviewInputHash: string }).reviewInputHash;
    return { ...value, workId: work.workId, reviewInputHash };
}

test("shared asset source identity accepts a node owned by its shared-assets canvas", t => {
    const { db } = fixture(t), shared = ensureProductionCanvas(db, "shared-assets", "drama");
    db.applyCanvasProjectOperations(shared.project.id, undefined, [{ type: "add_node", id: "K1", nodeType: "prop", metadata: { storageKey: "image:K1" } }], { runtimeWrite: true });
    const node = validateSharedAssetSourceIdentity(db, shared.project.id, { dramaId: "drama", assetId: "K1", sourceProjectId: shared.project.id, sourceNodeId: "K1" });
    assert.equal(node.id, "K1");
});

test("shared asset source identity accepts a config node carrying the asset id and archived image", t => {
    const { db } = fixture(t), shared = ensureProductionCanvas(db, "shared-assets", "drama");
    db.applyCanvasProjectOperations(shared.project.id, undefined, [{ type: "add_node", id: "shared-image-asset-character-526xuk", nodeType: "config",
        metadata: { productionAssetId: "asset-character-526xuk", storageKey: "image:shared-chongliang" } }], { runtimeWrite: true });
    const node = validateSharedAssetSourceIdentity(db, shared.project.id, {
        dramaId: "drama", assetId: "asset-character-526xuk", sourceProjectId: shared.project.id, sourceNodeId: "shared-image-asset-character-526xuk",
    });
    assert.equal(node.id, "shared-image-asset-character-526xuk");
    assert.throws(() => validateSharedAssetSourceIdentity(db, shared.project.id, {
        dramaId: "drama", assetId: "asset-character-other", sourceProjectId: shared.project.id, sourceNodeId: "shared-image-asset-character-526xuk",
    }), /来源节点类型不支持/);
});

function sharedReviewFixture(t: test.TestContext, partial = false, verdict: "approved" | "needs_human" = "approved", readyK1 = true) {
    const base = fixture(t), { db, root } = base;
    const id = ensureProductionCanvas(db, "shared-assets", "drama").project.id;
    const service = new EpisodeProductionService(db, undefined, root, true, () => {}), director = structuredClone(base.director);
    director.source.script_scenes = []; director.source.asset_plan = ["K1", "K2"].map(assetId => ({ id: assetId, asset_id: assetId, asset_name: assetId, kind: "prop", canvas_scope: "shared", version: "v1",
        sharedSource: { dramaId: "drama", assetId, sourceProjectId: id, sourceNodeId: assetId } }));
    director.sourceHash = compilationHash(director.source);
    for (const assetId of ["K1", "K2"]) {
        const storageKey = `image:${assetId}`, filePath = path.join(root, `${assetId}.png`); fs.writeFileSync(filePath, assetId);
        db.upsertMediaFile({ storageKey, filePath, mimeType: "image/png", bytes: 2, width: 8, height: 8, durationMs: null, createdAt: new Date().toISOString() });
        const ready = assetId === "K1" ? readyK1 : !partial;
        db.applyCanvasProjectOperations(id, undefined, [{ type: "add_node", id: assetId, nodeType: "prop", position: { x: 0, y: 0 }, metadata: ready ? { propName: assetId,
            propImage: { storageKey, url: `/media/${assetId}.png`, name: assetId, width: 8, height: 8, bytes: 2, mimeType: "image/png", sha256: promptHash(assetId) } } : {} }]);
        (director.source.asset_plan as any[]).find(p=>p.id===assetId)!.sharedSource.assetId=db.listSharedAssetRecordsForProject(id).find(a=>(a.metadata.sharedAssetSource as any).sourceNodeId===assetId)!.id;
        director.assets[assetId] = { nodeId: assetId, version: "v1", status: ready ? "generated" : "planned", ...(ready ? { storageKey, sha256: promptHash(assetId) } : {}) };
        const prompt = `image ${assetId}`;
        director.artifacts.push({ id: assetId, targetId: assetId, kind: "image", status: "ready", prompt, sha256: promptHash(prompt), sourceHash: director.sourceHash, references: [], receipt: { sourceHash: director.sourceHash, promptHash: promptHash(prompt), engineRuntimeId: director.engine.runtimeId, validator: "mock" } });
    }
    service.edit(id, { operationId: "shared-seed", expectedRevision: 0, ops: [{ type: "set_director_production", director }, { type: "set_settings", patch: { parallelScenes: true, reviewPolicy: { mode: "automatic", shared: "automatic", scene: "automatic" } } }] });
    service.publish(id, { operationId: "shared-publish", expectedRevision: 1, stage: "director" });
    const agents: any[] = [];
    const coordinator = new SceneWorkCoordinator(service, undefined, "canvas", { run: async request => {
        agents.push(request); request.onThread("review-thread"); request.onTurn?.("review-turn");
        const payload = JSON.parse(request.prompt.slice(request.prompt.lastIndexOf("\n") + 1));
        assert.equal(request.review, true); assert.equal(request.images?.length, payload.media.length);
        return { threadId: "review-thread", output: { verdict, evidence: verdict === "approved" ? "mock real input inspected" : "creative choice requires a human", inspectedMedia: verdict === "approved" ? payload.media.map((item: any) => item.storageKey) : [], unresolved: [] } };
    } });
    return { ...base, id, service, coordinator, agents };
}

test("automatic shared review works without scene records and atomically approves generated common assets", async t => {
    const { id, service, coordinator, agents, db } = sharedReviewFixture(t);
    const request = { operationId: "shared-auto", expectedRevision: service.get(id).revision, model: "user-model", effort: "high" };
    coordinator.startSharedReview(id, request); await new Promise(resolve => setImmediate(resolve));
    const current = service.get(id).draft.director!;
    assert.equal(current.assets.K1.status, "approved", JSON.stringify({ assets: current.assets, sharedReview: current.workflow.sharedReview, works: current.workflow.sharedReviewWorks, continuation: current.workflow.sharedReviewContinuation, shared: coordinator.inspect(id).shared }));
    assert.equal(current.workflow.sharedReview?.verdict, "approved"); assert.equal(Object.values(current.workflow.sharedReviewWorks!)[0].status, "succeeded");
    assert.equal(Object.values(current.workflow.sharedReviewWorks!)[0].agentThreadId, "review-thread");
    const audit = Object.values(current.workflow.sharedReviewWorks!)[0];
    assert.ok(audit.workPackage?.contractHash); assert.ok(audit.workPackage?.policy);
    assert.deepEqual(audit.workPackage!.owner, { kind: "canvas", id });
    assert.equal((audit.workPackage!.policy as any).authorization.purpose, "review");
    assert.equal((audit.workPackage?.modules as string[])[0], "continuity");
    const artifact = audit.reviewArtifacts![0];
    assert.equal(audit.workAdoptions![String(artifact.artifactHash)].artifactHash, artifact.artifactHash);
    assert.ok(audit.workAdoptions![String(artifact.artifactHash)].revision <= service.get(id).revision);
    assert.ok(agents[0].readRoots.length); assert.ok(agents[0].images.every((file: string) => fs.existsSync(file)));
    assert.match(agents[0].prompt, /已核验并预载的专业文件/);
    assert.equal(current.workflow.sceneWorks, undefined); assert.equal(agents[0].model, "user-model"); assert.equal(agents[0].effort, "high");
    coordinator.startSharedReview(id, request); await new Promise(resolve => setImmediate(resolve)); assert.equal(agents.length, 1);
    assert.equal((db.db.prepare("SELECT count(*) AS n FROM tasks").get() as { n: number }).n, 0, "review never submits media tasks");
});

test("shared asset waves do not approve missing common assets or release the complete foundation", async t => {
    const { id, service, coordinator, db } = sharedReviewFixture(t, true);
    coordinator.startSharedReview(id, { operationId: "wave-1", expectedRevision: service.get(id).revision }); await new Promise(resolve => setImmediate(resolve));
    let director = service.get(id).draft.director!;
    assert.equal(director.assets.K1.status, "approved"); assert.equal(director.assets.K2.status, "planned"); assert.equal(director.workflow.sharedReview, undefined);
    assert.deepEqual(director.workflow.sharedAssetReviews![0].media.map(item => item.targetId), ["K1"]);
    db.applyCanvasProjectOperations(id, undefined, [{ type: "update_node", id: "K2", metadata: { propName: "K2", propImage: { storageKey: "image:K2", url: "/media/K2.png", name: "K2", width: 8, height: 8, bytes: 2, mimeType: "image/png", sha256: promptHash("K2") } } }]);
    service.bindDirectorAsset(id, service.get(id).publishedVersion, "K2", "image:K2");
    coordinator.wake(id); await new Promise(resolve => setImmediate(resolve));
    director = service.get(id).draft.director!; assert.equal(director.workflow.sharedReview?.verdict, "approved");
    assert.equal(director.workflow.sharedReview?.media.length, 2); assert.equal(Object.keys(director.workflow.sharedReviewWorks!).length, 2);
    assert.equal(director.workflow.sharedReviewContinuation?.status, "complete");
});

test("uncertain shared review leaves generated assets unapproved and transfers to human review", async t => {
    const { id, service, coordinator } = sharedReviewFixture(t, false, "needs_human");
    coordinator.startSharedReview(id, { operationId: "shared-uncertain", expectedRevision: service.get(id).revision }); await new Promise(resolve => setImmediate(resolve));
    const director = service.get(id).draft.director!;
    assert.equal(director.assets.K1.status, "generated"); assert.equal(director.workflow.sharedReview, undefined);
    assert.equal(Object.values(director.workflow.sharedReviewWorks!)[0].status, "awaiting_review");
    assert.equal(director.workflow.sharedReviewContinuation?.status, "awaiting_review");
    const before = Object.keys(director.workflow.sharedReviewWorks!).length;
    coordinator.wake(id); await new Promise(resolve => setImmediate(resolve));
    assert.equal(Object.keys(service.get(id).draft.director!.workflow.sharedReviewWorks!).length, before);
});

test("shared review authorization can wait for media and resume after restart without resubmitting generation", async t => {
    const { id, service, coordinator, db, root, agents } = sharedReviewFixture(t, true, "approved", false);
    coordinator.startSharedReview(id, { operationId: "arm-shared", expectedRevision: service.get(id).revision, model: "frozen-model", effort: "high" });
    assert.equal(agents.length, 0); assert.equal(service.get(id).draft.director!.workflow.sharedReviewContinuation?.status, "active");
    assert.ok(service.sceneWorkOwners().includes(id));
    db.applyCanvasProjectOperations(id, undefined, [{ type: "update_node", id: "K1", metadata: { propName: "K1", propImage: { storageKey: "image:K1", url: "/media/K1.png", name: "K1", width: 8, height: 8, bytes: 2, mimeType: "image/png", sha256: promptHash("K1") } } }]);
    service.bindDirectorAsset(id, service.get(id).publishedVersion, "K1", "image:K1");
    let calls = 0;
    const recovered = new SceneWorkCoordinator(service, undefined, "canvas", { run: async request => {
        calls++; assert.equal(request.model, "frozen-model"); assert.equal(request.effort, "high");
        const payload = JSON.parse(request.prompt.slice(request.prompt.lastIndexOf("\n") + 1));
        return { threadId: "recover-audit", output: { verdict: "approved", evidence: "mock vision inspected", inspectedMedia: payload.media.map((item: any) => item.storageKey), unresolved: [] } };
    } });
    recovered.recover(id); await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1); assert.equal(service.get(id).draft.director!.assets.K1.status, "approved");
    assert.equal(service.get(id).draft.director!.workflow.sharedReview, undefined);
    assert.equal((db.db.prepare("SELECT count(*) AS n FROM tasks").get() as { n: number }).n, 0);
});

test("shared continuation pauses on authored input changes before reviewing a new wave", async t => {
    const { id, service, coordinator, agents } = sharedReviewFixture(t, true);
    coordinator.startSharedReview(id, { operationId: "arm-context", expectedRevision: service.get(id).revision }); await new Promise(resolve => setImmediate(resolve));
    const current = service.get(id), director = structuredClone(current.draft.director!);
    director.source.brief = "changed creative direction"; director.sourceHash = compilationHash(director.source); director.artifacts = []; director.modules = {};
    service.edit(id, { operationId: "change-context", expectedRevision: current.revision, ops: [{ type: "set_director_production", director }] });
    coordinator.wake(id); await new Promise(resolve => setImmediate(resolve));
    assert.equal(service.get(id).draft.director!.workflow.sharedReviewContinuation?.status, "paused");
    assert.equal(agents.length, 1);
});

test("human approval of an uncertain shared wave reactivates continuation without repeating the same model review", async t => {
    const { id, service, coordinator, agents } = sharedReviewFixture(t, true, "needs_human");
    coordinator.startSharedReview(id, { operationId: "arm-human", expectedRevision: service.get(id).revision }); await new Promise(resolve => setImmediate(resolve));
    const shared = coordinator.inspect(id).shared as { inputHash: string; reviewAssetIds: string[] };
    coordinator.review(id, { operationId: "human-wave", inputHash: shared.inputHash, assetIds: shared.reviewAssetIds, verdict: "approved", evidence: "human inspected K1" });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(service.get(id).draft.director!.workflow.sharedReviewContinuation?.status, "active");
    assert.equal(service.get(id).draft.director!.assets.K1.status, "approved");
    assert.equal(agents.length, 1); assert.equal(service.get(id).draft.director!.workflow.sharedReview, undefined);
});

test("shared review restart consumes the cached completed response without another model call", async t => {
    const { id, service, coordinator, root } = sharedReviewFixture(t), edit = service.edit.bind(service);
    service.edit = ((ownerId, raw: any, canvas, trusted) => {
        if (raw.ops.some((op: any) => op.type === "review_director_asset")) throw new Error("simulated failure after the response was cached");
        return edit(ownerId, raw, canvas, trusted);
    }) as typeof service.edit;
    coordinator.startSharedReview(id, { operationId: "cached-audit", expectedRevision: service.get(id).revision });
    await waitForState(() => Object.values(service.get(id).draft.director!.workflow.sharedReviewWorks || {})[0]?.status, status => status === "awaiting_review", "cached review response");
    service.edit = edit;
    const current = service.get(id), work = Object.values(current.draft.director!.workflow.sharedReviewWorks!)[0];
    assert.equal(work.status, "awaiting_review");
    service.edit(id, { operationId: "restore-precrash-state", expectedRevision: current.revision, ops: [{ type: "set_director_workflow", patch: { sharedReviewWorks: { [work.workId]: { ...work, status: "running" } } } }] }, undefined, true);
    let called = 0;
    const recovered = new SceneWorkCoordinator(service, undefined, "canvas", { run: async () => { called++; throw new Error("must not rerun model"); } });
    recovered.recover(id);
    await waitForState(() => service.get(id).draft.director!.workflow.sharedReviewWorks![work.workId].status, status => status === "succeeded", "cached review recovery");
    assert.equal(called, 0); assert.equal(service.get(id).draft.director!.workflow.sharedReviewWorks![work.workId].status, "succeeded");
    assert.equal(service.get(id).draft.director!.workflow.sharedReview?.verdict, "approved");
});

test("incomplete kickoff settings persist as a draft and only confirmed settings seed new productions", t => {
    const { db, service } = fixture(t);
    const oldProduction = JSON.stringify(service.get("ep"));
    const folder = db.listCanvasFolders().find(item => item.id === "drama")!;
    const draft = dramaProductionPlanSchema.parse({ parallelScenes: true, requirements: "unfinished planning" });
    db.upsertCanvasFolder({ ...folder, outline: "confirmed story", productionPlan: draft, expectedPlanningUpdatedAt: folder.updatedAt || folder.createdAt });
    const saved = db.listCanvasFolders().find(item => item.id === "drama")!;
    assert.equal(saved.productionPlan?.parallelScenes, true); assert.equal(saved.productionPlan?.reviewPolicy?.mode, "none"); assert.equal(saved.productionPlan?.confirmedAt, undefined);
    db.upsertDramaEpisode({ id: "unconfirmed", dramaId: "drama", episodeNumber: 2, title: "Unconfirmed", synopsis: "" });
    assert.equal(Boolean(service.get("unconfirmed").draft.settings.parallelScenes), false, "unfinished plans must not enable a new production");
    const confirmed = { ...draft, storyboardImageMode: "skip" as const, reviewPolicy: { mode: "automatic" as const, shared: "automatic" as const, scene: "automatic" as const }, confirmedOutline: saved.outline!, confirmedAt: new Date().toISOString() };
    db.upsertCanvasFolder({ ...saved, productionPlan: confirmed, expectedPlanningUpdatedAt: saved.updatedAt });
    db.upsertDramaEpisode({ id: "confirmed", dramaId: "drama", episodeNumber: 3, title: "Confirmed", synopsis: "" });
    assert.equal(service.get("confirmed").draft.settings.parallelScenes, true);
    assert.deepEqual(service.get("confirmed").draft.settings.reviewPolicy, confirmed.reviewPolicy);
    assert.equal(JSON.stringify(service.get("ep")), oldProduction, "saving a plan cannot rewrite an existing production");
});

test("scene HTTP start returns a formal receipt and replays a lost response without a second work", async t => {
    const { service } = compilableFixture(t), app = express(); app.use(express.json());
    registerDramaProductionRoutes(app, service, undefined, undefined, undefined, { run: async () => { throw new Error("test agent"); } });
    const server = app.listen(0, "127.0.0.1"); await new Promise<void>(resolve => server.once("listening", resolve));
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    const address = server.address() as { port: number }, url = `http://127.0.0.1:${address.port}/drama/episodes/ep/production/scene-work/start`;
    const body = { operationId: "http-start", expectedRevision: service.get("ep").revision, sceneIds: ["A", "B"], generateMedia: false };
    const submit = (input = body) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
    const first = await submit().then(response => response.json());
    assert.equal(first.ok, true); assert.ok(Number.isInteger(first.production.revision)); assert.equal(first.production.episodeId, "ep");
    assert.equal(first.production.production, undefined, "formal receipts cannot be nested in a second production wrapper");
    const revision = service.get("ep").revision;
    const replay = await submit().then(response => response.json());
    assert.equal(replay.replayed, true); assert.equal(replay.production.revision, first.production.revision);
    assert.equal(Object.keys(service.get("ep").draft.director!.workflow.sceneWorks!).length, 2); assert.equal(service.get("ep").revision, revision);
    const collision = await submit({ ...body, generateMedia: true }); assert.equal(collision.status, 400);
    assert.match((await collision.json()).error, /IDEMPOTENCY_CONFLICT/);
});

test("none review policy starts scene work without shared media or a review-agent call", async t => {
    const { service, director, root, db } = compilableFixture(t);
    const shared = ensureProductionCanvas(db, "shared-assets", "drama");
    db.applyCanvasProjectOperations(shared.project.id, undefined, [{ type: "add_node", id: "COMMON", nodeType: "prop", metadata: { propName: "COMMON" } }], { runtimeWrite: true });
    director.source.asset_plan = [{ id: "COMMON", asset_id: "COMMON", kind: "prop", canvas_scope: "shared", version: "v1",
        sharedSource: { dramaId: "drama", assetId: db.listSharedAssetRecordsForProject(shared.project.id)[0].id, sourceProjectId: shared.project.id, sourceNodeId: "COMMON" } }];
    director.sourceHash = compilationHash(director.source);
    service.edit("ep", { operationId: "seed-no-review", expectedRevision: service.get("ep").revision,
        ops: [{ type: "set_director_production", director }, { type: "set_settings", patch: { reviewPolicy: { mode: "none", shared: "none", scene: "none" } } }] });
    let calls = 0;
    const coordinator = new SceneWorkCoordinator(service, undefined, "ep", { run: async request => {
        calls++;
        assert.notEqual(request.review, true);
        throw new Error("stop after confirming source work started");
    } });
    const response = coordinator.start("ep", { operationId: "start-no-review", expectedRevision: service.get("ep").revision, sceneIds: ["A"], generateMedia: false });
    assert.equal(response.production.draft.settings.reviewPolicy.mode, "none");
    assert.equal(response.sharedReview.media.length, 0);
    await waitForState(() => calls, count => count === 1, "scene source agent invoked");
    assert.equal(service.get("ep").draft.director!.workflow.sceneWorks![Object.keys(service.get("ep").draft.director!.workflow.sceneWorks!)[0]].stage, "create");
});

test("scene HTTP review survives unrelated global revisions while retaining its frozen media identity", async t => {
    const { service, workId, reviewInputHash } = reviewFixture(t), expectedRevision = service.get("ep").revision;
    const inputHash = reviewInputHash();
    service.edit("ep", { operationId: "unrelated-progress", expectedRevision, ops: [{ type: "set_director_workflow", patch: { cursor: "another scene advanced" } }] });
    const app = express(); app.use(express.json()); registerDramaProductionRoutes(app, service);
    const server = app.listen(0, "127.0.0.1"); await new Promise<void>(resolve => server.once("listening", resolve));
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    const address = server.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${address.port}/drama/episodes/ep/production/scene-work/review`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ operationId: "independent-review", expectedRevision, workId, inputHash, verdict: "approved", evidence: "the frozen images are still current" }) });
    assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
    assert.equal(service.get("ep").draft.director!.assets.K1.status, "approved");
    assert.equal(service.get("ep").draft.director!.workflow.sceneWorks![workId].review?.mediaInputHash, inputHash);
    assert.equal(service.get("ep").draft.director!.workflow.sceneWorks![workId].status, "paused");
});

test("review rejects replaced output images even when compiler inputs and authored source stay unchanged", async t => {
    const { service, db, root, coordinator, workId, reviewInputHash } = reviewFixture(t);
    const oldHash = reviewInputHash(), sourceHash = service.get("ep").draft.director!.sourceHash;
    const inputHash = compilationScopeInput(service.get("ep").draft.director!, { sceneId: "A" }).inputHash;
    const filePath = path.join(root, "replacement.png"); fs.writeFileSync(filePath, "replacement");
    db.upsertMediaFile({ storageKey: "image:replacement", filePath, mimeType: "image/png", bytes: 11, width: 8, height: 8, durationMs: null, createdAt: new Date().toISOString() });
    db.applyCanvasProjectOperations("canvas", undefined, [{ type: "update_node", id: "K1", metadata: { storageKey: "image:replacement" } }]);
    service.bindDirectorAsset("ep", service.get("ep").publishedVersion, "K1", "image:replacement");
    assert.equal(service.get("ep").draft.director!.sourceHash, sourceHash);
    assert.equal(compilationScopeInput(service.get("ep").draft.director!, { sceneId: "A" }).inputHash, inputHash);
    assert.notEqual(reviewInputHash(), oldHash);
    const before = JSON.stringify(service.get("ep"));
    await assert.rejects(coordinator.review("ep", { workId, inputHash: oldHash, verdict: "approved", evidence: "old picture inspected" }), /REVIEW_INPUT_CHANGED/);
    assert.equal(JSON.stringify(service.get("ep")), before);
});

test("multi-asset review rolls back all assets and the work receipt if one media check fails", async t => {
    const { service, coordinator, workId, reviewInputHash } = reviewFixture(t);
    const before = JSON.stringify(service.get("ep")), edit = service.edit.bind(service);
    service.edit = ((id, raw: any, canvas, trusted) => {
        const request = structuredClone(raw), assetOps = request.ops.filter((op: any) => op.type === "review_director_asset");
        if (assetOps.length === 2) assetOps[1].sha256 = "0".repeat(64);
        return edit(id, request, canvas, trusted);
    }) as typeof service.edit;
    await assert.rejects(coordinator.review("ep", { workId, inputHash: reviewInputHash(), verdict: "approved", evidence: "both inspected" }), /摘要/);
    assert.equal(JSON.stringify(service.get("ep")), before);
    service.edit = edit;
    await coordinator.review("ep", { operationId: "atomic-review", workId, inputHash: reviewInputHash(), verdict: "approved", evidence: "both inspected" });
    const approved = service.get("ep");
    assert.equal(approved.revision, JSON.parse(before).revision + 1);
    assert.equal(approved.draft.director!.assets.K1.status, "approved"); assert.equal(approved.draft.director!.assets.K2.status, "approved");
    assert.equal(approved.draft.director!.workflow.sceneWorks![workId].status, "paused", "review does not implicitly unpause a scene");
});
test("scene start creates independent works, replays idempotently, and pauses only the selected scene", async t => {
    const { service, coordinator } = compilableFixture(t);
    const input = { operationId: "start", expectedRevision: service.get("ep").revision, sceneIds: ["A", "B"], generateMedia: false };
    coordinator.start("ep", input);
    await waitForState(() => coordinator.inspect("ep").works.map(work => work.status), statuses => statuses.length === 2 && statuses.every(status => status === "blocked"), "scene source workers blocked at test agent");
    const state = coordinator.inspect("ep"); assert.equal(state.works.length, 2);
    assert.ok(state.works.every(work => work.status === "blocked" && !work.generationAuthorized));
    const beforeReplay = service.get("ep").revision;
    assert.equal(coordinator.start("ep", input).replayed, true);
    assert.equal(service.get("ep").revision, beforeReplay);
    coordinator.pause("ep", state.works[0].workId);
    assert.equal(coordinator.inspect("ep").works.find(work => work.workId === state.works[0].workId)!.status, "paused");
    assert.equal(coordinator.inspect("ep").works.find(work => work.workId === state.works[1].workId)!.status, "blocked");
});

test("asset-wave approval retains scoped evidence without granting whole-scene shooting approval", async t => {
    const { service, coordinator, workId, reviewInputHash } = reviewFixture(t);
    await coordinator.review("ep", { operationId: "wave-K1", workId, assetIds: ["K1"], inputHash: reviewInputHash(), verdict: "approved", evidence: "K1 inspected; K2 remains pending" });
    const director = service.get("ep").draft.director!, work = director.workflow.sceneWorks![workId];
    assert.equal(director.assets.K1.status, "approved"); assert.equal(director.assets.K2.status, "generated");
    assert.equal(work.review, undefined); assert.equal(work.stage, "assets"); assert.equal(work.status, "paused");
    assert.deepEqual(work.assetReviews![0].media.map(item => item.targetId), ["K1"]);
    assert.equal(work.assetReviews![0].evidence, "K1 inspected; K2 remains pending");
});

test("skip storyboard mode waives only keyframes and still requires real prop assets", async t => {
    const { service, coordinator, workId } = reviewFixture(t);
    const current = service.get("ep"), director = structuredClone(current.draft.director!);
    director.source.asset_plan = [...director.source.asset_plan as any[], { id: "missing-frame", kind: "keyframe", canvas_scope: "episode", shot_ids: ["SA"] }, { id: "missing-prop", kind: "prop", canvas_scope: "episode", shot_ids: ["SA"] }];
    director.sourceHash = compilationHash(director.source); director.artifacts = director.artifacts.map(artifact => ({ ...artifact, status: "stale" }));
    service.edit("ep", { operationId: "skip-with-prop", expectedRevision: current.revision, ops: [{ type: "set_director_production", director }, { type: "set_settings", patch: { storyboardImageMode: "skip" } }] });
    const inputHash = (coordinator.inspect("ep").works[0] as { reviewInputHash: string }).reviewInputHash;
    await assert.rejects(coordinator.review("ep", { workId, inputHash, verdict: "approved", evidence: "cannot waive required props" }), error => String(error).includes("missing-prop") && !String(error).includes("missing-frame"));
});

test("a no-op pause still persists a replay receipt and rejects operation identity reuse", t => {
    const { service, coordinator } = compilableFixture(t);
    coordinator.start("ep", { operationId: "start", expectedRevision: service.get("ep").revision, sceneIds: ["A"], generateMedia: false });
    const work = coordinator.inspect("ep").works[0]; coordinator.pause("ep", work.workId);
    const command = { action: "pause", workId: work.workId };
    assert.equal(coordinator.commandReceipt("ep", "pause-receipt", command), undefined);
    coordinator.pause("ep", work.workId, "pause-receipt");
    assert.ok(coordinator.commandReceipt("ep", "pause-receipt", command));
    assert.throws(() => coordinator.commandReceipt("ep", "pause-receipt", { action: "resume", workId: work.workId }), /IDEMPOTENCY_CONFLICT/);
    assert.equal(service.get("ep").draft.director!.workflow.sceneWorks![work.workId].status, "paused");
});
test("scene source merge rejects shared and other-scene writes, keeps unrelated facts and partial results", t => {
    const { director, service } = compilableFixture(t);
    const input = compilationScopeInput(director, { sceneId: "A" });
    const work = directorSceneWorkSchema.parse({ workId: "work-A", sceneId: "A", inputRevision: service.get("ep").revision, sourceHash: director.sourceHash, inputHash: input.inputHash, status: "running", stage: "create", policy: { mode: "manual", shared: "manual", scene: "manual" }, updatedAt: new Date().toISOString() });
    const response = { status: "complete", sourceJson: JSON.stringify(input.director.source), shotInputsJson: "{}", boundariesJson: "[]", evidence: ["authored"], unresolved: [], cursor: "" };
    const source = structuredClone(input.director.source) as any;
    source.shots = [{ id: "S-A", source_scene_id: "A", scene_id: "ROOM", story_order: 0, duration_frames: 120, visual: "visible event" }];
    source.segments = [{ id: "SEG-A", shot_ids: ["S-A"], mode: "T2VA" }];
    assert.ok(mergeSceneSource(director, work, { ...response, sourceJson: JSON.stringify(source) }).director);
    assert.throws(() => mergeSceneSource(director, work, { ...response, sourceJson: JSON.stringify(source), clipPrompts: [{segmentId:"SEG-A", prompt:testClipBody("Refer to <Picture 1>")}] }), /SCENE_CLIP_PICTURE_UNRESOLVED/);
    source.shots[0].source_scene_id = "B";
    assert.throws(() => mergeSceneSource(director, work, { ...response, sourceJson: JSON.stringify(source) }), /OUTSIDE_SCOPE/);
    source.shots = []; source.brief = "changed shared story";
    assert.throws(() => mergeSceneSource(director, work, { ...response, sourceJson: JSON.stringify(source) }), /OUTSIDE_SCOPE/);
    const partial = mergeSceneSource(director, work, { ...response, status: "partial", cursor: "next sentence" });
    assert.equal(partial.director, undefined); assert.equal(partial.result.cursor, "next sentence");
    assert.equal(director.source.brief, "confirmed");
});

test("scene repairs retain media but require new review only for assets whose inputs changed", t => {
    const { service, workId } = reviewFixture(t), director = service.get("ep").draft.director!;
    const scope = compilationScopeInput(director, { sceneId: "A" });
    const work = { ...director.workflow.sceneWorks![workId], inputHash: scope.inputHash };
    const source = structuredClone(scope.director.source) as any; source.asset_plan.find((item: any) => item.id === "K1").description = "new visual requirement";
    const merged = mergeSceneSource(director, work, { status: "complete", sourceJson: JSON.stringify(source), shotInputsJson: JSON.stringify(scope.director.shotInputs), boundariesJson: "[]", evidence: ["targeted repair"], unresolved: [], cursor: "" }).director!;
    assert.equal(merged.assets.K1.inputOutdated, true); assert.equal(Boolean(merged.assets.K2.inputOutdated), false);
    assert.equal(merged.assets.K1.storageKey, director.assets.K1.storageKey); assert.equal(merged.assets.K1.sha256, director.assets.K1.sha256);
});
test("stale manual reviews cannot approve a changed scene source", async t => {
    const { coordinator, workId } = reviewFixture(t);
    await assert.rejects(coordinator.review("ep", { workId, inputHash: "0".repeat(64), verdict: "approved", evidence: "viewed" }), /REVIEW_INPUT_CHANGED/);
});

test("public workflow and full source writes cannot forge coordinator approval or erase work history", t => {
    const { service, coordinator } = compilableFixture(t);
    coordinator.start("ep", { operationId: "start", expectedRevision: service.get("ep").revision, sceneIds: ["A"], generateMedia: false });
    const current = service.get("ep");
    const request = { operationId: "forged", expectedRevision: current.revision, ops: [{ type: "set_director_workflow", patch: { sceneWorks: {} } }] };
    assert.throws(() => service.edit("ep", request), /SCENE_RUNTIME_OWNED/);
    const director = structuredClone(current.draft.director!); delete director.workflow.sceneWorks;
    const preservedWork = Object.values(current.draft.director!.workflow.sceneWorks!)[0];
    const replaced = service.edit("ep", { ...request, operationId: "full-source-without-runtime", ops: [{ type: "set_director_production", director }] });
    assert.equal(replaced.draft.director!.workflow.sceneWorks![preservedWork.workId].status, preservedWork.status);
    assert.equal(Object.keys(replaced.draft.director!.workflow.sceneWorks!).length, 1);
    assert.equal(service.get("ep").revision, current.revision + 1);
});

test("asset-wave review rejects absent media without approving a scene", async t => {
    const { service, coordinator, workId, reviewInputHash } = reviewFixture(t);
    const before = service.get("ep").revision;
    await assert.rejects(coordinator.review("ep", { workId, assetIds: [], inputHash: reviewInputHash(), verdict: "approved", evidence: "no actual image" }), /缺少真实素材/);
    assert.equal(service.get("ep").revision, before);
    assert.equal(coordinator.inspect("ep").works[0].review, undefined);
});

test("explicit media continuation preserves the original work identity and other scene authorization", async t => {
    const { service, coordinator } = compilableFixture(t);
    coordinator.start("ep", { operationId: "source-only", expectedRevision: service.get("ep").revision, sceneIds: ["A", "B"], generateMedia: false });
    await waitForState(() => coordinator.inspect("ep").works.map(work => work.status), statuses => statuses.length === 2 && statuses.every(status => status === "blocked"), "source-only scenes enter source stage");
    const current = service.get("ep"), works = structuredClone(current.draft.director!.workflow.sceneWorks!);
    const a = Object.values(works).find(work => work.sceneId === "A")!;
    a.stage = "review"; a.status = "awaiting_review";
    service.edit("ep", { operationId: "source-ready", expectedRevision: current.revision, ops: [{ type: "set_director_workflow", patch: { sceneWorks: works } }] }, undefined, true);
    const input = { operationId: "authorize-A", expectedRevision: service.get("ep").revision, sceneIds: ["A"], generateMedia: true };
    coordinator.start("ep", input);
    const state = coordinator.inspect("ep");
    assert.equal(state.works.length, 2); assert.equal(state.works.find(work => work.sceneId === "A")?.workId, a.workId);
    assert.equal(state.works.find(work => work.sceneId === "A")?.generationAuthorized, true);
    assert.equal(state.works.find(work => work.sceneId === "B")?.generationAuthorized, false);
    const revision = service.get("ep").revision; coordinator.start("ep", input); assert.equal(service.get("ep").revision, revision);
});

test("H3 continuation authorizes source-stage work and replays without duplicating work", async t => {
    const { service, coordinator } = compilableFixture(t);
    coordinator.start("ep", { operationId: "source-waiting", expectedRevision: service.get("ep").revision, sceneIds: ["A", "B"], generateMedia: false });
    await waitForState(() => coordinator.inspect("ep").works.map(work => work.status), statuses => statuses.length === 2 && statuses.every(status => status === "blocked"), "source stage reaches test agent");
    const before = coordinator.inspect("ep").works;
    assert.equal(before[0].stage, "create");
    const input = { operationId: "h3-waiting", expectedRevision: service.get("ep").revision, sceneIds: ["A", "B"], generateMedia: true, model: "chosen-channel::model", effort: "high" };
    coordinator.start("ep", input);
    await waitForState(() => coordinator.inspect("ep").works.map(work => work.status), statuses => statuses.length === 2 && statuses.every(status => status === "blocked"), "authorized source workers reach test agent");
    const after = coordinator.inspect("ep").works;
    assert.deepEqual(after.map(work => work.workId), before.map(work => work.workId));
    assert.ok(after.every(work => work.generationAuthorized && work.stage === "create" && work.status === "blocked"));
    assert.ok(after.every(work => work.runIds.length === 0), "blocked source authoring never starts media runs");
    assert.ok(after.every(work => work.model === input.model && work.effort === input.effort), "old works without a model inherit the explicitly selected channel");
    const revision = service.get("ep").revision;
    coordinator.start("ep", input);
    assert.equal(service.get("ep").revision, revision);
    assert.throws(() => coordinator.start("ep", { ...input, operationId: "explicit-review-retry", expectedRevision: revision }), /已有工作/);
    assert.deepEqual(coordinator.inspect("ep").works.map(work => work.workId), before.map(work => work.workId));
});

test("authorizing an unfinished work does not restart its running worker or unpause it", t => {
    const { service, coordinator } = compilableFixture(t);
    coordinator.start("ep", { operationId: "source-states", expectedRevision: service.get("ep").revision, sceneIds: ["A", "B"], generateMedia: false });
    const current = service.get("ep"), works = structuredClone(current.draft.director!.workflow.sceneWorks!);
    Object.values(works).forEach(work => { work.status = work.sceneId === "A" ? "running" : "paused"; });
    service.edit("ep", { operationId: "set-worker-states", expectedRevision: current.revision, ops: [{ type: "set_director_workflow", patch: { sceneWorks: works } }] }, undefined, true);
    coordinator.start("ep", { operationId: "authorize-worker-states", expectedRevision: service.get("ep").revision, sceneIds: ["A", "B"], generateMedia: true });
    const after = coordinator.inspect("ep").works;
    assert.equal(after.find(work => work.sceneId === "A")?.status, "running");
    assert.equal(after.find(work => work.sceneId === "B")?.status, "paused");
    assert.ok(after.every(work => work.generationAuthorized));
});

test("scene coordinator progresses independent source, direct H3 authoring and frozen canvas closeout without legacy review gates", async t => {
    const { service, db, root, director } = compilableFixture(t), stores = createStores(db);
    director.engine = resolveAchengEngine();
    service.edit("ep", { operationId: "runtime", expectedRevision: service.get("ep").revision, ops: [{ type: "set_director_production", director }, { type: "set_settings", patch: { storyboardImageMode: "skip", h3Model: "fake-h3", videoAspectRatio: "16:9", videoAspectRatioConfirmed: true, reviewPolicy: { mode: "mixed", shared: "manual", scene: "automatic" } } }] });
    let generated = 0;
    const generation = { start: async (command: any) => {
        generated++; const task = stores.tasks.create(command.idempotencyKey, "canvas-h3-run", command, {});
        const storageKey = `video:${task.id}`, filePath = path.join(root, `${task.id}.mp4`); fs.writeFileSync(filePath, "mock video");
        db.upsertMediaFile({ storageKey, filePath, mimeType: "video/mp4", bytes: 10, width: 16, height: 9, durationMs: 5000, createdAt: new Date().toISOString() });
        db.applyCanvasProjectOperations("canvas", undefined, [{ type: "update_h3_segment", nodeId: command.nodeId, segmentId: command.segmentId, patch: { resultStorageKey: storageKey } }], { runtimeWrite: true });
        stores.tasks.update(task.id, { status: "succeeded", result: { media: [{ storageKey }] } }); return { taskId: task.id };
    } } as unknown as CanvasGenerationService;
    const runner = new EpisodeProductionRunner(service, stores, generation);
    const coordinator = new SceneWorkCoordinator(service, runner, "episode", { run: async request => {
        if (request.review) {
            const payload = JSON.parse(request.prompt.slice(request.prompt.lastIndexOf("\n") + 1));
            return { threadId: "review", output: { verdict: payload.source.script_scenes[0].id === "A" ? "needs_human" : "approved", evidence: "mock scene A needs a creative decision; B can proceed", inspectedMedia: [], unresolved: [] } };
        }
        const source = JSON.parse(request.prompt.slice(request.prompt.lastIndexOf("\n") + 1)).source;
        const sceneId = source.script_scenes[0].id, storyOrder = sceneId === "A" ? 0 : 1;
        source.shots = [{ id: `shot-${sceneId}`, source_scene_id: sceneId, scene_id: "ROOM", story_beat_ids: [sceneId === "A" ? "a" : "b"], timeline_id: sceneId === "A" ? "timeline-A" : "timeline-B", story_order: storyOrder,
            duration_frames: 120, visual: "move", camera: { framing: "MS", attention_subject_ids: [] }, subject_usages: [], keyframes: [], utterance_refs: [] }];
        source.segments = [{ id: `segment-${sceneId}`, timeline_id: sceneId === "A" ? "timeline-A" : "timeline-B", shot_ids: [`shot-${sceneId}`], mode: "T2VA" }];
        return { threadId: `agent-${sceneId}`, output: { status: "complete", sourceJson: JSON.stringify(source), shotInputsJson: JSON.stringify({ [`shot-${sceneId}`]: { assetIds: [], keyframePolicy: "none" } }), boundariesJson: "[]", clipPrompts: [{ segmentId: `segment-${sceneId}`, prompt: `subject_definitions:\nA figure.\nsummary:\nScene ${sceneId}.\nretention_analysis:\nN/A\ndetailed_description:\n[Shot 1] Scene ${sceneId} moves.\noverall_soundscape:\nFootsteps.\nnon_diegetic_music:\nN/A` }], evidence: ["mock authoring"], unresolved: [], cursor: "" } };
    } });
    const startInput = { operationId: "parallel-start", expectedRevision: service.get("ep").revision, sceneIds: ["A", "B"], generateMedia: true };
    coordinator.start("ep", startInput);
    await waitForState(() => { coordinator.wake("ep"); return coordinator.inspect("ep").works.map(work => ({ status: work.status, stage: work.stage, error: work.error })); }, states => states.length === 2 && states.every(work => work.status === "succeeded"), "parallel scenes complete H3 closeout", 10000);
    const works = coordinator.inspect("ep").works;
    assert.equal(generated, 2);
    assert.equal(service.get("ep").publishedVersion, 0, "the scene is authored and run from draft canvas inputs");
    assert.deepEqual(service.get("ep").draft.director!.artifacts, []);
    for (const id of ["A", "B"]) {
        const target = `segment-${id}`;
        const [live] = service.canvasEditorialState("ep", [`segment:${target}`]);
        assert.match(String(live.current.prompt), new RegExp(`Scene ${id} moves`));
        const batch = service.listBatches("ep").find(run => run.targets.includes(`segment:${target}`))!;
        assert.deepEqual(batch.executionSnapshot?.targets.map(item => item.id), [`segment:${target}`]);
    }
    const formalWorks = service.get("ep").draft.director!.workflow.sceneWorks!;
    const b = Object.values(formalWorks).find(work => work.sceneId === "B")!;
    assert.ok(b.workArtifacts?.length);
    assert.ok(Object.keys(b.workAdoptions || {}).length >= 1, "source work has a durable adoption receipt");
    assert.equal(service.listBatches("ep").filter(batch => batch.status === "succeeded").length, 2);
    coordinator.start("ep", startInput);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(coordinator.inspect("ep").works.length, works.length);
    assert.equal(generated, 2, "completed work must not generate again");
    const [a,bInput] = service.canvasEditorialState("ep", ["segment:segment-A","segment:segment-B"]);
    const aResult = service.listBatches("ep").find(batch=>batch.targets.includes("segment:segment-A"))!.submitted[0].taskId;
    const bResult = service.listBatches("ep").find(batch=>batch.targets.includes("segment:segment-B"))!.submitted[0].taskId;
    const status = () => service.workflowReadiness("ep","draft").targets.find(t=>t.id==="segment:segment-A")!.status;
    db.applyCanvasProjectOperations("canvas",undefined,[{type:"update_h3_segment",nodeId:a.nodeId!,segmentId:a.segmentId!,patch:{resultStorageKey:`video:${bResult}`}}],{runtimeWrite:true});
    assert.notEqual(status(), "complete", "a different Clip's verified video is not this Clip's result");
    db.applyCanvasProjectOperations("canvas",undefined,[{type:"update_h3_segment",nodeId:a.nodeId!,segmentId:a.segmentId!,patch:{resultStorageKey:`video:${aResult}`}}],{runtimeWrite:true});
    assert.equal(status(),"complete");
    await service.edit("ep",{operationId:"author-edit", ops:[{type:"set_director_clip_prompt",nodeId:a.nodeId!,segmentId:a.segmentId!,prompt:String(bInput.current.prompt),confirmed:true,allowDirectClipEdit:true,reason:"a different first shot has been requested"}]});
    assert.notEqual(status(), "complete", "an author edit invalidates the frozen result");
});

const testClipBody = (text: string) => `subject_definitions:\nA figure.\nsummary:\n${text}.\nretention_analysis:\nN/A\ndetailed_description:\n[Shot 1] ${text}.\noverall_soundscape:\nFootsteps.\nnon_diegetic_music:\nN/A`;

test("legacy compile cursor preserves archive receipts, manual Clip text and an unauthorized media budget", async t => {
    const { service, db } = compilableFixture(t);
    const runner = new EpisodeProductionRunner(service, createStores(db), { start: () => { throw Error("unexpected media"); } } as unknown as CanvasGenerationService);
    const coordinator = new SceneWorkCoordinator(service, runner, "episode", { run: async () => { throw Error("unexpected author"); } });
    const d = service.get("ep").draft.director!, scope = compilationScopeInput(d, { sceneId: "A" });
    await runner.prepareTargets("ep", service.get("ep").revision, ["segment:SEG-A"], "prepare-original", { sceneId: "A", inputHash: scope.inputHash }, { directClipSync: true });
    const [row] = service.canvasEditorialState("ep", ["segment:SEG-A"]), original = testClipBody("The original editor's wording");
    await service.edit("ep", { operationId: "original-text", ops: [{ type: "set_director_clip_prompt", nodeId: row.nodeId!, segmentId: row.segmentId!, prompt: original, confirmed: true }] });
    service.edit("ep", { operationId:"model",ops:[{type:"set_settings",patch:{h3Model:"test-h3", videoAspectRatio:"16:9", videoAspectRatioConfirmed:true}}] });
    const saved = await service.startBatch("ep", { runId:"old-media", idempotencyKey:"old-media", expectedRevision:service.get("ep").revision, version:0, scope:"selected", inputBasis:"canvas", targets:["segment:SEG-A"] });
    const work = directorSceneWorkSchema.parse({ workId: "old-work", sceneId: "A", stage: "compile", status: "pending", compilationId: "archive-compile", artifactIds: ["archive-artifact"], runIds: [saved.runId], inputHash: scope.inputHash, sourceHash: d.sourceHash, inputRevision: 1, generationAuthorized: false, policy:{ mode:"none", shared:"none", scene:"none" }, updatedAt: new Date().toISOString() });
    service.edit("ep", { operationId:"old-cursor", ops:[{ type:"set_director_workflow", patch:{ sceneWorks:{ [work.workId]:work } } }] }, undefined,true);
    coordinator.recover("ep");
    await waitForState(() => coordinator.inspect("ep").works[0], row => row?.status === "awaiting_media", "old media remains in flight");
    assert.equal(service.listBatches("ep").length, 1);
    assert.deepEqual(service.getBatch("ep", "old-media")?.submitted, []);
    service.updateRun({ ...saved, status:"cancelled" });
    coordinator.recover("ep");
    await waitForState(() => coordinator.inspect("ep").works[0], row => row?.status === "succeeded", "legacy cursor finishes source only");
    const final = coordinator.inspect("ep").works[0];
    assert.equal(final.compilationId, "archive-compile"); assert.deepEqual(final.artifactIds, ["archive-artifact"]);
    assert.equal(service.canvasEditorialState("ep", ["segment:SEG-A"])[0].current.prompt, original);
    assert.equal(service.listBatches("ep").length, 1);
    assert.equal(service.get("ep").publishedVersion, 0);
    await service.edit("ep", { operationId:"archive", ops:[{ type:"set_archived", archived:true }] });
    const archivedRevision = service.get("ep").revision;
    coordinator.wake("ep"); coordinator.recover("ep"); await coordinator.advance("ep", work.workId);
    assert.equal(service.get("ep").revision, archivedRevision);
});

async function simulatePropScene(t: test.TestContext, editDuringGeneration = false) {
    const { service, db, root, director } = compilableFixture(t, "Ref2VA"), stores = createStores(db);
    director.engine = resolveAchengEngine();
    const shots = director.source.shots as any[];
    shots[0].subject_usages = [{ subjectId:"LAMP", presentation:"visible", referencePurpose:["prop"], continuityFactIds:[], pictureBindingMode:"default" }];
    director.source.subject_registry = [{ id:"LAMP", kind:"prop", entityRef:{ ownerKind:"episode",ownerId:"ep",kind:"asset",id:"LAMP" }, pictureBindings:[] }];
    director.source.asset_plan = [{ id:"LAMP", asset_id:"LAMP", entity_id:"LAMP", kind:"prop", asset_name:"Lamp", canvas_scope:"episode", shot_ids:["SA"], depends_on:[], version:"v1" }];
    director.source.asset_cards = [{ id:"LAMP", asset_id:"LAMP", asset_kind:"prop", prompt:"A green enamel desk lamp.", references:[] }];
    director.sourceHash = compilationHash(director.source);
    service.edit("ep", { operationId:"reference-fixture", ops:[{ type:"set_director_production", director },{type:"set_settings",patch:{ storyboardImageMode:"skip", imageModel:"test-image", h3Model:"test-h3", videoAspectRatio:"16:9", videoAspectRatioConfirmed:true }}] });
    const commands: string[] = [];
    const generation = { start: async (command: any) => {
        const image = command.mode === "image"; commands.push(command.mode);
        const task = stores.tasks.create(command.idempotencyKey, image ? "canvas-image" : "canvas-h3-run", command, {});
        const media = image ? "green lamp" : "video", storageKey = image ? "lamp.png" : "lamp-video.mp4", filePath = path.join(root, storageKey);
        fs.writeFileSync(filePath, media); db.upsertMediaFile({ storageKey, filePath, mimeType: image ? "image/png" : "video/mp4", bytes: media.length, width: 16, height: 9, durationMs: image ? null : 5000, createdAt: new Date().toISOString() });
        if (image) {
            assert.equal(command.prompt, "A green enamel desk lamp.");
            if (editDuringGeneration) await service.edit("ep", { operationId:"change-shot", ops:[{ type:"patch_director_source", entity:"shot", id:"SA", patch:{visual:"The lamp is now offscreen."} }] });
            db.applyCanvasProjectOperations("canvas",undefined,[{ type:"update_node",id:command.nodeId,metadata:{ storageKey, propImage:{ storageKey,url:"/media/lamp.png",sha256:promptHash(media),name:"Lamp",mimeType:"image/png" } }}],{runtimeWrite:true});
        } else {
            db.applyCanvasProjectOperations("canvas",undefined,[{type:"update_h3_segment",nodeId:command.nodeId,segmentId:command.segmentId,patch:{resultStorageKey:storageKey}}],{runtimeWrite:true});
        }
        stores.tasks.update(task.id,{status:"succeeded",result:{ media:[{storageKey}] }}); return { taskId:task.id };
    }} as unknown as CanvasGenerationService;
    const runner = new EpisodeProductionRunner(service, stores, generation);
    const coordinator = new SceneWorkCoordinator(service, runner, "episode", { run:async request => {
        const source = JSON.parse(request.prompt.slice(request.prompt.lastIndexOf("\n")+1)).source;
        return { threadId:"lamp-author",output:{ status:"complete",sourceJson:JSON.stringify(source),shotInputsJson:JSON.stringify({ SA:{ assetIds:["LAMP"], keyframePolicy:"none" } }),boundariesJson:"[]",clipPrompts:[{ segmentId:"SEG-A",prompt:testClipBody("The lamp flickers") }],evidence:["lamp"],unresolved:[],cursor:"" }};
    } });
    coordinator.start("ep",{operationId:"lamp-scene",expectedRevision:service.get("ep").revision,sceneIds:["A"],generateMedia:true});
    await waitForState(() => { coordinator.wake("ep"); const w=coordinator.inspect("ep").works[0]; return {s:w?.status,e:w?.error,stage:w?.stage,commands}; }, a=>a.s===(editDuringGeneration ? "blocked" : "succeeded"),"scene-owned image and H3",5000);
    if (editDuringGeneration) {
        assert.match(coordinator.inspect("ep").works[0].error || "", /SCENE_INPUT_CHANGED/);
        assert.deepEqual(commands, ["image"]);
        assert.equal(service.canvasEditorialState("ep",["segment:SEG-A"])[0].current.prompt, "");
        return;
    }
    assert.deepEqual(commands, ["image","video"]);
    assert.deepEqual(service.get("ep").draft.director!.shotInputs.SA.assetIds,["LAMP"]);
    const [row] = service.canvasEditorialState("ep",["segment:SEG-A"]);
    assert.match(String(row.current.prompt), /The lamp flickers/);
    assert.doesNotMatch(String(row.current.prompt), /<Picture 1>/, "display-only Picture numbering is not inserted into authored prose");
    assert.deepEqual((row.current.referenceBindings as any[]).filter(r=>r.enabled!==false).map(r=>r.storageKey),["lamp.png"]);
    const projectedCanvas = db.getCanvasProject("canvas")!;
    const submittedRefs = compileH3Submission(projectedCanvas, row.current as H3Segment, "ref2va").compilation.references;
    assert.deepEqual(submittedRefs.map(ref => [ref.token, ref.storageKey]), [["<Picture 1>", "lamp.png"]]);
    const video = service.listBatches("ep").find(batch=>batch.targets.includes("segment:SEG-A"))!;
    assert.equal((video.executionSnapshot?.project.canvasReferenceDigests as any)["lamp.png"],promptHash("green lamp"));
    assert.equal(service.get("ep").publishedVersion,0);
    const media = db.getMediaFile("lamp.png")!;
    fs.writeFileSync(media.filePath, "replacement lamp");
    db.upsertMediaFile({ ...media, sha256:promptHash("replacement lamp"), bytes:16 });
    assert.notEqual(service.workflowReadiness("ep","draft").targets.find(t=>t.id==="segment:SEG-A")?.status,"complete", "a changed reference digest invalidates an old result");
}
test("direct SceneWork archives a scene-owned prop and uses its saved Picture binding in the H3 snapshot", t => simulatePropScene(t));
test("an author changing the scene during image generation keeps the proposed H3 text out of the current Clip", t => simulatePropScene(t, true));

test("scene start failures name the setting and the usable scene directory", t => {
    const { service, coordinator } = fixture(t);
    service.edit("ep", { operationId: "disable-parallel", expectedRevision: service.get("ep").revision, ops: [{ type: "set_settings", patch: { parallelScenes: false } }] });
    assert.throws(() => coordinator.start("ep", { operationId: "start-disabled", expectedRevision: service.get("ep").revision, sceneIds: ["A"], generateMedia: false }), (error: any) => {
        assert.equal(error.code, "SCENE_SETTINGS_REQUIRED");
        assert.equal(error.details.setting, "parallelScenes");
        assert.equal(error.details.current, false);
        assert.equal(error.nextActions[0].tool, "production_edit");
        assert.deepEqual(error.nextActions[0].input.ops, [{ type: "set_settings", patch: { parallelScenes: true } }]);
        assert.equal(error.nextActions[0].input.expectedRevision, service.get("ep").revision);
        return true;
    });
    service.edit("ep", { operationId: "enable-parallel", expectedRevision: service.get("ep").revision, ops: [{ type: "set_settings", patch: { parallelScenes: true } }] });
    assert.throws(() => coordinator.start("ep", { operationId: "start-segment-id", expectedRevision: service.get("ep").revision, sceneIds: ["SEG-A"], generateMedia: false }), (error: any) => {
        assert.equal(error.code, "SCENE_NOT_FOUND");
        assert.equal(error.details.detectedKind, "segment");
        assert.deepEqual(error.details.availableScenes.map((item: any) => item.sceneId), ["A", "B"]);
        assert.equal(error.details.availableSceneCount, 2);
        assert.match(error.message, /SEG-A/);
        return true;
    });
    assert.throws(() => coordinator.start("ep", { operationId: "start-env-id", expectedRevision: service.get("ep").revision, sceneIds: ["ENV-ROOM"], generateMedia: false }), (error: any) => {
        assert.equal(error.details.detectedKind, "environment");
        assert.deepEqual(error.nextActions, [{ action: "correct_source", message: "改用 details.availableScenes 中的场次实例 id（如 A）重提；不要重读整份源稿。" }]);
        return true;
    });
});
