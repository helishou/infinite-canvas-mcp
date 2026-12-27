import assert from "node:assert/strict";
import test from "node:test";
import { registerCanvasGenerationRoutes } from "./canvas-generation-routes.js";

function harness(start: (command: Record<string, unknown>) => Promise<Record<string, unknown>>) {
    const handlers = new Map<string, (req: unknown, res: unknown) => unknown>();
    const router = { post: (path: string, handler: (req: unknown, res: unknown) => unknown) => { handlers.set(path, handler); } };
    registerCanvasGenerationRoutes(router as never, { start } as never);
    const handler = handlers.get("/canvas/generation/batch");
    assert.ok(handler, "批量提交入口必须注册");
    return async (body: unknown) => {
        const res = {
            code: 200, body: undefined as unknown,
            status(code: number) { this.code = code; return this; },
            json(payload: unknown) { this.body = payload; return this; },
        };
        await handler!({ body }, res);
        return res;
    };
}

test("批量提交：一次请求只起一个任务，nodeIds + segmentIds 一起下发", async () => {
    const started: Array<Record<string, unknown>> = [];
    const submit = harness(async (command) => {
        started.push(command);
        return { taskId: "task-batch", executor: "h3" };
    });
    const res = await submit({ command: { mode: "video", operation: "h3-run", projectId: "p" },
        targets: [{ nodeId: "n1", segmentId: "a" }, { nodeId: "n1", segmentId: "b" }, { nodeId: "n2", segmentId: "c" }] });
    assert.equal(started.length, 1, "一次 HTTP 只产生一个任务");
    assert.deepEqual(started[0].nodeIds, ["n1", "n2"]);
    assert.deepEqual(started[0].segmentIds, ["a", "b", "c"]);
    assert.equal(res.code, 201);
    const body = res.body as { ok: boolean; tasks: Array<Record<string, unknown>>; failures: unknown[] };
    assert.equal(body.ok, true);
    assert.equal(body.tasks.length, 1);
    assert.deepEqual(body.tasks[0].segmentIds, ["a", "b", "c"]);
    assert.equal(body.failures.length, 0);
});

test("批量提交：整批失败时逐段回报原因，不返回任务", async () => {
    const submit = harness(async () => { throw Object.assign(new Error("Clip 正被占用"), { code: "H3_CLIP_OCCUPIED" }); });
    const res = await submit({ command: { mode: "video", operation: "h3-run", projectId: "p" },
        targets: [{ nodeId: "n1", segmentId: "a" }, { nodeId: "n2", segmentId: "b" }] });
    const body = res.body as { ok: boolean; tasks: unknown[]; failures: Array<Record<string, unknown>> };
    assert.equal(res.code, 400);
    assert.equal(body.ok, false);
    assert.equal(body.tasks.length, 0);
    assert.deepEqual(body.failures.map(item => item.segmentId), ["a", "b"], "每个段单独报告");
    assert.equal(body.failures[0].code, "H3_CLIP_OCCUPIED");
});

test("批量提交：参数不合法直接拒绝，不建任何任务", async () => {
    let calls = 0;
    const submit = harness(async () => { calls += 1; return { taskId: "x" }; });
    const res = await submit({ command: { mode: "video" }, targets: [] });
    assert.equal(res.code, 400);
    assert.equal(calls, 0);
});

test("批量回执按目标对归集冻结计划，不从计划数推断复用", async () => {
    const a = { nodeId: "n1", segmentId: "shared" };
    const b = { nodeId: "n2", segmentId: "ready" };
    const c = { nodeId: "n2", segmentId: "blocked" };
    const d = { nodeId: "n3", segmentId: "unknown" };
    const outcomes = [
        { ...b, status: "scheduled" },
        { ...a, status: "reused" },
        { ...c, status: "blocked", reason: "前置连续组不可执行" },
    ];
    const submit = harness(async () => ({ taskId: "task", task: {
        input: { runPlan: { plans: [b], dispatchOutcomes: outcomes } },
        result: {},
    } }));
    const res = await submit({ command: { mode: "video", operation: "h3-run", projectId: "p" }, targets: [a, b, c, d] });
    assert.equal(res.code, 201);
    const receipt = (res.body as { tasks: Array<Record<string, unknown>> }).tasks[0];
    assert.equal(receipt.plans, 1);
    assert.deepEqual(receipt.outcomes, [outcomes[1], outcomes[0], outcomes[2], { ...d, status: "unconfirmed" }]);
});

test("non-H3 or duplicate Clip targets fail before the generation service runs", async () => {
    let calls = 0;
    const submit = harness(async () => { calls++; return { taskId: "unexpected" }; });
    const target = { nodeId: "n", segmentId: "s" };
    for (const body of [
        { command: { mode: "image", projectId: "p" }, targets: [target] },
        { command: { mode: "video", operation: "h3-run", projectId: "p" }, targets: [target, target] },
    ]) assert.equal((await submit(body)).code, 400);
    assert.equal(calls, 0);
});
