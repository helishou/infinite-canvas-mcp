import assert from "node:assert/strict";
import test from "node:test";

import { engineSubmissionOf, resolveTaskLivePreview, type EngineSubmission } from "./engine-preview.js";

type FakeTask = {
    id: string;
    kind: string;
    status: string;
    parentTaskId?: string;
    projectId?: string;
    nodeId?: string;
    segmentId?: string;
    input?: Record<string, unknown>;
    result?: Record<string, unknown>;
};

function fakeStores(tasks: FakeTask[], events: Record<string, Array<{ type: string; payload: Record<string, unknown> }>> = {}, settings: Record<string, unknown> = {}) {
    const byId = new Map(tasks.map((task) => [task.id, task]));
    return {
        tasks: {
            get: (id: string) => byId.get(id) ?? null,
            events: (id: string) => events[id] ?? [],
        },
        settings: { get: (key: string) => settings[key] },
    } as never;
}

const SUBMISSION = { type: "engine_submitted", payload: { engineTaskId: "engine-1", baseUrl: "http://127.0.0.1:8300", model: "m" } };

test("canvas-video 子任务自己的 engine_submitted 事件直接定位引擎任务", () => {
    const stores = fakeStores(
        [{ id: "video-child", kind: "canvas-video", status: "running" }],
        { "video-child": [SUBMISSION] },
    );
    assert.deepEqual(engineSubmissionOf(stores, "video-child"), {
        engineTaskId: "engine-1", baseUrl: "http://127.0.0.1:8300", model: "m", sourceTaskId: "video-child",
    });
});

test("H3 父任务顺着 currentChildTaskId 找到引擎任务，循环引用不死循环", () => {
    const stores = fakeStores(
        [
            { id: "h3-parent", kind: "canvas-h3-run", projectId: "project", status: "running", result: { currentChildTaskId: "video-child" } },
            { id: "video-child", kind: "canvas-video", status: "running", projectId: "project", parentTaskId: "h3-parent", nodeId: "node", segmentId: "a", result: { currentChildTaskId: "h3-parent" } },
        ],
        { "video-child": [SUBMISSION] },
    );
    assert.equal(engineSubmissionOf(stores, "h3-parent")?.engineTaskId, "engine-1");
    assert.equal(engineSubmissionOf(stores, "missing"), null);
});

test("KJ 动态预览的 data:video/mp4 帧同样透传，不是只收静帧", async () => {
    const stores = fakeStores(
        [{ id: "video-node", kind: "canvas-video", status: "running" }],
        { "video-node": [{ type: "engine_submitted", payload: { engineTaskId: "engine-video-preview", baseUrl: "http://127.0.0.1:8300" } }] },
    );
    const frame = await resolveTaskLivePreview(stores, "video-node", async () => ({
        dataUrl: "data:video/mp4;base64,AAAA", mime: "video/mp4", step: 4, total: 10, source: "step",
    }));
    assert.equal(frame?.dataUrl, "data:video/mp4;base64,AAAA");
    assert.equal(frame?.mime, "video/mp4");
});

test("终态任务不查引擎；运行任务拿到预览帧；取帧失败当无预览", async () => {
    const stores = fakeStores(
        [
            { id: "done", kind: "canvas-video", status: "succeeded" },
            { id: "running", kind: "canvas-video", status: "running" },
            { id: "failing", kind: "canvas-video", status: "running" },
        ],
        {
            done: [SUBMISSION],
            running: [{ type: "engine_submitted", payload: { engineTaskId: "engine-run", baseUrl: "http://127.0.0.1:8300" } }],
            failing: [{ type: "engine_submitted", payload: { engineTaskId: "engine-fail", baseUrl: "http://127.0.0.1:8300" } }],
        },
    );
    const seen: EngineSubmission[] = [];
    const fetcher = async (submission: EngineSubmission) => {
        seen.push(submission);
        if (submission.engineTaskId === "engine-fail") throw new Error("engine down");
        return { dataUrl: "data:image/jpeg;base64,AAAA", mime: "image/jpeg", step: 3, total: 20, source: "step" as const };
    };
    assert.equal(await resolveTaskLivePreview(stores, "done", fetcher), null);
    assert.equal(seen.length, 0);

    const frame = await resolveTaskLivePreview(stores, "running", fetcher);
    assert.equal(frame?.dataUrl, "data:image/jpeg;base64,AAAA");
    assert.equal(frame?.step, 3);
    assert.equal(await resolveTaskLivePreview(stores, "failing", fetcher), null);
});

