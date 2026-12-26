import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { BackendDatabase } from "../db.js";
import { BackendEventBus } from "../events.js";
import { createStores } from "../stores/index.js";
import { CanvasH3Runner, boundH3ParentTaskIds } from "./h3-runner.js";
import { CanvasVideoDispatcher } from "./video-dispatcher.js";

const model = "test::custom/video.json";
const revision = "v1:" + "a".repeat(64);
const mp4 = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function until<T>(condition: () => Promise<T | undefined> | T | undefined) {
    for (let i = 0; i < 750; i++) {
        const result = await condition();
        if (result !== undefined) return result;
        await pause(20);
    }
    throw new Error("timed out waiting for exact test state");
}

async function worker(role: string, variant: string, data: string, gate: string) {
    const db = new BackendDatabase(join(data, "runtime.sqlite"));
    const stores = createStores(db), events = new BackendEventBus();
    const dispatcher = new CanvasVideoDispatcher(stores, {} as never, {} as never);
    const runner = new CanvasH3Runner(stores, events, dispatcher);
    const parentId = "test-parent";
    let stop: (() => void) | undefined;
    const snapshot = () => {
        const parent = stores.tasks.get(parentId)!;
        const child = stores.tasks.get(String(parent.result?.currentChildTaskId))!;
        const project = stores.projects.get("p")!;
        const clip = ((project.nodes[0].metadata as { segments: Array<Record<string, unknown>> }).segments[0]);
        return { cancelDisposition: child.result?.submissionReviewDisposition, parentStatus: parent.status, phase: parent.result?.phase, childStatus: child.status,
            parentError: parent.error, clipStatus: clip.status, clipOutput: clip.resultStorageKey,
            clipOwner: clip.runtimeTaskId, archived: !!stores.media.meta(String(clip.resultStorageKey || "")),
            receipt: stores.tasks.events(child.id).findLast(e => e.type === "engine_submitted")?.payload.engineTaskId,
            originals: db.listTasks({ kind: "canvas-video" }).length };
    };
    try {
        if (role === "first") {
            stores.settings.set("ai.config", { channels: [{ id: "test", kind: "api", baseUrl: gate }] });
            stores.settings.set("plugin:minimax-h3:defaults:v1", { selectedVideoModel: model, selectedVideoModelEnabled: true });
            db.createCanvasProject({ id: "p", nodes: [{ id: "n", type: "minimax-h3", metadata: { segments: [
                { id: "s", mode: "t2v", prompt: "a swaying bell", duration: 4 },
            ] } }], connections: [] });
            runner.start({ projectId: "p", nodeId: "n", segmentId: "s" }, parentId);
            if (variant === "in-flight") {
                // Killed by the parent only after the engine receives the POST.
                await new Promise(() => { process.on("message", () => {}); });
                return;
            }
            if (variant === "cancelled") {
                await until(() => {
                    const parent = stores.tasks.get(parentId)!;
                    const childId = String(parent.result?.currentChildTaskId || "");
                    return childId && stores.tasks.events(childId).some(e => e.type === "engine_submitted") ? true : undefined;
                });
                await runner.cancel(parentId);
            } else {
                await until(() => stores.tasks.get(parentId)?.status === "failed" ? true : undefined);
                assert.equal(snapshot().phase, "awaiting_submission_reconciliation", snapshot().parentError || "");
                if (variant === "legacy" || variant === "missing") {
                    // Simulate a pre-upgrade task: the legacy engine task id, when present,
                    // survives separately. Removing only this new event cannot invent a receipt.
                    const task = stores.tasks.get(parentId)!;
                    db.db.prepare("DELETE FROM task_events WHERE task_id = ? AND type = 'engine_video_request'").run(String(task.result?.currentChildTaskId));
                }
            }
            process.send!(snapshot());
            // Keep the process alive so the test can kill it without running cleanup.
            await new Promise(() => { process.on("message", () => {}); });
        } else {
            const bound = [...boundH3ParentTaskIds(stores.projects.list())];
            const candidates = db.listStartupRecoveryTasks(bound, 100);
            stop = runner.startOrphanSweep(30);
            for (const task of candidates) {
                if (task.kind === "canvas-h3-run") {
                    if (await runner.reconcileOrphanedRunning(task)) continue;
                    if (runner.reconcileOrphanedOnStartup(task)) continue;
                    await runner.reconcileTerminal(task);
                } else if (task.kind === "canvas-video" && ["queued", "running"].includes(task.status)) dispatcher.resume(task);
            }
            if (variant === "cancelled") {
                await until(() => snapshot().cancelDisposition === "released_cancelled" ? true : undefined);
            } else if (variant === "missing") {
                await pause(100);
            } else {
                await until(() => {
                    const state = snapshot();
                    const expected = variant === "negative" ? state.phase === "submission_not_submitted" : state.clipStatus === "success";
                    return expected ? state : undefined;
                });
            }
            process.send!(snapshot());
        }
    } finally {
        stop?.();
        db.close();
        process.disconnect?.();
    }
}

