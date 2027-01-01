import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { BackendDatabase } from "../db.js";
import { EpisodeProductionService } from "../drama/production.js";
import { registerDramaPrerunRoutes } from "./drama-prerun-routes.js";

test("Studio readiness checks exact selected model and reference slots once, never submits or leaks credentials", async t => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const calls: string[] = [];
    const fake = express();
    let response = 200;
    const revision = "v1:" + "5".repeat(64);
    let descriptor: Record<string, unknown> = {
        id: "exact-workflow", capability: "video", workflow_revision: revision,
        media_inputs: { images: [], videos: [], audios: [] },
    };
    fake.use((req, res) => {
        calls.push(req.method + " " + req.originalUrl);
        assert.equal(req.get("authorization"), "Bearer synthetic-secret");
        assert.equal(req.path, "/selected/v1/models/alias");
        assert.equal(req.method, "GET");
        assert.ok(["0","1"].includes(String(req.query.reference_count)));
        assert.equal(req.query.video_workflow_plan, "1");
        res.status(response).json(response === 200 ? descriptor : { error: { message: "synthetic-secret" } });
    });
    const engine = fake.listen(0, "127.0.0.1"); await once(engine, "listening");
    t.after(() => engine.close());
    const origin = `http://127.0.0.1:${(engine.address() as any).port}`;
    db.setSetting("ai.config", { channels: [
        { id: "other", kind: "api", baseUrl: origin + "/wrong", models: [{ name: "alias" }] },
        { id: "chosen", kind: "api", baseUrl: origin + "/selected", apiKey: "synthetic-secret" },
    ] });
    db.upsertCanvasFolder({ id: "D", isDrama: true, createdAt: new Date().toISOString(), name: "test" });
    db.createCanvasProject({ id: "C", title: "test", connections: [], nodes: [{
        id: "N", type: "minimax-h3:video", title: "test", metadata: { segments: ["a", "b"].map(id => ({
            id, taskMode: "t2v", selectedVideoModel: "chosen::alias", selectedVideoModelEnabled: true,
            title: id, prompt: "synthetic", duration: 5, ...(id === "a" ? { tailFrameContinuation: true } : {}),
        })) }, width: 300, height: 200, position: { x: 0, y: 0 },
    }] });
    db.upsertDramaEpisode({ id: "E", dramaId: "D", episodeNumber: 1, title: "test", synopsis: "", canvasId: "C" });
    const app = express(); app.use(express.json());
    registerDramaPrerunRoutes(app, new EpisodeProductionService(db));
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    t.after(() => server.close());
    const read = async () => (await fetch(`http://127.0.0.1:${(server.address() as any).port}/drama/episodes/E/prerun`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
            targets: ["a","b"].map(segmentId => ({ nodeId: "N", segmentId })), execution: { skipCompleted: false },
        }),
    })).json() as Promise<any>;
    const report = await read();
    assert.equal(report.ok, false, JSON.stringify(report));
    assert.equal(report.planHash, undefined);
    assert.equal(report.items[0].engineCheck.workflowRevision, revision);
    assert.equal(report.items[0].engineCheck.resolvedModel, "exact-workflow");
    assert.equal(report.items[0].engineCheck.runner, "not_verified");
    assert.equal(report.items[1].engineCheck.status, "incompatible", JSON.stringify(report));
    assert.ok(report.items[1].issues.some((v: string) => /图片槽.*需要 1/.test(v)));
    assert.equal(calls.length, 2);
    for (const [code, status] of [[404, "error"], [401, "error"], [503, "warning"]] as Array<[number, "error" | "warning"]>) {
        response = code;
        const denied = await read();
        assert.ok(denied.items.every((v: any) => v.status === status && v.engineCheck.status === (code === 404 ? "missing" : "unverified")));
        assert.ok(!JSON.stringify(denied).includes("synthetic-secret"));
        assert.ok(!JSON.stringify(denied).includes(origin));
        // 带警告的通过体检仍发执行指纹；失败的不发。
        assert.equal(denied.planHash !== undefined, status === "warning");
    }
    assert.equal(calls.length, 8);
    response = 200;
    descriptor = { id: "legacy-openai-model" };
    const legacy = await read();
    assert.equal(legacy.items[0].engineCheck.status, "unverified");
    assert.equal(legacy.items[0].status, "warning");
    assert.ok(legacy.items[1].issues.some((line: string) => /未声明对应槽位/.test(line)));
    descriptor = { id: "image-only", capability: "image", media_inputs: { images: ["i1"] } };
    const wrongType = await read();
    assert.ok(wrongType.items.every((item: any) => item.engineCheck.status === "incompatible" && item.status === "error"));
    descriptor = { id: "exact-workflow", capability: "video", media_inputs: { images: ["i1"] } };
    const compatible = await read();
    assert.ok(compatible.items.every((item: any) => item.engineCheck.status === "verified_model"));
    assert.ok(compatible.ok && compatible.planHash, "the same Clip with a published tail slot can pass the gate");
    descriptor = { id: "tela-h3", capability: "video", driver: "tela" };
    const tela = await read();
    assert.ok(tela.items.every((item: any) => item.engineCheck.status === "verified_model"));
    assert.ok(tela.ok && tela.planHash, "native reference images do not require graph slots");
    db.setSetting("ai.config", { channels: [] });
    const absent = await read();
    assert.ok(absent.items.every((item: any) => item.engineCheck.status === "missing" && item.status === "error"));
    assert.equal(calls.length, 16, "no random-channel fallback or generation calls");
    assert.equal(db.db.prepare("SELECT COUNT(*) n FROM tasks").get()?.n, 0);
    assert.equal(db.db.prepare("SELECT COUNT(*) n FROM generation_logs").get()?.n, 0);
});

