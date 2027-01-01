import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { CanvasH3Runner } from "../canvas/h3-runner.js";
import { BackendEventBus } from "../events.js";
import type { CanvasVideoGenerationInput } from "../canvas/video-dispatcher.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import express from "express";
import { createLogger } from "../logger.js";
import { registerCanvasProjectHttpRoutes } from "./canvas-project-http-routes.js";
import { H3_WORKFLOW_RESOLUTION_TIER } from "@basketikun/canvas-agent/drama/video-resolution";
import { collectVideoPrerunReport } from "./drama-prerun-routes.js";
import { emptyEpisodeProduction } from "@basketikun/canvas-agent/drama/production-contract";
import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { EpisodeProductionService } from "../drama/production.js";
import { EpisodeProductionRunner } from "../drama/production-runner.js";
import type { CanvasGenerationService } from "../canvas/generation-service.js";
import { directorHash, withoutDirectorProjection } from "../drama/director.js";
import { registerDramaProductionRoutes } from "./drama-production-routes.js";

async function fixture(t: TestContext, withCanvas = true, clipFields: Record<string, unknown> = {}, preceding: Record<string, unknown>[] = [], twoShotBound = false, additionalBoundTargets: string[] = []) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-clip-model-"));
    const db = new BackendDatabase(path.join(dir, "db.sqlite"));
    const now = new Date().toISOString();
    db.upsertCanvasFolder({ id: "drama", name: "Drama", isDrama: true, createdAt: now });
    if (withCanvas) db.createCanvasProject({ id: "canvas", nodes: [
        { id: "h3", type: "minimax-h3:video", metadata: { productionOwnerKind: "episode", productionOwnerId: "ep", productionSceneId: "scene",
            segments: [...preceding, { id: "physical-bound", taskMode: "t2v", prompt: "Keep this prompt.", duration: 5,
                h3ParameterPolicy: "defaults", h3ParameterOverrides: ["aspectRatio"], aspectRatio: "9:16",
                productionClipProjection: { targetId: "bound" }, ...clipFields },
                ...additionalBoundTargets.map(targetId => ({ id: `physical-${targetId}`, taskMode: "t2v", prompt: "Keep this prompt.", duration: 5,
                    h3ParameterPolicy: "defaults", h3ParameterOverrides: ["aspectRatio"], aspectRatio: "16:9",
                    productionClipProjection: { targetId } }))] } },
        { id: "foreign", type: "minimax-h3:video", metadata: { productionOwnerKind: "episode", productionOwnerId: "other",
            segments: [{ id: "physical-foreign", productionClipProjection: { targetId: "foreign" } }] } },
    ], connections: [] });
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "Episode", synopsis: "", canvasId: withCanvas ? "canvas" : undefined });
    const draft = emptyEpisodeProduction();
    const source = {
        version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1, background_music_enabled: false,
        ledger: { contract_version: 2, facts: [], timelines: [{ id: "main", start_frame: 0 }], initial: [], events: [], requirements: [], coverage: [] },
        script_scenes: [{ id: "scene", scene_id: "room", scene_name: "Room", text: "A scene", beat_ids: ["beat"] }],
        asset_plan: [], character_registry: [], subject_registry: [], scene_registry: [{ id: "room", name: "Room" }],
        shots: ["bound", ...additionalBoundTargets, "draft", "foreign"].map((id, index) => ({ id: `shot-${id}`, source_scene_id: "scene", scene_id: "room",
            story_beat_ids: ["beat"], timeline_id: "main", story_order: index, duration_frames: 120, visual: "A person in a room",
            camera: { framing: "MS", editorial_reason: "Hold the reaction", attention_subject_ids: [] }, subject_usages: [], keyframes: [], utterance_refs: [] })),
        segments: ["bound", ...additionalBoundTargets, "draft", "foreign"].map(id => ({ id, timeline_id: "main", shot_ids: [`shot-${id}`], mode: "T2VA" })),
    };
    if (twoShotBound) {
        source.shots[0].duration_frames = 60;
        source.shots.splice(1, 0, { ...source.shots[0], id: "shot-bound-next" });
        source.shots.forEach((shot, order) => { shot.story_order = order; });
        source.segments[0].shot_ids.push("shot-bound-next");
    }
    draft.director = { schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "test", runtimeId: "test", version: "test" },
        source, executionAuthorized: false, sourceHash: directorHash(source), artifacts: [], modules: {}, unresolved: [], workflow: {}, boundaries: [], assets: {}, shotInputs: {} };
    db.db.prepare("INSERT INTO episode_productions (episode_id,revision,draft_json,published_json,published_version,updated_at) VALUES ('ep',1,?,NULL,0,?)")
        .run(JSON.stringify(withoutDirectorProjection(draft)), now);
    const service = new EpisodeProductionService(db, undefined, dir);
    const stores = createStores(db);
    const runner = new EpisodeProductionRunner(service, stores, {} as CanvasGenerationService);
    const app = express();
    app.use(express.json());
    registerDramaProductionRoutes(app, service, runner);
    registerCanvasProjectHttpRoutes(app, { db, stores, events: new BackendEventBus(), getSelectionRealtime: () => undefined, logger: createLogger("studio-clip-test") });
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const production = `http://127.0.0.1:${(server.address() as { port: number }).port}/drama/episodes/ep/production`;
    const endpoint = `${production}/segment-video-models`;
    const post = (operationId: string, segmentIds: string[], model: string | null) => fetch(endpoint, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ operationId, segmentIds, model }),
    });
    const models = async () => (await (await fetch(endpoint)).json() as any).models;
    const clip = (targetId: string) => (db.getCanvasProject(db.getDramaEpisode("ep")?.canvasId || "")?.nodes as Array<Record<string, any>> || [])
        .flatMap(node => node.metadata?.segments || []).find(segment => segment.productionClipProjection?.targetId === targetId);
    return { db, post, models, clip, endpoint, service, runner, stores, production, dir };
}

test("a formal segment without a canvas can save and clear its next video model", async t => {
    const { db, post, models, runner, service, clip } = await fixture(t, false);
    const saved = await post("set", ["draft"], "fixture::selected");
    assert.equal(saved.status, 200, "saving a model must not require opening or compiling the canvas");
    assert.deepEqual(await models(), { draft: "fixture::selected" });
    assert.equal(db.getDramaEpisode("ep")?.canvasId, null);
    assert.equal((await post("clear", ["draft"], null)).status, 200);
    assert.deepEqual(await models(), {});
    assert.equal((await post("set-again", ["draft"], "fixture::new")).status, 200);
    await runner.prepareTargets("ep", service.get("ep").revision, ["segment:draft"], "first-canvas");
    assert.equal(clip("draft")?.selectedVideoModel, "fixture::new");
    assert.equal(db.getSetting("production:episode:ep:unbound-clip-video-models"), undefined);
});

test("one model action separates bound, draft and rejected targets; first real preparation transfers once", async t => {
    const { db, post, models, clip, service, runner, stores } = await fixture(t);
    const projectBefore = db.getCanvasProject("canvas")!;
    const sourceBefore = service.getForRead("ep");
    const response = await post("mixed", ["bound", "draft", "foreign", "foreign-segment", "draft"], "fixture::selected");
    assert.equal(response.status, 200);
    const receipt = await response.json() as any;
    assert.deepEqual(receipt.applied, [{ segmentId: "bound", binding: "canvas" }, { segmentId: "draft", binding: "draft" }]);
    assert.deepEqual(receipt.failures.map((failure: any) => failure.segmentId), ["foreign", "foreign-segment"]);
    assert.equal(receipt.mediaSubmitted, false);
    assert.equal(clip("foreign").selectedVideoModel, undefined);
    assert.equal(clip("draft"), undefined, "model-only save must not materialize a H3 Clip");
    assert.equal(db.getCanvasProject("canvas")?.revision, Number(projectBefore.revision) + 1, "one small batch for all bound writes");
    assert.equal(clip("bound").selectedVideoModel, "fixture::selected");
    assert.deepEqual(clip("bound").h3ParameterOverrides, ["aspectRatio", "selectedVideoModel", "selectedVideoModelEnabled"]);
    assert.equal(clip("bound").prompt, "Keep this prompt.");
    assert.equal(service.getForRead("ep").revision, sourceBefore.revision, "model save does not change the authored source or its revision");
    assert.deepEqual(service.getForRead("ep").published, sourceBefore.published);
    assert.equal(stores.tasks.list().length, 0);
    assert.deepEqual(await models(), { bound: "fixture::selected", draft: "fixture::selected" });

    const prepareRevision = service.get("ep").revision;
    await runner.prepareTargets("ep", prepareRevision, ["segment:draft"], "prepare-draft");
    assert.equal(clip("draft")?.selectedVideoModel, "fixture::selected", "first materialization must transfer the stored choice");
    assert.equal(clip("draft")?.selectedVideoModelEnabled, true);
    assert.equal(db.getSetting("production:episode:ep:unbound-clip-video-models"), undefined, "only the real H3 Clip now owns the value");
    assert.equal(stores.tasks.list().length, 0);

    const cleared = await post("clear", ["bound", "draft"], null);
    assert.equal(cleared.status, 200);
    for (const target of ["bound", "draft"]) {
        assert.equal(clip(target).selectedVideoModel, undefined);
        assert.equal(clip(target).selectedVideoModelEnabled, undefined);
    }
    assert.deepEqual(clip("bound").h3ParameterOverrides, ["aspectRatio"]);
    assert.deepEqual((await (await post("mixed", ["bound", "draft", "foreign", "foreign-segment", "draft"], "fixture::selected")).json()), receipt);
    assert.equal((await post("mixed", ["bound"], "fixture::different")).status, 400, "operation IDs are not reusable with another payload");
    assert.equal((await runner.prepareTargets("ep", prepareRevision, ["segment:draft"], "prepare-draft")).replayed, true);
    assert.equal(clip("draft").selectedVideoModel, undefined, "replaying first preparation must not restore a superseded model");
});

