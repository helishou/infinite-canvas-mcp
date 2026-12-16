import assert from "node:assert/strict";
import test from "node:test";
import { WorkflowExecutor } from "@basketikun/media-engine/workflows/executor";
import { RunningHubBackend } from "@basketikun/media-engine/runtime/runninghub";
import express from "express";
import { once } from "node:events";
import { createServer } from "node:http";
import { registerAgentRuntimeRoutes } from "../server/agent-runtime-routes.js";

function localHarness() {
 const records = new Map<string, any>(); let prepares = 0, executes = 0; let unblock: (() => void) | undefined;
 const tasks = { get: (id: string) => records.get(id) };
 const executor = new WorkflowExecutor({} as never, tasks as never, {} as never);
 const runtime = executor as unknown as { prepareRun: (...args: any[]) => Promise<any>; executeAndFinalize: (ctx: any) => Promise<any> };
 runtime.prepareRun = async (...args) => { prepares++; if (unblock !== undefined) await new Promise<void>(resolve => { unblock = resolve; }); const id = args[6]; const task = { id, kind: "workflow", status: "running" }; records.set(id, task); return { task }; };
 runtime.executeAndFinalize = async () => { executes++; return {}; };
 const run = (id: string) => executor.runBackground({}, { fields: [] } as never, {}, "client", undefined, "workflow-A", id);
 return { records, executor, run, tasks, counts: () => ({ prepares, executes }), delay: () => { unblock = () => {}; }, release: () => unblock?.() };
}

test("same local client ID joins a slow preparation and executes only once", async () => {
 const h = localHarness(); h.delay(); const first = h.run("same"); const second = h.run("same"); h.release();
 assert.deepEqual(await Promise.all([first, second]), [{ taskId: "same" }, { taskId: "same" }]); assert.deepEqual(h.counts(), { prepares: 1, executes: 1 });
});
test("local existing active, succeeded, and failed IDs return receipts without preparation", async () => {
 const h = localHarness(); for (const status of ["running", "succeeded", "failed", "cancelled"]) { h.records.set(status, { id: status, kind: "workflow", status }); assert.deepEqual(await h.run(status), { taskId: status }); }
 assert.deepEqual(h.counts(), { prepares: 0, executes: 0 }); await h.run("explicit-new-ID"); assert.deepEqual(h.counts(), { prepares: 1, executes: 1 });
});
test("a new executor reconnects to a persisted task instead of executing it again", async () => {
 const h = localHarness(); await h.run("persisted"); const restarted = new WorkflowExecutor({} as never, h.tasks as never, {} as never);
 assert.deepEqual(await restarted.runBackground({}, { fields: [] } as never, {}, "client", undefined, "workflow-A", "persisted"), { taskId: "persisted" });
 assert.deepEqual(h.counts(), { prepares: 1, executes: 1 });
});
test("RunningHub existing client ID is reused before config or enqueue", async () => {
 const old = { id: "rh-original", kind: "runninghub:workflow", status: "running" }; const tasks = { get: (id: string) => id === old.id ? old : undefined };
 const backend = new RunningHubBackend(tasks as never, {} as never, undefined, {} as never, {} as never);
 const runtime = backend as unknown as { startTask: (...args: any[]) => Promise<any> };
 assert.equal(await runtime.startTask("runninghub:workflow", {}, {}, old.id, false), old);
 const restarted = new RunningHubBackend(tasks as never, {} as never, undefined, {} as never, {} as never) as unknown as typeof runtime;
 assert.equal(await restarted.startTask("runninghub:workflow", {}, {}, old.id, false), old);
});
test("retired RunningHub execution returns its migration hint without submitting anything", async (t) => {
 const app = express(); app.use(express.json());
 let lookups = 0;
 registerAgentRuntimeRoutes(app, { settings: { get: () => { lookups++; return null; } } } as never, {} as never);
 const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
 t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
 const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/agent/runninghub/workflows/profile-A/run`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ clientTaskId: "same-id" }),
 });
 assert.equal(response.status, 410);
 assert.equal((await response.json()).code, "RUNNINGHUB_MOVED");
 assert.equal(lookups, 0);
});

test("RunningHub status is owned by the selected engine and preserves its replay capability", async (t) => {
 const calls: string[] = [];
 const engine = createServer((req, res) => {
  calls.push(req.url || "");
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(req.url === "/health" ? { ok: true } : { workflowTaskReplaySafe: true, hasApiKey: false }));
 });
 engine.listen(0, "127.0.0.1"); await once(engine, "listening");
 t.after(() => { engine.closeAllConnections(); return new Promise<void>(resolve => engine.close(() => resolve())); });
 const app = express();
 registerAgentRuntimeRoutes(app, { settings: { get: () => ({ channels: [{ kind: "engine", baseUrl: `http://127.0.0.1:${(engine.address() as { port: number }).port}` }] }) } } as never, {} as never);
 const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
 t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
 const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/agent/runninghub/status`);
 assert.equal(response.status, 200);
 assert.deepEqual(await response.json(), { workflowTaskReplaySafe: true, hasApiKey: false });
 assert.deepEqual(calls, ["/health", "/api/runninghub"]);
});
