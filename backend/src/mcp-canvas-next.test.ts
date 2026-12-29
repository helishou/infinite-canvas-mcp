import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { BackendDatabase } from "./db.js";
import { createStores } from "./stores/index.js";
import { H3ClipInputs } from "./canvas/h3-clip-inputs.js";
import { startServer } from "./server.js";
import { registerBackendMcpHttpRoutes } from "./mcp.js";
import { toolInputSchemas } from "@basketikun/canvas-agent/schemas";

/** P7d 夹具 L：一次 canvas_next 覆盖「阶段 + 参考就绪 + 任务状态」，nextAction 唯一且参数合法。
 *  runtimeTaskId / status 由任务维护，不能通过画布 ops 写，所以任务态场景各自建独立项目。 */

const character = { id: "actor", type: "character", title: "Actor", metadata: { characterImages: [{ storageKey: "image:face" }], characterPrimaryIndex: 0 } };
const scene = { id: "scene", type: "scene", title: "Room", metadata: { sceneImage: { storageKey: "image:room" } } };
const clip = (id: string, extra: Record<string, unknown> = {}) => ({
    id, prompt: `片段 ${id} 的提示词`, duration: 5, status: "idle",
    referenceBindings: [{ id: `${id}-ref`, assetId: "actor", role: "character_turnaround", enabled: true, storageKey: "image:face" }],
    results: [], ...extra,
});
const projectWith = (id: string, segments: Array<Record<string, unknown>>) =>
    ({ id, title: `Canvas next ${id}`, revision: 3, nodes: [character, scene, { id: "unused-room", type: "scene", title: scene.title, metadata: {} }, { id: "h3", type: "minimax-h3:video", metadata: { segments } }], connections: [] }) as never;

