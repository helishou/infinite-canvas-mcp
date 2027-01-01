import { CanvasBrowserScriptDispatcher } from "../canvas/browser-script-dispatcher.js";
import { CanvasTextDispatcher } from "../canvas/text-dispatcher.js";
import { BackendEventBus } from "../events.js";
import assert from "node:assert/strict";
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import test, { type TestContext } from "node:test";

import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { EpisodeProductionService } from "../drama/production.js";
import { withSegmentState, type SegmentState } from "../drama/segment-state.js";
import { ensureProductionCanvas } from "../drama/production-canvas.js";
import { readSegmentStateRuntime, registerDramaProductionRoutes, studioSegmentQueueReader } from "../server/drama-production-routes.js";
import { compressStoredJsonText } from "../json-storage.js";
import { completeSegmentPromptWrite, markSegmentPromptRequested } from "../segment-prompt-events.js";
import { emptyEpisodeProduction } from "@basketikun/canvas-agent/drama/production-contract";

/** 真值 fixture：剧集绑定画布，两个 H3 Clip 分别对应两个 draft 段。 */
function fixture(t: TestContext) {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    db.upsertCanvasFolder({ id: "drama", name: "Drama", isDrama: true, createdAt: new Date().toISOString() });
    db.createCanvasProject({
        id: "canvas",
        nodes: [{ id: "h3", type: "minimax-h3", metadata: { segments: [
            { id: "clip-1", prompt: "手写提示词", promptCustom: true, productionClipProjection: { targetId: "E01-SEG01" }, status: "error", errorDetails: { code: "H3_CLIP_OCCUPIED", message: "被占用" }, inputOutdated: true, resultStorageKey: "", tailFrameContinuation: true, taskMode: "ref2va", segmentIndex: 3,
                referenceBindings: [
                    { label: "<Picture 1>", storageKey: "image:hero", order: 0 },
                    { label: "<Picture 2>", storageKey: "image:scene", ordinal: 1 },
                ] },
            { id: "clip-2", prompt: "LLM 提示词", promptCustom: false, productionClipProjection: { targetId: "E01-SEG02" }, status: "success", inputOutdated: false, resultStorageKey: "", tailFrameContinuation: false, taskMode: "t2va", referenceBindings: [] },
        ] } }],
        connections: [],
    });
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "E", synopsis: "", canvasId: "canvas" });
    const stores = createStores(db);
    const media1 = stores.media.store(Buffer.from("video-bytes-1"), { name: "v1.mp4", mimeType: "video/mp4", category: "output" });
    const media2 = stores.media.store(Buffer.from("video-bytes-2"), { name: "v2.mp4", mimeType: "video/mp4", category: "output" });
    const now = new Date().toISOString();
    // clip-1：已归档视频 + 日志 failed → 后处理失败，可重跑。
    db.createGenerationLog({
        projectId: "canvas", nodeId: "h3", segmentId: "clip-1", status: "failed", platform: "h3", model: "fixture",
        runtimeTaskId: "task-1", references: [], inputCounts: {}, startedAt: now, durationMs: 0,
        outputs: [{ url: `/media/${media1.storageKey}`, storageKey: media1.storageKey, mimeType: "video/mp4" }],
        params: {}, error: "尾帧回写失败",
    });
    // clip-2：日志 success 且结果已绑定 → alreadyReady，不可重跑。
    db.createGenerationLog({
        projectId: "canvas", nodeId: "h3", segmentId: "clip-2", status: "success", platform: "h3", model: "fixture",
        runtimeTaskId: "task-2", references: [], inputCounts: {}, startedAt: now, durationMs: 0,
        outputs: [{ url: `/media/${media2.storageKey}`, storageKey: media2.storageKey, mimeType: "video/mp4" }],
        params: {}, error: "",
    });
    db.applyCanvasProjectOperations("canvas", undefined, [{
        type: "update_h3_segment", nodeId: "h3", segmentId: "clip-2",
        patch: { status: "success", resultStorageKey: media2.storageKey },
    }], { runtimeWrite: true });
    const service = {
        storageDatabase: () => db,
        episodeInfo: (id: string) => ({ id, canvasId: id === "ep" ? "canvas" : null }),
    } as unknown as EpisodeProductionService;
    return { db, stores, media1, media2, service };
}

async function serveProduction(t: TestContext, db: BackendDatabase) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "segment-state-route-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const app = express();
    app.use(express.json());
    const prodService = new EpisodeProductionService(db, undefined, dir);
    registerDramaProductionRoutes(app, prodService);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as { port: number }).port;

    const url = `http://127.0.0.1:${port}/drama/episodes/ep/production`;
    return { service: prodService, url };
}

const clipOf = (db: BackendDatabase, id: string) =>
    ((db.getCanvasProject("canvas")!.nodes as Array<Record<string, any>>)[0].metadata.segments as Array<Record<string, any>>)
        .find(seg => seg.id === id)!;

test("promptCustom 实测：applyCanvasProjectOperations 写入并回读（含白名单/类型校验）", (t) => {
    const { db } = fixture(t);
    assert.equal(clipOf(db, "clip-1").promptCustom, true, "fixture 初始真值");

    // 与前端 saveSegmentPrompt(..., custom) 完全同一条写入路径：客户端来源 + update_h3_segment patch。
    const result = db.applyCanvasProjectOperations("canvas", undefined, [{
        type: "update_h3_segment", nodeId: "h3", segmentId: "clip-1", patch: { promptCustom: false },
    }], { operationId: "pc-write", source: { kind: "user" } });
    assert.equal(((result.project.nodes as Array<Record<string, any>>)[0].metadata.segments as Array<Record<string, any>>)[0].promptCustom, false);
    assert.equal(clipOf(db, "clip-1").promptCustom, false, "回读必须是写入值");

    // LLM 路：同一路径写回 false，再切回 true，验证两个方向都真实落库。
    db.applyCanvasProjectOperations("canvas", undefined, [{
        type: "update_h3_segment", nodeId: "h3", segmentId: "clip-2", patch: { promptCustom: true },
    }], { operationId: "pc-write-2", source: { kind: "user" } });
    assert.equal(clipOf(db, "clip-2").promptCustom, true, "手写改写应落 true");

    // 非 boolean 被 validateH3Edit 拦下，且整批无部分写入。
    assert.throws(() => db.applyCanvasProjectOperations("canvas", undefined, [{
        type: "update_h3_segment", nodeId: "h3", segmentId: "clip-1", patch: { promptCustom: "yes" },
    }], { operationId: "pc-bad" }), /promptCustom 必须为 boolean/);
    assert.equal(clipOf(db, "clip-1").promptCustom, false, "非法写入不得改动库");
});

test("readSegmentStateRuntime 从画布与生成日志派生 custom/videoReprocessable 真值", (t) => {
    const { service } = fixture(t);
    const runtime = readSegmentStateRuntime(service, "ep");
    assert.ok(runtime, "真库场景必须拿到运行态");
    assert.deepEqual(runtime.customSegments, { "E01-SEG01": true, "E01-SEG02": false });
    assert.deepEqual(runtime.reprocessableSegments, { "E01-SEG01": true, "E01-SEG02": false });

    // 无画布/无剧集 → 派生成 undefined，不抛错、不编造。
    const missing = {
        storageDatabase: () => service.storageDatabase(),
        episodeInfo: () => ({ id: "ep", canvasId: null }),
    } as unknown as EpisodeProductionService;
    const bare = readSegmentStateRuntime(missing, "ep");
    assert.equal(bare?.customSegments, undefined);
    assert.equal(bare?.reprocessableSegments, undefined);
});

test("selected video exposes actual archived resolution only when available", (t) => {
    const { service, db, media2 } = fixture(t);
    const read = () => readSegmentStateRuntime(service, "ep")?.clipStates?.["E01-SEG02"]?.selectedVideo;
    assert.equal(read()?.storageKey, media2.storageKey);
    assert.equal(read()?.dimensions, undefined);
    db.upsertMediaFile({ ...media2, width: 1600, height: 896 });
    assert.deepEqual(read()?.dimensions, { width: 1600, height: 896 });
    db.upsertMediaFile({ ...media2, width: 1600, height: null });
    assert.equal(read()?.dimensions, undefined);
});

