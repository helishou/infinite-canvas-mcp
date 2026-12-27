import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createDevReloadGate, prepareReloadJobCheck } from "./dev-reload.js";

test("dependency-only polling allows reload, but pending submissions and ordinary new work still protect the process", t => {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE drama_pipeline_jobs(status TEXT,updated_at TEXT,task_id TEXT,started_at TEXT,payload_json TEXT)");
    const check = prepareReloadJobCheck(db);
    const waiting = { lastDependencyWait: "missing input" };
    const add = db.prepare("INSERT INTO drama_pipeline_jobs VALUES (?, '2026-01-02', ?, NULL, ?)");
    add.run("queued", null, JSON.stringify(waiting));
    assert.equal(check.get("2026-01-01"), undefined);
    for (const [status, task, payload] of [
        ["queued", null, "{}"], ["queued", null, "invalid"], ["running", null, JSON.stringify(waiting)],
        ["queued", "receipt", JSON.stringify(waiting)], ["queued", null, JSON.stringify({ ...waiting, renderSubmissionPending: true })],
        ...["videoSubmission", "recoveryTaskId", "directWrite", "renderKey", "renderInput", "renderRecoveryTaskId", "renderRecoveryStorageKey", "promptSubmissionId", "receiptMissingForTaskId", "submissionReviewForTaskId", "awaitingObservationForTaskId"].map(key => ["queued", null, JSON.stringify({ ...waiting, [key]: "retained" })] as const),
    ] as const) {
        db.exec("DELETE FROM drama_pipeline_jobs");
        add.run(status, task, payload);
        assert.ok(check.get("2026-01-01"));
        assert.equal(check.get("2026-01-03"), undefined);
    }
});

test("reload waits for business work and in-flight mutations, then fences new writes", () => {
    const gate = createDevReloadGate();
    const response = Object.assign(new EventEmitter(), { status: () => response, json: (_body: unknown) => response });
    let entered = 0;
    gate.middleware({ method: "POST" } as never, response as never, () => { entered++; });
    assert.equal(gate.tryReload(() => false), false);
    response.emit("finish"); response.emit("close");
    assert.equal(gate.tryReload(() => true), false);
    assert.equal(gate.tryReload(() => false), true);
    let rejectedStatus = 0;
    const rejection = { status: (status: number) => { rejectedStatus = status; return rejection; }, json: () => {} };
    gate.middleware({ method: "POST" } as never, rejection as never, () => { entered++; });
    assert.equal(rejectedStatus, 503);
    assert.equal(entered, 1, "a reload cannot race with a newly submitted task");
});

test("read-only streams do not prevent reload, interrupted writes release their fence", () => {
    const gate = createDevReloadGate();
    gate.middleware({ method: "GET" } as never, {} as never, () => {});
    const response = new EventEmitter();
    gate.middleware({ method: "PATCH" } as never, response as never, () => {});
    assert.equal(gate.tryReload(() => false), false);
    response.emit("close");
    assert.equal(gate.tryReload(() => false), true);
});
