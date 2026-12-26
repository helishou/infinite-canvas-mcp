import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";

import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { createMediaStore } from "../stores/media-store.js";
import { CanvasGenerationService } from "./generation-service.js";
import { CanvasImageDispatcher } from "./image-dispatcher.js";
import { BackendEventBus } from "../events.js";

const fixtureImage = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==", "base64");

test("canvas sends the authored text verbatim to image preflight, workflow fields, HTTP and the generation log", async t => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "canvas-prompt-"));
    const db = new BackendDatabase(":memory:");
    const stores = { ...createStores(db), media: createMediaStore(db, directory) };
    t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
    const calls: Array<{ prompt: string; dry_run?: boolean; fields?: Record<string, unknown>; images?: string[] }> = [];
    const server = http.createServer(async (req, res) => {
        if (req.url === "/image.png") { res.writeHead(200, { "content-type": "image/png" }); return void res.end(fixtureImage); }
        res.setHeader("content-type", "application/json");
        if (req.url === "/v1/models/test-image") return void res.end(JSON.stringify({
            id: "test-image", fields: [{ id: "positive", type: "text", isPrompt: true }],
            image_input: { counts: [0, 1], field_ids: ["ref"] },
        }));
        if (req.url !== "/v1/images/generations" || req.method !== "POST") { res.statusCode = 404; return void res.end("{}"); }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const request = JSON.parse(Buffer.concat(chunks).toString());
        calls.push(request);
        res.end(JSON.stringify(request.dry_run ? { model: "test-image" }
            : { task_id: "test-receipt", data: [{ url: baseUrl + "/image.png" }] }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    const baseUrl = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    stores.settings.set("ai.config", { channels: [{ id: "fixture", apiFormat: "openai", baseUrl, models: [{ name: "test-image", capability: "image" }] }] });
    const image = new CanvasImageDispatcher({ url: baseUrl } as never, stores, {} as never, {} as never);
    const service = new CanvasGenerationService(image, stores, new BackendEventBus());
    const ref = stores.media.store(fixtureImage, { name: "scene.png", mimeType: "image/png" });
    const now = new Date().toISOString();

    for (const [id, style, prompt] of [
        ["episode", "江湖客栈与刀剑，土黄与墨绿", "  龙宫侧殿夜景内景：金边雕花镜面。\n供第四集镜墙与正殿段环境参考。  "],
        ["shared", "Art style inherited from another drama", "User-authored: 全片统一画风：水墨\n  leave this exact line. "],
        ["free", "", "  Plain canvas\r\nsecond line  "],
    ]) {
        db.createCanvasProject({ id, nodes: [
            { id: "source", type: "config", metadata: { smart: true, generationMode: "image", prompt } },
            { id: "scene", type: "scene", metadata: { sceneImage: { storageKey: ref.storageKey, mimeType: "image/png" },
                sceneColorCardPrompt: "自动附加的场景色卡", sceneColorPalette: ["#112233"] } },
        ], connections: [{ id: "ref", fromNodeId: "scene", toNodeId: "source", order: 0 }] });
        if (style) {
            db.upsertCanvasFolder({ id: "drama-" + id, name: id, isDrama: true, createdAt: now,
                productionPlan: { topic: { artStyle: style } } });
            if (id === "episode") db.upsertDramaEpisode({ id: "ep", dramaId: "drama-episode", episodeNumber: 1, title: "Ep", synopsis: "", canvasId: id });
            if (id === "shared") db.db.prepare("UPDATE drama_projects SET shared_asset_canvas_id=? WHERE folder_id=?").run(id, "drama-" + id);
            assert.equal(db.getDramaIdByCanvasId(id), "drama-" + id);
        }
        const count = calls.length;
        const { taskId } = await service.start({ mode: "image", projectId: id, nodeId: "source", model: "fixture::test-image", prompt,
            historySnapshot: { prompt }, params: { seed: 315 }, idempotencyKey: "test-" + id });
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline && ["queued", "running"].includes(stores.tasks.get(taskId)!.status)) await pause(10);
        const task = stores.tasks.get(taskId)!;
        assert.equal(task.status, "succeeded", String(task.error));
        const [preview, submission] = calls.slice(count);
        assert.equal(calls.length - count, 2);
        assert.equal(preview.dry_run, true);
        assert.equal(preview.prompt, prompt);
        assert.equal(submission.prompt, prompt);
        assert.equal(submission.fields?.positive, prompt);
        assert.equal(submission.fields?.seed, 315);
        assert.deepEqual(submission.images, ["data:image/png;base64," + fixtureImage.toString("base64")]);
        assert.equal(task.input.prompt, prompt);
        assert.equal(stores.logs.list({ projectId: id }).find(log => log.runtimeTaskId === taskId)?.prompt, prompt);
    }
});