test("readSegmentStateRuntime 采集画布段 clipStates 真值（status/errorDetails/绑定 storageKey/label/ordinal）", (t) => {
    const { service } = fixture(t);
    const runtime = readSegmentStateRuntime(service, "ep") as any;
    assert.deepEqual(runtime.clipStates["E01-SEG01"], {
        selectedVideo: { canvasRevision: 1, nodeId: "h3", segmentId: "clip-1", storageKey: "", state: "none" },
        status: "error",
        errorDetails: { code: "H3_CLIP_OCCUPIED", message: "被占用" },
        inputOutdated: true,
        tailFrameContinuation: true,
        taskMode: "ref2va",
        prompt: "手写提示词",
        referenceBindings: [
            { storageKey: "image:hero", label: "<Picture 1>", ordinal: 0 },
            { storageKey: "image:scene", label: "<Picture 2>", ordinal: 1 },
        ],
        segmentIndex: 3,
    }, "order 与 ordinal 都归一到 ordinal 真值，空 resultStorageKey 不编造，提示词真值原样下发");
    assert.deepEqual(runtime.clipStates["E01-SEG02"].referenceBindings, [], "空绑定数组是真值，保留");
    assert.deepEqual(runtime.bindingsBySegment["E01-SEG01"], runtime.clipStates["E01-SEG01"].referenceBindings, "bindingsBySegment 与 clipStates 同源");
    assert.equal(runtime.clipStates["E01-SEG02"].waitReason, undefined, "没有排队原因就不填");

    const bare = readSegmentStateRuntime({
        storageDatabase: () => service.storageDatabase(),
        episodeInfo: () => ({ id: "ep", canvasId: null }),
    } as unknown as EpisodeProductionService, "ep") as any;
    assert.equal(bare.clipStates, undefined, "无画布 → 不编造 clipStates");
});

test("current task wait and exact legacy log compatibility (TEXT and ICBR1)", (t) => {
    const { db, service } = fixture(t);
    const now = new Date().toISOString();
    // tasks.params_json：明文 JSON，按 Clip id 关联；空 waitReason 是拿到槽位后的真实清空态，不得回填。
    db.db.prepare("INSERT INTO tasks (id, kind, status, input_json, params_json, created_at, updated_at, project_id, node_id, segment_id) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run("task-wait-1", "canvas-video", "queued", "{}", JSON.stringify({ waitReason: "渠道并发已满（视频 · 并发 1，前面还有 1 个）" }), now, now, "canvas", "h3", "clip-1");
    db.db.prepare("INSERT INTO tasks (id, kind, status, input_json, params_json, created_at, updated_at, project_id, node_id, segment_id) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run("task-cleared-1", "canvas-video", "succeeded", "{}", JSON.stringify({ waitReason: "" }), now, now, "canvas", "h3", "clip-1");
    // Legacy logs may fill the absent field for the exact still-queued task only.
    db.db.prepare("INSERT INTO tasks (id, kind, status, input_json, params_json, created_at, updated_at, project_id, node_id, segment_id) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run("task-2", "canvas-video", "queued", "{}", "{}", now, now, "canvas", "h3", "clip-2");
    db.db.prepare("UPDATE generation_logs SET status='queued', params_json=? WHERE segment_id=?")
        .run(compressStoredJsonText(JSON.stringify({ waitReason: "渠道并发已满（视频 · 并发 2，前面还有 3 个）" })), "clip-2");
    db.applyCanvasProjectOperations("canvas", undefined, [
        { type: "update_h3_segment", nodeId: "h3", segmentId: "clip-1", patch: { status: "loading", runtimeTaskId: "task-wait-1" } },
        { type: "update_h3_segment", nodeId: "h3", segmentId: "clip-2", patch: { status: "loading", runtimeTaskId: "task-2" } },
    ], { runtimeWrite: true });

    const runtime = readSegmentStateRuntime(service, "ep") as any;
    assert.equal(runtime.clipStates["E01-SEG01"].waitReason, "渠道并发已满（视频 · 并发 1，前面还有 1 个）", "tasks 明文 waitReason 真值");
    assert.equal(runtime.clipStates["E01-SEG02"].waitReason, "渠道并发已满（视频 · 并发 2，前面还有 3 个）", "generation_logs ICBR1 waitReason 真值");
    assert.equal(runtime.customSegments["E01-SEG01"], true, "新增真值不破坏 custom");
    db.updateTask("task-2", { params: { waitReason: "" } });
    assert.equal(readSegmentStateRuntime(service, "ep")?.clipStates?.["E01-SEG02"].waitReason, undefined, "explicit clear suppresses the exact historical mirror");
    assert.equal(db.getGenerationLog((db.db.prepare("SELECT id FROM generation_logs WHERE segment_id='clip-2'").get() as { id: string }).id)?.params?.waitReason,
        "渠道并发已满（视频 · 并发 2，前面还有 3 个）", "read projection must not change retained evidence");
});

test("readSegmentStateRuntime 在画布段无绑定时从源段派生占位参考图（拆镜完成即挂图）", (t) => {
    const { db } = fixture(t);
    const now = new Date().toISOString();
    const draft = { director: { source: { segments: [], shots: [], asset_plan: [] }, assets: {}, artifacts: [] } } as Record<string, any>;
    (draft.director.source as Record<string, any>).segments = [{ id: "E01-SEG03", shot_ids: ["s3"], mode: "auto" }];
    (draft.director!.source as Record<string, any>).shots = [{ id: "s3", scene_id: "env-a", characters: ["char-a"], story_order: 0 }];
    (draft.director!.source as Record<string, any>).asset_plan = [
        { id: "asset-scene", asset_id: "asset-scene", entity_id: "env-a", kind: "scene", asset_name: "雪夜街道" },
        { id: "asset-char", asset_id: "asset-char", entity_id: "char-a", kind: "character", asset_name: "侠客" },
    ];
    db.db.prepare("INSERT INTO episode_productions (episode_id, revision, draft_json, published_json, updated_at) VALUES (?,?,?,?,?)")
        .run("ep", 1, compressStoredJsonText(JSON.stringify(draft)), null, now);
    const service = {
        storageDatabase: () => db,
        episodeInfo: (id: string) => ({ id, canvasId: id === "ep" ? "canvas" : null }),
        get: () => ({ draft }),
    } as unknown as EpisodeProductionService;
    const runtime = readSegmentStateRuntime(service, "ep") as any;
    const refs = runtime.bindingsBySegment?.["E01-SEG03"] || [];
    assert.equal(refs.length, 2, "源段 id 是 H3 targetId，占位绑定必须按它索引");
    assert.ok(refs.some((ref: any) => ref.assetId === "asset-scene" && ref.label === "<Picture 1>"));
    assert.ok(refs.some((ref: any) => ref.assetId === "asset-char" && ref.label === "<Picture 2>"));
});

test("制作稿 GET 和后台队列都展示共享画布当前图，不被分集缓存旧 key 带偏", async (t) => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const now = new Date().toISOString();
    db.upsertCanvasFolder({ id: "drama", name: "Drama", isDrama: true, createdAt: now });
    db.createCanvasProject({ id: "canvas", nodes: [], connections: [] });
    const shared = ensureProductionCanvas(db, "shared-assets", "drama").project;
    const archiveDir = fs.mkdtempSync(path.join(os.tmpdir(), "segment-shared-image-"));
    t.after(() => fs.rmSync(archiveDir, { recursive: true, force: true }));
    const imageFile = path.join(archiveDir, "shared.png");
    const bytes = Buffer.from("archived test image");
    fs.writeFileSync(imageFile, bytes);
    db.upsertMediaFile({storageKey: "image:shared-canonical", filePath: imageFile, mimeType:"image/png",
        bytes: bytes.length, width:8, height:8, durationMs:null, createdAt:now});
    db.applyCanvasProjectOperations(shared.id, undefined, [{ type: "add_node", id: "shared-char", nodeType: "character", title: "崇良",
        position: { x: 0, y: 0 }, metadata: { productionAssetId: "AC-CHAR", storageKey: "image:shared-canonical" } }], { runtimeWrite: true });
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "E", synopsis: "", canvasId: "canvas", createdAt: now, updatedAt: now });
    // The synchronizer creates a registered canonical ID; a productionAssetId
    // label alone does not prove identity. Keep the episode's different local ID.
    const canonical = db.listSharedAssetRecordsForProject(shared.id).find(row => row.metadata?.sharedAssetSource?.sourceNodeId === "shared-char")!;
    assert.ok(canonical);
    const draft = { ...emptyEpisodeProduction(), director: {
        schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "p", runtimeId: "r", version: "4.3.9" },
        sourceHash: "f".repeat(64), modules: {}, boundaries: [], shotInputs: {}, executionAuthorized: false, unresolved: [], workflow: {},
        source: { version: 2, prompt_assembly: { version: 2 }, ledger: { contract_version: 2 },
        segments: [{ id: "SEG", shot_ids: ["s1"], mode: "ref2va", referenceOverrides: {
            mode: "manual", order: [], disabled: [],
            additions: [{ id: "added", assetId: "AC-CHAR", label: "<Picture 3>", storageKey: "image:manual" }],
        } }],
        shots: [{ id: "s1", characters: [{ id: "char-a" }], scene_id: "" }],
        asset_plan: [{ id: "AC-CHAR", entity_id: "char-a", kind: "character", asset_name: "崇良",
            sharedSource: { dramaId: "drama", assetId: canonical.id, sourceProjectId: shared.id, sourceNodeId: "shared-char" } }] },
        assets: { "AC-CHAR": { version: "v1", status: "generated", storageKey: "image:stale-cache" } }, artifacts: [] } } as Record<string, any>;
    db.db.prepare("INSERT INTO episode_productions (episode_id,revision,draft_json,published_json,updated_at) VALUES (?,?,?,NULL,?)")
        .run("ep", 1, JSON.stringify(draft), now);
    const { service, url } = await serveProduction(t, db);
    const runtime = readSegmentStateRuntime(service, "ep", service.getForRead("ep")) as any;
    const refs = runtime.bindingsBySegment?.["SEG"] || [];
    assert.equal(refs.length, 2);
    assert.equal(refs[1].storageKey, "image:manual");
    assert.equal(refs[0].storageKey, "image:shared-canonical", "段卡缩略图取共享画布真图");
    assert.notEqual(refs[0].storageKey, "image:stale-cache");

    // 画布段已有旧绑定时同样要被共享 canonical 图覆盖（段卡与提交都认同一真值）。
    db.applyCanvasProjectOperations("canvas", undefined, [{ type: "add_node", id: "h3", nodeType: "minimax-h3", title: "H3",
        position: { x: 0, y: 0 }, metadata: { segments: [{ id: "clip", productionClipProjection: { targetId: "SEG" },
            referenceBindings: [
                { id: "rb", assetId: "AC-CHAR", label: "<Picture 1>", storageKey: "image:stale-cache" },
                { id: "look", assetId: "AC-CHAR", label: "<Picture 2>", storageKey: "image:outfit", pictureBindingId: "look-b" },
                { id: "added", assetId: "AC-CHAR", label: "<Picture 3>", storageKey: "image:manual" },
                { id: "pinned", assetId: "AC-CHAR", label: "<Picture 4>", storageKey: "image:pinned",
                    resultSelectionPolicy: { mode: "selected_result", resultId: "second" } },
            ] }] } }], { runtimeWrite: true });
    const before = db.db.prepare("SELECT total_changes() AS n").get()!.n;
    const response = await fetch(url);
    assert.equal(response.status, 200);
    const body = await response.json() as any;
    const state = body.production.draft.director.source.segments[0].state;
    const saved = clipOf(db, "clip").referenceBindings;
    assert.deepEqual(state.references, saved.map((row: any, index: number) => ({
        label: row.label, assetId: row.assetId, storageKey: index ? row.storageKey : "image:shared-canonical", sent: true,
    })), "自动槽跟随共享主图，保留画布登记的独立素材 ID 和选图");
    assert.deepEqual(state.references.map((row: any) => row.storageKey),
        ["image:shared-canonical", "image:outfit", "image:manual", "image:pinned"]);
    const queued = studioSegmentQueueReader(service).readEpisode("ep").segments[0];
    assert.deepEqual((queued.state as SegmentState).references, state.references);
    const runtime2 = readSegmentStateRuntime(service, "ep", service.getForRead("ep"));
    assert.equal(runtime2?.bindingsBySegment?.SEG?.[0].storageKey, "image:shared-canonical");
    assert.equal(runtime2?.clipStates?.SEG?.referenceBindings, runtime2?.bindingsBySegment?.SEG);

    // 旧快照不同槽位可能共用同一素材 ID；不能借取共享主图覆盖用户手选。
    const project = db.getCanvasProject("canvas")!;
    const clip = (project.nodes[0].metadata as any).segments[0];
    for (const binding of clip.referenceBindings) binding.assetId = "AC-CHAR";
    const legacy = readSegmentStateRuntime(service, "ep", service.getForRead("ep"), { project });
    assert.deepEqual(legacy?.bindingsBySegment?.SEG?.map(row => row.storageKey),
        ["image:shared-canonical", "image:outfit", "image:manual", "image:pinned"]);
    const unrelated = service.getForRead("ep");
    (unrelated.draft.director!.source.asset_plan as any[])[0].sharedSource.sourceNodeId = "different-node";
    const unmatched = readSegmentStateRuntime(service, "ep", unrelated, { project });
    assert.equal(unmatched?.bindingsBySegment?.SEG?.[0].storageKey, undefined, "来源身份不符时不能猜图或复活缓存");
    assert.deepEqual(unmatched?.bindingsBySegment?.SEG?.slice(1).map(row => row.storageKey),
        ["image:outfit", "image:manual", "image:pinned"], "错误共享身份不覆盖独立选择");
    const unregistered = service.getForRead("ep");
    (unregistered.draft.director!.source.asset_plan as any[])[0].sharedSource.assetId = "AC-CHAR";
    const noProof = readSegmentStateRuntime(service, "ep", unregistered, { project });
    assert.equal(noProof?.bindingsBySegment?.SEG?.[0].storageKey, undefined, "未登记的 productionAssetId 不是共享身份凭证");
    assert.equal(db.db.prepare("SELECT total_changes() AS n").get()!.n, before, "只读展示不能重写源稿、画布和历史");
    // Missing archive must block the automatic shared slot despite an old
    // valid-looking storageKey, while explicit independent snapshots survive.
    fs.unlinkSync(imageFile);
    const vanished = readSegmentStateRuntime(service, "ep", service.getForRead("ep"), { project });
    assert.equal(vanished?.bindingsBySegment?.SEG?.[0].storageKey, undefined);
    assert.deepEqual(vanished?.bindingsBySegment?.SEG?.slice(1).map(row => row.storageKey),
        ["image:outfit", "image:manual", "image:pinned"]);
    assert.equal(db.db.prepare("SELECT total_changes() AS n").get()!.n, before);
});

