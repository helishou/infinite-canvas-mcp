import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { BackendEventBus } from "../events.js";
import { CanvasH3Runner } from "./h3-runner.js";

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test("H3 parent run holds gateway batch flag for the whole loop and releases after final child settles", async t => {
    const order: string[] = [];
    const holdBodies: Array<Record<string, unknown>> = [];
    const gateway = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", chunk => chunks.push(Buffer.from(chunk)));
        req.on("end", () => {
            const url = String(req.url || "");
            if (url.endsWith("/batch-hold")) {
                const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
                holdBodies.push(body);
                order.push(`hold:${body.id}`);
            } else if (url.endsWith("/batch-hold/release")) {
                const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
                order.push(`release:${body.id}`);
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, holds: 1 }));
        });
    });
    await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
    const gatewayUrl = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`;

    const db = new BackendDatabase(":memory:");
    const stores = createStores(db);
    stores.projects.create({
        id: "p",
        nodes: [{ id: "n", type: "minimax-h3", metadata: {
            selectedVideoModel: "engine-local::全能视频模型V",
            segments: [
                { id: "a", mode: "t2v", prompt: "第一段", selectedVideoModel: "engine-local::全能视频模型V" },
                { id: "b", mode: "t2v", prompt: "第二段", selectedVideoModel: "engine-local::全能视频模型V" },
            ],
        } }],
        connections: [],
    } as never);
    stores.settings.set("ai.config", {
        channels: [{ id: "engine-local", kind: "local", apiFormat: "openai", baseUrl: gatewayUrl, models: [{ name: "全能视频模型V" }] }],
    });

    const dispatcher = {
        start(request: Record<string, any>, onCreated?: (task: unknown) => void) {
            const id = String(request.clientTaskId);
            const binding = request.params?.canvasBinding || {};
            const task = stores.tasks.get(id) || stores.tasks.create(id, "canvas-video", request, {
                projectId: binding.projectId, nodeId: binding.nodeId, model: request.model, parentTaskId: request.params?.parentTaskId, canvasBinding: binding,
            });
            onCreated?.(task);
            setTimeout(() => {
                order.push(`done:${id}`);
                stores.media.store(Buffer.from("video"), { name: `${id}.mp4`, storageKey: id, mimeType: "video/mp4", category: "output" });
                stores.tasks.update(task.id, { status: "succeeded", progress: 1, result: { media: [{ url: `/media/${id}`, storageKey: id, mimeType: "video/mp4" }] } });
            }, 80);
            return { taskId: task.id };
        },
        generationSettings() { return {}; },
        resume() {},
        cancel() {},
    };
    const runner = new CanvasH3Runner(stores, new BackendEventBus(), dispatcher as never);
    t.after(async () => {
        for (const task of stores.tasks.list()) {
            if (task.status === "running" || task.status === "queued") {
                try { stores.tasks.update(task.id, { status: "cancelled" }); } catch { /* already terminal */ }
            }
        }
        const closed = new Promise<void>(resolve => gateway.close(() => resolve()));
        gateway.closeAllConnections?.();
        await closed;
        db.close();
    });

    const parent = runner.start({ projectId: "p", nodeId: "n", segmentIds: ["a", "b"], skipCompleted: false } as never, "parent-batch-hold-e2e");
    for (let i = 0; i < 250; i++) {
        const current = db.getTask(parent.id);
        if (current && ["succeeded", "failed", "cancelled"].includes(current.status)) break;
        await delay(20);
    }

    assert.equal(db.getTask(parent.id)?.status, "succeeded", JSON.stringify(db.getTask(parent.id)?.error || ""));
    for (let i = 0; i < 100 && !order.some(item => item.startsWith("release:")); i++) await delay(20);
    const firstHoldIndex = order.findIndex(item => item.startsWith("hold:"));
    const firstDoneIndex = order.findIndex(item => item.startsWith("done:"));
    const lastDoneIndex = order.map(item => item.startsWith("done:")).lastIndexOf(true);
    const releaseIndex = order.findIndex(item => item.startsWith("release:"));

    assert.ok(firstHoldIndex !== -1, `应向解析出的 selectedVideoModel 对应网关登记持有，实际顺序：${order.join(",")}`);
    // Execution-specific lease IDs are intentionally distinct from the
    // durable parent ID so a previous finally/resume cannot release the new hold.
    assert.match(String(holdBodies[0].id), /^h3-[0-9a-f-]{36}$/);
    assert.notEqual(holdBodies[0].id,parent.id);
    assert.equal(order[releaseIndex],`release:${holdBodies[0].id}`);
    assert.ok(firstHoldIndex < firstDoneIndex, "首次持有登记必须先于第一个子任务完成");
    assert.ok(releaseIndex > lastDoneIndex, "释放持有必须发生在全部子任务结束之后");
});
