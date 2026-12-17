import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test, { after } from "node:test";

import { importEngineMedia } from "../canvas/engine-client.js";
import type { DirectorProduction } from "@basketikun/canvas-agent/drama/production-contract";
import type { MediaFile } from "../db.js";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-media-store-"));
after(() => fs.rmSync(temp, { recursive: true, force: true }));
process.env.INFINITE_CANVAS_MEDIA_DIR = temp;
const { BackendDatabase } = await import("../db.js");
const { createMediaStore, runtimeMediaUrl } = await import("./media-store.js");
const { ProductionCompilationService } = await import("../drama/compilation.js");
const { EpisodeProductionService } = await import("../drama/production.js");

test("ComfyUI 落地媒体返回实际注册的 runtime 读取路由", () => {
    assert.equal(runtimeMediaUrl("片段 1.mp4"), "/runtime/media-file?name=%E7%89%87%E6%AE%B5%201.mp4");
});

test("buffered and streaming imports archive anonymous PNGs with a usable extension", async (t) => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const store = createMediaStore(db);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNwq1j1HwAE2AJorflyagAAAABJRU5ErkJggg==", "base64");
    // Seed a real digest-equal legacy file, without depending on the old implementation.
    const legacyPath = path.join(temp, "legacy.bin");
    fs.writeFileSync(legacyPath, png);
    const legacy: MediaFile = {
        storageKey: "image:legacy", filePath: legacyPath, mimeType: "application/octet-stream", bytes: png.length,
        width: null, height: null, durationMs: null, createdAt: "2020-01-01T00:00:00Z",
        sha256: createHash("sha256").update(png).digest("hex"),
    };
    db.upsertMediaFile(legacy);
    let usablePath: string | undefined;
    for (const stream of [false, true]) {
        for (const name of [undefined, "provider.BIN", "provider.png"]) {
            const options = { name, mimeType: "Application/Octet-Stream; charset=binary" };
            const saved = stream
                ? await store.storeStream(Readable.from([png.subarray(0, 3), png.subarray(3)]), options)
                : store.store(png, options);
            assert.equal(saved.mimeType, "image/png");
            assert.equal(path.extname(saved.filePath), ".png");
            assert.notEqual(saved.filePath, legacyPath);
            usablePath ??= saved.filePath;
            assert.equal(saved.filePath, usablePath, "a newer compatible archive must still deduplicate");
            assert.deepEqual(await store.read(saved.storageKey), png);
        }
    }
    const [engine] = await importEngineMedia(store, [{ url: "fixture://png" }],
        async () => new Response(new Uint8Array(png), { headers: { "content-type": "application/octet-stream" } }));
    assert.equal(engine.mimeType, "image/png");
    const production = new EpisodeProductionService(db);
    const compiler = new ProductionCompilationService(production, temp);
    const indexed = production.mediaPathForStorageKey(engine.storageKey)!;
    assert.equal(indexed, usablePath);
    const input = { assets: { scene: { storageKey: engine.storageKey } }, source: {} } as unknown as DirectorProduction;
    const boundFiles = { "scene\0asset": indexed };
    const expected = compiler["captureReferenceDigests"](boundFiles, input);
    const collected = await compiler["collectMaterial"](boundFiles, input, expected);
    assert.deepEqual(compiler["resolveArchivedMaterial"](collected), boundFiles);
    assert.deepEqual(store.store(png, { storageKey: legacy.storageKey, preserveExisting: true }), db.getMediaFile(legacy.storageKey));
    assert.equal(db.getMediaFile(legacy.storageKey)?.filePath, legacyPath);
    assert.deepEqual(fs.readFileSync(legacyPath), png);
    const unknown = await store.storeStream(Readable.from([Buffer.from([2, 3, 4])]), {});
    assert.equal(unknown.mimeType, "application/octet-stream");
    assert.equal(path.extname(unknown.filePath), ".bin");
    const override = await store.storeStream(Readable.from([png]), {
        name: "explicit.dat", mimeType: "image/png", resolveMimeType: () => "application/pdf",
    });
    assert.equal(override.mimeType, "application/pdf");
    assert.equal(path.extname(override.filePath), ".dat");
});