test("空 Clip 的拆镜占位也要遵守本段删图、手选和禁用，不复活已删的参考图", t => {
    const { service } = fixture(t);
    const source = {
        segments: [{ id: "E01-SEG02", shot_ids: ["s"], mode: "ref2va", referenceOverrides: {
            mode: "manual", order: ["manual"], disabled: ["manual"],
            excluded: [{ storageKey: "image:removed" }],
            additions: [{ id: "manual", label: "<Picture 1>", assetId: "added", storageKey: "image:added" }],
        } }],
        shots: [{ id: "s", characters: ["P"] }], asset_plan: [{ id: "A", entity_id: "P", kind: "character" }],
    };
    const draft = { director: { source, assets: { A: { storageKey: "image:removed" } } } };
    const runtime = readSegmentStateRuntime(service, "ep", { draft } as any);
    const state = withSegmentState({ draft }, runtime, "ep").draft.director.source.segments[0].state;
    assert.deepEqual(state.references, [
        { label: "<Picture 1>", assetId: "added", sent: false, missingReason: "参考图已禁用" },
    ]);
    assert.equal(state.request.referencesSent, 0);

    source.segments[0].referenceOverrides.additions = [];
    const noSelection = { director: { ...draft.director, artifacts: [
        { targetId: "E01-SEG02", references: [{ storageKey: "image:old-artifact" }] },
    ] } };
    const empty = readSegmentStateRuntime(service, "ep", { draft: noSelection } as any);
    assert.deepEqual(empty?.bindingsBySegment?.["E01-SEG02"], []);
    assert.deepEqual(withSegmentState({ draft: noSelection }, empty, "ep").draft.director.source.segments[0].state.references, []);
});