function childOutput(child: ChildProcess): Promise<Record<string, unknown>> {
    const errors: Buffer[] = [];
    child.stderr?.on("data", (data: Buffer) => errors.push(data));
    return new Promise((resolve, reject) => {
        child.once("message", value => resolve(value as Record<string, unknown>));
        child.once("error", reject);
        child.once("exit", (code, signal) => reject(new Error(`worker exited before reporting (${code}, ${signal}): ${Buffer.concat(errors)}`)));
    });
}

if (process.env.TEST_H3_RESTART_ROLE) {
    const { TEST_H3_RESTART_ROLE: role, TEST_H3_RESTART_CASE: variant, INFINITE_CANVAS_DATA_DIR: data, TEST_H3_RESTART_GATE: gate } = process.env;
    await worker(role, variant!, data!, gate!);
} else {
    for (const variant of ["in-flight", "parked", "legacy", "negative", "missing", "cancelled"] as const) {
        test(`cross-process H3 recovery (${variant}) does not re-POST`, { timeout: 60_000 }, async t => {
            const data = mkdtempSync(join(tmpdir(), "h3-restart-process-"));
            const children = new Set<ChildProcess>();
            const calls: string[] = [];
            let base = "", firstProcess = true, requestId = "";
            let cancelSeen!: () => void;
            const cancelReceived = new Promise<void>(resolve => { cancelSeen = resolve; });
            let postSeen!: () => void;
            const received = new Promise<void>(resolve => { postSeen = resolve; });
            const gateway = createServer((req, res) => {
                const url = req.url || "";
                calls.push(`${req.method} ${url}`);
                const json = (body: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
                if (url.startsWith("/v1/models/")) return json({ id: "custom/video.json", workflow_revision: revision });
                if (req.method === "POST" && url === "/v1/videos/pinned") {
                    req.resume();
                    requestId = String(req.headers["x-canvas-video-request-id"] || "");
                    postSeen();
                    if (variant === "in-flight") return; // intentionally never acknowledge this POST
                    if (variant === "legacy" || variant === "cancelled") {
                        return json({ id: "original-video", workflow_revision: revision }, 202);
                    }
                    return json({ error: "response from proxy: temporarily unavailable" }, 503);
                }
                if (url === `/v1/video-submissions/${requestId}`) {
                    return json({ object: "canvas.video_submission.v1", request_id: requestId, model: "custom/video.json",
                        workflow_revision: revision, outcome: firstProcess ? "pending" : variant === "negative" ? "not_submitted" : "accepted",
                        ...(!firstProcess && variant !== "negative" ? { task_id: "original-video" } : {}) });
                }
                if (req.method === "POST" && url === "/v1/tasks/original-video/cancel") {
                    cancelSeen();
                    return; // gateway received the original stop; its ACK is lost in the restart
                }
                if (req.method === "GET" && url === "/v1/tasks/original-video") {
                    return json({ id: "original-video", status: "cancelled" });
                }
                if (url === "/v1/videos/original-video") {
                    if (firstProcess && variant === "legacy") return json({ id: "different-task", status: "completed" });
                    if (firstProcess && variant === "cancelled") return json({ id: "original-video", status: "in_progress" });
                    return json({ id: "original-video", status: "completed", media: [{ url: base + "/media/result.mp4", mime_type: "video/mp4" }] });
                }
                if (url === "/media/result.mp4") { res.writeHead(200, { "content-type": "video/mp4" }); return res.end(mp4); }
                return json({ error: "unexpected endpoint" }, 404);
            });
            t.after(async () => {
                await Promise.all([...children].map(async child => {
                    if (child.exitCode !== null || child.signalCode !== null) return;
                    const reaped = once(child, "exit");
                    child.kill("SIGKILL");
                    await reaped;
                }));
                gateway.closeAllConnections();
                await new Promise<void>(resolve => gateway.close(() => resolve()));
                rmSync(data, { recursive: true, force: true });
            });
            gateway.listen(0, "127.0.0.1");
            await once(gateway, "listening");
            base = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`;
            const launch = (role: string) => {
                const child = fork(fileURLToPath(import.meta.url), [], { execArgv: ["--import", "tsx"], silent: true,
                    env: { ...process.env, TEST_H3_RESTART_ROLE: role, TEST_H3_RESTART_CASE: variant,
                        TEST_H3_RESTART_GATE: base, INFINITE_CANVAS_DATA_DIR: data } });
                children.add(child);
                return child;
            };
            const first = launch("first");
            if (variant === "in-flight") {
                await Promise.race([received, childOutput(first)]);
            } else {
                const initial = await childOutput(first);
                assert.equal(initial.parentStatus, variant === "cancelled" ? "cancelled" : "failed");
            }
            if (variant === "cancelled") await cancelReceived;
            const reaped = once(first, "exit");
            first.kill("SIGKILL");
            const [exitCode, signal] = await reaped;
            if (process.platform === "win32") assert.ok(signal || exitCode !== 0);
            else assert.equal(signal, "SIGKILL");
            assert.match(requestId, /^[a-f0-9-]{36}$/);
            firstProcess = false;
            const beforeRestart = calls.length;
            const final = await childOutput(launch("restart"));
            assert.equal(final.originals, 1);
            assert.deepEqual(calls.filter(call => call.startsWith("POST ")), [
                "POST /api/local-engines/calls/batch-hold", "POST /v1/videos/pinned", ...(variant === "cancelled" ? ["POST /v1/tasks/original-video/cancel"] : []),
            ]);
            const recoveryCalls = calls.slice(beforeRestart);
            if (variant === "cancelled" || variant === "missing") {
                assert.deepEqual(recoveryCalls, variant === "cancelled" ? ["GET /v1/tasks/original-video"] : []);
                assert.equal(final.clipStatus, variant === "cancelled" ? "cancelled" : "error");
                assert.equal(final.parentStatus, variant === "cancelled" ? "cancelled" : "failed");
                if (variant === "cancelled") assert.equal(final.clipOwner, "");
            } else if (variant === "negative") {
                assert.deepEqual(recoveryCalls, [`GET /v1/video-submissions/${requestId}`]);
                assert.equal(final.parentStatus, "failed");
                assert.equal(final.phase, "submission_not_submitted");
                assert.match(String(final.parentError), /ENGINE_VIDEO_NOT_SUBMITTED/);
                assert.equal(final.archived, false);
                assert.equal(final.clipOwner, "");
            } else {
                assert.deepEqual(recoveryCalls, [
                    ...(variant === "legacy" ? [] : [`GET /v1/video-submissions/${requestId}`]),
                    "GET /v1/videos/original-video", "GET /media/result.mp4",
                ]);
                assert.equal(final.parentStatus, "succeeded", String(final.parentError));
                assert.equal(final.childStatus, "succeeded");
                assert.equal(final.clipStatus, "success");
                assert.equal(final.receipt, "original-video");
                assert.equal(final.archived, true);
            }
        });
    }
}
