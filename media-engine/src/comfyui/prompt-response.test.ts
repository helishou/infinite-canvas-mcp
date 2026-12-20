import assert from "node:assert/strict";
import test from "node:test";
import type { MediaStore, TaskStore, WorkflowConfig, RuntimeTask, RuntimeTaskEvent, SettingStore, TaskPatch } from "../contracts.js";
import { WorkflowExecutor } from "../workflows/executor.js";
import { ComfyUiBackend, submitComfyPrompt } from "./bridge.js";
import { formatComfyNodeErrors, formatComfyPromptErrorDetails, readComfyPromptResponse } from "./prompt-response.js";

const missingNode = {
    error: { type: "missing_node_type", message: "Cannot execute because a node does not exist.",
        details: "Node ID '#429'", extra_info: { node_id: "429", class_type: "MissingLoader" } },
    node_errors: {},
};
const invalidChoice = {
    debug: "unused padding".repeat(500),
    error: { type: "prompt_outputs_failed_validation", message: "Prompt outputs failed validation" },
    node_errors: { "408": { class_type: "CheckpointLoaderSimple", errors: [{
        type: "value_not_in_list", message: "Value not in list",
        details: "ckpt_name: 'old.safetensors' not in list of length 25",
        extra_info: { input_name: "ckpt_name", received_value: "old.safetensors", input_config: [
            ["bedroom.safetensors", "ECONNREFUSED.safetensors", ...Array.from({ length: 23 }, (_, i) => `model-${i}.safetensors`)], {},
        ] },
    }] } },
};
const verifyChoice = (err: unknown) => {
    assert.ok(err instanceof Error);
    for (const field of ["HTTP 400", "Prompt outputs failed validation", "408(CheckpointLoaderSimple)", "value_not_in_list",
        "list of length 25", "ckpt_name", "old.safetensors", "bedroom.safetensors", "ECONNREFUSED.safetensors"]) assert.ok(err.message.includes(field), field);
    assert.doesNotMatch(err.message, /unused padding|model-22/);
    return true;
};

function fixtureStore() {
    let task: RuntimeTask | null = null;
    const events: RuntimeTaskEvent[] = [];
    const settled = Promise.withResolvers<void>();
    const tasks = {
        create(kind: string, input: Record<string, unknown>, params: Record<string, unknown>) {
            task = { id: "fixture", kind, input, params, status: "queued", progress: 0, result: null,
                outputs: [], error: null, createdAt: "", updatedAt: "" };
            return task;
        },
        get: () => task,
        update(_: string, patch: TaskPatch) {
            const result = Object.assign(task!, patch);
            if (patch.status === "failed") settled.resolve();
            return result;
        },
        events: () => events,
        addEvent(taskId: string, type: string, payload: Record<string, unknown>) {
            const event = { id: events.length, taskId, type, payload, createdAt: "" };
            events.push(event);
            if (type === "submission_unknown") settled.reject(new Error("definite validation rejection was frozen as unknown"));
            return event;
        },
    } as unknown as TaskStore;
    return { tasks, settled: settled.promise, task: () => task! };
}

test("preset task records a missing node as failed despite node ID 429", { timeout: 4000 }, async t => {
    const fixture = fixtureStore();
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(missingNode, { status: 400 }));
    t.mock.method(globalThis, "WebSocket", class { close() {} });
    const bridge = new ComfyUiBackend({ tasks: fixture.tasks, media: {} as MediaStore, settings: { get: () => "" } as unknown as SettingStore }, "http://preset.invalid");
    await bridge.run("z-image", { prompt: "fixture" }, {});
    await fixture.settled;
    const task = fixture.task();
    assert.equal(task.status, "failed");
    assert.match(task.error!, /HTTP 400: missing_node_type/);
    assert.match(task.error!, /MissingLoader/);
    assert.equal((task.result?.submission as { outcome?: string }).outcome, "not_submitted");
    assert.equal(fetch.mock.callCount(), 1);
});

test("preset submission retains a late combo validation diagnostic without a transport retry", async t => {
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(invalidChoice, { status: 400 }));
    await assert.rejects(submitComfyPrompt({ comfyUrl: "http://fixture.invalid", workflow: {}, clientId: "fixture",
        signal: new AbortController().signal, delayMs: 0, attempts: 2 }), verifyChoice);
    assert.equal(fetch.mock.callCount(), 1);
});

test("custom workflow persists the same HTTP 400 diagnostic and never retries an option containing 'oom'", async t => {
    const requests: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string) => {
        requests.push(url);
        return Response.json(invalidChoice, { status: 400 });
    });
    t.mock.method(globalThis, "WebSocket", class { close() {} });
    const fixture = fixtureStore();
    const bridge = { localH3DirectConfig: () => ({ ready: false }), releaseBeforeRepeat: () => false } as ComfyUiBackend;
    const workflow = new WorkflowExecutor(bridge, fixture.tasks, {} as MediaStore);
    await assert.rejects(workflow.run({ "5": { class_type: "SaveImage", inputs: {} } },
        { title: "fixture", fields: [] } as unknown as WorkflowConfig, {}, "fixture", "http://workflow.invalid"), verifyChoice);
    assert.deepEqual(requests, ["http://workflow.invalid/prompt"]);
    assert.equal(fixture.task().status, "failed");
    verifyChoice(new Error(fixture.task().error!));
});

test("empty nodeErrors preserves missing node identity, including a 2xx rejection missing its prompt ID", async () => {
    for (const status of [400, 200]) {
        await assert.rejects(readComfyPromptResponse(Response.json(missingNode, { status })), err => {
            assert.ok(err instanceof Error);
            assert.match(err.message, /missing_node_type/);
            assert.match(err.message, /Node ID '#429'/);
            assert.match(err.message, /MissingLoader/);
            return true;
        });
    }
    assert.deepEqual(await readComfyPromptResponse(Response.json({ prompt_id: "accepted", node_errors: {} })),
        { prompt_id: "accepted", node_errors: {} });
});

test("bounds structured diagnostics after parsing; never dumps opaque payloads or credential inputs", async () => {
    const opaque = "sensitive-fixture-value";
    const error = { type: "value_not_in_list", message: "Value not in list", details: `Authorization: Bearer ${opaque}`,
        extra_info: { input_name: "service_api_key", received_value: opaque, input_config: [[opaque]] } };
    const nodes = { "1": { class_type: "Loader", errors: Array.from({ length: 400 }, () => error) } };
    const diagnostic = formatComfyPromptErrorDetails(JSON.stringify({ node_errors: nodes, token: opaque }));
    assert.match(diagnostic, /value_not_in_list.*service_api_key.*\[redacted\]/);
    assert.doesNotMatch(diagnostic, new RegExp(opaque));
    assert.ok(diagnostic.endsWith("…") && diagnostic.length <= 4000);
    assert.doesNotMatch(formatComfyNodeErrors({ mystery: { token: opaque } }), new RegExp(opaque));
    assert.doesNotMatch(formatComfyPromptErrorDetails(JSON.stringify({ error: { message: error.details } })), new RegExp(opaque));
    assert.equal(formatComfyPromptErrorDetails(`<html>token=${opaque}</html>`), "");
    assert.equal(formatComfyPromptErrorDetails("Bad Gateway"), "Bad Gateway");
    await assert.rejects(readComfyPromptResponse(new Response(opaque)), /valid JSON receipt$/);
});