test("提示词已重写成功，缺画布仍读本集事件行，有画布也不再混入旧撰写任务", t => {
    const { db, service } = fixture(t);
    const id = "E01-SEG01";
    const revision = markSegmentPromptRequested(db.db, "ep", id, "current");
    assert.equal(completeSegmentPromptWrite(db.db, "ep", id, { expectedRevision: revision, ok: true }), true);
    db.db.prepare("INSERT INTO tasks (id, kind, status, input_json, params_json, created_at, updated_at, project_id, segment_id, error) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run("old", "canvas-text", "failed", "{}", "{}", "2026-01-01", "2026-01-01", "canvas", id, "旧错误");
    const before = db.db.prepare("SELECT total_changes() AS n").get()!.n;
    const draft = { director: { source: { segments: [{ id }] }, artifacts: [{ targetId: id, promptError: "旧编译失败" }] } };
    for (const queue of [{ project: null }, undefined]) {
        const runtime = readSegmentStateRuntime(service, "ep", { draft } as any, queue);
        const state = withSegmentState({ draft }, runtime, "ep").draft.director.source.segments[0].state;
        assert.equal(state.promptStatus, queue ? "ready" : "failed");
        if (!queue) assert.match(state.promptError, /当前画布上的提示词为空或不完整/);
        assert.equal(runtime?.promptWriteTasks?.[id], undefined);
    }
    assert.equal(db.db.prepare("SELECT total_changes() AS n").get()!.n, before);
});

test("route 派生 runtime 经 withSegmentState 下发到每段 state", (t) => {
    const { service } = fixture(t);
    const runtime = readSegmentStateRuntime(service, "ep");
    const production = {
        episodeId: "ep", revision: 1,
        draft: { director: { source: { segments: [{ id: "E01-SEG01" }, { id: "E01-SEG02" }] }, artifacts: [] } },
    };
    const out = withSegmentState(production, runtime, "ep");
    const segs = out.draft.director.source.segments as Array<Record<string, any>>;
    assert.equal(segs[0].state.custom, true, "手写提示词段下发 custom=true");
    assert.equal(segs[0].state.videoReprocessable, true, "后处理失败段下发 videoReprocessable=true");
    assert.equal(segs[1].state.custom, false, "LLM 段下发 custom=false");
    assert.equal(segs[1].state.videoReprocessable, false, "已就绪段下发 videoReprocessable=false");
    assert.equal((production.draft.director.source.segments as Array<Record<string, any>>)[0].state, undefined, "输入不被 mutate");
});

test("HTTP 端到端：GET 制作稿的每段 state 带 custom/videoReprocessable 真值", async (t) => {
    const { db } = fixture(t);
    const director = {
        schemaVersion: 1,
        engine: { commit: "a".repeat(40), patchVersion: "p", runtimeId: "r", version: "4.3.9" },
        source: {
            version: 2, prompt_assembly: { version: 2 }, ledger: { contract_version: 2 },
            segments: [{ id: "E01-SEG01", shot_ids: ["S1"], mode: "Ref2VA" }, { id: "E01-SEG02", shot_ids: ["S2"], mode: "T2VA" }],
        },
        sourceHash: "f".repeat(64), artifacts: [], assets: {}, modules: {}, boundaries: [], shotInputs: {},
        executionAuthorized: false, unresolved: [], workflow: {},
    };
    const draft = { ...emptyEpisodeProduction(), director };
    const now = new Date().toISOString();
    db.db.prepare("INSERT INTO episode_productions (episode_id, revision, draft_json, published_json, published_version, updated_at) VALUES (?,?,?,?,?,?)")
        .run("ep", 1, JSON.stringify(draft), JSON.stringify(draft), 1, now);

    const { service: prodService, url } = await serveProduction(t, db);
    const reads = t.mock.method(db, "getCanvasProject");
    const summary = await fetch(url + "?view=summary");
    assert.equal(summary.status, 200);
    await summary.json();
    assert.equal(reads.mock.callCount(), 0, "摘要没有段状态，不读取整张画布");
    const response = await fetch(url);
    assert.equal(response.status, 200);
    const body = await response.json() as Record<string, any>;
    assert.equal(body.ok, true);
    assert.equal(reads.mock.callCount(), 1, "运行状态与逐段后处理资格必须共用一次画布读取");
    const segs = body.production.draft.director.source.segments as Array<Record<string, any>>;
    assert.deepEqual(segs.map((s) => ({ id: s.id, custom: s.state?.custom, videoReprocessable: s.state?.videoReprocessable })), [
        { id: "E01-SEG01", custom: true, videoReprocessable: true },
        { id: "E01-SEG02", custom: false, videoReprocessable: false },
    ], "GET 响应必须把两门控真值下发到每段 state");
    const changesBefore = db.db.prepare("SELECT total_changes() AS n").get()!.n;
    const worker = studioSegmentQueueReader(prodService);
    const queueRow = (segment: Record<string, any>) => ({
        id: segment.id, promptStatus: segment.state.promptStatus, promptError: segment.state.promptError,
        videoStatus: segment.state.videoStatus, videoError: segment.state.videoError, waitReason: segment.state.waitReason,
    });
    const inputs = worker.readEpisode("ep");
    assert.deepEqual(inputs.segments.map(queueRow), segs.map(queueRow));
    assert.deepEqual([...inputs.canvasSegmentIds], [["E01-SEG01", "clip-1"], ["E01-SEG02", "clip-2"]]);
    assert.deepEqual(worker.listEpisodes("drama"), [{ id: "ep", episodeNumber: 1, canvasId: "canvas" }]);
    assert.throws(() => worker.readEpisode("missing"), /分集不存在/);
    assert.throws(() => worker.listEpisodes("missing"), /剧目不存在/);
    assert.equal(db.db.prepare("SELECT total_changes() AS n").get()!.n, changesBefore, "内部只读队列不得建任务或推进 revision");
    assert.equal(reads.mock.callCount(), 2, "内部队列也只读一次画布");

});

test("readSegmentStateRuntime 按段消费 canvas-text 撰写任务：failed/running 派生段 promptStatus 且不被 artifact 覆盖", (t) => {
    const { db, service } = fixture(t);
    const now = new Date().toISOString();
    // SEG01：最近撰写任务 failed（真实错误）；SEG02：running 且有一条更早的 succeeded——最近者胜。
    db.db.prepare("INSERT INTO tasks (id, kind, status, input_json, params_json, created_at, updated_at, project_id, segment_id, error) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run("pw-failed-1", "canvas-text", "failed", "{}", "{}", "2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z", "canvas", "E01-SEG01", "local is not ready (target fixture); switch or start it");
    db.db.prepare("INSERT INTO tasks (id, kind, status, input_json, params_json, created_at, updated_at, project_id, segment_id) VALUES (?,?,?,?,?,?,?,?,?)")
        .run("pw-ok-1", "canvas-text", "succeeded", "{}", "{}", "2026-01-01T00:00:00.000Z", "2026-01-01T01:00:00.000Z", "canvas", "E01-SEG02");
    db.db.prepare("INSERT INTO tasks (id, kind, status, input_json, params_json, created_at, updated_at, project_id, segment_id) VALUES (?,?,?,?,?,?,?,?,?)")
        .run("pw-run-1", "canvas-text", "running", "{}", "{}", now, now, "canvas", "E01-SEG02");

    const runtime = readSegmentStateRuntime(service, "ep") as any;
    assert.equal(runtime.promptWriteTasks["E01-SEG01"].status, "failed", "按段取最近撰写任务终态");
    assert.match(runtime.promptWriteTasks["E01-SEG01"].error, /local is not ready/);
    assert.equal(runtime.promptWriteTasks["E01-SEG02"].status, "running", "更晚的 running 压过更早 succeeded");

    const production = {
        episodeId: "ep", revision: 1,
        draft: { director: { source: { segments: [{ id: "E01-SEG01" }, { id: "E01-SEG02" }] }, artifacts: [
            // artifact 仍是旧 ready 快照：不得盖住撰写终态（刷新后假 ready 就是这个 bug）。
            { kind: "h3", targetId: "E01-SEG01", prompt: "旧稿", status: "ready", sourceHash: "f".repeat(64), receipt: { accepted: true } },
            { kind: "h3", targetId: "E01-SEG02", prompt: "旧稿", status: "stale", sourceHash: "0".repeat(64), receipt: {} },
        ] } },
    };
    (production.draft.director as any).sourceHash = "f".repeat(64);
    const out = withSegmentState(production, runtime, "ep");
    const segs = out.draft.director.source.segments as Array<Record<string, any>>;
    assert.equal(segs[0].state.promptStatus, "failed", "撰写失败派生段 failed，刷新后不回落 artifact ready");
    assert.match(segs[0].state.promptError, /local is not ready/, "段 state 必须带真实失败原因供段卡显示");
    assert.equal(segs[1].state.promptStatus, "running", "撰写进行中派生段 running，段卡忙碌与底部计数同源");
});

test("current child and explicit channel-slot clearing beat cancelled attempts and historic logs", (t) => {
    const { db, service } = fixture(t);
    const task = (id: string, status: string, params: Record<string, unknown>) => db.db.prepare(
        "INSERT INTO tasks (id,kind,status,input_json,params_json,created_at,updated_at,project_id,node_id,segment_id) VALUES (?, 'canvas-video', ?, '{}', ?, ?, ?, 'canvas','h3','clip-1')",
    ).run(id, status, compressStoredJsonText(JSON.stringify(params)), "2026-01-01", "2026-01-01");
    task("abandoned", "cancelled", { waitReason: "old attempt still has a wait" });
    task("current-child", "queued", { waitReason: "current channel slot" });
    db.applyCanvasProjectOperations("canvas", undefined, [{ type: "update_h3_segment", nodeId: "h3", segmentId: "clip-1",
        patch: { status: "loading", runtimeTaskId: "current-child" }, patchDelete: ["errorDetails"] }], { runtimeWrite: true });
    const live = () => readSegmentStateRuntime(service, "ep")!.clipStates!["E01-SEG01"];
    assert.equal(live().waitReason, "current channel slot");
    db.updateTask("current-child", { status: "running", params: { waitReason: "" } });
    db.db.prepare("UPDATE generation_logs SET params_json=? WHERE segment_id='clip-1'").run(JSON.stringify({ waitReason: "late history must not come back" }));
    assert.equal(live().waitReason, undefined);
    db.updateTask("current-child", { status: "cancelled", params: { waitReason: "not cleared on cancellation" } });
    assert.equal(live().waitReason, undefined);
    assert.equal(live().status, "cancelled", "a late loading projection is not the task’s terminal truth");
});

test("queued multi-Clip parent uses only its frozen plans and ignores a late child of a cancelled run", (t) => {
    const { db, service } = fixture(t);
    const plan = [{ nodeId: "h3", segmentId: "clip-1" }];
    const task = db.createTask("parent-current", "canvas-h3-run", { projectId: "canvas", nodeIds: ["h3"], runPlan: { plans: plan } }, { waitReason: "parent slot" });
    db.updateTask(task.id, { result: { plans: plan } });
    db.applyCanvasProjectOperations("canvas", undefined, [
        { type: "update_node", id: "h3", metadata: { runtimeTaskId: task.id } },
    ], { runtimeWrite: true });
    const view = () => readSegmentStateRuntime(service, "ep")!.clipStates!;
    assert.equal(view()["E01-SEG01"].execution?.status, "queued");
    assert.equal(view()["E01-SEG01"].waitReason, "parent slot");
    assert.equal(view()["E01-SEG02"].execution, undefined);
    assert.equal(view()["E01-SEG02"].waitReason, undefined);

    db.createTask("late-child", "canvas-video", { projectId: "canvas" }, {
        parentTaskId: task.id, canvasBinding: { projectId: "canvas", nodeId: "h3", segmentId: "clip-1" }, waitReason: "late wait",
    });
    db.applyCanvasProjectOperations("canvas", undefined, [{ type: "update_h3_segment", nodeId: "h3", segmentId: "clip-1",
        patch: { status: "loading", runtimeTaskId: "late-child", parentTaskId: task.id } }], { runtimeWrite: true });
    db.updateTask(task.id, { status: "cancelled" });
    db.updateTask("late-child", { status: "running" });
    assert.equal(view()["E01-SEG01"].execution?.taskId, task.id);
    assert.equal(view()["E01-SEG01"].execution?.status, "cancelled");
    assert.equal(view()["E01-SEG01"].waitReason, undefined);
});

test("formal batch receipt recovers an exact waiting target without node runtime hints", (t) => {
    const { db, service } = fixture(t);
    const parent = db.createTask("submitted-run-task", "canvas-h3-run", { projectId: "canvas", nodeId: "h3" }, { waitReason: "submitted queue" });
    db.updateTask(parent.id, { result: { plans: [{ nodeId: "h3", segmentId: "clip-1" }, { nodeId: "h3", segmentId: "clip-2" }] } });
    db.db.prepare(`INSERT INTO episode_production_batches
        (run_id,episode_id,idempotency_key,request_hash,version,source_revision,status,targets_json,plan_json,settings_json,submitted_json,created_at,updated_at)
        VALUES ('formal-run','ep','op','hash',1,0,'running','["segment:E01-SEG02"]','{}','{}',?,'2026-01-01','2026-01-01')`)
        .run(JSON.stringify([{ kind: "h3", id: "segment:E01-SEG02", taskId: parent.id, projectId: "canvas", nodeId: "h3", segmentId: "clip-2" }]));
    const view = () => readSegmentStateRuntime(service, "ep")!.clipStates!;
    assert.equal(view()["E01-SEG01"].execution, undefined, "run submission cannot carry another planned target");
    assert.deepEqual(view()["E01-SEG02"].execution, { taskId: parent.id, parentTaskId: parent.id, runId: "formal-run", status: "queued", waitReason: "submitted queue" });
    db.db.prepare("UPDATE episode_production_batches SET status='retired' WHERE run_id='formal-run'").run();
    assert.equal(view()["E01-SEG02"].execution, undefined, "retained run receipts must not stand in for the current run");
    assert.match(String(db.db.prepare("SELECT submitted_json FROM episode_production_batches WHERE run_id='formal-run'").get()?.submitted_json), /submitted-run-task/);
});

test("production detail and its in-process queue share one live execution; published stays historical", async (t) => {
    const { db } = fixture(t);
    const draft = {
        ...emptyEpisodeProduction(),
        director: {
            schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "test", runtimeId: "test", version: "test" },
            sourceHash: "f".repeat(64), modules: {}, boundaries: [], shotInputs: {}, executionAuthorized: false, unresolved: [], workflow: {},
            source: { version: 2, prompt_assembly: { version: 2 }, ledger: { contract_version: 2 }, shots: [],
                segments: [{ id: "E01-SEG01", shot_ids: ["s1"], mode: "T2VA" }, { id: "E01-SEG02", shot_ids: ["s2"], mode: "T2VA" }] },
            assets: {}, artifacts: [],
        },
    };
    const frozen = JSON.stringify(draft);
    db.db.prepare(`INSERT INTO episode_productions (episode_id,revision,draft_json,published_json,published_version,updated_at)
        VALUES ('ep',1,?,?,1,'2026-01-01')`).run(frozen, frozen);
    db.createTask("actual-clip", "canvas-video", { projectId: "canvas", nodeId: "h3", segmentId: "clip-1" }, { waitReason: "exact channel slot" });
    db.createTask("foreign-clip", "canvas-video", { projectId: "other-canvas", nodeId: "h3", segmentId: "clip-2" }, { waitReason: "same clip ID, other canvas" });
    db.applyCanvasProjectOperations("canvas", undefined, [
        { type: "update_h3_segment", nodeId: "h3", segmentId: "clip-1", patch: { status: "loading", runtimeTaskId: "actual-clip" } },
        { type: "update_h3_segment", nodeId: "h3", segmentId: "clip-2", patch: { status: "loading", runtimeTaskId: "foreign-clip" } },
    ], { runtimeWrite: true });
    const { service, url } = await serveProduction(t, db);
    const read = async () => {
        const response = await fetch(url);
        assert.equal(response.status, 200);
        const { production } = await response.json() as any;
        const segments = production.draft.director.source.segments;
        const execution = ({ videoTaskId, videoStatus, waitReason }: any) => ({ videoTaskId, videoStatus, waitReason });
        assert.deepEqual(segments.map((segment: any) => execution(segment.state)),
            studioSegmentQueueReader(service).readEpisode("ep").segments.map(segment => execution(segment.state)));
        assert.equal(segments[1].state.waitReason, undefined);
        assert.equal(segments[1].state.videoTaskId, undefined);
        assert.equal(segments[1].state.videoStatus, "history_only", "foreign task ID cannot keep a ghost active projection or promote its archive");
        const published = production.published.director.source.segments[0].state;
        assert.equal(published.videoTaskId, undefined);
        assert.equal(published.waitReason, undefined);
        return segments[0].state;
    };
    const waiting = await read();
    assert.equal(waiting.videoTaskId, "actual-clip");
    assert.equal(waiting.videoStatus, "queued");
    assert.equal(waiting.waitReason, "exact channel slot");
    db.updateTask("actual-clip", { status: "cancelled", params: { waitReason: "retained cancelled wait" } });
    const cancelled = await read();
    assert.equal(cancelled.videoStatus, "cancelled");
    assert.equal(cancelled.waitReason, undefined);
    assert.deepEqual({ ...(db.db.prepare("SELECT draft_json, published_json FROM episode_productions WHERE episode_id='ep'").get() || {}) },
        { draft_json: frozen, published_json: frozen });
});

test("detail, queue and live Clip summary resolve one active carrier, never a copy from another owner or archive", async t => {
    const { db, media2 } = fixture(t);
    const draft = { ...emptyEpisodeProduction(), director: {
        schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "p", runtimeId: "r", version: "4.3.9" },
        source: { version: 2, prompt_assembly: { version: 2 }, ledger: { contract_version: 2 },
            segments: [{ id: "E01-SEG01", shot_ids: ["S1"], mode: "Ref2VA" }, { id: "E01-SEG02", shot_ids: ["S2"], mode: "T2VA" }] },
        sourceHash: "f".repeat(64), artifacts: [], assets: {}, modules: {}, boundaries: [], shotInputs: {},
        executionAuthorized: false, unresolved: [], workflow: {},
    } };
    const frozen = JSON.stringify(draft);
    db.db.prepare("INSERT INTO episode_productions (episode_id,revision,draft_json,published_json,published_version,updated_at) VALUES ('ep',1,?,?,1,'2026-01-01')")
        .run(frozen, frozen);
    const copy = (id: string, targetId: string, metadata: Record<string, unknown>) => ({
        type: "add_node" as const, id, nodeType: "minimax-h3", title: id, position: { x: 0, y: 0 },
        metadata: { ...metadata, segments: [{ id: id + "-clip", productionClipProjection: { targetId }, prompt: id,
            promptCustom: true, status: "error", errorDetails: id, resultStorageKey: "video:" + id,
            referenceBindings: [{ label: id, storageKey: "image:" + id }] }] },
    });
    const owner = { productionOwnerKind: "episode", productionOwnerId: "ep" };
    db.applyCanvasProjectOperations("canvas", undefined, [
        copy("archive", "E01-SEG02", { ...owner, productionArchiveLabel: "原视频归档" }),
        copy("wrong-kind", "E01-SEG02", { ...owner, productionOwnerKind: "canvas" }),
        copy("previous-episode", "E01-SEG02", { ...owner, productionOwnerId: "elsewhere" }),
        copy("contested", "E01-SEG01", owner),
        copy("deleted", "E01-SEG99", owner),
    ], { runtimeWrite: true });
    const { service, url } = await serveProduction(t, db);
    const changes = () => db.db.prepare("SELECT total_changes() AS n").get()!.n;
    const before = changes();
    const detail = await (await fetch(url)).json() as any;
    const queue = studioSegmentQueueReader(service).readEpisode("ep");
    for (const segments of [detail.production.draft.director.source.segments, queue.segments]) {
        const [contested, live] = segments.map((segment: any) => segment.state);
        assert.equal(live.videoStatus, "unverified");
        assert.equal(live.selectedVideo.storageKey, media2.storageKey);
        assert.equal(live.videoError, undefined);
        assert.equal(live.custom, false);
        assert.deepEqual(live.references, []);
        assert.equal(contested.videoStatus, undefined);
        assert.equal(contested.custom, undefined);
        assert.deepEqual(contested.references, []);
    }
    assert.deepEqual([...queue.canvasSegmentIds], [["E01-SEG02", "clip-2"]]);
    const summary = await (await fetch(url + "/clip-videos/current")).json() as any;
    assert.equal(summary.promptReady, 1);
    assert.equal(summary.clipVideos[0].outputState, "unverified");
    assert.deepEqual(summary.clipVideos.map((row: any) => [row.clipId, row.storageKey]), [["E01-SEG02", media2.storageKey]]);
    assert.equal(changes(), before, "no write to archived nodes, draft or historical snapshot");
    draft.director.source.segments = [];
    db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id='ep'").run(JSON.stringify(draft));
    assert.deepEqual(await (await fetch(url + "/clip-videos/current")).json(), { ok: true, clipVideos: [], promptReady: 0 });
    assert.equal(db.db.prepare("SELECT published_json FROM episode_productions WHERE episode_id='ep'").get()!.published_json, frozen);
});

