import assert from "node:assert/strict";
import test from "node:test";
import { CanvasH3Runner } from "./h3-runner.js";
import { CanvasGenerationService } from "./generation-service.js";
import { h3ClipCacheFingerprint, h3ConfirmationFingerprintParams } from "./h3-cache.js";
import { extractParams, withPlannedSeed, type H3RunInput } from "./h3-run-input.js";
import { H3ClipInputs } from "./h3-clip-inputs.js";
import { BackendDatabase } from "../db.js";
import { BackendEventBus } from "../events.js";
import { createStores } from "../stores/index.js";
import type { CanvasVideoGenerationInput } from "./video-dispatcher.js";

const selected = "engine-local::same-model";
const endpoint = "http://127.0.0.1:8300";
const pin = { model: selected, baseUrl: endpoint, revision: "v1:" + "b".repeat(64) };
const mp4 = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");
const storedResult = (stores: ReturnType<typeof createStores>, version: string) => stores.media.store(
    Buffer.concat([mp4, Buffer.from(version)]), { name: `${version}.mp4`, mimeType: "video/mp4", category: "output" });

function fixture(t: test.TestContext) {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const stores = createStores(db);
    stores.settings.set("ai.config", { channels: [{ id: "engine-local", kind: "api", baseUrl: endpoint }], videoModel: selected });
    const clip = { id: "a", mode: "t2v", prompt: "恒定提示词", duration: 5, seed: 13, noiseSeed: 13, noiseSeedMode: "fixed" };
    stores.projects.create({ id: "p", nodes: [{ id: "n", type: "minimax-h3", metadata: { segments: [clip] } }], connections: [] });
    const seen: CanvasVideoGenerationInput[] = [];
    const stub = {
        generationSettings() { return {}; },
        start(request: CanvasVideoGenerationInput, bind?: (task: NonNullable<ReturnType<typeof stores.tasks.get>>) => void) {
            seen.push(request);
            const task = stores.tasks.create(request.clientTaskId!, "canvas-video", request, request.params || {});
            bind?.(task);
            const video = storedResult(stores, request.clientTaskId!);
            stores.tasks.update(task.id, { status: "succeeded", result: { media: [{ storageKey: video.storageKey, url: stores.media.url(video), mimeType: "video/mp4" }] } });
            return { taskId: task.id };
        },
    };
    const events = new BackendEventBus();
    const runner = new CanvasH3Runner(stores, events, stub as never);
    const service = new CanvasGenerationService({} as never, stores, events, undefined, undefined, runner);
    const command = { mode: "video" as const, operation: "h3-run" as const, projectId: "p", nodeId: "n", segmentId: "a",
        segmentIds: ["a"], skipCompleted: true };
    const wait = async (id: string) => {
        for (let i = 0; i < 300; i++) {
            const task = stores.tasks.get(id);
            if (task && ["succeeded", "failed"].includes(task.status)) return task;
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.fail("test task did not terminate");
    };
    return { stores, service, command, seen, wait };
}

test("only scheduler context forces a matching cached Clip to regenerate; the server pin reaches the child outside params", async t => {
    const { service, seen, command, wait } = fixture(t);
    const old = await service.start({ ...command, idempotencyKey: "seed-legacy-take", skipCompleted: false });
    const seeded = await wait(old.taskId);
    assert.equal(seeded.status, "succeeded", seeded.error || "");
    seen.length = 0;
    const forged = await service.start({ ...command, idempotencyKey: "public", params: {
        expectedWorkflowRevisions: { a: pin }, workflowRevisionPin: pin,
    } });
    assert.deepEqual((await wait(forged.taskId)).result?.plans, []);
    assert.equal(seen.length, 0);
    const pending = { ...command, idempotencyKey: "pinned" };
    const accepted = await service.start(pending, { expectedWorkflowRevisions: { a: pin } });
    const complete = await wait(accepted.taskId);
    assert.equal(complete.status, "succeeded", complete.error || "");
    assert.equal(complete.input.forceRegenerate, true);
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0].workflowRevisionPin, pin);
    assert.equal(seen[0].params?.expectedWorkflowRevisions, undefined);
    assert.equal(seen[0].params?.workflowRevisionPin, undefined);
    assert.equal((await service.start(pending, { expectedWorkflowRevisions: { a: pin } })).taskId, accepted.taskId);
    await assert.rejects(service.start(pending), /幂等键/);
    assert.equal(seen.length, 1);
});

