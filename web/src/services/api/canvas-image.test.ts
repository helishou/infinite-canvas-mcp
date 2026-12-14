import assert from "node:assert/strict";
import test from "node:test";
import { runCanvasImageTask } from "./canvas-image";

test("图片批量观察只提交一个命令，不在网页提交节点结果 ops", async (t) => {
    const requests: Array<{ method?: string; url: string; body: any }> = [];
    t.mock.method(globalThis, "fetch", async (url: any, init: any) => {
        requests.push({ method: init.method, url: String(url), body: init.body && JSON.parse(init.body) });
        if (init.method === "POST") return Response.json({ taskId: "batch", executor: "direct-image" });
        return Response.json({ task: { id: "batch", status: "succeeded" } });
    });
    await runCanvasImageTask({ mode: "image", model: "gpt-image-2", count: 3, imageIds: ["a", "b", "c"] }, new AbortController().signal);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].body.count, 3);
    assert.deepEqual(requests[0].body.imageIds, ["a", "b", "c"]);
    assert.equal(requests[1].method, "GET");
    assert.ok(requests.every((request) => !request.url.includes("/ops")));
});

test("提交期间点击停止，取回实际任务 ID 后取消，不丢失已启动任务", async (t) => {
    const controller = new AbortController();
    const paths: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: any, init: any) => {
        paths.push(String(url));
        if (paths.length === 1) {
            assert.equal(init.signal, undefined);
            controller.abort();
            return Response.json({ taskId: "accepted", executor: "direct-image" });
        }
        assert.match(String(url), /accepted\/cancel/);
        return Response.json({ ok: true });
    });
    await assert.rejects(runCanvasImageTask({ mode: "image" }, controller.signal), { name: "AbortError" });
    assert.equal(paths.length, 2);
});

test("观察期间任务已 succeeded，点击停止收到 409 TASK_TERMINAL 后按成功收敛，不抛 409", async (t) => {
    // wait() 使用 window.setTimeout / addEventListener，Node 测试环境需垫片
    const g = globalThis as any;
    const hadWindow = "window" in g;
    if (!hadWindow) g.window = g;
    const hadAdd = typeof g.addEventListener === "function";
    if (!hadAdd) { g.addEventListener = () => {}; g.removeEventListener = () => {}; }
    t.after(() => { if (!hadWindow) delete g.window; if (!hadAdd) { delete g.addEventListener; delete g.removeEventListener; } });
    const controller = new AbortController();
    const urls: string[] = [];
    let taskStatus = "running";
    t.mock.method(globalThis, "fetch", async (url: any, init: any) => {
        const u = String(url);
        urls.push(u);
        if (init.method === "POST" && !u.includes("/cancel")) {
            // 提交成功后任务仍在 running；随后在下一次轮询中触发 abort 并让任务变为 succeeded
            return Response.json({ taskId: "terminal-ok", executor: "direct-image" });
        }
        if (u.includes("/cancel")) {
            return Response.json({ ok: false, error: "任务状态 succeeded 不可取消", code: "TASK_TERMINAL", task: { id: "terminal-ok", status: "succeeded" } }, { status: 409 });
        }
        // GET 任务查询：轮询中由定时触发 abort，任务随后 succeeded；首次查询返回 running
        if (taskStatus === "running") {
            setTimeout(() => { taskStatus = "succeeded"; controller.abort(); }, 10);
            return Response.json({ task: { id: "terminal-ok", status: "running" } });
        }
        return Response.json({ task: { id: "terminal-ok", status: "succeeded", result: { media: [{ url: "/media/x.png" }] } } });
    });
    const task = await runCanvasImageTask({ mode: "image" }, controller.signal);
    assert.equal(task.status, "succeeded");
    assert.ok(urls.some((u) => u.includes("/cancel")), "应发出取消请求");
});

test("观察失败不伪造节点失败、清空结果或重新提交生成", async (t) => {
    const methods: string[] = [];
    t.mock.method(globalThis, "fetch", async (_url: any, init: any) => {
        methods.push(init.method);
        if (init.method === "POST") return Response.json({ taskId: "accepted", executor: "direct-image" });
        throw new Error("模拟断网");
    });
    await assert.rejects(runCanvasImageTask({ mode: "image" }, new AbortController().signal), /模拟断网/);
    assert.deepEqual(methods, ["POST", "GET"]);
});