const validPrompt = (name: string) => `subject_definitions:
演员甲

summary:
${name}

retention_analysis:
N/A

detailed_description:
演员甲隔门等候。

overall_soundscape:
脚步声

non_diegetic_music:
N/A`;

test("直写模型成功不等于正文已写入；空/残稿不推进，重试只写目标 Clip", t => {
    const { db } = fixture(t);
    const s1 = "E01-SEG01", s2 = "E01-SEG02";
    const write = (id: string, prompt: string, promptWriteTaskId?: string, custom = false) => ({
        type: "update_h3_segment", nodeId: "h3", segmentId: id,
        ...(promptWriteTaskId ? { promptWriteTaskId } : {}),
        patch: { prompt, promptCustom: custom },
    });
    db.applyCanvasProjectOperations("canvas", undefined, [write("clip-1", "", undefined, true), write("clip-2", validPrompt("原有效正文"), undefined, true)]);
    const promptRow = (id: string) => db.db.prepare("SELECT prompt_status, prompt_error, task_id FROM episode_segment_prompt_states WHERE episode_id='ep' AND segment_id=?").get(id)!;
    const jobRow = (id: string) => db.db.prepare("SELECT status, error FROM drama_pipeline_jobs WHERE task_id=?").get(id)!;
    const submit = (target: string, taskId: string) => db.createTask(taskId, "canvas-text", { projectId: "canvas", segmentId: target }, {});
    const done = (id: string, text: string) => db.updateTask(id, { status: "succeeded", result: { texts: [{ content: text }] } });

    submit(s1, "empty");
    done("empty", "  ");
    assert.equal(clipOf(db, "clip-1").prompt, "");
    assert.equal(promptRow(s1).prompt_status, "failed");
    assert.match(String(promptRow(s1).prompt_error), /没有返回提示词/);
    assert.equal(jobRow("empty").status, "failed");

    submit(s2, "partial");
    done("partial", "subject_definitions:\n演员甲\n\nsummary:\n未写完\n\n[detailed_description_placeholder]");
    assert.equal(promptRow(s2).prompt_status, "failed");
    assert.match(String(promptRow(s2).prompt_error), /PROMPT_INCOMPLETE_H3_SIX_SECTION/);
    assert.equal(jobRow("partial").status, "failed");
    assert.equal(clipOf(db, "clip-2").prompt, validPrompt("原有效正文"));

    submit(s1, "old");
    submit(s1, "fresh");
    done("old", validPrompt("迟到旧稿"));
    assert.equal(promptRow(s1).prompt_status, "queued");
    assert.equal(promptRow(s1).task_id, "fresh");
    done("fresh", validPrompt("新稿"));
    assert.equal(promptRow(s1).prompt_status, "failed");
    assert.match(String(promptRow(s1).prompt_error), /尚未写回/);
    // A mixed batch cannot credit a write for another segment or leave a partial commit.
    assert.throws(() => db.applyCanvasProjectOperations("canvas", undefined, [
        write("clip-1", validPrompt("新稿"), "fresh"),
        write("clip-2", validPrompt("错误归属"), "fresh"),
    ]), { code: "PROMPT_WRITE_STALE" });
    assert.equal(clipOf(db, "clip-1").prompt, "");
    assert.equal(clipOf(db, "clip-2").prompt, validPrompt("原有效正文"));
    assert.equal(jobRow("fresh").status, "failed");
    assert.throws(() => db.applyCanvasProjectOperations("canvas", undefined, [write("clip-1", validPrompt("迟到旧稿"), "old")]), { code: "PROMPT_WRITE_STALE" });
    assert.throws(() => db.applyCanvasProjectOperations("canvas", undefined, [write("clip-1", "", "fresh")]), { code: "PROMPT_INCOMPLETE_H3_SIX_SECTION" });
    db.applyCanvasProjectOperations("canvas", undefined, [write("clip-1", validPrompt("新稿"), "fresh")]);
    assert.equal(promptRow(s1).prompt_status, "ready");
    assert.equal(jobRow("fresh").status, "succeeded");
    assert.equal(clipOf(db, "clip-1").prompt, validPrompt("新稿"));
    assert.equal(clipOf(db, "clip-2").prompt, validPrompt("原有效正文"));
    // Same operationId replay is handled by the receipt; a different
    // operation ID must not let the same task rewrite completed content.
    assert.throws(() => db.applyCanvasProjectOperations("canvas", undefined, [
        write("clip-1", validPrompt("同任务迟到改稿"), "fresh"),
    ]), { code: "PROMPT_WRITE_STALE" });
    db.applyCanvasProjectOperations("canvas", undefined, [write("clip-1", validPrompt("新稿"), "fresh")]);
    submit(s1, "model-before-manual");
    done("model-before-manual", validPrompt("旧模型稿"));
    db.applyCanvasProjectOperations("canvas", undefined, [write("clip-1", validPrompt("手动保存"), undefined, true)]);
    assert.equal(promptRow(s1).task_id, null);
    assert.equal(promptRow(s1).prompt_status, "ready");
    for (const id of ["model-before-manual", undefined]) {
        assert.throws(() => db.applyCanvasProjectOperations("canvas", undefined, [
            write("clip-1", validPrompt("旧模型稿"), id),
        ]), { code: "PROMPT_WRITE_STALE" });
    }
    assert.equal(clipOf(db, "clip-1").prompt, validPrompt("手动保存"));
    assert.equal(promptRow(s2).prompt_status, "failed");
});

