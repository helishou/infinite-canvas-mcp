import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { resolveEngineDirs, setEngineDirs } from "../engine-contract/dirs.js";
import { saveInstances } from "../engine-contract/instances.js";
import type { WorkflowCatalog, WorkflowSourceLink } from "../engine-contract/workflow-catalog.js";
import { registerWorkflowRoutes } from "./routes.js";

test("a linked workflow checks only its registered source on import, detail and sync", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "workflow-source-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  setEngineDirs(resolveEngineDirs({ dataDir: root }));
  const local = "127.0.0.1:8188";
  const remote = "remote.example:8188";
  const unregistered = "localhost:8189";
  const workflows = path.join(root, "user/default/workflows");
  const relativePath = "nested/示例.json";
  const sourcePath = path.join(workflows, relativePath);
  await fs.mkdir(path.dirname(sourcePath), { recursive: true });
  await fs.writeFile(path.join(root, "main.py"), "");
  await saveInstances({
    instances: [`http://${local}/`, remote],
    roots: { [local]: root, [remote]: root, [unregistered]: root },
  });
  await fs.writeFile(sourcePath, '{"nodes":[1]}');
  await fs.writeFile(path.join(workflows, "hidden.CONFIG.JSON"), "{}");
  await fs.writeFile(path.join(workflows, "other.txt"), "{}");
  for (let i = 0; i < 16; ++i) {
    const dir = path.join(workflows, `unrelated-${i}`);
    await fs.mkdir(dir);
    await Promise.all(Array.from({ length: 16 }, (_, j) => fs.writeFile(path.join(dir, `${j}.json`), "{}")));
  }

  let source: WorkflowSourceLink | undefined;
  let graph: unknown;
  const store = {
    list: async () => [],
    upload: async (name: string, value: unknown) => { graph = value; return { name }; },
    saveWorkflow: async (_: string, value: unknown) => { graph = value; },
    saveSourceLink: async (_: string, link: WorkflowSourceLink) => { source = link; },
    get: async () => ({ source: { ...source } }),
  };
  const app = express();
  app.use(express.json());
  registerWorkflowRoutes(app, store as unknown as WorkflowCatalog);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  const url = `${base}/workflows/${encodeURIComponent(path.basename(relativePath))}`;
  const load = (file: string, instance = local) => fetch(`${base}/workflows/import-comfyui`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ instance, relativePath: file }),
  });
  const state = async () => ((await (await fetch(url)).json()) as { source: WorkflowSourceLink }).source.syncState;
  const listed = await (await fetch(`${base}/comfyui/local-workflows`)).json() as { workflows: WorkflowSourceLink[] };
  assert.equal(listed.workflows.length, 257);
  assert.ok(listed.workflows.some(item => item.instance === local && item.relativePath === relativePath));

  const realSource = await fs.realpath(sourcePath);
  const directories = t.mock.method(fs, "readdir");
  const stats = t.mock.method(fs, "stat");
  const links = t.mock.method(fs, "lstat");
  const reads = t.mock.method(fs, "readFile");
  assert.equal((await load(relativePath)).status, 201);
  assert.deepEqual(graph, { nodes: [1] });
  assert.equal(await state(), "current");
  await fs.writeFile(sourcePath, '{"nodes":[2]}');
  assert.equal(await state(), "changed");
  assert.equal((await fetch(`${url}/sync-comfyui`, { method: "POST" })).status, 200);
  assert.deepEqual(graph, { nodes: [2] });
  assert.equal(await state(), "current");
  const io = {
    directories: directories.mock.callCount(), stats: stats.mock.callCount(), links: links.mock.callCount(),
    configs: reads.mock.calls.filter(c => c.arguments[0] === path.join(root, "comfyui-instances.json")).length,
    sources: reads.mock.calls.filter(c => c.arguments[0] === realSource).length,
  };
  t.diagnostic(`257 workflows, 5 source checks: ${JSON.stringify(io)}`);
  assert.deepEqual(io, { directories: 0, stats: 0, links: 10, configs: 5, sources: 5 });

  for (const file of ["nested/../" + relativePath, "/" + relativePath, "nested//示例.json", "nested/./示例.json", "hidden.CONFIG.JSON", "other.txt"]) {
    assert.equal((await load(file)).status, 400, file);
  }
  for (const instance of [remote, unregistered]) assert.equal((await load(relativePath, instance)).status, 400);
  if (process.platform !== "win32") {
    await fs.symlink(sourcePath, path.join(workflows, "alias.json"));
    await fs.symlink(path.dirname(sourcePath), path.join(workflows, "alias"));
    assert.equal((await load("alias.json")).status, 400);
    assert.equal((await load("alias/示例.json")).status, 400);
  }
  await fs.unlink(path.join(root, "main.py"));
  assert.equal((await load(relativePath)).status, 400);
  assert.equal(await state(), "missing");
  assert.equal((await fetch(`${url}/sync-comfyui`, { method: "POST" })).status, 400);
  assert.deepEqual(graph, { nodes: [2] });
});