// The same identity gate runs before a remote descriptor is consulted.
test("preflight rejects an ambiguous or deleted configured model without any engine calls", async t => {
    const { checkPrerunEngineWorkflows } = await import("../drama/prerun-engine-workflow.js");
    const config = { channels: [{ id: "a", models: [{ name: "same" }] }, { id: "b", models: [{ name: "same" }] }] };
    const segments: any[] = ["same", "a::removed"].map(model => ({ model, references: [] }));
    let calls = 0;
    t.mock.method(globalThis, "fetch", async () => { calls++; throw new Error("unexpected engine request"); });
    await checkPrerunEngineWorkflows(segments, config);
    assert.equal(calls, 0);
    assert.deepEqual(segments.map(segment=>segment.engineCheck.status), ["incompatible", "missing"]);
    assert.match(segments[0].compilationIssues[0], /多个配置/);
    assert.match(segments[1].compilationIssues[0], /未在原渠道登记/);
});

test("automatic preflight resolves inherited model and exact Tela field values, skips old receipts, and never starts generation", async t => {
    const { assertScheduledVideoPrerun, collectVideoPrerunReport } = await import("./drama-prerun-routes.js");
    const { classifyFailure, RejectedVideoSubmission } = await import("../drama/pipeline/execution.js");
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const calls: string[] = [];
    let response = 200;
    const fake = express();
    fake.use((req, res) => {
        calls.push(req.method + " " + req.originalUrl);
        assert.equal(req.method, "GET");
        assert.equal(req.path, "/v1/models/tela-h3");
        res.status(response).json(response === 200 ? {
            id: "tela-h3", capability: "video", driver: "tela",
            media_inputs: { images: [], videos: [], audios: [] },
        } : {});
    });
    const engine = fake.listen(0, "127.0.0.1"); await once(engine, "listening");
    t.after(() => engine.close());
    db.setSetting("ai.config", { videoModel: "tela::video", channels: [
        { id: "tela", kind: "api", baseUrl: `http://127.0.0.1:${(engine.address() as any).port}`, models: [
            { name: "video", capability: "video", engineModel: "tela-h3" },
        ] },
    ] });
    db.upsertCanvasFolder({ id: "D", isDrama: true, createdAt: new Date().toISOString(), name: "test" });
    const clip = { id: "a", taskMode: "t2v", selectedVideoModel: "stale-channel::removed",
        h3ParameterPolicy: "defaults", selectedVideoModelEnabled: true, prompt: "test", duration: 5,
        h3ParameterOverrides: ["selectedVideoModelFieldValues"],
        selectedVideoModelFieldValues: { "tela::video::tela-h3": { fps: 25, preview: "auto" } },
    };
    db.createCanvasProject({ id: "C", title: "test", connections: [], nodes: [{
        id: "N", type: "minimax-h3:video", title: "test", metadata: { segments: [clip] },
        width: 300, height: 200, position: { x: 0, y: 0 },
    }] });
    db.upsertDramaEpisode({ id: "E", dramaId: "D", episodeNumber: 1, title: "test", synopsis: "", canvasId: "C" });
    const service = new EpisodeProductionService(db);
    const report = await collectVideoPrerunReport(service, "E", { includeAll: true });
    assert.equal(report.items[0].engineCheck?.model, "tela::video");
    assert.equal(report.items[0].status, "error");
    assert.ok(report.items[0].issues?.some(issue => /帧率/.test(issue)));
    let checked = 0;
    const command = { mode: "video" as const, operation: "h3-run" as const, projectId: "C", nodeId: "N", segmentIds: ["a"],
        idempotencyKey: "old-receipt", forceRegenerate: true };
    const verify = () => { checked++; };
    await assertScheduledVideoPrerun(service, command, { hasReceipt: () => true, verify });
    assert.equal(calls.length, 1, "an existing frozen intent should not touch the provider");
    await assert.rejects(assertScheduledVideoPrerun(service, command, { hasReceipt: () => false, verify }), (error: Error) => {
        assert.ok(error instanceof RejectedVideoSubmission);
        assert.match(error.message, /^SEGMENT_VIDEO_PREFLIGHT_REJECTED:.*帧率/);
        assert.equal(classifyFailure(error.message, 1).action, "failed");
        assert.ok(!("delay" in classifyFailure(error.message, 1)));
        return true;
    });
    db.applyCanvasProjectOperations("C", undefined, [{ type: "update_h3_segment", nodeId: "N", segmentId: "a",
        patch: { selectedVideoModelFieldValues: { "tela::video::tela-h3": { fps: 24, preview: "auto" } } } }], {runtimeWrite:true});
    response = 503;
    await assert.rejects(assertScheduledVideoPrerun(service, command, { hasReceipt: () => false, verify }), (error: Error) => {
        assert.ok(error instanceof RejectedVideoSubmission);
        assert.match(error.message, /^SEGMENT_VIDEO_PREFLIGHT_UNAVAILABLE:/);
        assert.equal(classifyFailure(error.message, 1).action, "dependency");
        return true;
    });
    response = 200;
    const verifyPreflight = await assertScheduledVideoPrerun(service, command, { hasReceipt: () => false, verify });
    assert.ok(verifyPreflight);
    verifyPreflight();
    db.applyCanvasProjectOperations("C", undefined, [{ type: "update_h3_segment", nodeId: "N", segmentId: "a",
        patch: { selectedVideoModelFieldValues: { "tela::video::tela-h3": { fps: 30, preview: "auto" } } } }], {runtimeWrite:true});
    assert.throws(verifyPreflight, /SEGMENT_REVIEW_CHANGED/, "changed model fields must invalidate preflight before admission");
    db.applyCanvasProjectOperations("C", undefined, [{ type: "update_h3_segment", nodeId: "N", segmentId: "a",
        patch: { selectedVideoModelFieldValues: { "tela::video::tela-h3": { fps: 24, preview: "auto" } } } }], {runtimeWrite:true});
    let count = 0;
    await assert.rejects(assertScheduledVideoPrerun(service, command, {
        hasReceipt: () => false,
        verify: () => { if (++count === 2) throw new Error("SEGMENT_REVIEW_CHANGED: source changed while checking"); },
    }), /SEGMENT_REVIEW_CHANGED/);
    assert.equal(count, 2, "review must be checked again after asynchronous model evidence");
    assert.equal(db.db.prepare("SELECT COUNT(*) n FROM tasks").get()?.n, 0);
    assert.equal(db.db.prepare("SELECT COUNT(*) n FROM generation_logs").get()?.n, 0);
});