test("浏览器渠道认领完成后直接写入制作台对应的 H3 Clip", t => {
    const { db, stores } = fixture(t);
    const events = new BackendEventBus();
    const text = new CanvasTextDispatcher({ url: "http://unused.local" } as never, stores, async () => {
        throw new Error("fixture must not contact a provider");
    });
    const dispatcher = new CanvasBrowserScriptDispatcher(stores, events, text);
    const { taskId } = dispatcher.start({
        mode: "text", model: "fixture", projectId: "canvas", segmentId: "E01-SEG01",
        prompt: "fixture", params: { studioPromptTarget: { nodeId: "h3", clipId: "clip-1", sourceHash: "" } },
    }, "return 'fixture'");
    const { claimToken } = dispatcher.claim(taskId, "fixture-worker");
    const prompt = validPrompt("浏览器渠道正文");
    const done = dispatcher.complete(taskId, "fixture-worker", { texts: [prompt] }, claimToken);
    assert.equal((done.result?.studioPromptWriteback as { ok: boolean }).ok, true);
    assert.equal(clipOf(db, "clip-1").prompt, prompt);
    assert.equal(clipOf(db, "clip-2").prompt, "LLM 提示词");
});

test("制作台文本任务在后端写回正式 H3 段，浏览器不必再提交保存", t => {
    const { db } = fixture(t);
    const target = { nodeId: "h3", clipId: "clip-1", sourceHash: "" };
    const submit = (id: string, kind = "canvas-text", studioPromptTarget = target) => db.createTask(id, kind, {
        mode: "text", projectId: "canvas", segmentId: "E01-SEG01", params: { studioPromptTarget },
    }, {});
    const done = (id: string, text: string) => db.updateTask(id, { status: "succeeded", result: { texts: [{ content: text }] } });
    const state = () => db.db.prepare("SELECT prompt_status, prompt_error, task_id FROM episode_segment_prompt_states WHERE episode_id='ep' AND segment_id='E01-SEG01'").get()!;

    assert.throws(() => submit("wrong-target", "canvas-text", { ...target, clipId: "clip-2" }), { code: "PROMPT_WRITE_STALE" });
    assert.equal(db.getTask("wrong-target"), null, "定位失败应在创建任务、调用模型之前发生");
    assert.equal(clipOf(db, "clip-2").prompt, "LLM 提示词");

    for (const kind of ["canvas-text", "canvas-browser-script"]) {
        const id = submit(kind, kind).id;
        db.updateTask(id, { status: "running" });
        const before = db.getCanvasProject("canvas")!.revision;
        const prompt = validPrompt(kind);
        const completed = done(id, prompt);
        assert.equal(completed.status, "succeeded");
        assert.deepEqual(completed.result?.studioPromptWriteback, {
            ok: true, operationId: `studio-segment-prompt:${id}`, revision: Number(before) + 1,
        });
        assert.equal(clipOf(db, "clip-1").prompt, prompt);
        assert.equal(clipOf(db, "clip-2").prompt, "LLM 提示词");
        assert.equal(state().prompt_status, "ready");
        assert.equal(state().task_id, id);
        db.updateTask(id, { status: "succeeded" });
        assert.equal(db.getCanvasProject("canvas")!.revision, Number(before) + 1, "重复终态不会写第二次");
    }

    const previous = clipOf(db, "clip-1").prompt;
    submit("partial-studio");
    const partial = done("partial-studio", "subject_definitions:\n演员甲");
    assert.equal((partial.result?.studioPromptWriteback as { ok: boolean }).ok, false);
    assert.match(String(state().prompt_error), /PROMPT_INCOMPLETE_H3_SIX_SECTION/);
    assert.equal(clipOf(db, "clip-1").prompt, previous);

    submit("superseded");
    submit("new-attempt");
    const stale = done("superseded", validPrompt("迟到结果"));
    assert.equal((stale.result?.studioPromptWriteback as { ok: boolean }).ok, false);
    assert.equal(state().task_id, "new-attempt");
    assert.equal(state().prompt_status, "queued");
    assert.equal(clipOf(db, "clip-1").prompt, previous);

    const manual = validPrompt("人工稿");
    db.applyCanvasProjectOperations("canvas", undefined, [{
        type: "update_h3_segment", nodeId: "h3", segmentId: target.clipId, patch: { prompt: manual, promptCustom: true },
    }]);
    const late = done("new-attempt", validPrompt("不要覆盖人工稿"));
    assert.equal((late.result?.studioPromptWriteback as { ok: boolean }).ok, false);
    assert.equal(clipOf(db, "clip-1").prompt, manual);
    assert.equal(state().prompt_status, "ready");
});