test("editing an already queued segment never replaces the frozen execution model or prior output", async t => {
    const { post, clip, service, db } = await fixture(t);
    db.applyCanvasProjectOperations("canvas", undefined, [{ type: "update_h3_segment", nodeId: "h3", segmentId: "physical-bound",
        patch: { resultStorageKey: "previous", results: [{ storageKey: "previous" }] } }], { runtimeWrite: true });
    assert.equal((await post("first", ["bound"], "fixture::first")).status, 200);
    const batch = await service.startBatch("ep", { runId: "queued", idempotencyKey: "queued", expectedRevision: 1, targets: ["segment:bound"] });
    assert.equal(batch.executionSnapshot?.targets[0].command.params?.selectedVideoModel, "fixture::first");
    assert.equal((await post("change", ["bound"], "fixture::next")).status, 200);
    assert.deepEqual(service.getBatch("ep", "queued")!.executionSnapshot, batch.executionSnapshot);
    assert.equal(clip("bound").selectedVideoModel, "fixture::next");
    assert.equal(clip("bound").resultStorageKey, "previous");
    assert.equal(clip("bound").inputOutdated, true);
});

test("archive and missing owner are refused without touching any model", async t => {
    const { db, post, endpoint, clip } = await fixture(t);
    db.db.prepare("UPDATE episode_productions SET archived_at=? WHERE episode_id='ep'").run(new Date().toISOString());
    const archived = await post("archived", ["bound", "draft"], "fixture::selected");
    assert.equal(archived.status, 400);
    assert.match((await archived.json() as any).error, /归档/);
    assert.equal(clip("bound").selectedVideoModel, undefined);
    const foreign = await fetch(endpoint.replace("/episodes/ep/", "/episodes/not-an-owner/"), { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ operationId: "invalid", segmentIds: ["bound"], model: "fixture::selected" }) });
    assert.equal(foreign.status, 404);
});

test("failed first-sync commit leaves the saved model pending for retry", async t => {
    const { db, post, clip, runner, service } = await fixture(t);
    const revision = service.get("ep").revision;
    assert.equal((await post("save-before-sync", ["draft"], "fixture::selected")).status, 200);
    db.db.exec(`CREATE TRIGGER fixture_reject_prepare
        BEFORE INSERT ON episode_production_operations WHEN NEW.operation_id = 'retry-sync'
        BEGIN SELECT RAISE(ABORT, 'fixture: prepare receipt rejected'); END`);
    await assert.rejects(() => runner.prepareTargets("ep", revision, ["segment:draft"], "retry-sync"), /fixture: prepare receipt rejected/);
    assert.equal(clip("draft"), undefined);
    assert.deepEqual(db.getSetting("production:episode:ep:unbound-clip-video-models"), { draft: "fixture::selected" });
    db.db.exec("DROP TRIGGER fixture_reject_prepare");
    await runner.prepareTargets("ep", revision, ["segment:draft"], "retry-sync");
    assert.equal(clip("draft")?.selectedVideoModel, "fixture::selected");
    assert.equal(db.getSetting("production:episode:ep:unbound-clip-video-models"), undefined);
});

test("deleting the formal draft segment drops only that segment’s unsynced choice", async t => {
    const { db, post, models, service } = await fixture(t, false);
    assert.equal((await post("models-before-delete", ["draft", "bound"], "fixture::selected")).status, 200);
    await service.edit("ep", { operationId: "delete-draft", expectedRevision: 1, ops: [
        { type: "delete_director_clip", segmentId: "draft", expectedCanvasRevision: 0, confirmed: true },
    ] });
    assert.deepEqual(await models(), { bound: "fixture::selected" });
    assert.deepEqual(db.getSetting("production:episode:ep:unbound-clip-video-models"), { bound: "fixture::selected" });
    const removed = await (await post("deleted", ["draft"], "fixture::obsolete")).json() as any;
    assert.deepEqual(removed.applied, []);
});

test("read-only Studio copy uses the H3 dispatcher's prompt and image order, including archived scene aliases", t => checkSubmission(t, false));
test("Studio copy places the previous Clip's current tail after the deduplicated images", t => checkSubmission(t, true));

async function checkSubmission(t: TestContext, withTail: boolean) {
    const prompt = "River <Picture 1> <Picture 2>, bell <Picture 3>.";
    const referenceBindings = ["river", "same", "bell"].map(id => ({
        id, assetId: id, storageKey: "image:" + id, label: id, mediaType: "image", role: id === "bell" ? "prop" : "scene",
        enabled: true, usage: "reference", tags: [], url: "https://invalid.example/private",
    }));
    const preceding = withTail ? [{ id: "previous", prompt: "Opening", tailFrameContinuation: true, result: "/media/video%3Aprevious",
        resultStorageKey: "video:previous", tailFrameAnchor: { captureMethod: "last-decoded-v1", sourceStorageKey: "video:previous", storageKey: "image:tail" } }] : [];
    const { db, stores, production, dir } = await fixture(t, true, {
        prompt, referenceBindings, taskMode: "ref2va", styleTemplateId: "soft-light", h3ParameterOverrides: ["styleTemplateId"],
    }, preceding);
    function archive(storageKey: string, bytes: string | Buffer, mimeType = "image/png") {
        const filePath = path.join(dir, storageKey.split(":")[1]);
        fs.writeFileSync(filePath, bytes);
        db.upsertMediaFile({ filePath, storageKey, sha256: createHash("sha256").update(bytes).digest("hex"), mimeType,
            bytes: bytes.length, width: null, height: null, durationMs: null, createdAt: new Date().toISOString() });
    }
    for (const { id, storageKey } of referenceBindings) archive(storageKey, id === "bell" ? "bell" : "river");
    if (withTail) {
        archive("video:previous", "previous", "video/mp4");
        archive("image:tail", await (await import("sharp")).default({ create: { width: 2, height: 2, channels: 3, background: "#345678" } }).png().toBuffer());
    }
    const before = stores.projects.get("canvas")!;
    const input = { targetId: "bound", canvasId: "canvas", nodeId: "h3", segmentId: "physical-bound", expectedCanvasRevision: before.revision, prompt };
    const post = (patch = {}) => fetch(production + "/segment-submission-preview", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...input, ...patch }),
    });
    const extra = await post({ prompt: "[Shot 1] Enter.\n[Shot 2] Turn." });
    assert.equal(extra.status, 400);
    assert.equal((await extra.json() as any).code, "CLIP_SHOT_SCHEDULE_MISMATCH");
    const response = await post();
    const preview = await response.json() as { compiledPrompt: string; images: Array<{ ordinal: number; label: string; storageKey: string }> };
    assert.equal(response.status, 200, JSON.stringify(preview));
    assert.deepEqual(preview.images, [
        { ordinal: 1, label: "river", storageKey: "image:river" }, { ordinal: 2, label: "bell", storageKey: "image:bell" },
        ...(withTail ? [{ ordinal: 3, label: "开场站位姿势参考（上一段尾帧）", storageKey: "image:tail" }] : []),
    ]);
    if (withTail) {
        assert.match(preview.compiledPrompt, /^River <Picture 1> <Picture 1>, bell <Picture 2>\./);
        assert.match(preview.compiledPrompt, /<Picture 3> is the opening pose and blocking reference for this video/);
        assert.match(preview.compiledPrompt, /<Picture 3>: partially_preserved - the first frame keeps the characters' positions, poses, facing and movement direction, scene layout, lighting and ongoing action state/);
        assert.match(preview.compiledPrompt, /Begin on the exact positions and poses shown in <Picture 3>/);
        assert.doesNotMatch(preview.compiledPrompt, /Clip \d/, "尾帧说明不得引用模型无法对应的内部 Clip 编号");
    } else {
        assert.equal(preview.compiledPrompt, "River <Picture 1> <Picture 1>, bell <Picture 2>.",
            "保存正文除必要 Picture 编号映射外直传；尾帧未开启时不注入任何文字");
    }
    assert.doesNotMatch(JSON.stringify(preview), /invalid\.example|image:same|video:previous/);
    assert.doesNotMatch(preview.compiledPrompt, /Visual style:/);
    const draft = await (await post({ prompt: "Draft <Picture 3>" })).json() as { compiledPrompt: string };
    assert.ok(draft.compiledPrompt.includes("Draft <Picture 2>"));
    for (const patch of [{ targetId: "foreign", nodeId: "foreign", segmentId: "physical-foreign" }, { segmentId: "other" },
        { canvasId: "other" }, { expectedCanvasRevision: Number(before.revision) + 1 }, { prompt: "<Picture 42>" },
        { prompt: "x".repeat(100_001) }, { targetId: "x".repeat(257) }, { referenceBindings: [] }]) {
        assert.ok(!(await post(patch)).ok, JSON.stringify(patch));
    }
    assert.deepEqual(stores.projects.get("canvas"), before);
    assert.equal(stores.tasks.list().length, 0);
    assert.equal(stores.logs.list().length, 0);

    const sent: CanvasVideoGenerationInput[] = [];
    const runner = new CanvasH3Runner(stores, new BackendEventBus(), {
        generationSettings: () => ({}),
        start(request: CanvasVideoGenerationInput) {
            sent.push(request);
            throw new Error("stop at the simulated provider");
        },
    } as never);
    const parent = runner.start({ projectId: input.canvasId, nodeId: input.nodeId, segmentId: input.segmentId });
    for (let i = 0; i < 200 && stores.tasks.get(parent.id)?.status !== "failed"; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(sent.length, 1, stores.tasks.get(parent.id)?.error || "");
    const planned=(preview as any).submissionPreview;
    assert.equal(planned.basis,"planned");assert.equal(planned.workflow,null);assert.equal(planned.model,sent[0].model);assert.equal(planned.duration,Number(sent[0].seconds));
    assert.deepEqual(planned.referenceInputs.filter((ref:any)=>ref.mediaType==="image").map((ref:any)=>ref.storageKey),sent[0].references?.map(ref=>ref.storageKey));
    assert.equal(preview.compiledPrompt, sent[0].prompt);
    assert.deepEqual(preview.images.map(image => image.storageKey), sent[0].references?.map(ref => ref.storageKey));
}

for (const flag of ["tailFrameContinuation", "videoContinuation"]) {
    test(`Studio refuses to copy ${flag} without a previous video`, async t => {
        const { stores, production } = await fixture(t, true, {}, [{ id: "previous", [flag]: true }]);
        const before = stores.projects.get("canvas")!;
        const response = await fetch(production + "/segment-submission-preview", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ targetId: "bound", canvasId: "canvas", nodeId: "h3", segmentId: "physical-bound",
                expectedCanvasRevision: before.revision, prompt: "Next shot." }),
        });
        assert.equal(response.status, 400);
        assert.match(await response.text(), /上一段没有可用成品视频/);
        assert.deepEqual(stores.projects.get("canvas"), before);
        assert.equal(stores.tasks.list().length, 0);
    });
}

