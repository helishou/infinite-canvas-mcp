import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BackendDatabase } from "./db.js";

function fixture(t: test.TestContext) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "project-read-cache-"));
    const db = new BackendDatabase(path.join(directory, "runtime.sqlite"));
    t.after(() => { db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
    db.createCanvasProject({ id: "p", title: "画布", connections: [],
        nodes: [{ id: "n1", type: "character", title: "角色", position: { x: 0, y: 0 }, width: 100, height: 100, metadata: {} }] });
    return db;
}

test("读缓存命中后仍返回独立副本：调用方改返回值不会污染下一次读取", t => {
    const db = fixture(t);
    const first = db.getCanvasProject("p")!;
    const second = db.getCanvasProject("p")!;
    assert.equal(second.id, first.id);
    assert.notEqual(second, first, "命中缓存时要给调用方独立副本");
    const node = (second.nodes as Array<Record<string, unknown>>)[0];
    node.title = "被就地改写";
    const third = db.getCanvasProject("p")!;
    assert.equal((third.nodes as Array<Record<string, unknown>>)[0].title, "角色", "缓存不能被调用方的就地改写污染");
});

test("写入后立刻读到新版本：缓存按头版本/节点数失效，不留旧快照", t => {
    const db = fixture(t);
    const before = db.getCanvasProject("p")!;
    db.applyCanvasProjectOperations("p", Number(before.revision || 0), [
        { type: "update_node", id: "n1", patch: { title: "改名后" } },
    ] as never, { operationId: "op-cache-1", source: { clientId: "test", kind: "user", label: "test" } });
    const after = db.getCanvasProject("p")!;
    assert.equal((after.nodes as Array<Record<string, unknown>>)[0].title, "改名后");
    assert.ok(Number(after.revision) > Number(before.revision || 0));
});