test("Studio scene aliases are paired with the submission compiler's current keys, not stale snapshots", t => {
    const { db, service } = fixture(t);
    const left = "image:left", right = "image:right", sha256 = "a".repeat(64);
    const scene = (id: string, storageKey: string) => ({
        id, assetId: id, label: id, role: "scene", mediaType: "image", usage: "reference", enabled: true, storageKey,
    });
    const bindings = [scene("river", "image:old-left"), scene("river-copy", "image:old-right")];
    db.applyCanvasProjectOperations("canvas", undefined, [{
        type: "update_h3_segment", nodeId: "h3", segmentId: "clip-1",
        patch: { prompt: "河道 <Picture 1> <Picture 2>", referenceBindings: bindings },
    }], { runtimeWrite: true });
    const project = db.getCanvasProject.bind(db);
    t.mock.method(db, "getCanvasProject", (id: string) => ({
        ...project(id),
        referenceCatalog: [scene("river", left), scene("river-copy", right)],
    }));
    t.mock.method(db, "getMediaFile", (key: string) => key === left || key === right ? { sha256 } : undefined);

    const runtime = readSegmentStateRuntime(service, "ep");
    const state = runtime?.clipStates?.["E01-SEG01"];
    assert.deepEqual({ ...state?.sceneSubmission?.aliases }, { "river-copy": "river" });
    assert.deepEqual(state?.sceneSubmission?.ordinals, { river: 1 });
    assert.match(state?.sceneSubmission?.inputHash || "", /^[a-f0-9]{64}$/);
    assert.deepEqual(runtime?.bindingsBySegment?.["E01-SEG01"].map(binding => binding.storageKey), [left, right]);
    assert.deepEqual(clipOf(db, "clip-1").referenceBindings.map((binding: { storageKey: string }) => binding.storageKey), ["image:old-left", "image:old-right"]);
});