test("missing sheet panel rejects full submission preview without inventing a sheet or sending a job", async t => {
    const prompt = "[Shot 1] <Picture 1>\n[Shot 2] <Picture 2>";
    const referenceBindings = ["a", "b"].map(id => ({
        id, assetId: id, storageKey: "image:" + id, label: id, mediaType: "image", role: "storyboard",
        enabled: true, usage: "reference", tags: [],
    }));
    const { stores, production } = await fixture(t, true, {
        prompt, referenceBindings, taskMode: "ref2va", storyboardCompositeEnabled: true,
    }, [], true);
    const before = stores.projects.get("canvas")!;
    const input = { canvasId: "canvas", nodeId: "h3", segmentId: "physical-bound" };
    const response = await fetch(production + "/segment-submission-preview", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...input, targetId: "bound", expectedCanvasRevision: before.revision, prompt }),
    });
    assert.equal(response.ok, false);
    const body = await response.json() as Record<string, unknown>;
    assert.match(String(body.error), /分镜图第 1 格/);
    assert.equal(body.images, undefined);
    const runner = new CanvasH3Runner(stores, new BackendEventBus());
    const preview = runner.preview({ ...input, projectId: "canvas" });
    assert.equal(preview.ready, false);
    assert.ok(preview.diagnostics.some(d => d.message.includes("分镜图第 1 格")));
    assert.deepEqual(stores.projects.get("canvas"), before);
    assert.equal(stores.tasks.list().length, 0);
});

const canvasModeOp = (taskMode: string) => ({ type: "update_h3_segment", nodeId: "h3", segmentId: "physical-bound", patch: { taskMode } });
const postCanvas = (production: string, operationId: string, expectedRevision: number, operations: unknown[]) =>
    fetch(new URL("/canvas/projects/canvas/ops?response=delta", production), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ operationId, expectedRevision, source: { kind: "browser", clientId: "mode-editor" }, operations }),
    });

for (const mixed of [false, true]) test(`H3 mode edit reaches the Studio draft exactly once; with reorder=${mixed}`, async t => {
    const { db, service, clip, production, stores } = await fixture(t, true,
        { resultStorageKey: "video:history", results: [{ storageKey: "video:history" }] },
        [{ id: "physical-draft", taskMode: "t2v", productionClipProjection: { targetId: "draft" } }]);
    if (mixed) db.applyCanvasProjectOperations("canvas", undefined,
        [{ type: "move_h3_segment", nodeId: "h3", segmentId: "physical-bound", beforeSegmentId: "physical-draft" }],
        { operationId: "align", runtimeWrite: true });
    const notices: unknown[] = [];
    db.onCanvasCommit(commit => notices.push(...commit.productionUpdates || []));
    const get = async () => (await (await fetch(production)).json() as any).production;
    const initial = await get();
    if (mixed) assert.deepEqual((db.getCanvasProject("canvas")!.nodes as any[])[0].metadata.segments.map((s: any) => s.id), ["physical-bound", "physical-draft"]);
    const revision = db.getCanvasProjectRevision("canvas")!;
    const operations = [
        canvasModeOp("i2v"),
        ...(mixed ? [{ type: "move_h3_segment", nodeId: "h3", segmentId: "physical-draft", beforeSegmentId: "physical-bound" }] : []),
    ];
    const send = () => postCanvas(production, "edit-mode", revision, operations);
    const response = await send();
    assert.equal(response.status, 200, await response.text());
    assert.equal(clip("bound").taskMode, "i2v");
    if (mixed) assert.deepEqual((db.getCanvasProject("canvas")!.nodes as any[])[0].metadata.segments.map((s: any) => s.id), ["physical-draft", "physical-bound"]);
    const saved = await get();
    const source = saved.draft.director.source;
    assert.deepEqual(source.segments.map((s: any) => s.id), mixed ? ["draft", "bound", "foreign"] : ["bound", "draft", "foreign"]);
    const segment = source.segments.find((s: any) => s.id === "bound");
    assert.equal(segment.mode, "I2VA", "the canvas and Studio must agree immediately, without a subsequent source edit");
    assert.equal(segment.mode_lock, "I2VA");
    assert.equal(source.segments.find((s: any) => s.id === "draft").mode, "T2VA");
    assert.equal(saved.revision, initial.revision + 1);
    assert.equal(saved.draft.director.sourceHash, directorHash(service.getForRead("ep").draft.director!.source));
    assert.notEqual(saved.draft.director.sourceHash, initial.draft.director.sourceHash);
    assert.equal(db.getCanvasProjectRevision("canvas"), revision + 1);
    assert.deepEqual(clip("bound").results, [{ storageKey: "video:history" }]);
    assert.equal(clip("bound").resultStorageKey, "video:history");
    assert.equal((await (await send()).json() as any).duplicated, true);
    assert.equal((await postCanvas(production, "same-mode", revision + 1, [canvasModeOp("i2v")])).status, 200);
    assert.equal((await get()).revision, saved.revision);
    assert.deepEqual(notices, [{ entityId: "ep", revision: saved.revision }]);
    assert.equal(stores.tasks.list().length, 0);
});

test("ambiguous formal H3 mode edits roll back without selecting a Clip by order", async t => {
    const { db, service, production } = await fixture(t, true, {}, [
        { id: "duplicate", taskMode: "fl2v", productionClipProjection: { targetId: "bound" } },
    ]);
    const before = db.getCanvasProject("canvas")!;
    const saved = service.getForRead("ep");
    const response = await postCanvas(production, "ambiguous-mode", Number(before.revision), [canvasModeOp("i2v")]);
    assert.equal(response.status, 400);
    assert.match(await response.text(), /绑定不唯一/);
    assert.deepEqual(db.getCanvasProject("canvas"), before);
    assert.deepEqual(service.getForRead("ep"), saved);
    const other = await postCanvas(production, "not-a-mode", Number(before.revision), [
        { type: "update_h3_segment", nodeId: "h3", segmentId: "physical-bound", patch: { aspectRatio: "16:9" } },
    ]);
    assert.equal(other.status, 200);
    assert.deepEqual(service.getForRead("ep"), saved);
});
test("Studio resolution writes only the owned H3 workflow's agreed width/height, rejects unsupported tiers, and restores inheritance", async t => {
    const { db, production, clip, stores, service } = await fixture(t, true, {
        resultStorageKey: "previous",
        selectedVideoModelFieldValues: { "fixture::video::video": { saved_seed: 123, w: 480, h: 864 } },
        h3ParameterOverrides: ["aspectRatio", "selectedVideoModelFieldValues"],
    });
    const provider = express();
    let submissions = 0;
    provider.get("/v1/models/video", (_, res) => res.json({
        id: "video",
        fields: [{ id: "w", type: "number", min: 0, max: 2048, step: 32, default: 480 },
            { id: "h", type: "number", min: 0, max: 2048, step: 32, default: 864 }],
        standard_params: { roles: [{ role: "width", field: "w", bound: true }, { role: "height", field: "h", bound: true }] },
    }));
    provider.post("/v1/videos", (_, res) => { submissions++; res.status(500).end(); });
    const server = provider.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
    db.setSetting("ai.config", { videoModel: "fixture::video", channels: [{
        id: "fixture", kind: "openai", baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        models: [{ name: "video", capability: "video", videoResolutions: ["480p", "900p", "1080p"] }],
    }] });
    const endpoint = `${production}/segment-video-resolution`;
    const get = async (targetId = "bound") => (await (await fetch(`${endpoint}?targetId=${targetId}`)).json()) as Record<string, any>;
    const post = (expectedCanvasRevision: number, tier: string | null, targetId = "bound") => fetch(endpoint, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
            targetId, model: "fixture::video", expectedCanvasRevision, tier, operationId: `size:${tier}`,
        }),
    });
    const before = await get(), productionRevision = service.getForRead("ep").revision;
    assert.deepEqual(before.effective, { width: 480, height: 864 });
    assert.equal(before.explicit, false);
    assert.deepEqual(before.options.map((item: { tier: string }) => item.tier), ["480p", "900p", "1080p"]);
    assert.equal((await post(before.revision, "720p")).status, 400);
    assert.match((await get("foreign")).reason, /唯一/);
    assert.equal((await post(before.revision, "1080p", "foreign")).ok, false);
    assert.equal(clip("foreign").selectedVideoModelFieldValues, undefined);
    const set = await post(before.revision, "1080p");
    assert.equal(set.status, 200);
    assert.deepEqual(await set.json(), { ok: true, mediaSubmitted: false });
    const saved = await get();
    assert.deepEqual(saved.effective, { width: 1088, height: 1920 });
    assert.equal(saved.explicit, true);
    assert.equal(saved.tier, "1080p");
    assert.equal(clip("bound").resultStorageKey, "previous");
    assert.equal(clip("bound").inputOutdated, true);
    assert.equal(clip("bound").selectedVideoModelFieldValues["fixture::video::video"].saved_seed, 123);
    assert.equal(clip("bound").selectedVideoModelFieldValues["fixture::video"][H3_WORKFLOW_RESOLUTION_TIER], "1080p");
    assert.equal((await post(before.revision, "900p")).status, 409);
    assert.equal((await post(saved.revision, null)).status, 200);
    const cleared = await get();
    assert.equal(cleared.explicit, false);
    assert.deepEqual(cleared.effective, { width: 480, height: 864 });
    assert.deepEqual(clip("bound").selectedVideoModelFieldValues["fixture::video::video"], { saved_seed: 123 });
    assert.equal(service.getForRead("ep").revision, productionRevision);
    assert.equal(submissions, 0);
    assert.equal(stores.tasks.list().length, 0);
});

