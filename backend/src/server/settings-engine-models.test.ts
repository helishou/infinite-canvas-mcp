import assert from "node:assert/strict";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import express from "express";
import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { BackendEventBus } from "../events.js";
import { registerSettingsHttpRoutes } from "./settings-http-routes.js";

async function fixture(t: TestContext) {
    const db = new BackendDatabase(":memory:");
    const stores = createStores(db);
    const events = new BackendEventBus();
    stores.settings.set("ai.config", {
        videoModel: "engine-local::H3展开流tela",
        channels: [
            { id: "engine-local", name: "本地引擎", kind: "local", apiFormat: "openai", baseUrl: "http://127.0.0.1:8300", models: [{ name: "H3展开流tela", capability: "video", maxAudios: 0 }] },
            { id: "other", name: "其他", kind: "local", apiFormat: "openai", baseUrl: "http://127.0.0.1:8301", models: [{ name: "keep", capability: "image" }] },
        ],
    });
    const published: unknown[] = [];
    events.subscribe(event => { published.push(event); });
    const app = express();
    app.use(express.json());
    registerSettingsHttpRoutes(app, { stores, events } as any);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); db.close(); });
    const base = `http://127.0.0.1:${address.port}`;
    const post = async (body: unknown) => {
        const response = await fetch(`${base}/settings/engine-models`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        return { status: response.status, body: await response.json() as any };
    };
    return { stores, post, published };
}

test("engine model registration merges one model into the channel without touching others", async t => {
    const f = await fixture(t);
    const created = await f.post({ name: "MAGI-2", engineModel: "magi2", capability: "video", videoResolutions: ["480p"], videoRatios: ["16:9"] });
    assert.equal(created.status, 200);
    assert.equal(created.body.ok, true);
    assert.equal(created.body.created, true);
    assert.equal(created.body.modelId, "engine-local::MAGI-2");
    assert.equal(created.body.model.engineModel, "magi2");
    assert.deepEqual(created.body.model.videoResolutions, ["480p"]);

    const config = f.stores.settings.get("ai.config") as any;
    assert.equal(config.channels.length, 2);
    assert.deepEqual(config.channels[0].models.map((model: any) => model.name), ["H3展开流tela", "MAGI-2"]);
    assert.deepEqual(config.channels[1].models, [{ name: "keep", capability: "image" }]);
    assert.equal(config.videoModel, "engine-local::H3展开流tela");
    assert.ok(f.published.some((event: any) => event.type === "settings.updated" && event.entityId === "ai.config"));

    const updated = await f.post({ name: "MAGI-2", engineModel: "magi2-v2", newField: "ignored" });
    assert.equal(updated.body.created, false);
    assert.equal(updated.body.model.engineModel, "magi2-v2");
    assert.deepEqual(updated.body.model.videoResolutions, ["480p"], "unspecified fields stay untouched");
    assert.equal((f.stores.settings.get("ai.config") as any).channels[0].models.length, 2);
});

test("engine model registration rejects invalid input without mutating ai.config", async t => {
    const f = await fixture(t);
    const before = structuredClone(f.stores.settings.get("ai.config"));
    assert.equal((await f.post({ name: "" })).status, 400);
    assert.equal((await f.post({ name: "X", capability: "banana" })).status, 400);
    assert.equal((await f.post({ name: "X", engineModel: "  " })).status, 400);
    assert.equal((await f.post({ name: "X", videoResolutions: ["480p", ""] })).status, 400);
    assert.equal((await f.post({ name: "X", maxAudios: -1 })).status, 400);
    assert.equal((await f.post({ name: "X", channelId: "missing" })).status, 404);
    assert.deepEqual(f.stores.settings.get("ai.config"), before);
});