test("Studio settles model text with frame-owned headers while retaining the original provider receipt", t => {
    const { db } = fixture(t);
    const source = { fps_num: 24000, fps_den: 1001, shots: [{ id: "a", duration_frames: 72 }, { id: "b", duration_frames: 48 }],
        segments: [{ id: "E01-SEG01", shot_ids: ["b", "a"] }] };
    const hash = "b".repeat(64);
    db.db.prepare("INSERT INTO episode_productions (episode_id,revision,draft_json,updated_at) VALUES ('ep',1,?,'2026-01-01')")
        .run(JSON.stringify({ director: { source, sourceHash: hash } }));
    const target = { nodeId: "h3", clipId: "clip-1", sourceHash: hash };
    const settle = (id: string, raw: string) => {
        db.createTask(id, "canvas-text", { mode: "text", projectId: "canvas", segmentId: "E01-SEG01", params: { studioPromptTarget: target } }, {});
        db.updateTask(id, { status: "running" });
        return db.updateTask(id, { status: "succeeded", result: { texts: [{ content: raw }] } });
    };
    const raw = validPrompt("window").replace("演员甲隔门等候。", "[Shot 1] Rain falls.\n[Shot 2] The gate opens.");
    const saved = settle("in-shot-author", raw);
    assert.equal((saved.result?.studioPromptWriteback as { ok: boolean }).ok, true);
    assert.deepEqual(saved.result?.texts, [{ content: raw }], "keep paid raw output separate");
    const canonical = clipOf(db, "clip-1").prompt;
    assert.equal(canonical, raw.replace("[Shot 1]", "[Shot 1] 0–2.002s —").replace("[Shot 2]", "[Shot 2] 2.002–5.005s —"));
    const invalid = settle("wrong-cut", raw.replace("[Shot 2]", "[Shot 2] 1–5s"));
    assert.match(String((invalid.result?.studioPromptWriteback as { error: string }).error), /CLIP_SHOT_SCHEDULE_MISMATCH/);
    assert.equal(clipOf(db, "clip-1").prompt, canonical);
    assert.equal(clipOf(db, "clip-2").prompt, "LLM 提示词");
});

test("current H3 batch only marks pending members waiting and never revives completed siblings", t => {
    const {db,service}=fixture(t);
    const plans=[{nodeId:"h3",segmentId:"clip-1"},{nodeId:"h3",segmentId:"clip-2"}];
    db.createTask("batch-current","canvas-h3-run",{projectId:"canvas",runPlan:{plans}},{});
    db.updateTask("batch-current",{status:"running",result:{plans}});
    db.applyCanvasProjectOperations("canvas",undefined,[{type:"update_node",id:"h3",metadata:{runtimeTaskId:"batch-current"}}],{runtimeWrite:true});
    const view=()=>readSegmentStateRuntime(service,"ep")!.clipStates!;
    assert.equal(view()["E01-SEG01"].execution?.status,"queued");
    assert.equal(view()["E01-SEG02"].execution?.status,"queued");
    db.createTask("child-current","canvas-video",{projectId:"canvas",nodeId:"h3",segmentId:"clip-1"},{parentTaskId:"batch-current"});
    db.updateTask("child-current",{status:"running"});
    db.applyCanvasProjectOperations("canvas",undefined,[{type:"update_h3_segment",nodeId:"h3",segmentId:"clip-1",patch:{runtimeTaskId:"child-current",parentTaskId:"batch-current",status:"loading"}}],{runtimeWrite:true});
    assert.equal(view()["E01-SEG01"].execution?.status,"running");
    assert.equal(view()["E01-SEG02"].execution?.status,"queued");
    db.addTaskEvent("batch-current","clip_completed",{nodeId:"h3",segmentId:"clip-1",childTaskId:"child-current"});
    db.updateTask("batch-current",{result:{plans,confirmation:{cursor:1}}});
    db.updateTask("child-current",{status:"succeeded"});
    db.applyCanvasProjectOperations("canvas",undefined,[{type:"update_h3_segment",nodeId:"h3",segmentId:"clip-1",patch:{runtimeTaskId:"",parentTaskId:"",status:"success"}}],{runtimeWrite:true});
    assert.equal(view()["E01-SEG01"].execution,undefined);
    assert.equal(view()["E01-SEG02"].execution?.status,"queued");
    db.updateTask("batch-current",{status:"cancelled"});
    assert.equal(view()["E01-SEG02"].execution,undefined);
});

test("execution-only 执行读取对漂移的手写正文一次回章；编译正文保持过期", async (t) => {
    const { db } = fixture(t);
    const draft = { ...emptyEpisodeProduction(), director: {
        schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "p", runtimeId: "r", version: "4.3.9" },
        sourceHash: "e".repeat(64), modules: {}, boundaries: [], shotInputs: {}, executionAuthorized: false, unresolved: [], workflow: {},
        source: { version: 2, prompt_assembly: { version: 2 }, ledger: { contract_version: 2 }, shots: [],
            segments: [{ id: "E01-SEG01", shot_ids: ["s1"], mode: "T2VA" }, { id: "E01-SEG02", shot_ids: ["s2"], mode: "T2VA" }] },
        assets: {}, artifacts: [] } };
    db.db.prepare("INSERT INTO episode_productions (episode_id,revision,draft_json,updated_at) VALUES ('ep',1,?,'2026-01-01')")
        .run(JSON.stringify(draft));
    db.applyCanvasProjectOperations("canvas", undefined, [
        { type: "update_h3_segment", nodeId: "h3", segmentId: "clip-1", patch: { promptSourceHash: "d".repeat(64), referenceBindings: [] } },
        { type: "update_h3_segment", nodeId: "h3", segmentId: "clip-2", patch: { promptSourceHash: "d".repeat(64), referenceBindings: [] } },
    ], { runtimeWrite: true });
    // 状态行路径：输入变更把两段都落成 stale（有正文无归属任务），与哈希漂移并存。
    for (const segmentId of ["E01-SEG01", "E01-SEG02"]) {
        db.db.prepare("INSERT INTO episode_segment_prompt_states (episode_id,segment_id,prompt_status,prompt_error,prompt_revision,input_hash,task_id,updated_at) VALUES (?,?,'stale',NULL,1,'',NULL,'2026-01-01')")
            .run("ep", segmentId);
    }
    const { service } = await serveProduction(t, db);
    const reader = studioSegmentQueueReader(service);
    const passive = reader.readPromptInputs("ep");
    assert.equal(passive.get("E01-SEG01")?.promptStatus, "stale", "被动读取仍显示漂移");
    const executed = reader.readPromptInputs("ep", undefined, true);
    assert.equal(executed.get("E01-SEG01")?.promptStatus, "ready", "手写正文：提交即确认（状态行 ready 优先于派生 stale）");
    assert.equal(typeof executed.get("E01-SEG01")?.executionFingerprint, "string", "回章后执行指纹可用");
    assert.equal(executed.get("E01-SEG02")?.promptStatus, "stale", "编译正文不自动确认");
    assert.equal(clipOf(db, "clip-1").promptSourceHash, "e".repeat(64), "回章写到当前源哈希");
    assert.equal(clipOf(db, "clip-2").promptSourceHash, "d".repeat(64), "编译段哈希不动");
    assert.equal(clipOf(db, "clip-1").prompt, "手写提示词", "正文一字不改");
    const stateOf = (segmentId: string) => db.db.prepare("SELECT prompt_status FROM episode_segment_prompt_states WHERE episode_id='ep' AND segment_id=?").get(segmentId)!;
    assert.equal(stateOf("E01-SEG01").prompt_status, "ready", "状态行补记授权终态");
    assert.equal(stateOf("E01-SEG02").prompt_status, "stale", "编译正文状态行不动");
    const again = reader.readPromptInputs("ep", undefined, true);
    assert.equal(again.get("E01-SEG01")?.promptStatus, "ready", "回章态稳定，不反复写");
});

test("Studio model completion with invented speech keeps old prompt and records writeback failure", t => {
    const {db} = fixture(t);
    const source = {version:2,prompt_assembly:{version:2},ledger:{contract_version:2},fps_num:24,fps_den:1,
        shots:[{id:"a",duration_frames:72,dialogues:[]}],segments:[{id:"E01-SEG01",shot_ids:["a"]}]};
    const hash = "c".repeat(64);
    db.db.prepare("INSERT INTO episode_productions (episode_id,revision,draft_json,updated_at) VALUES ('ep',1,?,'2026-01-01')")
        .run(JSON.stringify({director:{source,sourceHash:hash}}));
    const previous = clipOf(db,"clip-1").prompt;
    const raw = validPrompt("silent").replace("演员甲隔门等候。","[Shot 1] Hold. <d>[Chinese] 固定</d>");
    db.createTask("invented-speech","canvas-text",{mode:"text",projectId:"canvas",segmentId:"E01-SEG01",
        params:{studioPromptTarget:{nodeId:"h3",clipId:"clip-1",sourceHash:hash}}},{});
    db.updateTask("invented-speech",{status:"running"});
    const result = db.updateTask("invented-speech",{status:"succeeded",result:{texts:[{content:raw}]}});
    assert.equal(result.result?.studioPromptWriteback?.ok,false);
    assert.match(String(result.result?.studioPromptWriteback?.error),/CLIP_DIALOGUE_MISMATCH/);
    assert.equal(clipOf(db,"clip-1").prompt,previous);
    assert.deepEqual(result.result?.texts,[{content:raw}]);
});