test("批量提交的分辨率一次写入所有所选 Clip 的 H3 持久参数", async t => {
    const { db, production, clip, stores } = await fixture(t, true, {
        selectedVideoModel: "fixture::video", selectedVideoModelEnabled: true,
        selectedVideoModelFieldValues: { "fixture::video::video": { saved_seed: 321 } },
        h3ParameterOverrides: ["aspectRatio", "selectedVideoModel", "selectedVideoModelEnabled", "selectedVideoModelFieldValues"],
    }, [], false, ["second"]);
    const provider = express();
    provider.get("/v1/models/video", (_, res) => res.json({
        id: "video", fields: [
            { id: "w", type: "number", min: 0, max: 2048, step: 32, default: 480 },
            { id: "h", type: "number", min: 0, max: 2048, step: 32, default: 480 },
        ], standard_params: { roles: [{ role: "width", field: "w", bound: true }, { role: "height", field: "h", bound: true }] },
    }));
    const server = provider.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
    db.setSetting("ai.config", { videoModel: "fixture::video", channels: [{
        id: "fixture", kind: "openai", baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        models: [{ name: "video", capability: "video", videoResolutions: ["480p", "720p"] }],
    }] });
    const before = db.getCanvasProject("canvas")!;
    const endpoint = `${production}/segment-video-resolution`;
    const saved = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        targetIds: ["bound", "second"], expectedCanvasRevision: Number(before.revision), tier: "480p", operationId: "bulk-480p",
    }) });
    assert.equal(saved.status, 200);
    const receipt = await saved.json() as any;
    assert.deepEqual(receipt, { ok: true, mediaSubmitted: false, applied: ["bound", "second"], fallback: [] });
    assert.equal(db.getCanvasProject("canvas")?.revision, Number(before.revision) + 1);
    assert.deepEqual(clip("bound").selectedVideoModelFieldValues["fixture::video::video"],
        { saved_seed: 321, w: 480, h: 864, __canvasH3ExplicitSize: true });
    assert.deepEqual(clip("second").selectedVideoModelFieldValues["fixture::video::video"],
        { w: 864, h: 480, __canvasH3ExplicitSize: true });
    assert.equal(stores.tasks.list().length, 0);
});

test("批量含未绑定唯一 Clip 的段时报该段原因，不误报画布不一致", async t => {
    const { db, production } = await fixture(t, true, {
        selectedVideoModel: "fixture::video", selectedVideoModelEnabled: true,
        h3ParameterOverrides: ["selectedVideoModel", "selectedVideoModelEnabled", "selectedVideoModelFieldValues"],
    }, [], false, ["second"]);
    const provider = express();
    provider.get("/v1/models/video", (_, res) => res.json({
        id: "video", fields: [
            { id: "w", type: "number", min: 0, max: 2048, step: 32, default: 480 },
            { id: "h", type: "number", min: 0, max: 2048, step: 32, default: 480 },
        ], standard_params: { roles: [{ role: "width", field: "w", bound: true }, { role: "height", field: "h", bound: true }] },
    }));
    const server = provider.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
    db.setSetting("ai.config", { videoModel: "fixture::video", channels: [{
        id: "fixture", kind: "openai", baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        models: [{ name: "video", capability: "video", videoResolutions: ["480p", "720p"] }],
    }] });
    const before = db.getCanvasProject("canvas")!;
    const saved = await fetch(`${production}/segment-video-resolution`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        targetIds: ["bound", "foreign"], expectedCanvasRevision: Number(before.revision), tier: "480p", operationId: "bulk-foreign",
    }) });
    assert.equal(saved.status, 400);
    assert.match(await saved.text(), /唯一/);
});

test("offline and on-demand gateway: single 900p and batch 1080p persist intent before checking capabilities", async t => {
    const { db, production, clip, stores, service } = await fixture(t, true, {
        resultStorageKey: "previous", results: [{ storageKey: "previous" }],
        selectedVideoModel: "fixture::video", selectedVideoModelEnabled: true,
        selectedVideoModelFieldValues: { "fixture::video::alias-resolved": { saved_seed: 321, w: 480, h: 864 } },
        h3ParameterOverrides: ["aspectRatio", "selectedVideoModel", "selectedVideoModelEnabled", "selectedVideoModelFieldValues"],
    }, [], false, ["second"]);
    const provider = express();
    let offline = true, supportedHeight = 4096, submits = 0;
    provider.get("/v1/models/alias-resolved", (req, res) => {
        assert.equal(req.query.video_workflow_plan, "1"); assert.equal(req.query.reference_count, "0");
        if (offline) return void res.status(503).json({ error: "gateway temporarily unavailable" });
        res.json({ id: "actual-workflow", capability: "video", fields: [
            { id: "w", type: "number", min: 0, max: 4096, step: 32, default: 864 },
            { id: "h", type: "number", min: 0, max: supportedHeight, step: 32, default: 480 },
        ], standard_params: { roles: [{ role: "width", field: "w", bound: true }, { role: "height", field: "h", bound: true }] },
            media_inputs: { images: [], videos: [], audios: [] } });
    });
    provider.post("/v1/videos", (_, res) => { submits++; res.status(500).end(); });
    const server = provider.listen(0, "127.0.0.1"); await once(server, "listening");
    t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
    db.setSetting("ai.config", { videoModel: "fixture::video", channels: [{
        id: "fixture", kind: "api", baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
        models: [{ name: "video", engineModel: "alias-resolved", capability: "video" }],
    }] });
    const endpoint = production + "/segment-video-resolution";
    const get = async(target = "bound") => await (await fetch(endpoint + "?targetId=" + target)).json() as any;
    const save = (body: any) => fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        expectedCanvasRevision: db.getCanvasProjectRevision("canvas"), operationId: "size-" + Math.random(), ...body,
    }) });
    const before = await get();
    assert.equal(before.effective, null); assert.equal(before.capability, "unverified");
    assert.deepEqual(before.options.map((o: any) => [o.tier, o.width, o.height]),
        [["480p", null, null], ["720p", null, null], ["900p", null, null], ["1080p", null, null]]);
    assert.equal((await save({ targetId: "bound", model: "fixture::video", tier: "900p" })).status, 200);
    assert.equal((await get()).tier, "900p"); assert.equal((await get()).effective, null);
    assert.equal(clip("bound").selectedVideoModelFieldValues["fixture::video::alias-resolved"].saved_seed, 321);
    assert.equal(clip("bound").resultStorageKey, "previous");
    assert.deepEqual(clip("bound").results, [{ storageKey: "previous" }]);
    const target = { nodeId: "h3", segmentId: "physical-bound" };
    const blocked = await collectVideoPrerunReport(service, "ep", { targets: [target], execution: { forceRegenerate: true } });
    assert.equal(blocked.items[0].status, "warning", "引擎暂不可达是可重试提示，不是拦截");
    assert.equal(blocked.failed, 0);
    assert.equal(blocked.items[0].engineCheck?.retryable, true);
    assert.match(blocked.items[0].issues!.join(" "), /未能核验目标执行引擎/);
    assert.equal(blocked.items[0].videoGeometry?.requested.width, null);
    const batch = await save({ targetIds: ["bound", "second"], tier: "1080p" });
    assert.equal(batch.status, 200);
    assert.deepEqual((await batch.json() as any).pending, ["bound", "second"]);
    assert.equal((await get("second")).tier, "1080p");
    offline = false;
    assert.deepEqual((await get()).effective, { width: 1088, height: 1920 });
    assert.deepEqual((await get("second")).effective, { width: 1920, height: 1088 });
    const ready = await collectVideoPrerunReport(service, "ep", { targets: [target, { nodeId: "h3", segmentId: "physical-second" }], execution: { forceRegenerate: true } });
    assert.deepEqual(ready.items.map(row => [row.videoGeometry?.requested.width, row.videoGeometry?.requested.height]),
        [[1088, 1920], [1920, 1088]]);
    supportedHeight = 1200;
    const unsupported = await collectVideoPrerunReport(service, "ep", { targets: [target, { nodeId: "h3", segmentId: "physical-second" }], execution: { forceRegenerate: true } });
    assert.match(unsupported.items[0].issues!.join(" "), /不支持已选分辨率 1080p/);
    assert.equal(unsupported.items[0].videoGeometry?.requested.width, null);
    assert.equal(unsupported.items[1].videoGeometry?.requested.width, 1920);
    offline = true;
    assert.equal((await save({ targetId: "bound", model: "fixture::video", tier: null })).status, 200);
    assert.equal((await get()).explicit, false);
    assert.equal(submits, 0); assert.equal(stores.tasks.list().length, 0);
});

