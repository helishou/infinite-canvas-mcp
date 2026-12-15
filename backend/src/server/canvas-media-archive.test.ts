import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import test from "node:test";
import { BackendDatabase } from "../db.js";
import { BackendEventBus } from "../events.js";
import { createStores } from "../stores/index.js";
import { registerMediaFileHttpRoutes } from "./media-file-http-routes.js";

test("portable import under a reused key never overwrites live bytes or dimensions", async t => {
    const directory = mkdtempSync(join(tmpdir(), "portable-media-"));
    const db = new BackendDatabase(join(directory, "media.sqlite"));
    const stores = createStores(db);
    const key = "image:portable-test";
    const old = stores.media.store(Buffer.from("original"), { storageKey: key, mimeType: "image/png", name: "original.png", width: 1024, height: 768, category: "output" });
    const app = express();
    app.use(express.json());
    registerMediaFileHttpRoutes(app, { stores, events: new BackendEventBus() });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); db.close(); rmSync(directory, { recursive: true }); });
    const address = server.address() as { port: number };
    const restore = (storageKey: string, body: string) => fetch(`http://127.0.0.1:${address.port}/media/upload-binary`, {
        method: "POST", headers: { "content-type": "image/png", "x-media-name": "archive.png",
            "x-media-category": "library", "x-media-storage-key": storageKey, "x-media-preserve-existing": "1" }, body,
    });
    const descriptor = (storageKey: string, content: string) => ({
        storageKey, bytes: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex"),
    });
    const preflight = (files: ReturnType<typeof descriptor>[]) => fetch(`http://127.0.0.1:${address.port}/media/archive/preflight`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ files }),
    });
    const pending = descriptor("image:would-have-been-first", "incoming");
    const refused = await preflight([pending, descriptor(key, "incoming")]);
    assert.equal(refused.status, 409);
    assert.match((await refused.json()).error, /未上传归档文件/);
    assert.equal(stores.media.meta(pending.storageKey), null, "whole-manifest check must not write new media before a later conflict");
    assert.equal((await preflight([pending, descriptor(key, "original")])).status, 200);
    assert.deepEqual(stores.media.meta(key), old, "matching content is not a metadata update");
    const collision = await restore(key, "incoming"); // same length is not enough
    assert.equal(collision.status, 409);
    assert.equal((await collision.json()).code, "MEDIA_ARCHIVE_KEY_CONFLICT");
    assert.equal((await stores.media.read(key)).toString(), "original");
    const same = await restore(key, "original");
    assert.equal(same.status, 201);
    assert.deepEqual(stores.media.meta(key), old);
    const added = await restore("image:portable-new", "archived");
    assert.equal(added.status, 201);
    assert.equal((await stores.media.read("image:portable-new")).toString(), "archived");
});