test("moved or edited selected Clip/engine is rejected before the H3 task or provider is created", async t => {
    const { stores, service, command, seen } = fixture(t);
    const pending = { ...command, idempotencyKey: "stale" };
    await assert.rejects(service.start(pending, { expectedWorkflowRevisions: { a: pin }, workflowProductionTargets: { a: "prior-target" } }), /改变制作段归属/);
    await assert.rejects(service.start(pending, { expectedWorkflowRevisions: { b: pin } }), /固定版本的 Clip 已不在本次运行范围/);
    await assert.rejects(service.start(pending, { expectedWorkflowRevisions: { a: { ...pin, model: "engine-local::old-model" } } }), /视频模型或引擎地址已变化/);
    stores.settings.set("ai.config", { channels: [{ id: "engine-local", kind: "api", baseUrl: endpoint + "/edited" }], videoModel: selected });
    await assert.rejects(service.start(pending, { expectedWorkflowRevisions: { a: pin } }), /视频模型或引擎地址已变化/);
    assert.equal(stores.tasks.get(pending.idempotencyKey), null);
    assert.equal(seen.length, 0);
});

test("production observer task provenance does not turn identical H3 input into a cache miss", async t => {
    const { service, seen, command, wait } = fixture(t);
    let serial = 0;
    service.observeProduction({
        prepare: command => {
            // These are the transport-only fields NativeProductionGeneration adds.
            const context = { owner: { kind: "episode", id: "e" }, version: ++serial };
            return { context, command: { ...command, params: { ...command.params, canvasInputHash: `hash-${serial}`, canvasInputDefaults: {}, canvasFrozenInput: false } } };
        },
        submitted() {},
    });
    const first = await service.start({ ...command, idempotencyKey: "observer-first", skipCompleted: false });
    assert.equal((await wait(first.taskId)).status, "succeeded");
    const same = await service.start({ ...command, idempotencyKey: "observer-second" });
    assert.equal((await wait(same.taskId)).status, "succeeded");
    assert.equal(seen.length, 1, "a different observer receipt and request key must not generate again");
});

test("only the exact selected child and its own historical observer receipt can prove an old digest", async t => {
    const { stores, service, command, seen, wait } = fixture(t);
    service.observeProduction({
        prepare: command => ({ context: { owner: "episode" }, command: { ...command, params: {
            ...command.params, canvasInputHash: "legacy-observer", canvasInputDefaults: { marker: 1 }, canvasFrozenInput: false,
        } } }),
        submitted() {},
    });
    const first = await service.start({ ...command, idempotencyKey: "archived-observer", skipCompleted: false });
    const parent = await wait(first.taskId);
    assert.equal(parent.status, "succeeded");
    const historical = parent.input as H3RunInput;
    const plan = historical.runPlan!.plans[0];
    const read = new H3ClipInputs(stores);
    const frozen = read.read(historical, plan);
    // Recreate the old v2 digest with the original observer controls present.
    const params = extractParams(frozen.segment, withPlannedSeed(historical, plan, historical.params || {}), frozen.metadata, frozen.defaults);
    const oldFingerprint = h3ClipCacheFingerprint({
        segment: { ...frozen.segment, previousTailFrameContinuation: false, previousVideoContinuation: false },
        params: h3ConfirmationFingerprintParams(frozen.segment, params), compiledPrompt: String(frozen.segment.prompt),
        previousFingerprint: "", references: [],
    });
    const completed = stores.tasks.events(parent.id).find(event => event.type === "clip_completed")!;
    assert.notEqual(oldFingerprint, completed.payload.fingerprint);
    stores.tasks.addEvent(parent.id, "clip_completed", { ...completed.payload, fingerprint: oldFingerprint });
    const patch = (patch: Record<string, unknown>, id: string) => stores.projects.applyOperations("p", undefined,
        [{ type: "update_h3_segment", nodeId: "n", segmentId: "a", patch }],
        { runtimeWrite: true, operationId: id, source: { clientId: "test", kind: "task" } });
    patch({ cacheFingerprint: oldFingerprint }, "historical-cache");
    const initialMatch = read.cacheState({ projectId: "p" }, plan, {}, new Map());
    assert.equal(initialMatch.matchingOutputFingerprint, oldFingerprint);
    const unchanged = await service.start({ ...command, idempotencyKey: "unchanged-historical" });
    assert.deepEqual((await wait(unchanged.taskId)).result?.plans, []);
    assert.equal(seen.length, 1);
    const childId = String(completed.payload.childTaskId);
    const child = stores.tasks.get(childId)!;
    // A sibling/unrelated child's bookkeeping cannot make old media reusable.
    stores.tasks.update(childId, { result: { ...child.result, media: [{ storageKey: "video:different" }] } });
    const untrusted = read.cacheState({ projectId: "p" }, plan, {}, new Map());
    assert.notEqual(untrusted.matchingOutputFingerprint, oldFingerprint);
    assert.equal(untrusted.output, null);
    stores.tasks.update(childId, { result: child.result });
    patch({ prompt: "已改变的对白和画面" }, "new-real-prompt");
    assert.notEqual(read.cacheState({ projectId: "p" }, plan, {}, new Map()).matchingOutputFingerprint, oldFingerprint);
});