test("native V17 advertised tiers: Studio saves exact request and preflight reports separate first-pass estimates, with no GPU submit", async t => {
    const { nativeV17ModelDetail } = await import("../canvas/engine-video-resolution.fixture.js");
    const descriptor = nativeV17ModelDetail();
    const { db, service, production, clip, stores } = await fixture(t, true, {
        selectedVideoModel: "fixture::video", selectedVideoModelEnabled: true,
        selectedVideoModelFieldValues: { "fixture::video::custom/南风V17.json": { megapixels: 0.4, steps: 19 } },
        h3ParameterOverrides: ["aspectRatio", "selectedVideoModel", "selectedVideoModelEnabled", "selectedVideoModelFieldValues"],
    });
    const provider = express();
    let submits = 0;
    provider.get("/v1/models/:name", (req,res) => {
        assert.equal(req.params.name, descriptor.id);
        assert.equal(req.query.video_workflow_plan, "1");
        assert.equal(req.query.reference_count, "0");
        res.json(descriptor);
    });
    provider.post("/v1/videos", (_,res)=>{submits++;res.status(500).end();});
    const server=provider.listen(0,"127.0.0.1");await once(server,"listening");
    t.after(async()=>{await new Promise<void>(resolve=>server.close(()=>resolve()));});
    db.setSetting("ai.config", { channels: [{ id: "fixture", kind: "api", baseUrl: `http://127.0.0.1:${(server.address() as any).port}`,
        models:[{name:"video",engineModel:descriptor.id,capability:"video"}] }] });
    const endpoint=production+"/segment-video-resolution";
    const get=async()=>await(await fetch(endpoint+"?targetId=bound")).json() as any;
    const before=await get();
    assert.equal(before.capability,"verified");
    assert.deepEqual(before.options.map((row:any)=>row.tier),["480p","720p","900p","1080p"]);
    const save=async(tier:string)=>fetch(endpoint,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({
        targetId:"bound",model:"fixture::video",tier,expectedCanvasRevision:db.getCanvasProjectRevision("canvas"),operationId:"tier-"+tier,
    })});
    assert.equal((await save("900p")).status,200);
    const saved=await get();
    assert.deepEqual(saved.effective,{width:896,height:1600});
    assert.deepEqual(saved.firstPassEstimate,{width:928,height:1664});
    assert.equal(clip("bound").selectedVideoModelFieldValues["fixture::video"][H3_WORKFLOW_RESOLUTION_TIER],"900p");
    assert.equal(clip("bound").selectedVideoModelFieldValues["fixture::video::custom/南风V17.json"].steps,19);
    const { collectVideoPrerunReport }=await import("./drama-prerun-routes.js");
    const read=()=>collectVideoPrerunReport(service,"ep",{targets:[{nodeId:"h3",segmentId:"physical-bound"}],execution:{forceRegenerate:true}});
    const ready=await read();
    assert.notEqual(ready.items[0].engineCheck?.status,"incompatible");
    assert.deepEqual(ready.items[0].videoGeometry?.requested.firstPassEstimate,{width:928,height:1664});
    assert.deepEqual([ready.items[0].videoGeometry?.requested.width,ready.items[0].videoGeometry?.requested.height],[896,1600]);
    descriptor.video_size.tiers=descriptor.video_size.tiers.filter(row=>row.aspect_ratio!=="9:16"||row.tier!=="900p");
    const blocked=await read();
    assert.equal(blocked.items[0].engineCheck?.status,"incompatible");
    assert.match(blocked.items[0].issues!.join(" "),/不支持已选分辨率 900p/);
    assert.equal((await get()).effective,null);
    assert.equal(submits,0);assert.equal(stores.tasks.list().length,0);
});

test("director prompt audit reads exact current episode targets, reports unknowns, and never writes or submits", async t => {
    const { db, production, service } = await fixture(t, true, {}, [], true);
    const before = db.getCanvasProject("canvas")!;
    const revision = service.getForRead("ep").revision;
    const endpoint = production + "/director-prompt-audit";
    const res = await fetch(endpoint);
    const report = await res.json() as any;
    assert.equal(res.status, 200, JSON.stringify(report));
    assert.equal(report.mediaSubmitted, false);
    assert.equal(report.semanticVerified, false);
    assert.equal(report.clips.length, 3);
    const bound = report.clips.find((clip:any)=>clip.targetId==="bound");
    assert.deepEqual(bound.shotIds, ["shot-bound","shot-bound-next"]);
    assert.equal(bound.duration, 5);
    assert.equal(bound.segmentId, "physical-bound");
    assert.match(bound.promptSha256, /^[a-f0-9]{64}$/);
    assert.equal(bound.semanticReview, "not_reviewed");
    assert.equal(bound.visualReview, "not_reviewed");
    assert.ok(bound.issues.some((issue:any)=>issue.code==="PROMPT_SHOT_COVERAGE_UNKNOWN"));
    for (const clip of report.clips.filter((clip:any)=>clip.targetId!=="bound")) {
        assert.equal(clip.segmentId, null);
        assert.equal(clip.promptSha256, null);
        assert.ok(clip.issues.some((issue:any)=>issue.code==="CLIP_BINDING_MISSING"));
    }
    const single = await (await fetch(endpoint+"?targetId=bound")).json() as any;
    assert.deepEqual(single.clips,[bound]);
    assert.equal((await fetch(endpoint+"?targetId=missing")).status,404);
    assert.deepEqual(db.getCanvasProject("canvas"),before);
    assert.equal(service.getForRead("ep").revision,revision);
});

test("director evidence samples actual archived selected take without proposing or creating a generation", async t => {
    const { db, production, stores } = await fixture(t,true,{},[],true);
    const media = stores.media.store(Buffer.from("archived test video"),{name:"selected.mp4",mimeType:"video/mp4",category:"output",durationMs:4200});
    const now=new Date().toISOString();
    const log=db.createGenerationLog({projectId:"canvas",nodeId:"h3",segmentId:"physical-bound",status:"success",platform:"h3",model:"real-test",workflow:"test-route",
        prompt:"submitted",runtimeTaskId:"old-task",outputs:[{storageKey:media.storageKey}],references:[],inputCounts:{},params:{},startedAt:now,durationMs:1});
    db.applyCanvasProjectOperations("canvas",undefined,[{type:"update_h3_segment",nodeId:"h3",segmentId:"physical-bound",patch:{
        resultStorageKey:media.storageKey,result:"/media/"+media.storageKey,status:"success",generationLogId:log.id,results:[{storageKey:media.storageKey,generationLogId:log.id,taskId:"old-task"}],
    }}],{runtimeWrite:true});
    const report=await(await fetch(production+"/director-prompt-audit?targetId=bound")).json() as any;
    const take=report.clips[0].selectedVideo;
    assert.equal(take.sha256,media.sha256);
    assert.equal(take.durationMs,4200);
    assert.deepEqual(take.sampleTimesMs,[0,1250,3750,4100]);
    assert.equal(take.submitted.model,"real-test");
    assert.equal(take.generationLogId,log.id);
    assert.equal(report.mediaSubmitted,false);
    assert.equal(stores.tasks.list().length,0);
});


test("selected submission receipt uses the exact archived take and never the newer or foreign log",async t=>{
    const {db,production,stores}=await fixture(t,true);
    const media=stores.media.store(Buffer.from("selected media"),{name:"selected.mp4",mimeType:"video/mp4",category:"output",durationMs:5000});
    const ref=stores.media.store(Buffer.from("reference"),{name:"image.png",mimeType:"image/png",category:"input"});
    const references=[{id:"r",storageKey:ref.storageKey,sha256:ref.sha256,role:"scene",mediaType:"image",label:"Scene"}];
    const base={projectId:"canvas",nodeId:"h3",segmentId:"physical-bound",status:"success" as const,platform:"h3",model:"original",workflow:"workflow",
        prompt:"Original compiled",runtimeTaskId:"original-task",outputs:[{storageKey:media.storageKey}],references,inputCounts:{image:1},params:{submission:{authoredPrompt:"Original authored",compiledPrompt:"Original compiled",actualReferences:references},
            executionRoute:{engine:"Tela",workflowName:"real-workflow",token:"secret-token"},generationSettings:{width:864,height:480,token:"secret-token"},providerSubmission:{prompt:"Provider prompt"}},startedAt:new Date().toISOString(),durationMs:1};
    const original=db.createGenerationLog(base);
    const newer=db.createGenerationLog({...base,model:"newer",prompt:"Wrong prompt",runtimeTaskId:"newer-task",params:{}});
    db.applyCanvasProjectOperations("canvas",undefined,[{type:"update_h3_segment",nodeId:"h3",segmentId:"physical-bound",patch:{
        resultStorageKey:media.storageKey,result:"/media/"+media.storageKey,generationLogId:original.id,
        results:[{storageKey:media.storageKey,generationLogId:original.id,taskId:"original-task"},{storageKey:media.storageKey,generationLogId:newer.id,taskId:"newer-task"}]
    }}],{runtimeWrite:true});
    const url=production+"/segment-submission-receipt?targetId=bound";
    const saved=await(await fetch(url)).json() as any;
    assert.equal(saved.basis,"recorded_submission");assert.equal(saved.taskId,"original-task");
    assert.equal(saved.compiledPrompt,"Original compiled");assert.equal(saved.providerPrompt,"Provider prompt");
    assert.equal(saved.referenceInputs[0].storageKey,ref.storageKey);assert.equal(saved.referenceInputs[0].sha256,ref.sha256);
    assert.equal(saved.route.engine,"Tela");assert.ok(!JSON.stringify(saved).includes("secret-token"));
    const foreign=db.createGenerationLog({...base,nodeId:"foreign"});
    db.applyCanvasProjectOperations("canvas",undefined,[{type:"update_h3_segment",nodeId:"h3",segmentId:"physical-bound",patch:{generationLogId:foreign.id,results:[{storageKey:media.storageKey,generationLogId:foreign.id}]}}],{runtimeWrite:true});
    assert.equal((await(await fetch(url)).json() as any).basis,"unavailable");
    assert.equal(stores.tasks.list().length,0);
});

