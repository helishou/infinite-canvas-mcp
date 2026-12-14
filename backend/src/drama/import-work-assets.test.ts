import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BackendDatabase } from "../db.js";
import { ensureProductionCanvas } from "./production-canvas.js";
import { importWorkAssets, type ImportWorkAssetsInput } from "./import-work-assets.js";

function registerImage(db: BackendDatabase, dir: string, storageKey: string, bytes: Buffer) {
    const file = path.join(dir, `${storageKey.replace(/[^a-z0-9]/gi, "_")}.png`);
    fs.writeFileSync(file, bytes);
    db.upsertMediaFile({ storageKey, filePath: file, mimeType: "image/png", bytes: bytes.length, width: 8, height: 8,
        durationMs: null, createdAt: new Date().toISOString(), sha256: crypto.createHash("sha256").update(bytes).digest("hex") });
}

function fixture() {
    const db = new BackendDatabase(":memory:");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "import-work-assets-"));
    registerImage(db, dir, "image:src", Buffer.from("source-image"));
    registerImage(db, dir, "image:old", Buffer.from("existing-image"));
    for (const id of ["src-drama", "target-drama"]) {
        db.upsertCanvasFolder({ id, name: id, isDrama: true, createdAt: new Date().toISOString() });
    }
    const sourceCanvas = ensureProductionCanvas(db, "shared-assets", "src-drama").project.id;
    db.applyCanvasProjectOperations(sourceCanvas, undefined, [{ type: "add_node", id: "src-char", nodeType: "character",
        title: "崇良", position: { x: 0, y: 0 }, width: 340, height: 360,
        metadata: { productionAssetId: "AC-SRC", characterName: "崇良", characterImages: [{ storageKey: "image:src" }], characterPrimaryIndex: 0 } }], { runtimeWrite: true });
    ensureProductionCanvas(db, "shared-assets", "target-drama");
    return { db };
}

function input(overrides: Partial<ImportWorkAssetsInput> = {}): ImportWorkAssetsInput {
    return { sourceDramaId: "src-drama", assets: [{ sourceNodeId: "src-char", kind: "character", name: "崇良", storageKeys: ["image:src"] }], ...overrides };
}
function addExisting(db: BackendDatabase, id: string, name: string, storageKey: string) {
    const canvas = db.db.prepare("SELECT shared_asset_canvas_id FROM drama_projects WHERE folder_id=?").get("target-drama") as { shared_asset_canvas_id: string };
    db.applyCanvasProjectOperations(canvas.shared_asset_canvas_id, undefined, [{ type: "add_node", id, nodeType: "character",
        title: name, position: { x: 100, y: 100 }, width: 340, height: 360,
        metadata: { productionAssetId: `AC-${id}`, characterName: name, characterImages: [{ storageKey, url: `/media/${storageKey}` }], characterPrimaryIndex: 0 } }], { runtimeWrite: true });
}
function nodeOf(db: BackendDatabase, id: string) {
    const canvas = db.db.prepare("SELECT shared_asset_canvas_id FROM drama_projects WHERE folder_id=?").get("target-drama") as { shared_asset_canvas_id: string };
    return (db.getCanvasProject(canvas.shared_asset_canvas_id)!.nodes as any[]).find(n => n.id === id);
}

test("默认（不传 matchByName）仍按稳定 sourceNodeId 导入，行为不变", () => {
    const { db } = fixture();
    const result = importWorkAssets(db, "target-drama", input());
    assert.equal(result.imported, 1);
    assert.equal(result.nodes[0].kind, "character");
});

test("matchByName=true 且目标有同名设定、replaceExisting=false：保护本季已有图，跳过不覆盖", () => {
    const { db } = fixture();
    addExisting(db, "target-existing", "崇良", "image:old");
    const result = importWorkAssets(db, "target-drama", input({ matchByName: true, replaceExisting: false }));
    assert.equal(result.imported, 0);
    assert.ok(result.skipped.some(s => s.reason.includes("保留本季")));
    assert.equal(nodeOf(db, "target-existing").metadata.characterImages[0].storageKey, "image:old");
});

test("matchByName=true + replaceExisting=true：替换同名设定图，旧图保留在版本记录", () => {
    const { db } = fixture();
    addExisting(db, "target-existing", "崇良", "image:old");
    const result = importWorkAssets(db, "target-drama", input({ matchByName: true, replaceExisting: true }));
    assert.equal(result.imported, 1);
    assert.equal(result.replaced, 1);
    assert.equal(nodeOf(db, "target-existing").metadata.characterImages[0].storageKey, "image:src");
    const versions = db.db.prepare("SELECT storage_key FROM drama_asset_versions WHERE drama_id=? AND storage_key=?").all("target-drama", "image:old") as any[];
    assert.ok(versions.length > 0, "旧图应写入版本记录");
});

test("matchByName 同名不唯一：拒绝合并，不覆盖任何目标", () => {
    const { db } = fixture();
    addExisting(db, "target-a", "崇良", "image:old");
    addExisting(db, "target-b", "崇良", "image:old");
    const result = importWorkAssets(db, "target-drama", input({ matchByName: true, replaceExisting: true }));
    assert.equal(result.imported, 0);
    assert.ok(result.skipped.some(s => s.reason.includes("不唯一")));
});

test("matchByName 同名已关联另一来源：拒绝合并", () => {
    const { db } = fixture();
    const canvas = db.db.prepare("SELECT shared_asset_canvas_id FROM drama_projects WHERE folder_id=?").get("target-drama") as { shared_asset_canvas_id: string };
    db.applyCanvasProjectOperations(canvas.shared_asset_canvas_id, undefined, [{ type: "add_node", id: "target-existing", nodeType: "character",
        title: "崇良", position: { x: 100, y: 100 }, width: 340, height: 360,
        metadata: { productionAssetId: "AC-E", characterName: "崇良", characterImages: [{ storageKey: "image:old" }], importedFrom: { dramaId: "other-drama", nodeId: "other-node" } } }], { runtimeWrite: true });
    const result = importWorkAssets(db, "target-drama", input({ matchByName: true, replaceExisting: true }));
    assert.equal(result.imported, 0);
    assert.ok(result.skipped.some(s => s.reason.includes("另一来源")));
});