test("canvas_next returns one stage, one next action and a legal argument set", async t => {
    const originalToken = process.env.INFINITE_CANVAS_BACKEND_TOKEN;
    process.env.INFINITE_CANVAS_BACKEND_TOKEN = "fixture";
    t.after(() => { if (originalToken === undefined) delete process.env.INFINITE_CANVAS_BACKEND_TOKEN; else process.env.INFINITE_CANVAS_BACKEND_TOKEN = originalToken; });
    const db = new BackendDatabase(":memory:");
    db.createCanvasProject(projectWith("next-invalid", [clip("look", {
        prompt: "Change from <Picture 4> into <Picture 3>.",
        referenceBindings: [1, 2, 3, 4].map(n => ({ id: "ref" + n, assetId: "asset" + n,
            role: "other", mediaType: "image", enabled: n !== 4, storageKey: "image:" + n })),
    })]));
    db.createCanvasProject(projectWith("next", [clip("clip-1"), clip("clip-2")]));
    const runningTask = db.createTask("next-running", "canvas-h3-run", { projectId: "next-busy", nodeId: "h3" }, {});
    db.createCanvasProject(projectWith("next-busy", [clip("clip-1", { runtimeTaskId: runningTask.id }), clip("clip-2")]));
    const temp = mkdtempSync(join(tmpdir(), "canvas-next-video-"));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    // A successful selected output requires its reference bytes, not just a logical storage key.
    const facePath = join(temp, "face.png");
    const face = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=", "base64");
    writeFileSync(facePath, face);
    db.upsertMediaFile({ storageKey: "image:face", filePath: facePath, mimeType: "image/png",
        bytes: face.byteLength, width: 1, height: 1, durationMs: null, createdAt: new Date().toISOString() });
    const videoPath = join(temp, "completed.mp4");
    writeFileSync(videoPath, "fixture");
    for (const storageKey of ["video:a", "video:b", "video:no-bytes"]) {
        db.upsertMediaFile({ storageKey, filePath: storageKey === "video:no-bytes" ? join(temp, "absent.mp4") : videoPath,
            mimeType: "video/mp4", bytes: 7, width: 16, height: 9, durationMs: 5000, createdAt: new Date().toISOString() });
    }
    const stores = createStores(db);
    const fingerprint = (project: ReturnType<typeof db.getCanvasProject> & {}, segmentId: string, segmentIndex: number) =>
        new H3ClipInputs(stores, { project, defaults: new H3ClipInputs(stores).defaults() })
            .cacheState({ projectId: project.id }, { nodeId: "h3", segmentId, segmentIndex }, {}, new Map()).outputFingerprint;
    const archive = (projectId: string, segmentId: string, index: number, value?: string) =>
        db.applyCanvasProjectOperations(projectId, undefined, [{ type: "update_h3_segment", nodeId: "h3", segmentId,
            patch: { cacheFingerprint: value ?? fingerprint(db.getCanvasProject(projectId)!, segmentId, index) } }] as never, { runtimeWrite: true });
    db.createCanvasProject(projectWith("next-done", [
        clip("clip-1", { status: "success", resultStorageKey: "video:a", results: [{ storageKey: "video:a" }] }),
        clip("clip-2", { status: "success", resultStorageKey: "video:b", results: [{ storageKey: "video:b" }] }),
    ]));
    archive("next-done", "clip-1", 0);
    archive("next-done", "clip-2", 1);
    db.createCanvasProject(projectWith("next-reference-unverified", [clip("one", {
        status: "success", resultStorageKey: "video:a",
        referenceBindings: [{ id: "missing-face", role: "other", enabled: true, storageKey: "image:missing-face", assetId: "missing" }],
    })]));
    archive("next-reference-unverified", "one", 0);
    db.createCanvasProject(projectWith("next-pruned-task", [clip("one", { runtimeTaskId: "purged", status: "success", resultStorageKey: "video:a" })]));
    archive("next-pruned-task", "one", 0);
    db.createCanvasProject(projectWith("next-stale", [clip("stale", { status: "success", resultStorageKey: "video:a", prompt: "新版提示词" })]));
    const old = projectWith("next-stale", [clip("stale", { status: "success", resultStorageKey: "video:a" })]);
    archive("next-stale", "stale", 0, fingerprint(old, "stale", 0));
    db.createCanvasProject(projectWith("next-false-delivery", [
        clip("unregistered", { status: "success", resultStorageKey: "video:unknown" }),
        clip("missing-file", { status: "success", resultStorageKey: "video:no-bytes" }),
        clip("prompt-empty", { status: "success", resultStorageKey: "video:a", prompt: " " }),
        clip("loading", { status: "loading", resultStorageKey: "video:a" }),
        clip("outdated", { status: "success", resultStorageKey: "video:a", inputOutdated: true }),
    ]));
    const targetProject = projectWith("next-target", [clip("finished", { status: "success", resultStorageKey: "video:a" })]) as unknown as { nodes: unknown[] };
    targetProject.nodes.push({ id: "h3-second", type: "minimax-h3:video", metadata: { segments: [clip("to-generate")] } });
    db.createCanvasProject(targetProject as never);
    archive("next-target", "finished", 0);
    const parent = db.createTask("next-parent", "canvas-h3-run", { projectId: "next-parent-pending", nodeId: "h3" }, {});
    db.createCanvasProject(projectWith("next-parent-pending", [clip("clip-1", {
        status: "success", resultStorageKey: "video:a", parentTaskId: parent.id, runtimeTaskId: "child-completed",
    })]));
    archive("next-parent-pending", "clip-1", 0);
    for (const [projectId, error] of [["next-receipt", "ENGINE_VIDEO_STATUS_UNVERIFIED: missing receipt"],
        ["next-archived-receipt", "ENGINE_VIDEO_RECEIPT_ARCHIVED: released; ENGINE_VIDEO_STATUS_UNVERIFIED previously"]]) {
        const taskId = projectId + "-task";
        db.createTask(taskId, "canvas-h3-run", { projectId, nodeId: "h3" }, {});
        db.updateTask(taskId, { status: "failed", error });
        db.createCanvasProject(projectWith(projectId, [clip("one", { runtimeTaskId: taskId, status: "error" })]));
    }
    const mixedFailed = db.createTask("next-known-failure", "canvas-h3-run", { projectId: "next-mixed", nodeId: "h3" }, {});
    db.updateTask(mixedFailed.id, { status: "failed", progress: 1, error: "Error: spawn ffprobe ENOENT" });
    const mixedRunning = db.createTask("next-active", "canvas-h3-run", { projectId: "next-mixed", nodeId: "h3" }, {});
    db.createCanvasProject(projectWith("next-mixed", [
        clip("old-failure", { runtimeTaskId: mixedFailed.id, status: "error" }),
        clip("active", { runtimeTaskId: mixedRunning.id, status: "loading" }),
    ]));
    db.createCanvasProject(projectWith("next-unknown", [clip("unread", { runtimeTaskId: "missing-task", status: "loading" })]));
    const manyTaskIds = Array.from({ length: 33 }, (_, i) =>
        db.createTask(`next-batch-${i}`, "canvas-h3-run", { projectId: "next-many", nodeId: "h3" }, {}).id);
    db.createCanvasProject(projectWith("next-many", manyTaskIds.map((runtimeTaskId, i) =>
        clip(`clip-${i}`, { runtimeTaskId, status: "loading" }))));
    // 现场踩到的坑：段被标 cancelled 但没有任务号，裁决不能给出空 taskId 的动作。
    const pagedIds = Array.from({ length: 145 }, (_, i) => "clip-" + (i + 1));
    db.createCanvasProject(projectWith("next-paged", pagedIds.map((id, i) =>
        clip(id, i < 62 ? { prompt: "" } : {}))));
    db.createCanvasProject(projectWith("next-orphan", [clip("clip-1", { status: "cancelled" }), clip("clip-2")]));

    db.createCanvasProject(projectWith("next-historical", [clip("clip-1", { results: [{ storageKey: "video:old" }] })]));

    db.createCanvasProject(projectWith("next-missing-scene", [clip("clip-1", {
        referenceBindings: [{ id: "missing-room", role: "scene", enabled: true, sourceNodeId: "unused-room" }],
    }), clip("clip-2")]));
    db.createCanvasProject(projectWith("next-text-only", [clip("clip-1", { taskMode: "t2va", referenceBindings: [] })]));

    const config = { url: "http://127.0.0.1", port: 0, token: "fixture", origins: ["*"] };
    const { app } = startServer(db, config);
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const routes = registerBackendMcpHttpRoutes(app, { ...config, url });
    const client = new Client({ name: "canvas-next", version: "1" });
    t.after(async () => { await client.close(); await routes.closeAll(); server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); db.close(); });
    await client.connect(new StreamableHTTPClientTransport(new URL(url + "/mcp")));

    const next = async (projectId: string, args: Record<string, unknown> = {}) => {
        const result: any = await client.callTool({ name: "canvas_next", arguments: { projectId, ...args } });
        assert.notEqual(result.isError, true, JSON.stringify(result));
        return JSON.parse(result.content.find((item: any) => item.type === "text").text);
    };

    // The formerly silent samples returned only 12 of 62 blockers and 50 of 145 clips.
    const diagnosis = await next("next-paged", { view: "full" });
    assert.equal(diagnosis.blockerCount, 62);
    assert.deepEqual(diagnosis.blockerCountsByCode, { PROMPT_MISSING: 62 });
    assert.equal(diagnosis.pages.blockers.total, 62);
    assert.equal(diagnosis.pages.blockers.returnedCount, 12);
    assert.equal(diagnosis.pages.clips.total, 145);
    const collected = async (section: string) => {
        let current = diagnosis, calls = 1;
        const items = [...current[section]];
        while (current.pages[section].nextRead) {
            const { tool, args } = current.pages[section].nextRead;
            assert.equal(tool, "canvas_next");
            const fetched = await next("next-paged", args);
            assert.equal(fetched.pages[section].offset, items.length);
            assert.equal(fetched.pages[section].returnedCount, fetched[section].length);
            assert.deepEqual(fetched.nextAction, diagnosis.nextAction, "paging must not change the global verdict");
            items.push(...fetched[section]); current = fetched;
            assert.ok(++calls < 10);
        }
        assert.equal(current.pages[section].truncated, false);
        return items;
    };
    assert.deepEqual((await collected("blockers")).map(item => [item.target, item.code]),
        pagedIds.slice(0, 62).map(id => ["h3/" + id, "PROMPT_MISSING"]));
    assert.deepEqual((await collected("clips")).map(item => item.segmentId), pagedIds);
    const scope = { section: "clips", offset: 130, pageSize: 15 };
    const last = await next("next-paged", scope);
    assert.deepEqual(last.clips.map((item: any) => item.segmentId), pagedIds.slice(130));
    const repeated = await next("next-paged", scope);
    assert.deepEqual(repeated.clips, last.clips);
    assert.deepEqual(repeated.pages, last.pages);
    assert.equal((await next("next-paged", { section: "clips", offset: 300 })).clips.length, 0);
    const oldCursorArgs = diagnosis.pages.blockers.nextRead.args;
    assert.equal((await client.callTool({ name: "canvas_next", arguments: { ...oldCursorArgs, projectId: "next" } })).isError, true);
    db.applyCanvasProjectOperations("next-paged", undefined, [{ type: "update_h3_segment", nodeId: "h3", segmentId: pagedIds[0], patch: { prompt: "revised" } }] as never);
    assert.equal((await client.callTool({ name: "canvas_next", arguments: oldCursorArgs })).isError, true);
    // 1) 全部就绪 → 该去预检，而不是再去「看一眼」。
    const ready = await next("next");
    const invalid = await next("next-invalid");
    assert.equal(invalid.stage, "clip-plan");
    assert.equal(invalid.settled.clipRefs, false);
    assert.equal(invalid.blockers[0].code, "REFERENCE_INVALID");
    assert.match(invalid.nextAction.why, /Picture 4/);
    assert.equal(invalid.nextAction.args.segmentId, "look");
    assert.equal(ready.stage, "clip-run");
    assert.deepEqual(ready.settled, { identity: true, scene: true, clipRefs: true, clipPlan: true, clipRun: false });
    assert.equal(ready.nextAction.tool, "h3_preview_run");
    assert.deepEqual(ready.nextAction.args, { projectId: "next", nodeId: "h3", segmentId: "clip-1", runFromCurrent: false });
    assert.equal(ready.budget.reads, 1, "只有一次项目快照");
    assert.equal(ready.blockers.length, 0);
    assert.equal((await next("next-text-only")).stage, "clip-run");
    const missing = await next("next-missing-scene");
    assert.deepEqual(missing.blockers.find((item: any) => item.code === "SCENE_MEDIA_MISSING")?.affectedClips, ["h3/clip-1"]);

    // 2) 某段缺参考 → clip-plan，裁决指向该段。
    db.applyCanvasProjectOperations("next", undefined, [{ type: "update_h3_segment", nodeId: "h3", segmentId: "clip-2", patch: { referenceBindings: [] } }] as never);
    const unbound = await next("next");
    assert.equal(unbound.stage, "clip-plan");
    assert.equal(unbound.settled.clipRefs, false);
    assert.equal(unbound.nextAction.tool, "h3_preview_run");
    assert.deepEqual(unbound.nextAction.args, { projectId: "next", nodeId: "h3", segmentId: "clip-1", runFromCurrent: false });
    assert.equal(unbound.blockers[0].code, "REFERENCE_UNBOUND");
    assert.equal(unbound.blockers[0].target, "h3/clip-2");

    // 3) 某段缺提示词 → 提示词先于参考。
    db.applyCanvasProjectOperations("next", undefined, [{ type: "update_h3_segment", nodeId: "h3", segmentId: "clip-1", patch: { prompt: "" } }] as never);
    const noPrompt = await next("next");
    assert.equal(noPrompt.nextAction.tool, "h3_get_clip");
    assert.deepEqual(noPrompt.nextAction.args, { projectId: "next", nodeId: "h3", segmentId: "clip-1" });
    assert.ok(noPrompt.blockers.some((item: any) => item.code === "PROMPT_MISSING"));

    // 4) 任务在跑 → 只给等待，并且多读一次任务表。
    const busy = await next("next-busy");
    assert.equal(busy.stage, "clip-run");
    assert.equal(busy.nextAction.tool, "canvas_wait_tasks");
    assert.deepEqual(busy.nextAction.args, { taskIds: [runningTask.id] });
    assert.equal(busy.budget.reads, 2);

    // 5) 已知失败仍显示分级；下一步推进独立且可用的段。
    db.updateTask(runningTask.id, { status: "failed", progress: 1, error: "Error: spawn ffprobe ENOENT" });
    const broken = await next("next-busy");
    assert.deepEqual(broken.nextAction.args, { projectId: "next-busy", nodeId: "h3", segmentId: "clip-2", runFromCurrent: false });
    const failedBlocker = broken.blockers.find((item: any) => item.code === "MEDIA_TOOL_MISSING");
    assert.ok(failedBlocker, JSON.stringify(broken.blockers));
    assert.equal(failedBlocker.scope, "environment");
    assert.equal(failedBlocker.doNotRetry, true);

    // 6) 全部有结果 → deliver，不再给动作。
    const delivered = await next("next-done");
    assert.equal(delivered.stage, "deliver");
    assert.equal(delivered.nextAction, null);
    assert.equal(delivered.settled.clipRun, true);
    assert.ok(delivered.humanReview.length > 0, "身份/场景锚点应进入人眼确认清单");

    const missingReferenceBytes = await next("next-reference-unverified", { view: "full" });
    assert.equal(missingReferenceBytes.stage, "clip-run");
    assert.equal(missingReferenceBytes.clips[0].outputState, "unverified");
    assert.equal(missingReferenceBytes.clips[0].hasResult, false);
    assert.equal(missingReferenceBytes.nextAction.tool, "h3_get_clip", "missing reference bytes must not trigger another generation");
    const falseDelivery = await next("next-false-delivery", { view: "full" });
    assert.notEqual(falseDelivery.stage, "deliver");
    assert.equal(falseDelivery.settled.clipRun, false);
    assert.equal(falseDelivery.counts.done, 0);
    assert.equal(falseDelivery.counts.running, 1);
    assert.equal(falseDelivery.counts.missingPrompt, 1);
    const receipts = await (await fetch(url + "/canvas/projects/next-false-delivery?view=selected-outputs&token=fixture")).json() as any;
    assert.equal(receipts.selectedOutputs.find((r: any) => r.segmentId === "prompt-empty")?.reviewReason, "missing_prompt");
    assert.equal(receipts.selectedOutputs.find((r: any) => r.segmentId === "outdated")?.reviewReason, undefined);
    assert.equal(receipts.project, undefined, "Canvas receives a compact evidence-only response");
    assert.deepEqual(Object.fromEntries(receipts.selectedOutputs.map((row: any) => [row.segmentId, row.state])),
        Object.fromEntries(falseDelivery.clips.map((row: any) => [row.segmentId, row.outputState])));
    assert.equal((await next("next-pruned-task")).counts.done, 1, "removing an obsolete task does not destroy the verified archive");
    const stale = await next("next-stale", { view: "full" });
    assert.notEqual(stale.stage, "deliver");
    assert.equal(stale.clips[0].hasResult, false);
    assert.equal(stale.clips[0].outputState, "unverified");
    assert.equal(stale.nextAction.tool, "h3_get_clip");
    const parentPending = await next("next-parent-pending");
    assert.notEqual(parentPending.stage, "deliver");
    assert.deepEqual(parentPending.nextAction.args, { taskIds: [parent.id] });
    const target = await next("next-target");
    assert.equal(target.nextAction.tool, "h3_preview_run");
    assert.deepEqual(target.nextAction.args, { projectId: "next-target", nodeId: "h3-second", segmentId: "to-generate", runFromCurrent: false });
    const uncertain = await next("next-receipt");
    assert.equal(uncertain.nextAction.tool, "canvas_task_status");
    assert.deepEqual(uncertain.nextAction.args, { taskId: "next-receipt-task" });
    assert.deepEqual(uncertain.blockers.find((b: any) => b.code === "ENGINE_VIDEO_STATUS_UNVERIFIED").fix.input, uncertain.nextAction.args);
    const closed = await next("next-archived-receipt");
    assert.equal(closed.nextAction, null, "no automatic submit or recovery of archived requests");
    assert.equal(closed.blockers[0].code, "ENGINE_VIDEO_RECEIPT_ARCHIVED");
    assert.match(closed.blockers[0].fix.summary, /明确要求/);
    const mixed = await next("next-mixed");
    assert.equal(mixed.nextAction.tool, "canvas_wait_tasks");
    assert.deepEqual(mixed.nextAction.args.taskIds, [mixedRunning.id]);
    assert.ok(mixed.blockers.some((item: any) => item.code === "MEDIA_TOOL_MISSING" && item.taskId === mixedFailed.id));
    const unknown = await next("next-unknown");
    assert.equal(unknown.nextAction.tool, "canvas_task_status");
    assert.equal(unknown.nextAction.args.taskId, "missing-task");
    assert.equal(unknown.blockers[0].code, "TASK_STATUS_UNAVAILABLE");
    const many = await next("next-many");
    assert.equal(many.counts.running, 33);
    assert.equal(many.nextAction.tool, "canvas_wait_tasks");
    assert.deepEqual(many.nextAction.args.taskIds, manyTaskIds.slice(0, 32));
    toolInputSchemas.canvas_wait_tasks.parse(many.nextAction.args);

    const historical = await next("next-historical", { view: "full" });
    assert.equal(historical.settled.clipRun, false);
    assert.equal(historical.clips[0].hasResult, false);

    // 7) 段标记 cancelled 但没有任务号 → 不发空参数动作，退回读该段。
    const orphan = await next("next-orphan");
    assert.notEqual(orphan.nextAction.tool, "canvas_task_status");
    assert.equal(orphan.nextAction.tool, "h3_preview_run");
    assert.equal(orphan.nextAction.args.taskId, undefined);
    assert.equal(orphan.nextAction.args.segmentId, "clip-2");

    // 8) 每个 nextAction 的参数都必须能被目标工具校验通过，且只有一个动作。
    for (const receipt of [ready, unbound, noPrompt, busy, broken, orphan]) {
        const action = receipt.nextAction;
        assert.ok(action && typeof action.tool === "string", JSON.stringify(receipt));
        assert.equal(Array.isArray(action), false);
        const schema = (toolInputSchemas as Record<string, any>)[action.tool];
        if (schema) {
            schema.parse(action.args);
        } else {
            const required: Record<string, string[]> = {
                h3_get_clip: ["projectId", "nodeId", "segmentId"],
                h3_get_clip_references: ["projectId", "nodeId", "segmentId"],
                h3_get_node: ["projectId", "nodeId"],
                h3_preview_run: ["projectId"],
            };
            for (const key of required[action.tool] || []) assert.ok(action.args[key], `${action.tool} 缺 ${key}`);
        }
    }

    // 8) compact 不带逐段明细，也不夹带正文；full 才有。
    const compact = await next("next-done");
    assert.equal(compact.clips, undefined);
    assert.equal(JSON.stringify(compact).includes("片段"), false);
    const full = await next("next-done", { view: "full" });
    assert.equal(full.clips.length, 2);
    assert.equal(full.clips[0].promptChars > 0, true);
    assert.equal(full.clips[0].hasResult, true);
});