test("director audit separates recorded take references and current intention, and verifies original media bytes",async t=>{
    const {db,production,stores}=await fixture(t,true);
    const old=stores.media.store(Buffer.from("old portrait"),{name:"old.png",mimeType:"image/png",category:"input"});
    const current=stores.media.store(Buffer.from("new portrait"),{name:"current.png",mimeType:"image/png",category:"input"});
    const tail=stores.media.store(Buffer.from("tail image"),{name:"tail.png",mimeType:"image/png",category:"input"});
    const video=stores.media.store(Buffer.from("selected"),{name:"selected.mp4",mimeType:"video/mp4",category:"output",durationMs:5000});
    const refs=[{id:"face",storageKey:old.storageKey,sha256:old.sha256,mediaType:"image",role:"character_identity",picturePurpose:["identity"],subjectId:"phoenix"},
        {id:"runtime-tail",storageKey:tail.storageKey,sha256:tail.sha256,type:"image",role:"motion_reference",usage:"continuity_reference",runtime:true}];
    const log=db.createGenerationLog({projectId:"canvas",nodeId:"h3",segmentId:"physical-bound",status:"success",platform:"h3",model:"fixture",prompt:"compiled",runtimeTaskId:"task",outputs:[{storageKey:video.storageKey}],references:refs,inputCounts:{image:2},params:{submission:{authoredPrompt:"Old authored prompt",actualReferences:refs}},startedAt:new Date().toISOString(),durationMs:1});
    const patch=(patch:Record<string,unknown>)=>db.applyCanvasProjectOperations("canvas",undefined,[{type:"update_h3_segment",nodeId:"h3",segmentId:"physical-bound",patch}],{runtimeWrite:true});
    patch({referenceBindings:[{id:"face",assetId:"face",storageKey:current.storageKey,mediaType:"image",role:"character_identity",label:"Current portrait",enabled:true,usage:"reference",tags:[]}],taskMode:"ref2va",resultStorageKey:video.storageKey,generationLogId:log.id,status:"success",results:[{storageKey:video.storageKey,generationLogId:log.id,taskId:"task"}]});
    const read=async()=>(await(await fetch(production+"/director-prompt-audit?targetId=bound")).json() as any).clips[0];
    const baseline=await read();
    assert.deepEqual(baseline.reviewReferences.map((ref:any)=>ref.storageKey),[current.storageKey]);
    assert.equal(baseline.selectedVideo.submissionEvidence.basis,"recorded_submission");
    assert.equal(baseline.selectedVideo.submissionEvidence.authoredPromptComparison,"different");
    assert.equal(baseline.selectedVideo.submissionEvidence.orderedImageComparison,"different");
    assert.deepEqual(baseline.selectedVideo.submissionEvidence.images.map((r:any)=>[r.storageKey,r.verified,r.usage]),[[old.storageKey,old.sha256,""],[tail.storageKey,tail.sha256,"continuity_reference"]]);
    assert.deepEqual(baseline.selectedVideo.submissionEvidence.images[0].purpose,["identity"]);
    fs.writeFileSync(old.filePath,"bad portrait");
    const damaged=await read();
    assert.equal(damaged.selectedVideo.submissionEvidence.images[0].verified,null);
    assert.equal(damaged.selectedVideo.submissionEvidence.orderedImageComparison,"unavailable");
    assert.notEqual(damaged.reviewBasis,baseline.reviewBasis);
    fs.writeFileSync(old.filePath,"old portrait");
    const sameRef={...refs[0],storageKey:current.storageKey,sha256:current.sha256};
    db.updateGenerationLog(log.id,{params:{submission:{authoredPrompt:"Keep this prompt.",actualReferences:[sameRef]}}});
    const matched=await read();
    assert.equal(matched.selectedVideo.submissionEvidence.orderedImageComparison,"same");
    assert.equal(matched.selectedVideo.submissionEvidence.authoredPromptComparison,"same");
    db.updateGenerationLog(log.id,{params:{}});
    const legacy=await read();
    assert.equal(legacy.selectedVideo.submissionEvidence.basis,"historical_log");
    assert.equal(legacy.selectedVideo.submissionEvidence.orderedImageComparison,"unavailable");
    assert.equal(legacy.selectedVideo.submissionEvidence.authoredPromptComparison,"unavailable");
    assert.equal(stores.tasks.list().length,0);
});

test("explicit visual review binds current references, exact selected take and operation receipt",async t=>{
    const {db,production,stores,service}=await fixture(t,true);
    const ref=stores.media.store(Buffer.from("reference A"),{name:"ref.png",mimeType:"image/png",category:"input"});
    const media=stores.media.store(Buffer.from("selected video"),{name:"selected.mp4",mimeType:"video/mp4",category:"output",durationMs:5000});
    const referenceBindings=[{id:"r",assetId:"r",storageKey:ref.storageKey,mediaType:"image",role:"scene",label:"Room",enabled:true,usage:"reference",tags:[]}];
    const log=db.createGenerationLog({projectId:"canvas",nodeId:"h3",segmentId:"physical-bound",status:"success",platform:"h3",model:"fixture",prompt:"original",runtimeTaskId:"task",outputs:[{storageKey:media.storageKey}],references:[],inputCounts:{},params:{},startedAt:new Date().toISOString(),durationMs:1});
    const patch=(patch:Record<string,unknown>)=>db.applyCanvasProjectOperations("canvas",undefined,[{type:"update_h3_segment",nodeId:"h3",segmentId:"physical-bound",patch}],{runtimeWrite:true});
    patch({referenceBindings,taskMode:"ref2va",resultStorageKey:media.storageKey,result:"/media/"+media.storageKey,generationLogId:log.id,status:"success",results:[{storageKey:media.storageKey,generationLogId:log.id,taskId:"task"}]});
    const read=async()=>(await(await fetch(production+"/director-prompt-audit?targetId=bound")).json() as any).clips[0];
    const post=(body:unknown)=>fetch(production+"/director-visual-review",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    const before=await read();assert.match(before.reviewBasis,/^[a-f0-9]{64}$/);assert.equal(before.visualReview,"not_reviewed");
    const revision=service.getForRead("ep").revision;
    const input={targetId:"bound",basis:before.reviewBasis,decision:"needs_repair",note:"Observed costume mismatch",operationId:"review1"};
    const {registerDramaPipelineRoutes}=await import("./drama-pipeline-routes.js");
    const app=express();app.use(express.json());
    let queued=0,lateChange=false;const receipts=new Map<string,Record<string,unknown>>();
    registerDramaPipelineRoutes(app,{async generateSegments(dramaId:string,episodeId:string,ids:string[],delivery:unknown,guard?:()=>void,receipt?:{operationId:string;basis:string}){
        assert.equal(dramaId,"drama");assert.equal(episodeId,"ep");assert.deepEqual(ids,["bound"]);assert.equal(delivery,undefined);
        assert.match(receipt!.operationId,/^director-visual-repair:[a-f0-9]{64}$/);
        const prior=receipts.get(receipt!.operationId);if(prior)return {...prior,replayed:true};
        if(lateChange)patch({prompt:"Changed during scheduler preflight"});
        guard!();queued++;const result={requested:1,created:1,reused:0};receipts.set(receipt!.operationId,result);return result;
    }} as any,db,service);
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");
    t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
    const queue=(basis=before.reviewBasis)=>fetch("http://127.0.0.1:"+(server.address() as any).port+"/drama/drama/pipeline/segments/visual-repair",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({episodeId:"ep",targetId:"bound",basis})});
    assert.equal((await queue()).status,409);assert.equal(queued,0,"unreviewed observations are not authorization");

    const written=await post(input);assert.equal(written.status,200,await written.clone().text());
    const {execFile}=await import("node:child_process");const {promisify}=await import("node:util");const {fileURLToPath}=await import("node:url");
    const cli=fileURLToPath(new URL("../../../canvas-agent/dist/canvas-cli.js",import.meta.url));
    const apiUrl=new URL(production).origin;
    const cliArgs=["episode","record-review","--episode","ep","--target","bound","--basis",before.reviewBasis,"--decision","needs_repair","--note","Observed costume mismatch","--operation-id","review1"];
    const cliResult=JSON.parse((await promisify(execFile)(process.execPath,[cli,...cliArgs],{env:{...process.env,INFINITE_CANVAS_BACKEND_URL:apiUrl,INFINITE_CANVAS_BACKEND_TOKEN:"fixture"}})).stdout);
    assert.equal(cliResult.replayed,true);
    assert.equal((await read()).visualReview,"needs_repair");
    assert.equal((await queue()).status,200);assert.equal(queued,1);
    const originalPrompt=before.promptSha256;const currentPrompt=(await read()).promptSha256;
    assert.equal(currentPrompt,originalPrompt);

    const replay=await(await post(input)).json() as any;assert.equal(replay.replayed,true);
    assert.equal((await post({...input,note:"Different note"})).status,409);
    const next={...input,operationId:"review2",decision:"uncertain",note:"Occluded"};
    assert.equal((await post(next)).status,200);
    assert.equal((await read()).visualReview,"uncertain");
    const repairReplay=await(await queue()).json() as any;assert.equal(repairReplay.replayed,true);assert.equal(queued,1);

    assert.equal((await(await post(input)).json() as any).replayed,true);
    assert.equal((await read()).visualReview,"uncertain","old replay does not overwrite newer review");
    const newer=db.createGenerationLog({...log,params:{},runtimeTaskId:"another-task"});
    patch({generationLogId:newer.id,results:[{storageKey:media.storageKey,generationLogId:newer.id,taskId:"another-task"},{storageKey:media.storageKey,generationLogId:log.id,taskId:"task"}]});
    assert.equal((await read()).visualReview,"not_reviewed","same media with a different take is separate");
    patch({generationLogId:log.id});
    assert.equal((await read()).visualReview,"uncertain");
    fs.writeFileSync(ref.filePath,"reference B");
    const missing=await read();assert.equal(missing.reviewScope.level,"media_only","damaged current reference restricts review to media samples");
    assert.notEqual(missing.reviewBasis,before.reviewBasis);assert.equal(missing.visualReview,"not_reviewed");
    fs.writeFileSync(ref.filePath,"reference A");
    patch({prompt:"Changed current prompt"});
    assert.equal((await read()).visualReview,"not_reviewed");
    assert.equal((await post({...input,operationId:"review3"})).status,409);
    assert.equal(service.getForRead("ep").revision,revision);
    assert.equal(stores.tasks.list().length,0);
    // Latest reviewed basis is checked again after the asynchronous scheduler preflight.
    const changed=await read();
    await post({...input,operationId:"repair-current",basis:changed.reviewBasis});
    lateChange=true;
    assert.equal((await queue(changed.reviewBasis)).status,409);assert.equal(queued,1);
});

