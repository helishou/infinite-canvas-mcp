import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { BackendDatabase } from "../db.js";
import { BackendEventBus } from "../events.js";
import { CanvasGenerationService } from "../canvas/generation-service.js";
import { CanvasH3Runner } from "../canvas/h3-runner.js";
import { EpisodeProductionService } from "../drama/production.js";
import { registerDramaPrerunRoutes } from "./drama-prerun-routes.js";
import { createStores } from "../stores/index.js";
import { registerCanvasGenerationRoutes } from "./canvas-generation-routes.js";

test("14-Clip batch: pending receipts block only the exact paid attempts and dependent cuts", async t => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const stores = createStores(db), events = new BackendEventBus();
    const ids = Array.from({ length: 14 }, (_, i) => `cut-${i + 1}`);
    db.upsertCanvasFolder({ id: "drama", name: "receipt fixture", createdAt: new Date().toISOString(), isDrama: true });
    const targets = ids.map(segmentId => ({ nodeId: "n", segmentId }));
    db.createCanvasProject({ id: "p", nodes: [{ id: "n", type: "minimax-h3:video", metadata: {
        segments: ids.map((id, i) => ({ id, mode: "t2v", prompt: `Cut ${i}.`, duration: 4, tailFrameContinuation: i === 0 })),
    } }], connections: [] });
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "Receipt", synopsis: "", canvasId: "p" });
    function park(segmentId: string, id: string, nodeId = "n") {
        const binding = { projectId: "p", nodeId, segmentId };
        const child = stores.tasks.create(id, "canvas-video", { projectId: "p", nodeId }, { canvasBinding: binding });
        stores.tasks.update(child.id, { status: "failed", result: { engineSubmissionPending: true } });
        stores.tasks.addEvent(child.id, "submission_unknown", { retryClass: "reconcile_submission" });
    }
    park(ids[0], "original-1");
    park(ids[2], "old-terminal-3");
    stores.tasks.addEvent("old-terminal-3", "engine_terminal_observed", { engineTaskId: "remote-3", status: "failed" });
    park(ids[3], "wrong-node", "other");
    const submitted: string[] = [];
    const runner = new CanvasH3Runner(stores, events, {
        generationSettings() { return {}; },
        start(req: any, bind: (task: any) => void) {
            submitted.push(req.params.canvasBinding.segmentId);
            const child = stores.tasks.create(req.clientTaskId, "canvas-video", req, req.params);
            bind(child);
            const media = stores.media.store(Buffer.from("local fixture"), { name: "cut.mp4", mimeType: "video/mp4", category: "output" });
            stores.tasks.update(child.id, { status: "succeeded", result: { media: [{ storageKey: media.storageKey, url: "/media/" + media.storageKey, mimeType: "video/mp4" }] } });
            return { taskId: child.id };
        },
    } as never);
    const app = express();
    app.use(express.json());
    app.get("/v1/models/:model", (req, res) => res.json({ id: req.params.model,
        capability: "video", media_inputs: { images: ["i1", "i2"], videos: [], audios: [] } }));
    registerDramaPrerunRoutes(app, new EpisodeProductionService(db));
    registerCanvasGenerationRoutes(app, new CanvasGenerationService(undefined as never, stores, events, undefined, undefined, runner));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); server.close(); });
    const root = `http://127.0.0.1:${(server.address() as any).port}/canvas/generation/`;
    stores.settings.set("ai.config", { channels: [{ id: "engine-local", kind: "api", baseUrl: new URL(root).origin }] });
    const post = async (path: string, value: unknown) => {
        const res = await fetch(root + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
        return { status: res.status, body: await res.json() as any };
    };
    const command = { mode: "video", operation: "h3-run", projectId: "p", forceRegenerate: true };
    const preview = () => post("h3-preview", { ...command, nodeIds: ["n"], segmentIds: ids });
    const studio = async (selection: typeof targets) => {
        const response = await fetch(new URL("/drama/episodes/ep/prerun", root), { method: "POST",
            headers: { "content-type": "application/json" }, body: JSON.stringify({ targets: selection, execution: { forceRegenerate: true } }) });
        assert.equal(response.status, 200);
        return await response.json() as any;
    };
    const report = await studio(targets);
    assert.deepEqual(report.items.filter((row: any) => row.status === "error").map((row: any) => row.segmentId), ids.slice(0, 2), JSON.stringify(report.items));
    assert.ok(report.items[0].issues.some((issue: string) => issue.includes("original-1")));
    const eligible = await studio(targets.slice(2));
    assert.match(eligible.planHash, /^[a-f0-9]{64}$/);
    const before = await preview();
    assert.equal(before.status, 200);
    assert.deepEqual(before.body.readyTargets, targets.slice(2));
    assert.equal(before.body.diagnostics.find((d: any) => d.segmentId === ids[0]).recoveryTaskId, "original-1");
    assert.equal(before.body.diagnostics.find((d: any) => d.segmentId === ids[1]).rootCause.recoveryTaskId, "original-1");
    // A change of receipt state between preview and POST invalidates the old plan.
    park(ids[2], "original-3");
    const stale = await post("batch", { command: { ...command, expectedPlanHash: before.body.planHash }, targets });
    assert.equal(stale.status, 400);
    assert.equal(stale.body.failures[0].code, "STALE_H3_PREVIEW");
    const blocked = await post("batch", { command, targets: targets.slice(0, 3) });
    assert.equal(blocked.status, 400);
    assert.deepEqual(blocked.body.failures.map((f: any) => [f.segmentId, f.code, f.taskId]), [
        [ids[0], "ENGINE_VIDEO_STATUS_UNVERIFIED", "original-1"],
        [ids[1], "H3_CONTINUITY_SOURCE_BLOCKED", "original-1"],
        [ids[2], "ENGINE_VIDEO_STATUS_UNVERIFIED", "original-3"],
    ]);
    assert.deepEqual(submitted, []);
    assert.equal(stores.tasks.list({ kind: "canvas-h3-run" }).length, 0);
    stores.tasks.addEvent("original-3", "submission_not_submitted", { outcome: "not_submitted" });
    const checked = await preview();
    const result = await post("batch", { command: { ...command, expectedPlanHash: checked.body.planHash, idempotencyKey: "studio-h3-batch-exact" }, targets });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    const parent = result.body.tasks[0];
    assert.equal(parent.taskId, "studio-h3-batch-exact");
    assert.equal(parent.plans, 12);
    assert.deepEqual(parent.outcomes.map((o: any) => o.status), ["blocked", "blocked", ...ids.slice(2).map(() => "scheduled")]);
    assert.match(parent.outcomes[0].reason, /original-1/);
    for (let i = 0; i < 500 && !["failed", "succeeded"].includes(stores.tasks.get(parent.taskId)!.status); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(stores.tasks.get(parent.taskId)!.status, "succeeded", stores.tasks.get(parent.taskId)!.error || "");
    assert.deepEqual(submitted, ids.slice(2));
});
