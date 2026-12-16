import assert from "node:assert/strict";
import test from "node:test";
import { BackendDatabase } from "./db.js";
import { gzipSync } from "node:zlib";
import { compressStoredJsonText, storedJsonText } from "./json-storage.js";
import { startServer } from "./server.js";
import type { AddressInfo } from "node:net";

test("task summaries preserve parent linkage without returning the large params payload", () => {
    const db = new BackendDatabase(":memory:");
    try {
        db.createTask("canvas-h3-run", { projectId: "project", nodeId: "node", segmentId: "clip" }, {
            parentTaskId: "parent-task",
            prompt: "P".repeat(50_000),
        });
        const summaries = db.listTaskSummaries({ projectId: "project", nodeIds: ["node"] });
        assert.equal(summaries.length, 1);
        assert.equal(summaries[0].parentTaskId, "parent-task");
        assert.equal(summaries[0].nodeId, "node");
        assert.deepEqual(summaries[0].params, {});
        assert.ok(Buffer.byteLength(JSON.stringify(summaries)) < 2_048);
    } finally {
        db.close();
    }
});

test("task routing projection preserves legacy TEXT, compressed inputs and malformed-input behavior", () => {
    const db = new BackendDatabase(":memory:");
    try {
        const update = db.db.prepare("UPDATE tasks SET input_json=? WHERE id=?");
        for (const [id, input] of [
            ["text", JSON.stringify({ projectId: "p", scope: "canvas", workflow: "x".repeat(20_000) })],
            ["brotli", compressStoredJsonText(JSON.stringify({ projectId: "p", scope: "canvas", workflow: "x".repeat(20_000) }))],
            ["invalid-text", "invalid JSON"],
            ["non-strings", JSON.stringify({ projectId: false, scope: { nested: "canvas" } })],
        ] as const) {
            db.createTask(id, "canvas-image", {}, {});
            update.run(input, id);
        }
        const rows = new Map(db.listTaskSummaries().map(row => [row.id, row]));
        assert.deepEqual(rows.get("text")?.input, { projectId: "p", scope: "canvas" });
        assert.deepEqual(rows.get("brotli")?.input, { projectId: "p", scope: "canvas" });
        assert.equal(rows.get("brotli")?.projectId, "p");
        assert.deepEqual(rows.get("invalid-text")?.input, {});
        assert.deepEqual(rows.get("non-strings")?.input, {});
        db.db.prepare("UPDATE tasks SET created_at=? WHERE id='text'").run("2099-01-01T00:00:00.000Z");
        update.run(compressStoredJsonText("invalid JSON"), "brotli");
        assert.equal(db.listTaskSummaries({ limit: 1 })[0].id, "text", "decode only the requested page");
        assert.throws(() => db.listTaskSummaries());
        update.run(Buffer.from("ICBR1corrupt"), "brotli");
        assert.throws(() => db.listTaskSummaries(), /Corrupt compressed JSON/);
        update.run(gzipSync(JSON.stringify({ projectId: "p" })), "brotli");
        assert.throws(() => db.listTaskSummaries(), /Unsupported compressed JSON/, "gzip is migration-only");
    } finally { db.close(); }
});

test("paged summaries decode compressed inputs and settings once per displayed task", t => {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const large = "表单内容".repeat(30_000);
    for (let i = 0; i < 15; i++) {
        db.createTask("task-" + i, "canvas-image", { projectId: "p", scope: "canvas", workflow: large }, { prompt: large, parentTaskId: "parent-" + i });
    }
    const ids = db.listTasks({ projectId: "p", offset: 6, limit: 4 }).map(t => t.id);
    let calls = 0;
    db.db.function("stored_json_text", { deterministic: true }, value => {
        calls++;
        return storedJsonText(value);
    });
    const summary = db.listTaskSummaries({ projectId: "p", offset: 6, limit: 4 });
    assert.deepEqual(summary.map(task => task.id), ids);
    assert.deepEqual(summary.map(task => task.parentTaskId), ids.map(id => id.replace("task-", "parent-")));
    assert.equal(calls, 2 * summary.length);
});

test("HTTP summary=true for exact task IDs omits bulky snapshots while preserving order and missing-ID behavior", async t => {
    const db = new BackendDatabase(":memory:");
    const { app } = startServer(db, { url: "http://127.0.0.1", token: "test", port: 0, origins: ["*"] });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    t.after(() => { server.closeAllConnections(); server.close(); db.close(); });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/tasks?`;
    const get = async (query: string) => {
        const response = await fetch(url + query, { headers: { Authorization: "Bearer test" } });
        assert.equal(response.status, 200);
        return (await response.json() as { tasks: ReturnType<typeof db.listTaskSummaries> }).tasks;
    };
    const large = "work".repeat(25_000);
    for (const id of ["a", "b", "c"]) {
        db.createTask(id, "canvas-image", { projectId: "p", scope: "canvas", workflow: large }, { prompt: large, parentTaskId: "parent" });
        db.updateTask(id, { result: { media: [{ storageKey: "image:" + id }], texts: ["result " + id], snapshot: large } });
    }
    const expected = new Map((await get("summary=true&projectId=p")).map(task => [task.id, task]));
    const detail = await get("taskId=a");
    assert.equal(detail[0].params.prompt, large);
    assert.equal(detail[0].input.workflow, large);
    const hydrate = t.mock.method(db, "getTask");
    const tasks = await get("taskIds=b,unknown,a,b&summary=true");
    assert.ok(Buffer.byteLength(JSON.stringify(tasks)) < 4096);
    assert.deepEqual(tasks, ["b", "a", "b"].map(id => expected.get(id)));
    assert.deepEqual(await get("taskId=c&taskIds=b&summary=true"), [expected.get("c")]);
    assert.deepEqual(await get("taskId=absent&summary=true"), []);
    assert.equal(hydrate.mock.callCount(), 0);
    assert.deepEqual(tasks[0].outputs, [{ storageKey: "image:b" }]);
    assert.deepEqual(tasks[0].result, { texts: ["result b"] });
    assert.equal(tasks[0].parentTaskId, "parent");
});