test("explicit video visual analysis sends verified reference images and real sampled frames, caches result and refuses a late changed take",async t=>{
    const {db,production,stores,service,dir}=await fixture(t,true);
    const {inspectDirectorVideo}=await import("../drama/director-visual-inspection.js");
    const sharp=(await import("sharp")).default;
    const {execFileSync}=await import("node:child_process");
    const {mediaToolPath}=await import("../engine-contract/media-tools.js");
    const ffmpeg=mediaToolPath("ffmpeg");
    try{execFileSync(ffmpeg,["-version"],{stdio:"ignore"});}catch{t.skip("ffmpeg unavailable");return;}
    const pixels=await sharp({create:{width:32,height:32,channels:3,background:"#417ca0"}}).png().toBuffer();
    const ref=stores.media.store(pixels,{name:"ref.png",mimeType:"image/png",category:"input"});
    const file=path.join(dir,"sample.mp4");
    execFileSync(ffmpeg,["-y","-v","error","-f","lavfi","-i","testsrc2=s=96x64:r=24","-t","5","-threads","1","-c:v","mpeg4",file]);
    const out=stores.media.store(fs.readFileSync(file),{name:"sample.mp4",mimeType:"video/mp4",category:"output",durationMs:5000});
    const referenceBindings=[{id:"r",assetId:"r",storageKey:ref.storageKey,mediaType:"image",role:"character_turnaround",label:"Borrowed coat",picturePurpose:["clothing"],subjectId:"wearer",enabled:true,usage:"reference",tags:[]}];
    const log=db.createGenerationLog({projectId:"canvas",nodeId:"h3",segmentId:"physical-bound",status:"success",platform:"h3",model:"fixture",prompt:"original",runtimeTaskId:"task",outputs:[{storageKey:out.storageKey}],references:[],inputCounts:{},params:{},startedAt:new Date().toISOString(),durationMs:1});
    const patch=(patch:Record<string,unknown>)=>db.applyCanvasProjectOperations("canvas",undefined,[{type:"update_h3_segment",nodeId:"h3",segmentId:"physical-bound",patch}],{runtimeWrite:true});
    patch({referenceBindings,taskMode:"ref2va",resultStorageKey:out.storageKey,result:"/media/"+out.storageKey,generationLogId:log.id,status:"success",results:[{storageKey:out.storageKey,generationLogId:log.id,taskId:"task"}]});
    db.setSetting("ai.config",{channels:[{id:"visual",baseUrl:"http://127.0.0.1:9999/v1",apiFormat:"openai-chat",models:[{name:"vision",capability:"text",supportsImages:true},{name:"vision2",capability:"text",supportsImages:true}]}]});
    const read=async()=>(await(await fetch(production+"/director-prompt-audit?targetId=bound")).json() as any).clips[0];
    const before=await read();assert.match(before.reviewBasis,/^[a-f0-9]{64}$/);
    let calls=0;
    const request:Parameters<typeof inspectDirectorVideo>[3]=async(provider,prompt,images)=>{
        calls++;assert.match(provider.id,/visual::vision/);assert.match(prompt,/sampled video frames/);
        assert.match(prompt,/"purposes":\["clothing"\]/);assert.match(prompt,/"subjectId":"wearer"/);
        assert.match(prompt,/clothing-only reference is not a face or identity reference/);assert.match(prompt,/current creative target, not the original engine inputs/);
        assert.equal(images.length,1+before.selectedVideo.sampleTimesMs.length);
        for(const img of images)assert.equal((await sharp(Buffer.from(img.split(",")[1],"base64")).metadata()).format,"png");
        return JSON.stringify({verdict:"uncertain",observations:[{sampleIndex:0,referenceIndex:1,note:"Visible sampled pixels"}],limitations:["Only sampled frames"]});
    };
    const input={targetId:"bound",basis:before.reviewBasis,model:"visual::vision"};
    const [first,second]=await Promise.all([inspectDirectorVideo(service,"ep",input,request),inspectDirectorVideo(service,"ep",input,request)]);
    assert.deepEqual(first,second);assert.equal(calls,1);
    assert.equal((await read()).modelObservation.source,"model_sample_observation");
    assert.equal((await read()).visualReview,"not_reviewed");
    assert.deepEqual(await inspectDirectorVideo(service,"ep",input,request),first);assert.equal(calls,1);
    await assert.rejects(inspectDirectorVideo(service,"ep",{...input,model:"visual::vision2"},async (...args)=>{
        const response=await request(...args);patch({prompt:"Changed during visual analysis"});return response;
    }),/已变化/);
    assert.equal((await read()).modelObservation,null);
    assert.equal(stores.tasks.list().length,0);
});

