/**
 * 真端点集成测试：POST/GET /drama/episodes/:episodeId/prerun 从真实 canvas_nodes.metadata.segments[]
 * + media_files + 物理文件装配体检结果；并证明端点全程只读（不建任务、不写库）。
 */
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { BackendDatabase } from "../db.js";
import { EpisodeProductionService } from "../drama/production.js";
import { registerDramaPrerunRoutes } from "./drama-prerun-routes.js";
import { registerCanvasGenerationRoutes } from "./canvas-generation-routes.js";
import { CanvasH3Runner } from "../canvas/h3-runner.js";
import { H3_DEFAULT_SELECTED_VIDEO_MODEL } from "../canvas/h3-run-input.js";
import { CanvasGenerationService } from "../canvas/generation-service.js";
import { BackendEventBus } from "../events.js";
import { createStores } from "../stores/index.js";

function binding(storageKey: string, label = "<Picture 1> 角色") {
    return { id: `b-${storageKey}`, assetId: `asset-${storageKey}`, label, storageKey, mediaType: "image", enabled: true, role: "identity" };
}

test("prerun 真端点：逐段绿/黄/红来自画布 H3 段与 media_files，且全程只读", async t => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "prerun-route-"));
    const db = new BackendDatabase(path.join(root, "fixture.sqlite"));
    t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });

    db.upsertCanvasFolder({ id: "drama", name: "fixture", createdAt: new Date().toISOString(), isDrama: true });
    const imagePath = path.join(root, "hero.png");
    fs.writeFileSync(imagePath, "image-bytes");
    db.upsertMediaFile({ storageKey: "image:hero", filePath: imagePath, mimeType: "image/png",
        bytes: fs.statSync(imagePath).size, width: 512, height: 512, durationMs: null,
        createdAt: new Date().toISOString(), sha256: "hero-sha" });
    const otherImagePath = path.join(root, "hero-replacement.png");
    fs.writeFileSync(otherImagePath, "replacement-image-bytes");
    db.upsertMediaFile({ storageKey: "image:replacement", filePath: otherImagePath, mimeType: "image/png",
        bytes: fs.statSync(otherImagePath).size, width: 512, height: 512, durationMs: null,
        createdAt: new Date().toISOString(), sha256: "replacement-sha" });

    db.createCanvasProject({ id: "canvas", title: "fixture", connections: [], nodes: [{
        id: "h3-node", type: "minimax-h3:video", title: "Clip", position: { x: 0, y: 0 }, width: 300, height: 200,
        metadata: {
            productionOwnerKind: "episode", productionOwnerId: "ep",
            segments: [
                { id: "seg-ok", title: "正常段", prompt: "角色进门。<Picture 1>", duration: 5, referenceBindings: [binding("image:hero")] },
                { id: "seg-missing", title: "参考缺失", prompt: "角色进门。<Picture 1>", duration: 5, referenceBindings: [binding("image:missing")] },
                { id: "seg-bad-tag", title: "标签越界", prompt: "角色进门。<Picture 4>", duration: 5, referenceBindings: [binding("image:hero")] },
                { id: "seg-no-ref", title: "无参考图", prompt: "纯文本镜头。", duration: 5, tailFrameContinuation: true, referenceBindings: [] },
                { id: "seg-empty", title: "空提示词", prompt: "  ", duration: 5, referenceBindings: [binding("image:hero")] },
                { id: "seg-untagged", taskMode: "ref2va", title: "参考未点名", prompt: "角色进门。", duration: 5, referenceBindings: [binding("image:hero")] },
                { id: "seg-capped", taskMode: "ref2va", referenceLimit: 1, title: "有限量", prompt: "角色进门。<Picture 2>", duration: 5, referenceOrder: ["b-image:cap-unused", "b-image:hero"], referenceBindings: [
                    { ...binding("image:cap-unused", "未引用细节"), role: "other" }, { ...binding("image:hero", "道具"), role: "prop" },
                ] },
                { id: "seg-done", title: "已生成", prompt: "已生成段。<Picture 1>", duration: 5, resultStorageKey: "video:done", status: "success", referenceBindings: [binding("image:hero")] },
            ],
        },
    }, {
        id: "h3-second", type: "minimax-h3:video", title: "同名 Clip", position: { x: 400, y: 0 }, width: 300, height: 200,
        metadata: { segments: [
            { id: "seg-ok", title: "另一节点的同名失败段", prompt: "角色进门。<Picture 4>",
                duration: 5, referenceBindings: [binding("image:hero")] },
            { id: "seg-next", title: "另一节点独立段", prompt: "独立镜头。<Picture 1>",
                duration: 5, referenceBindings: [binding("image:hero")] },
        ] },
    }] });
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "Episode", synopsis: "", canvasId: "canvas" });

    const oldVideo = path.join(root, "previous-take.mp4");
    fs.writeFileSync(oldVideo, "fixture-video");
    db.upsertMediaFile({ storageKey: "video:done", filePath: oldVideo, mimeType: "video/mp4",
        bytes: 13, width: 864, height: 480, durationMs: 5000, createdAt: new Date().toISOString() });
    const previousLog = createStores(db).logs.create({
        projectId: "canvas", nodeId: "h3-node", segmentId: "seg-done", status: "success", platform: "fixture",
        prompt: "older take", startedAt: new Date().toISOString(), durationMs: 1,
        outputs: [{ storageKey: "video:done" }], inputCounts: {}, references: [], params: {},
    });
    db.applyCanvasProjectOperations("canvas", undefined, [{ type: "update_h3_segment", nodeId: "h3-node",
        segmentId: "seg-done", patch: { generationLogId: previousLog.id } }], { runtimeWrite: true });

    // Real route, synthetic model descriptor. No production engine, no paid API or generation POST.
    const modelApp = express();
    modelApp.get("/v1/models/:model", (req, res) => {
        assert.equal(req.query.video_workflow_plan, "1");
        assert.ok(["0", "1", "2"].includes(String(req.query.reference_count)), "preflight uses the actual reference count");
        res.json({ id: req.params.model, capability: "video", media_inputs: { images: ["i1", "i2"], videos: [], audios: [] } });
    });
    const modelServer = modelApp.listen(0, "127.0.0.1");
    await once(modelServer, "listening"); t.after(() => modelServer.close());
    db.setSetting("ai.config", { channels: [{ id: "engine-local", kind: "api", baseUrl: `http://127.0.0.1:${(modelServer.address() as any).port}` }] });

    const before = {
        tasks: db.db.prepare("SELECT COUNT(*) n FROM tasks").get() as { n: number },
        media: db.db.prepare("SELECT COUNT(*) n FROM media_files").get() as { n: number },
        drafts: db.db.prepare("SELECT COUNT(*) n FROM episode_productions").get() as { n: number },
    };

    const service = new EpisodeProductionService(db, undefined, root);
    const app = express();
    app.use(express.json());
    registerDramaPrerunRoutes(app, service);
    const stores = createStores(db);
    const events = new BackendEventBus();
    const runner = new CanvasH3Runner(stores, events);
    registerCanvasGenerationRoutes(app, new CanvasGenerationService(undefined as never, stores, events, undefined, undefined, runner));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const base = `http://127.0.0.1:${(server.address() as any).port}/drama/episodes/ep/prerun`;

    const response = await fetch(base, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "engine-local::H3 展开流" }) });
    assert.equal(response.status, 200);
    const report = await response.json() as any;
    assert.equal(report.ok, false);
    assert.equal(report.total, 9, "已有成功结果的段按 skipCompleted 口径跳过");
    assert.equal(report.failed, 4, JSON.stringify(report.items.map((item:any)=>({id:item.segmentId, model:item.engineCheck?.model,issues:item.issues}))));
    assert.equal(report.warnings, 2, JSON.stringify(report.items));
    assert.deepEqual(report.items.map((item: any) => item.segmentId), ["seg-ok", "seg-missing", "seg-bad-tag", "seg-no-ref", "seg-empty", "seg-untagged", "seg-capped", "seg-ok", "seg-next"]);
    assert.equal(report.items[0].status, "ok");
    assert.equal(report.items[1].status, "error");
    assert.ok(report.items[1].issues.some((issue: string) => issue.includes("媒体文件未入库")));
    assert.equal(report.items[2].status, "error");
    assert.ok(report.items[2].issues.some((issue: string) => issue.includes("没有对应的参考连线")));
    assert.equal(report.items[3].status, "warning");
    assert.ok(report.items[4].issues.some((issue: string) => issue.includes("提示词为空")));
    assert.equal(report.items[5].status, "warning", "an untagged image can still be sent");
    assert.equal(report.items[6].status, "ok", "the capped-out missing image is not a submission dependency");
    assert.equal(report.items[6].referenceCount, 1);
    // The legacy read-only model hint cannot override the effective Clip
    // default. Keep the display tied to the model actually queried.
    assert.equal(report.items[0].spec, H3_DEFAULT_SELECTED_VIDEO_MODEL + " · 5秒");
    assert.equal(report.items[0].engineCheck?.model,H3_DEFAULT_SELECTED_VIDEO_MODEL);
    assert.ok(report.notes.some((note: string) => note.includes("跳过")));
    assert.ok(report.notes.some((note: string) => note.includes("1 段已有成功结果")));

    // GET 同一实现、同样只读。
    const get = await (await fetch(base)).json() as any;
    assert.equal(get.total, 9);
    assert.deepEqual(get.items.map((item: any) => item.status), report.items.map((item: any) => item.status));

    const selected = async (targets: unknown, includeAll = true, execution?: Record<string, unknown>) => {
        const response = await fetch(base, { method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ targets, includeAll, execution }) });
        return { status: response.status, report: await response.json() as any };
    };
    const first = { nodeId: "h3-node", segmentId: "seg-ok" };
    const bad = { nodeId: "h3-node", segmentId: "seg-bad-tag" };
    const scoped = await selected([first]);
    assert.equal(scoped.status, 200);
    assert.equal(scoped.report.failed, 0, "unselected broken Clips cannot veto a healthy selection");
    assert.deepEqual(scoped.report.items.map(({ nodeId, segmentId }: any) => ({ nodeId, segmentId })), [first]);
    const broken = await selected([bad]);
    assert.equal(broken.report.failed, 1);
    assert.equal(broken.report.items[0].index, 2, "report the original segment position, not the filtered position");
    assert.ok(broken.report.items[0].issues.some((issue: string) => issue.includes("<Picture 4>")));
    assert.equal((await selected([first, bad])).report.failed, 1);
    assert.equal((await selected([{ nodeId: "h3-node", segmentId: "seg-done" }], false)).report.total, 1,
        "an explicitly selected completed Clip is checked because it may be forced to regenerate");
    assert.equal((await selected([{ nodeId: "missing-node", segmentId: "seg-ok" }])).status, 400);
    assert.equal((await selected([{ nodeId: "h3-node", segmentId: "removed-clip" }])).status, 400);
    assert.equal((await selected([])).status, 400);
    assert.equal((await selected([first, first])).status, 400);
    const ambiguity = await selected([first, { nodeId: "h3-second", segmentId: "seg-next" }]);
    assert.equal(ambiguity.status, 400, "cross-node scope must not add a different Clip with a repeated ID");
    assert.match(ambiguity.report.error, /分别提交/);
    const preceding = { nodeId: "h3-node", segmentId: "seg-no-ref" };
    const following = { nodeId: "h3-node", segmentId: "seg-empty" };
    const dependency = await selected([following]);
    assert.equal(dependency.report.total, 1, "dependency is reported on the requested Clip, not as another generation target");
    assert.ok(dependency.report.items[0].issues.some((issue: string) => issue.includes("依赖上一段「无参考图」")));
    assert.ok(dependency.report.items[0].issues.some((issue: string) => issue.includes("提示词为空")));
    const chain = await selected([preceding, following]);
    assert.ok(!chain.report.items[1].issues.some((issue: string) => issue.includes("依赖上一段")));
    assert.equal(chain.report.failed, 1, "including the predecessor still does not bypass the selected Clip's validation");


    const execution = { skipCompleted: true, params: { resolution: "1080p" } };
    const locked = await selected([first], false, execution);
    assert.equal(locked.report.ok, true, JSON.stringify(locked.report));
    assert.match(locked.report.planHash, /^[a-f0-9]{64}$/);
    const geometry = locked.report.items[0].videoGeometry;
    assert.ok(geometry?.requested.width >= 1000, "show submission size instead of 480p defaults");
    assert.ok(geometry.requested.height >= 1000);
    assert.equal(geometry.requested.seconds, 5);
    assert.equal(geometry.previous, null, "without an owned receipt, do not invent a previous size");
    const redo = await selected([{ nodeId: "h3-node", segmentId: "seg-done" }], false,
        { ...execution, skipCompleted: false, forceRegenerate: true });
    assert.deepEqual(redo.report.items[0].videoGeometry?.previous, { width: 864, height: 480, durationMs: 5000 });
    assert.notEqual(redo.report.items[0].videoGeometry.requested.height, 480);
    assert.equal(scoped.report.planHash, undefined, "a legacy read does not represent an execution approval");
    assert.notEqual((await selected([first], false, { ...execution, params: { resolution: "720p" } })).report.planHash, locked.report.planHash);
    assert.notEqual((await selected([first], false, { skipCompleted: false, forceRegenerate: true, params: execution.params })).report.planHash, locked.report.planHash);
    assert.equal((await selected([bad], false, execution)).report.planHash, undefined);
    assert.equal((await selected(undefined, false, execution)).status, 400);

    const patchClip = (nodeId: string, segmentId: string, patch: Record<string, unknown>) =>
        db.applyCanvasProjectOperations("canvas", Number(db.getCanvasProjectRevision("canvas")),
            [{ type: "update_h3_segment", nodeId, segmentId, patch }]);
    patchClip("h3-second", "seg-next", { prompt: "只编辑未选中的 Clip" });
    assert.equal((await selected([first], false, execution)).report.planHash, locked.report.planHash);
    const batchRoute = new URL("/canvas/generation/batch", base);
    const assertStaleBatch = async () => {
        const staleResponse = await fetch(batchRoute, { method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ command: { mode: "video", operation: "h3-run", projectId: "canvas", ...execution, expectedPlanHash: locked.report.planHash }, targets: [first] }) });
        assert.equal(staleResponse.status, 400);
        const staleBatch = await staleResponse.json() as any;
        assert.deepEqual(staleBatch.tasks, []);
        assert.equal(staleBatch.failures[0].code, "STALE_H3_PREVIEW");
    };
    patchClip(first.nodeId, first.segmentId, { prompt: "相同 Clip ID，另一窗口已改正文。<Picture 1>" });
    await assertStaleBatch();
    assert.equal((db.getCanvasProject("canvas")!.nodes[0] as any).metadata.segments[0].prompt, "相同 Clip ID，另一窗口已改正文。<Picture 1>");
    patchClip(first.nodeId, first.segmentId, { prompt: "角色进门。<Picture 1>" });
    patchClip(first.nodeId, first.segmentId, { referenceBindings: [{ ...binding("image:hero"), storageKey: "image:replacement" }] });
    await assertStaleBatch();
    assert.equal((db.getCanvasProject("canvas")!.nodes[0] as any).metadata.segments[0].referenceBindings[0].storageKey, "image:replacement");

    // Both legacy and exact execution preflight warn once for an available
    // stale selected take, while missing archives remain a single hard error.
    const setSelectedArchive = (key: string) => db.applyCanvasProjectOperations("canvas", undefined, [{
        type: "update_h3_segment", ...preceding, patch: { status: "success", resultStorageKey: key, inputOutdated: true },
    }], { runtimeWrite: true });
    setSelectedArchive("video:done");
    patchClip(following.nodeId, following.segmentId, { prompt: "独立动作。<Picture 1>" });
    for (const options of [undefined, { skipCompleted: false }]) {
        const result = await selected([following], true, options);
        assert.equal(result.report.ok, true, JSON.stringify(result.report));
        assert.equal(result.report.items[0].status, "warning");
        assert.equal(result.report.items[0].issues.filter((m: string) => m.includes("选中成片已过期")).length, 1);
        if (options) assert.match(result.report.planHash, /^[a-f0-9]{64}$/);
    }
    setSelectedArchive("video:missing");
    const missing = await selected([following], true, { skipCompleted: false });
    assert.equal(missing.report.ok, false);
    assert.equal(missing.report.items[0].issues.filter((m: string) => m.includes("归档不存在")).length, 1);
    // 只读证明：任务数 / 媒体数 / 制作稿行数完全不变；测试编辑不启动任务。
    assert.deepEqual(db.db.prepare("SELECT COUNT(*) n FROM tasks").get(), before.tasks);
    assert.deepEqual(db.db.prepare("SELECT COUNT(*) n FROM media_files").get(), before.media);
    assert.deepEqual(db.db.prepare("SELECT COUNT(*) n FROM episode_productions").get(), before.drafts);
    const segments = (db.getCanvasProject("canvas")!.nodes[0] as any).metadata.segments;
    assert.equal(segments[0].prompt, "角色进门。<Picture 1>");
    assert.equal(segments[3].referenceBindings.length, 0);
});

test("prerun 端点：未绑定画布的剧集返回结构化错误而非伪造报告", async t => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "prerun-no-canvas-"));
    const db = new BackendDatabase(path.join(root, "fixture.sqlite"));
    t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
    db.upsertCanvasFolder({ id: "drama", name: "fixture", createdAt: new Date().toISOString(), isDrama: true });
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "Episode", synopsis: "" });
    const service = new EpisodeProductionService(db, undefined, root);
    const app = express();
    app.use(express.json());
    registerDramaPrerunRoutes(app, service);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const response = await fetch(`http://127.0.0.1:${(server.address() as any).port}/drama/episodes/ep/prerun`, { method: "POST" });
    assert.equal(response.status, 400);
    const body = await response.json() as any;
    assert.equal(body.code, "PRERUN_CANVAS_MISSING");
});
