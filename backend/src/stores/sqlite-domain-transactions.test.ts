import assert from "node:assert/strict";
import test from "node:test";
import { BackendDatabase } from "../db.js";
import { createStores } from "./index.js";

test("SQLite domains share the facade connection and roll back a single unit of work", (t) => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const stores = createStores(db);
    const stamp = new Date().toISOString();

    db.db.exec("BEGIN");
    let media = "", log = "", marker = "";
    try {
        const asset = stores.media.store(Buffer.from("fixture"), { name: "frame.png", mimeType: "image/png" });
        media = asset.storageKey;
        log = db.createGenerationLog({
            projectId: "p", nodeId: "n", status: "success", platform: "fixture", workflow: "fixture",
            model: "fixture", taskMode: "t2i", prompt: "scene fixture", references: [], inputCounts: {},
            startedAt: stamp, durationMs: 5, outputs: [{ storageKey: media }], params: {},
        }).id;
        marker = db.saveMcpOptimizationMarker({ at: stamp, label: "fixture marker" }).id;

        assert.equal(db.getMediaFile(media)?.storageKey, media);
        assert.equal(db.getGenerationLog(log)?.id, log);
        assert.deepEqual(db.listMcpOptimizationMarkers().map((row: { id: string }) => row.id), [marker]);
    } finally {
        db.db.exec("ROLLBACK");
    }

    assert.equal(db.getMediaFile(media), null);
    assert.equal(db.getGenerationLog(log), null);
    assert.deepEqual(db.listMcpOptimizationMarkers(), []);
    assert.equal(db.deleteMcpOptimizationMarker(marker), false);
});