test("evidence-bound prompt repair saves once and permits only the exact repaired input to enter scheduling",async t=>{
    const {db,production,stores,service}=await fixture(t,true,{sourceShotId:"shot-bound",storyboardShots:[{id:"shot-bound",duration:5}]});
    const {h3Prompt}=await import("../../tests/h3-prompt.js");
    const ref=stores.media.store(Buffer.from("reference"),{name:"reference.png",mimeType:"image/png",category:"input"});
    const video=stores.media.store(Buffer.from("old take"),{name:"old.mp4",mimeType:"video/mp4",category:"output",durationMs:5000});
    const log=db.createGenerationLog({projectId:"canvas",nodeId:"h3",segmentId:"physical-bound",status:"success",platform:"h3",model:"fixture",prompt:"original",runtimeTaskId:"task",outputs:[{storageKey:video.storageKey}],references:[],inputCounts:{},params:{},startedAt:new Date().toISOString(),durationMs:1});
    const patch=(patch:Record<string,unknown>)=>db.applyCanvasProjectOperations("canvas",undefined,[{type:"update_h3_segment",nodeId:"h3",segmentId:"physical-bound",patch}],{runtimeWrite:true});
    const referenceBindings=[{id:"r",assetId:"r",storageKey:ref.storageKey,mediaType:"image",role:"scene",label:"Room",enabled:true,usage:"reference",tags:[]}];
    patch({referenceBindings,taskMode:"ref2va",prompt:h3Prompt("Old costume mistake"),resultStorageKey:video.storageKey,result:"/media/"+video.storageKey,generationLogId:log.id,status:"success",results:[{storageKey:video.storageKey,generationLogId:log.id,taskId:"task"}]});
    const read=async()=>(await(await fetch(production+"/director-prompt-audit?targetId=bound")).json() as any).clips[0];
    const post=(suffix:string,body:unknown)=>fetch(production+suffix,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    const original=await read();assert.ok(original.reviewBasis);
    const input={targetId:"bound",basis:original.reviewBasis,operationId:"repair-op",prompt:h3Prompt("Use the correct costume")};
    assert.equal((await post("/director-visual-repair-edit",input)).status,409);
    assert.equal((await post("/director-visual-review",{targetId:"bound",basis:original.reviewBasis,decision:"needs_repair",note:"Costume mismatch",operationId:"review-op"})).status,200);
    const draftUrl=production+"/director-visual-repair-edit?targetId=bound&basis="+original.reviewBasis;
    const draftResponse=await fetch(draftUrl);
    assert.equal(draftResponse.status,200);
    assert.equal((await draftResponse.json() as any).prompt,h3Prompt("Old costume mistake"));
    const saved=await post("/director-visual-repair-edit",input);assert.equal(saved.status,200,await saved.clone().text());
    const receipt=(await saved.json() as any).receipt;assert.equal(receipt.reviewBasis,original.reviewBasis);
    assert.equal((await read()).selectedVideo.generationLogId,log.id);
    assert.notEqual((await read()).promptSha256,original.promptSha256);
    assert.deepEqual((await read()).repairEdit,{operationId:"repair-op",reviewBasis:original.reviewBasis,note:"Costume mismatch"});
    assert.equal((await fetch(draftUrl)).status,409);
    const replay=await(await post("/director-visual-repair-edit",input)).json() as any;assert.equal(replay.replayed,true);assert.deepEqual(replay.receipt,receipt);
    assert.equal((await post("/director-visual-repair-edit",{...input,prompt:h3Prompt("Other change")})).status,409);
    const {prepareEditedVisualRepair,prepareDirectorVisualRepair}=await import("../drama/director-prompt-audit.js");
    const guard=prepareEditedVisualRepair(service,"drama","ep","bound",original.reviewBasis,"repair-op");
    assert.doesNotThrow(guard);
    fs.writeFileSync(ref.filePath,"reference changed");assert.throws(guard,{code:"DIRECTOR_REVIEW_CHANGED"});assert.equal((await read()).repairEdit,null);
    fs.writeFileSync(ref.filePath,"reference");assert.doesNotThrow(guard);
    assert.throws(prepareDirectorVisualRepair(service,"drama","ep","bound",original.reviewBasis),{code:"DIRECTOR_REVIEW_CHANGED"});
    assert.throws(prepareEditedVisualRepair(service,"drama","ep","other",original.reviewBasis,"repair-op"),{code:"DIRECTOR_REVIEW_CHANGED"});
    patch({prompt:h3Prompt("Another author has changed it")});assert.throws(guard,{code:"DIRECTOR_REVIEW_CHANGED"});
    assert.equal((await read()).repairEdit,null);
    assert.equal(stores.tasks.list().length,0);
    assert.equal((await read()).selectedVideo.generationLogId,log.id);
});

test("F18 inherited video review verifies original submission, keeps destination observations out of history, and rejects a revoked grant",async t=>{
    const {db,production,stores,service}=await fixture(t,true,{sourceShotId:"shot-bound"});
    const {applyMediaInheritance,previewMediaInheritance}=await import("../drama/clip-inheritance.js");
    const {inspectDirectorVideo}=await import("../drama/director-visual-inspection.js");
    const sharp=(await import("sharp")).default;
    const img=async(name:string,color:string)=>stores.media.store(await sharp({create:{width:16,height:16,channels:3,background:color}}).png().toBuffer(),{name,mimeType:"image/png",category:"input"});
    const originalRef=await img("original.png","#b02030"),currentRef=await img("current.png","#2a4ac0");
    const video=stores.media.store(Buffer.from("historic selected movie"),{name:"selected.mp4",mimeType:"video/mp4",category:"output",durationMs:5000});
    const output={storageKey:video.storageKey,sha256:video.sha256,mimeType:"video/mp4"};
    const originalDraft=JSON.parse(String(db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id='ep'").get()?.draft_json));
    const snapshot=(ids:string[])=>{
        const draft=structuredClone(originalDraft),source=draft.director.source;
        source.segments=source.segments.filter((row:any)=>ids.includes(row.id));
        source.shots=source.shots.filter((row:any)=>source.segments.some((seg:any)=>seg.shot_ids.includes(row.id)));
        draft.director.sourceHash=directorHash(source);
        return draft;
    };
    const now=new Date().toISOString();
    db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id='ep'").run(JSON.stringify(snapshot(["bound"])));
    db.createCanvasProject({id:"origin-canvas",nodes:[],connections:[]});
    db.upsertDramaEpisode({id:"origin",dramaId:"drama",episodeNumber:2,title:"Split source",synopsis:"",canvasId:"origin-canvas"});
    db.db.prepare("INSERT INTO episode_productions(episode_id,revision,draft_json,published_version,updated_at) VALUES(?,?,?,?,?)").run("origin",1,JSON.stringify(snapshot(["draft"])),1,now);
    db.db.prepare("INSERT INTO episode_production_versions(episode_id,version,stage,snapshot_json,impact_json,created_at) VALUES(?,?,?,?,?,?)").run("origin",4,"director",JSON.stringify(snapshot(["bound","draft"])),"{}",now);
    const task=db.createTask("original-task","canvas-video",{projectId:"origin-canvas",nodeId:"original-node",segmentId:"original-segment"},{});
    const refs=[{id:"r",storageKey:originalRef.storageKey,sha256:originalRef.sha256,mediaType:"image",role:"character_identity",usage:"reference",picturePurpose:["identity"],subjectId:"hero"}];
    const log=db.createGenerationLog({projectId:"origin-canvas",nodeId:"original-node",segmentId:"original-segment",status:"success",platform:"h3",model:"actual-model",prompt:"historic compiled",runtimeTaskId:task.id,outputs:[output],references:refs,inputCounts:{image:1},params:{submission:{authoredPrompt:"historic creative prompt",actualReferences:refs,shotSnapshot:{targetId:"bound",shots:[{id:"shot-bound"}]}}},startedAt:now,durationMs:5000});
    db.updateTask(task.id,{status:"succeeded",result:{media:[output]}});
    const patch=(patch:Record<string,unknown>)=>db.applyCanvasProjectOperations("canvas",undefined,[{type:"update_h3_segment",nodeId:"h3",segmentId:"physical-bound",patch}],{runtimeWrite:true});
    patch({referenceBindings:[{id:"r",assetId:"r",storageKey:currentRef.storageKey,mediaType:"image",role:"character_identity",usage:"reference",picturePurpose:["identity"],subjectId:"hero",enabled:true,tags:[]}],taskMode:"ref2va",resultStorageKey:video.storageKey,result:"/media/"+video.storageKey,generationLogId:log.id,status:"success",results:[{storageKey:video.storageKey,generationLogId:log.id,taskId:task.id}]});
    const read=async()=>(await(await fetch(production+"/director-prompt-audit?targetId=bound")).json() as any).clips[0];
    const submitted=async()=>(await(await fetch(production+"/segment-submission-receipt?targetId=bound")).json() as any);
    const post=(body:unknown)=>fetch(production+"/director-visual-review",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    const before=await read();assert.equal(before.selectedVideo.provenance.state,"recoverable");assert.equal(before.reviewBasis,null);
    assert.equal(before.selectedVideo.generationLogId,null);assert.equal(before.selectedVideo.selectedGenerationLogId,log.id);
    const unverified=await submitted();assert.equal(unverified.basis,"unavailable");assert.equal(unverified.generationLogId,null);assert.equal(unverified.selectedGenerationLogId,log.id);
    const preview=previewMediaInheritance(db,"ep",{sourceEpisodeId:"origin",sourceVersion:4});
    assert.equal(preview.blockedCount,0,JSON.stringify(preview));
    applyMediaInheritance(db,"ep",{sourceEpisodeId:"origin",sourceVersion:4,expectedPlanHash:preview.planHash,operationId:"split-verified"});
    const verified=await read();assert.equal(verified.selectedVideo.provenance.state,"inherited_verified");assert.match(verified.reviewBasis,/^[a-f0-9]{64}$/);
    assert.equal(verified.reviewScope.level,"current_references");
    assert.equal(verified.selectedVideo.generationLogId,log.id);assert.equal(verified.selectedVideo.provenance.inherited.sourceEpisodeId,"origin");
    assert.equal(verified.selectedVideo.submissionEvidence.images[0].storageKey,originalRef.storageKey);
    assert.equal(verified.reviewReferences[0].storageKey,currentRef.storageKey);
    const history=await submitted();assert.equal(history.generationLogId,log.id);assert.equal(history.authoredPrompt,"historic creative prompt");
    assert.equal(history.currentPrompt,"Keep this prompt.");assert.equal(history.referenceInputs[0].verified,true);
    const originalLog=db.getGenerationLog(log.id);
    assert.equal((await post({targetId:"bound",basis:verified.reviewBasis,decision:"needs_repair",note:"Observed clothing",operationId:"destination-review"})).status,200);
    assert.equal((await read()).visualReview,"needs_repair");
    db.setSetting("ai.config",{channels:[{id:"visual",baseUrl:"http://127.0.0.1:9999/v1",apiFormat:"openai-chat",models:[{name:"vision",capability:"text",supportsImages:true},{name:"vision2",capability:"text",supportsImages:true}]}]});
    const request:Parameters<typeof inspectDirectorVideo>[3]=async(_provider,prompt,images)=>{
        assert.match(prompt,/independent groups/);assert.match(prompt,/"source":"current"/);assert.match(prompt,/"source":"historical"/);
        assert.equal(images.length,2+verified.selectedVideo.sampleTimesMs.length);
        return JSON.stringify({verdict:"possible_mismatch",observations:[{sampleIndex:0,referenceIndex:2,note:"Historical reference comparison"}],limitations:["Sample only"]});
    };
    const input={targetId:"bound",basis:verified.reviewBasis,model:"visual::vision"};
    const observation=await inspectDirectorVideo(service,"ep",input,request,async()=>fs.readFileSync(currentRef.filePath));
    assert.deepEqual(observation.referenceEvidence?.map(r=>[r.source,r.storageKey]),[["current",currentRef.storageKey],["historical",originalRef.storageKey]]);
    assert.equal((await read()).modelObservation.observation.observations[0].referenceIndex,2);
    assert.deepEqual(db.getGenerationLog(log.id),originalLog,"destination reviews cannot mutate shared source generation receipt");
    await assert.rejects(inspectDirectorVideo(service,"ep",{...input,model:"visual::vision2"},async(...args)=>{
        const reply=await request(...args);db.db.prepare("DELETE FROM clip_media_inheritances").run();return reply;
    },async()=>fs.readFileSync(currentRef.filePath)),/已变化/);
    const lost=await read();assert.equal(lost.reviewBasis,null);assert.equal(lost.modelObservation,null);assert.equal(lost.visualReceipt,null);
    assert.equal((await submitted()).basis,"unavailable");assert.deepEqual(db.getGenerationLog(log.id),originalLog);
});

test("F18 adopted repair and legacy import permit sampled media review without inventing generation proof",async t=>{
    const {db,production,stores,service}=await fixture(t,true);
    const {adoptTakeAsCanvasSelection,recordTake}=await import("../drama/clip-video-versions.js");
    const {inspectDirectorVideo}=await import("../drama/director-visual-inspection.js");
    const sharp=(await import("sharp")).default;
    const original=stores.media.store(Buffer.from("imported movie"),{name:"import.mp4",mimeType:"video/mp4",category:"output",durationMs:5000});
    const repaired=stores.media.store(Buffer.from("audio replaced"),{name:"repair.mp4",mimeType:"video/mp4",category:"output",durationMs:5000});
    db.applyCanvasProjectOperations("canvas",undefined,[{type:"update_h3_segment",nodeId:"h3",segmentId:"physical-bound",patch:{resultStorageKey:original.storageKey,result:"/media/"+original.storageKey,status:"success",results:[{storageKey:original.storageKey}]}}],{runtimeWrite:true});
    const read=async()=>(await(await fetch(production+"/director-prompt-audit?targetId=bound")).json() as any).clips[0];
    const before=await read();assert.equal(before.reviewScope.level,"media_only");assert.equal(before.reviewScope.historicalInputs,"unavailable");assert.match(before.reviewBasis,/^[a-f0-9]{64}$/);
    const version=recordTake(db,{episodeId:"ep",ownerId:"bound",kind:"video",storageKey:repaired.storageKey,sha256:repaired.sha256,segmentId:"physical-bound",lineage:{kind:"audio_repair",sourceStorageKey:original.storageKey,sourceSha256:original.sha256!,operationId:"repair-audio"}});
    adoptTakeAsCanvasSelection(db,{episodeId:"ep",ownerId:"bound",kind:"video",version:version.version});
    const after=await read();assert.equal(after.selectedVideo.provenance.state,"adopted_verified");assert.equal(after.selectedVideo.takeLineage.sourceArchiveVerified,true);
    assert.equal(after.selectedVideo.generationLogId,null);assert.equal(after.selectedVideo.submissionEvidence,null);assert.notEqual(after.reviewBasis,before.reviewBasis);
    const post=(body:unknown)=>fetch(production+"/director-visual-review",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    assert.notEqual((await post({targetId:"bound",basis:after.reviewBasis,decision:"consistent",note:"No evidence",operationId:"false-pass"})).status,200);
    assert.equal((await post({targetId:"bound",basis:after.reviewBasis,decision:"needs_repair",note:"Visible artifacts",operationId:"sample-defect"})).status,200);
    db.setSetting("ai.config",{channels:[{id:"visual",baseUrl:"http://127.0.0.1:9999/v1",apiFormat:"openai-chat",models:[{name:"vision",capability:"text",supportsImages:true}]}]});
    const pixels=await sharp({create:{width:12,height:12,channels:3,background:"#417ca0"}}).png().toBuffer();
    const receipt=await inspectDirectorVideo(service,"ep",{targetId:"bound",basis:after.reviewBasis,model:"visual::vision"},async(_provider,prompt,images)=>{
        assert.match(prompt,/No verified current intended reference set/);
        assert.equal(images.length,after.selectedVideo.sampleTimesMs.length);
        return JSON.stringify({verdict:"consistent_in_samples",observations:[],limitations:["Only frames"]});
    },async()=>pixels);
    assert.equal(receipt.referenceCount,0);assert.equal(receipt.observation.verdict,"uncertain");assert.equal((await read()).visualReview,"needs_repair");
    fs.writeFileSync(original.filePath,"tampered source");
    const damaged=await read();assert.equal(damaged.selectedVideo.takeLineage.sourceArchiveVerified,false);assert.notEqual(damaged.reviewBasis,after.reviewBasis);
    assert.equal(damaged.visualReceipt,null);assert.equal(damaged.modelObservation,null);
});