test("a partial saved group pin never authorizes unfrozen siblings", async () => {
    const { readWorkflowRevisionPins } = await import("../drama/pipeline/video-submission.js");
    const pin = { model: "film", baseUrl: "http://127.0.0.1:9", revision: "v1:" + "e".repeat(64) };
    assert.throws(() => readWorkflowRevisionPins({ a: pin }, ["a", "b"]), /未覆盖全部/);
    assert.deepEqual(readWorkflowRevisionPins({ a: pin, b: pin }, ["a", "b"]), { a: pin, b: pin });
});


test("persisted workflow pins retain the real mapped engine model and reject malformed identities", async () => {
    const { readWorkflowRevisionPins } = await import("../drama/pipeline/video-submission.js");
    const exact = { ...pin, engineModel: "tela-preset-a" };
    assert.deepEqual(readWorkflowRevisionPins({ a: exact }, ["a"]), { a: exact });
    for (const engineModel of ["", " whitespace ", 42, null]) {
        assert.throws(() => readWorkflowRevisionPins({ a: { ...exact, engineModel } }, ["a"]), /无效/);
    }
});


test("a server pin cannot silently target a remapped alias after acceptance or replay", async t => {
    const { stores, service, command, seen, wait } = fixture(t);
    const configure = (name: string) => stores.settings.set("ai.config", { videoModel: selected, channels: [{
        id: "engine-local", kind: "api", baseUrl: endpoint, models: [{ name: "same-model", engineModel: name }]
    }] });
    const exact = { ...pin, engineModel: "tela-preset-a" };
    configure("tela-preset-b");
    await assert.rejects(service.start({ ...command, idempotencyKey: "moved-engine" }, { expectedWorkflowRevisions: { a: exact } }), /视频模型或引擎地址已变化/);
    await assert.rejects(service.start({ ...command, idempotencyKey: "old-pin" }, { expectedWorkflowRevisions: { a: pin } }), /视频模型或引擎地址已变化/);
    assert.equal(seen.length, 0);
    configure("tela-preset-a");
    const accepted = await service.start({ ...command, idempotencyKey: "correct-engine" }, { expectedWorkflowRevisions: { a: exact } });
    assert.equal((await wait(accepted.taskId)).status, "succeeded");
    assert.deepEqual(seen[0].workflowRevisionPin, exact);
    configure("tela-preset-b");
    assert.equal((await service.start({ ...command, idempotencyKey: "correct-engine" }, { expectedWorkflowRevisions: { a: exact } })).taskId, accepted.taskId);
    assert.equal(seen.length, 1);
});