test("a queued sibling or a child owned by another parent never inherits a live preview", async () => {
    const parent = { id: "p1", kind: "canvas-h3-run", status: "running", projectId: "project", result: { currentChildTaskId: "b" } };
    const child = (id: string, parentTaskId = "p1") => ({ id, parentTaskId, kind: "canvas-video", status: "running", projectId: "project", nodeId: "node", segmentId: id });
    const stores = fakeStores([parent, child("a"), child("b"), child("other", "p2")], { b: [SUBMISSION] });
    assert.equal(engineSubmissionOf(stores, "a"), null);
    assert.equal(engineSubmissionOf(stores, "p1")?.segmentId, "b");
    parent.result.currentChildTaskId = "other";
    assert.equal(engineSubmissionOf(stores, "p1"), null);
    parent.result.currentChildTaskId = "b";
    let complete!: (preview: { dataUrl: string }) => void;
    const pending = resolveTaskLivePreview(stores, "p1", () => new Promise(resolve => { complete = resolve; }));
    await new Promise(resolve => setImmediate(resolve));
    parent.result.currentChildTaskId = "a";
    complete({ dataUrl: "data:image/png;base64,AAAA" });
    assert.equal(await pending, null, "an in-flight preview cannot outlive its owning Clip");
});

test("actual Tela HTTP preview is read-only, same-channel authenticated, exact receipt; missing and disabled previews are normal", async t => {
    const http = await import("node:http");
    const calls: string[] = [];
    const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==", "base64");
    let mode = "active";
    const server = http.createServer((req,res) => {
        calls.push(req.method + " " + req.url);
        assert.equal(req.headers.authorization, "Bearer original-only");
        if (req.url?.startsWith("/api/tasks/")) {
            if (mode === "recovered-tela" || mode === "wrong-recovered-tela") return res.end(JSON.stringify({
                id: mode === "recovered-tela" ? req.url.split("/").at(-1) : "another-task",
                kind: "tela:video", status: "running",
            }));
            return res.end(JSON.stringify({ status: "running", preview: { source: "step", dataUrl: "data:video/mp4;base64,AAAA", mime: "video/mp4", nodeId: "engine-node" } }));
        }
        if (req.url?.endsWith("/preview")) {
            if (mode === "missing") return res.writeHead(404).end();
            if (mode === "redirect") return res.writeHead(302, { location: "http://127.0.0.1:1/foreign" }).end();
            if (mode === "invalid") return res.writeHead(200, { "Content-Type": "image/png" }).end("not PNG");
            if (mode === "large") return res.writeHead(200, { "Content-Type": "image/png", "Content-Length": 8 * 1024 * 1024 + 1 }).end(PNG);
            return res.writeHead(200, { "Content-Type": "image/png", "X-Tela-Preview-Step": 7, "X-Tela-Preview-Steps": 20, "X-Tela-Preview-Seq": 4 }).end(PNG);
        }
        const id = req.url?.split("/").at(-1);
        res.end(JSON.stringify({ id: mode === "wrong" ? "unrelated" : id, status: mode === "terminal" ? "completed" : "in_progress",
            ...(mode === "disabled" ? {} : { preview_url: "http://127.0.0.1:1/foreign", preview: { source: "tela", mime: "image/png", url: "http://127.0.0.1:1/foreign" } }) }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const baseUrl = "http://127.0.0.1:" + (server.address() as {port:number}).port;
    const settings = { "ai.config": { channels: [{ id: "foreign", kind: "api", baseUrl: "http://127.0.0.1:1", apiKey: "wrong", models: [] }, { id: "original", kind: "api", baseUrl, apiKey: "original-only", models: [{ name: "alias", engineModel: "tela-preset" }] }] } };
    let i = 0;
    function fixture(driver: "tela" | "comfyui" | "pending_route" = "tela", markerOnly = false, address = baseUrl) {
        const id = "video-" + (++i), parent = "parent-" + i, remote = "native-" + i;
        const child = { id, parentTaskId: parent, kind: "canvas-video", status: "running", projectId: "p", nodeId: "mynode", segmentId: "clip" + i, input: { model: "original::alias" } };
        const config = fakeStores([child,{ id: parent, kind: "canvas-h3-run", status: "running", projectId: "p", result: { currentChildTaskId: id } }], {
            [id]: [
                ...(markerOnly ? [{ type: "tela_submission_started", payload: {} }] : []),
                { type: "engine_video_request", payload: { requestId: id, baseUrl: address, canvasModel: "original::alias", channelId: "original", ...(markerOnly ? {} : { driver }) } },
                { type: "engine_submitted", payload: { engineTaskId: remote, baseUrl: address, model: "original::alias", requestId: id } },
            ],
        }, settings);
        return { config, child, id, parent, remote };
    }
    const first = fixture();
    const frame = await resolveTaskLivePreview(first.config, first.parent);
    assert.equal(frame?.mime, "image/png");
    assert.equal(frame?.dataUrl, "data:image/png;base64," + PNG.toString("base64"));
    assert.equal(frame?.step, 7);
    assert.equal(frame?.total, 20);
    assert.equal(frame?.sourceTaskId, first.id);
    assert.equal(frame?.canvasNodeId, "mynode");
    assert.equal(frame?.segmentId, first.child.segmentId);
    assert.deepEqual(calls, ["GET /v1/videos/" + first.remote,"GET /v1/videos/" + first.remote + "/preview"]);
    // Child and parent share the same source receipt cache.
    assert.equal((await resolveTaskLivePreview(first.config, first.id))?.dataUrl, frame.dataUrl);
    assert.equal(calls.length, 2);
    first.child.status = "succeeded";
    assert.equal(await resolveTaskLivePreview(first.config, first.parent), null);
    assert.equal(calls.length, 2);
    for (const scenario of ["disabled", "wrong", "terminal", "missing", "invalid", "large", "redirect"]) {
        const f = fixture();
        mode = scenario;
        const count = calls.length;
        assert.equal(await resolveTaskLivePreview(f.config, f.parent), null, scenario);
        assert.equal(calls.length - count, ["disabled","wrong","terminal"].includes(scenario) ? 1 : 2);
    }
    mode = "active";
    const legacy = fixture("tela", true);
    assert.equal((await resolveTaskLivePreview(legacy.config, legacy.id))?.mime, "image/png", "old Tela marker identifies native task");
    mode = "recovered-tela";
    const recovered = fixture("pending_route");
    assert.equal(engineSubmissionOf(recovered.config, recovered.parent)?.driver, undefined);
    const start = calls.length;
    const restored = await resolveTaskLivePreview(recovered.config, recovered.parent);
    assert.equal(restored?.mime, "image/png");
    assert.equal(restored?.sourceTaskId, recovered.id);
    assert.deepEqual(calls.slice(start), [
        "GET /api/tasks/" + recovered.remote,
        "GET /v1/videos/" + recovered.remote,
        "GET /v1/videos/" + recovered.remote + "/preview",
    ]);
    mode = "wrong-recovered-tela";
    const wrong = fixture("pending_route");
    const beforeWrong = calls.length;
    assert.equal(await resolveTaskLivePreview(wrong.config, wrong.parent), null);
    assert.deepEqual(calls.slice(beforeWrong), ["GET /api/tasks/" + wrong.remote]);
    mode = "active";
    const comfy = fixture("comfyui");
    const old = await resolveTaskLivePreview(comfy.config, comfy.parent);
    assert.equal(old?.mime, "video/mp4");
    assert.equal(old?.nodeId, "engine-node", "keep the original Comfy bridge node label");
    assert.equal(old?.canvasNodeId, "mynode");
    const count = calls.length;
    const wrongAddress = fixture("tela", false, baseUrl + "/stale");
    assert.equal(await resolveTaskLivePreview(wrongAddress.config, wrongAddress.parent), null);
    assert.equal(calls.length, count, "a replaced channel cannot leak its token to an old address");
    assert.ok(calls.every(call => call.startsWith("GET ")), "preview never creates or mutates an engine task");
});
