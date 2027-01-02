import { H3ClipInputs } from "./h3-clip-inputs.js";
import { H3RunPlanner } from "./h3-run-planner.js";
import { CanvasGenerationService } from "./generation-service.js";
import { effectiveTargetInput, inputHash } from "../drama/canvas-inputs.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import express from "express";
import { CANVAS_GENERATION_BATCH_PATH } from "@basketikun/canvas-agent/generation-api";
import { registerCanvasGenerationRoutes } from "../server/canvas-generation-routes.js";
import test, { type TestContext } from "node:test";
import { BackendDatabase } from "../db.js";
import { BackendEventBus } from "../events.js";
import { createStores } from "../stores/index.js";

import { appendPreviousReference, boundH3ParentTaskIds, buildH3ContinuationTask, collectH3Refs, resolveClipContinuation, routeTailFrameInput, CanvasH3Runner, ENGINE_DEFAULT_PROGRESS_STALL_MS, H3_CHILD_NO_PROGRESS_GRACE_MS, H3_CHILD_NO_PROGRESS_STALE_MS, h3ChildNoProgressFallbackMs, isH3ChildNoProgressFallbackExceeded, resolveEngineStallMs } from "./h3-runner.js";
import { assertPromptBodyInvariant, h3ScenePrompt, normalizePromptInvariant } from "./h3-clip-compilation.js";

test("跨场景全选和部分勾选按全剧段号执行，保留尾帧前后关系和未编号画布顺序", () => {
    const nodes = [[4, 5], [6, 7, 8], [9, 10, 11, 12, 13, 14], [1, 2, 3]].map(numbers => ({
        id: "scene-" + numbers[0], type: "minimax-h3:video",
        metadata: { segments: numbers.map(n => ({
            id: "s" + n, prompt: "shot " + n, duration: 5, tailFrameContinuation: n === 1,
            productionClipProjection: { targetId: "target-" + n },
        })) },
    }));
    const clips = nodes.flatMap(node => node.metadata.segments.map(segment => ({
        nodeId: node.id, segmentId: segment.id, numbering: { clipNumber: Number(segment.id.slice(1)) },
    })));
    const planner = new H3RunPlanner({ settings: { get: () => ({}) },
        projects: { getH3DraftRequirements: () => ({ clips }) } } as never);
    const select = (segmentIds?: string[]) => planner.plansFor({
        projectId: "episode", runFromCurrent: true, skipCompleted: false, segmentIds,
    }, { nodes }).map(plan => plan.segmentId);
    assert.deepEqual(select(), Array.from({ length: 14 }, (_, i) => "s" + (i + 1)));
    assert.deepEqual(select(["s14", "s2", "s1", "s5"]), ["s1", "s2", "s5", "s14"]);
    clips.length = 0;
    assert.deepEqual(select(["s1", "s4"]), ["s4", "s1"]);
});

test("启动恢复只选仍绑定在节点或 Clip 上的 H3 父任务", () => {
    const projects = [{ id: "p", nodes: [
        { id: "h3", metadata: { runtimeTaskId: "active-parent", segments: [
            { id: "done", status: "success", runtimeTaskId: "", parentTaskId: "" },
            { id: "settled-stale-id", status: "success", runtimeTaskId: "", parentTaskId: "settled-parent" },
            { id: "loading", status: "loading", runtimeTaskId: "child", parentTaskId: "clip-parent" },
        ] } },
        { id: "image", metadata: { runtimeTaskId: "other-task" } },
    ] }];
    assert.deepEqual([...boundH3ParentTaskIds(projects)], ["active-parent", "clip-parent", "other-task"]);
    assert.deepEqual([...boundH3ParentTaskIds([{ id: "settled", nodes: [{ id: "h3", metadata: { segments: [{ status: "success" }] } }] }])], []);
});

// 回归防线：链式续跑曾把上一段成品静默塞进下一段的「视频1（参考视频）」——
// 旧实现曾把 motionContextEnabled 误解为上一段成品视频注入开关。
// 下面这些断言锁死「默认绝不注入、只有显式开关才注入」。

const previousReady = { id: "s1", result: "http://local/media/clip-1", tailFrameContinuation: false };

test("A's tail-frame switch is consumed by B and does not change A's own input", () => {
    const a = { id: "A", result: "a.mp4", tailFrameContinuation: true };
    const b = { id: "B", result: "b.mp4", tailFrameContinuation: false };
    assert.equal(resolveClipContinuation(a, undefined, false, {}).useTailFrame, false);
    assert.equal(resolveClipContinuation(b, a, false, {}).useTailFrame, true);
    assert.equal(resolveClipContinuation({ id: "C" }, b, false, {}).useTailFrame, false);
});

test("A 的视频续写开关由 B 消费（边界语义与尾帧一致），A 自身运行不受影响", () => {
    const a = { id: "A", result: "a.mp4", videoContinuation: true };
    // A 自己运行：开关挂在 A 上只对下一段生效，A 是第一段时不应该去找上一段成片。
    const own = resolveClipContinuation(a, undefined, false, {});
    assert.equal(own.useVideoContinuation, false);
    assert.equal(own.needsPreviousVideo, false);
    // B 运行时消费 A 的开关，前提是 A 有成品视频。
    assert.equal(resolveClipContinuation({ id: "B", result: "b.mp4" }, a, false, {}).useVideoContinuation, true);
    assert.equal(resolveClipContinuation({ id: "B", result: "b.mp4" }, a, false, {}).needsPreviousVideo, true);
    // A 没有成品时 B 不能续写。
    assert.equal(resolveClipContinuation({ id: "B" }, { id: "A", videoContinuation: true }, false, {}).needsPreviousVideo, false);
    // B 自己挂开关不影响 B 的输入。
    assert.equal(resolveClipContinuation({ id: "B", videoContinuation: true }, { id: "A", result: "a.mp4" }, false, {}).useVideoContinuation, false);
});

test("默认不把上一段成品带进下一段：既不当参考视频也不抓尾帧", () => {
    const decision = resolveClipContinuation({ id: "s2" }, previousReady, true, {});
    assert.equal(decision.usePreviousAsReference, false);
    assert.equal(decision.useTailFrame, false);
    assert.equal(decision.needsPreviousVideo, false);
    assert.deepEqual(appendPreviousReference(["own.mp4"], ""), ["own.mp4"]);
});

test("motionContextEnabled 只控制潜空间续写，不隐式注入参考视频", () => {
    const decision = resolveClipContinuation({ id: "s2", motionContextEnabled: true }, previousReady, true, {});
    assert.equal(decision.usePreviousAsReference, false);
    assert.equal(decision.needsPreviousVideo, false);
});

test("V15 潜空间续写描述符使用 ComfyUI 主节点 ID，而不是画布节点 ID", () => {
    assert.deepEqual(JSON.parse(buildH3ContinuationTask("project-1", "group-1", "run-1", 2)), {
        workflow: "project-1", node: "nf_v15", group: "group-1", run: "run-1", index: 2,
    });
});

test("旧 previousVideoAsReference 字段不再注入参考视频", () => {
    const decision = resolveClipContinuation({ id: "s2", previousVideoAsReference: true }, previousReady, true, {});
    assert.equal(decision.usePreviousAsReference, false);
    assert.equal(decision.useTailFrame, false);
    assert.equal(decision.needsPreviousVideo, false);
    assert.deepEqual(appendPreviousReference(["own.mp4"], "prev.mp4"), ["own.mp4"]);
});

test("运行 override 与单段调用都不能重新开启旧视频输入", () => {
    assert.equal(resolveClipContinuation({ id: "s2" }, previousReady, true, { previousVideoAsReference: true }).needsPreviousVideo, false);
    assert.equal(resolveClipContinuation({ id: "s2", previousVideoAsReference: true }, previousReady, false, {}).needsPreviousVideo, false);
});

test("上一段没结果时不抓视频，单独生成下一段也能抓尾帧", () => {
    assert.equal(resolveClipContinuation({ id: "s2" }, { id: "s1" }, true, {}).needsPreviousVideo, false);
    const tail = resolveClipContinuation({ id: "s2" }, { id: "s1", result: "http://local/media/clip-1", tailFrameContinuation: true }, true, {});
    assert.equal(tail.useTailFrame, true);
    assert.equal(tail.usePreviousAsReference, false);
    assert.equal(tail.needsPreviousVideo, true);
    const singleClip = resolveClipContinuation({ id: "s2" }, { id: "s1", result: "http://local/media/clip-1", tailFrameContinuation: true }, false, {});
    assert.equal(singleClip.useTailFrame, true);
    assert.equal(singleClip.needsPreviousVideo, true);
});

test("尾帧参考追加独立图片，保留原首尾帧和引用编号", () => {
    const first = { id: "first-binding", name: "原首帧", type: "image" };
    const last = { id: "last-binding", name: "本段尾帧", type: "image" };
    const tail = { id: "runtime-tail", name: "上一段尾帧参考", resolved: "tail.png", type: "image" };
    const routed = routeTailFrameInput("fl2v", ["first.png", "last.png"], [first, last], tail);
    assert.equal(routed.taskMode, "ref2va");
    assert.deepEqual(routed.images, ["first.png", "last.png", "tail.png"]);
    assert.deepEqual(routed.actualReferences.slice(0, 2), [first, last]);
    assert.equal(routed.tailImageOrdinal, 3);
    assert.equal(routed.actualReferences[2].role, "motion_reference");
    assert.equal(routed.actualReferences[2].usage, "continuity_reference");
    assert.equal(routed.actualReferences[2].replacesBindingId, undefined);
    const original = "subject_definitions:\n<Picture 1> opening\n<Picture 2> closing\nretention_analysis:\nKeep <Picture 2>.\ndetailed_description:\n[Shot 1] Open with <Picture 1>.";
    assert.doesNotMatch(original, /is the ending frame from Clip|opening pose and blocking reference|Begin on the exact positions/);
    assert.equal(routed.tailImageOrdinal, 3);
});

test("尾帧参考独立于保存模式，文生和图生运行时均以多参考接收", () => {
    const tail = { id: "tail", resolved: "tail.png" };
    const text = routeTailFrameInput("t2v", [], [], tail);
    assert.equal(text.taskMode, "ref2va");
    assert.deepEqual(text.images, ["tail.png"]);
    const image = routeTailFrameInput("i2v", ["original.png"], [{ id: "first" }], tail);
    assert.equal(image.taskMode, "ref2va");
    assert.deepEqual(image.images, ["original.png", "tail.png"]);
    assert.equal(image.tailImageOrdinal, 2);
});

test("尾帧参考保留本段分镜、合成面板和后续镜头，不再替换分镜图1", () => {
    const original = "subject_definitions:\n<Picture 1> is the approved storyboard.\nretention_analysis:\n<Picture 1> ([Shot 1]): fully_preserved.\ndetailed_description:\n[Shot 1] Use the approved sheet from <Picture 1> as the target composition reference for this shot. In the composite storyboard image, this is Panel 1 (row 1, column 1), shared by [Shot 1].\n[Shot 2] Continue with <Picture 2>.\nA single submitted image is a composite storyboard sheet arranged in a 1-row by 2-column grid.\noverall_soundscape:\nWind.";
    const refs = [{ id: "board-1", role: "storyboard", type: "image" }, { id: "board-2", role: "storyboard", type: "image" }];
    const routed = routeTailFrameInput("ref2va", ["old.png", "next.png"], refs, { id: "tail", resolved: "tail.png" });
    assert.deepEqual(routed.images, ["old.png", "next.png", "tail.png"]);
    assert.deepEqual(routed.actualReferences.slice(0, 2), refs);
    for (const preserved of ["approved sheet from <Picture 1>", "Panel 1 (row 1, column 1)", "<Picture 1> ([Shot 1]): fully_preserved", "[Shot 2] Continue with <Picture 2>", "A single submitted image is a composite storyboard sheet", "Wind."]) assert.ok(original.includes(preserved), preserved);
    assert.equal(original.includes("<Picture 3>"), false, "尾帧首状态由撰写期写入，运行时不编造尾帧 Picture 编号");
});

test("尾帧插入图片组末尾，音视频引用顺序保持且不静默丢弃超额参考", () => {
    const refs = [{ id: "image", type: "image" }, { id: "video", type: "video" }, { id: "audio", type: "audio" }];
    const routed = routeTailFrameInput("ref2va", ["image.png"], refs, { id: "tail", resolved: "tail.png" });
    assert.deepEqual(routed.actualReferences.map((ref) => ref.id), ["image", "tail", "video", "audio"]);
    assert.throws(() => routeTailFrameInput("ref2va", Array(9).fill("image.png"), [], { resolved: "tail.png" }), /9 张上限/);
});

test("旧追加入口保持显式视频参考原样", () => {
    assert.deepEqual(appendPreviousReference(["a", "b", "c"], "previous"), ["a", "b", "c"]);
});

test("H3 参考图保持画布 refs 槽位顺序，不按旧 order 字段重排", () => {
    const refs = collectH3Refs({
        refItems: [
            { name: "苏晚", url: "su-wan.png", type: "image", order: 2 },
            { name: "沈昭", url: "shen-zhao.png", type: "image", order: 1 },
            { name: "S03-1", url: "s03-1.png", type: "image" },
        ],
    });
    assert.deepEqual(refs.map((ref) => ref.name), ["苏晚", "沈昭", "S03-1"]);
});

// ---- skipCompleted 全完成 = 成功空跑：真契约回归防线 ----

function skipFixture(t: TestContext, segments: Array<Record<string, unknown>>, options: { deferVideo?: boolean } = {}) {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    db.createCanvasProject({ id: "p", nodes: [
        { id: "n", type: "minimax-h3", metadata: { segments } },
        { id: "empty", type: "minimax-h3", metadata: { segments: [] } },
    ], connections: [] });
    const stores = createStores(db);
    stores.settings.set("plugin:minimax-h3:defaults:v1", { sampler: "er_sde", megapixels: 0.6, loraSlots: [{ name: "turbo", strength: 0.75, enabled: true }] });
    const submitted: string[] = [];
    const requests: Array<Record<string, unknown>> = [];
    const completeChild = (id: string) => {
        stores.media.store(Buffer.from("fake-video"), { name: `${id}.mp4`, storageKey: id, mimeType: "video/mp4", category: "output" });
        stores.tasks.update(id, { status: "succeeded", progress: 1, result: { media: [{ url: `/media/${id}`, storageKey: id, mimeType: "video/mp4" }] } });
    };
    // 测试可以在提交与结果写回之间精确插入停止操作。
    const dispatcher = {
        start(request: any, bind?: (task: any) => void) {
            const id = String(request?.clientTaskId || `video-${submitted.length + 1}`);
            submitted.push(String(request?.params?.canvasBinding?.segmentId || id));
            requests.push(request.params);
            const child = stores.tasks.create(id, "canvas-video", request, request?.params || {});
            bind?.(child);
            if (options.deferVideo) {
                stores.tasks.addEvent(id, "tela_submission_started", {});
                stores.tasks.update(id, { status: "running" });
            } else completeChild(id);
            return { taskId: id };
        },
        generationSettings() { return {}; },
        resume() {},
        cancel(id: string) { return stores.tasks.cancel(id); },
    };
    const events = new BackendEventBus();
    const runner = new CanvasH3Runner(stores, events, dispatcher as never);
    const nodeMeta = () => (((db.getCanvasProject("p")!.nodes as any[]).find((node) => node.id === "n")!).metadata as Record<string, any>);
    const segment = (id: string) => nodeMeta().segments.find((item: any) => item.id === id) as Record<string, unknown>;
    const settle = async (id: string) => {
        for (let i = 0; i < 200; i++) {
            const task = db.getTask(id);
            if (task && ["succeeded", "failed", "cancelled", "awaiting_confirmation"].includes(task.status)) return task;
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        throw new Error(`任务 ${id} 未能在超时前收口`);
    };
    return { db, stores, events, runner, submitted, requests, segment, nodeMeta, settle, completeChild };
}

test("reference cap has the same Picture identities in H3 preflight and the dispatched request", async t => {
    const manifest = [["anchor", "prop"], ["detail", "other"], ["sword", "prop"], ["room", "scene"]]
        .map(([id, role]) => ({ id, assetId: id, role, label: id, mediaType: "image", storageKey: `image:${id}`, enabled: true }));
    const good = "Anchor <Picture 1>, sword <Picture 3>, room <Picture 4>.";
    const f = skipFixture(t, [
        { id: "cap", mode: "ref2va", prompt: good, referenceLimit: 3, styleTemplateId: null, referenceBindings: manifest },
    ]);
    for (const { id, storageKey } of manifest) {
        f.stores.media.store(Buffer.from(id), { storageKey, mimeType: "image/png", category: "input", name: id + ".png" });
    }
    const input = { projectId: "p", nodeId: "n", segmentId: "cap" };
    const planner = new H3RunPlanner(f.stores);
    const preview = planner.preview(input);
    assert.deepEqual(preview.diagnostics, []);
    assert.deepEqual(preview.clips[0].referenceMap.map(row => [row.id, row.token]), [
        ["anchor", "<Picture 1>"], ["sword", "<Picture 2>"], ["room", "<Picture 3>"],
    ]);
    const task = f.runner.start({ ...input, expectedPlanHash: preview.planHash }, "h3-image-cap");
    const done = await f.settle(task.id);
    assert.equal(done.status, "succeeded", done.error || "");
    const child = f.stores.tasks.list({ kind: "canvas-video" }).find(task => task.params.parentTaskId === done.id)!;
    assert.equal(child.input.prompt, "Anchor <Picture 1>, sword <Picture 2>, room <Picture 3>.");
    assert.deepEqual((child.input.references as Array<{ id: string }>).map(ref => ref.id), ["anchor", "sword", "room"]);
    assert.equal(f.segment("cap").prompt, good, "dispatch renumbers its temporary prompt without changing editable text");

    f.stores.projects.applyOperations("p", undefined, [{
        type: "update_h3_segment", nodeId: "n", segmentId: "cap", patch: { prompt: `${good} Detail <Picture 2>.` },
    }], { runtimeWrite: true });
    const blocked = planner.preview(input);
    assert.equal(blocked.ready, false);
    assert.equal(blocked.diagnostics[0].code, "H3_PICTURE_LIMIT_CONFLICT");
    assert.match(blocked.diagnostics[0].message, /<Picture 2>（detail）/);
    assert.throws(() => f.runner.start(input, "must-not-submit"), /<Picture 2>（detail）/);
    assert.deepEqual(f.submitted, ["cap"]);
});

function queuedAudioFixture(t: TestContext, ids = ["clip"]) {
    const refs = ["voice-a", "voice-b"].map(id => ({
        id, assetId: id, role: "voice", label: id, mediaType: "audio", storageKey: `audio:${id}`, enabled: true,
    }));
    const f = skipFixture(t, ids.map(id => ({ id, mode: "ref2va", prompt: "Two speakers.", audioDrive: true,
        audioDriveFile: "voice-b", referenceBindings: refs })));
    for (const ref of refs) f.stores.media.store(Buffer.from(ref.id), {
        storageKey: ref.storageKey, mimeType: "audio/wav", category: "input", name: ref.id + ".wav",
    });
    const setLimit = (maxAudios: number) => f.stores.settings.set("ai.config", { videoModel: "engine::dialogue",
        channels: [{ id: "engine", models: [{ name: "dialogue", capability: "video", maxAudios }] }] });
    return { f, refs, setLimit };
}

for (const [plannedLimit, dispatchLimit, shouldStop] of [[2, 1, true], [1, 2, true], [2, 3, false]] as const) {
    test(`queued H3 audio selection survives resume: maxAudios ${plannedLimit} -> ${dispatchLimit}`, async t => {
        const { f, refs, setLimit } = queuedAudioFixture(t);
        setLimit(plannedLimit);
        const input = { projectId: "p", nodeId: "n", segmentId: "clip" };
        const preview = f.runner.preview(input);
        assert.deepEqual(preview.diagnostics, []);
        assert.deepEqual(preview.clips[0].referenceMap.map(ref => ref.id), refs.slice(0, plannedLimit).map(ref => ref.id));
        assert.equal(preview.clips[0].effectiveRuntime.audioDriveFile, "voice-b");
        // Stop only the scheduling handoff; SQLite still stores the real accepted plan.
        const hold = t.mock.method(f.runner as any, "runWithSlot", async () => {});
        const task = f.runner.start({ ...input, expectedPlanHash: preview.planHash }, "queued-audio");
        hold.mock.restore();
        setLimit(dispatchLimit);
        f.runner.resume(f.stores.tasks.get(task.id)!);
        const done = await f.settle(task.id);
        if (shouldStop) {
            assert.equal(done.status, "failed", done.error || "");
            assert.match(done.error || "", /参考音频.*重新预检/);
            assert.equal(done.result?.failureLayer, "validation");
            assert.deepEqual(f.submitted, []);
            assert.equal(f.stores.logs.list({ projectId: "p" }).length, 0);
            assert.equal(f.stores.tasks.list({ kind: "canvas-video" }).length, 0);
            assert.deepEqual(f.segment("clip").voiceReferenceNotes ?? [], []);
            assert.equal(f.runner.reconcileRecovery(), 0);
        } else {
            assert.equal(done.status, "succeeded", done.error || "");
            assert.deepEqual(f.submitted, ["clip"]);
            const [child] = f.stores.tasks.list({ kind: "canvas-video" });
            assert.deepEqual((child.input.audioReferences as Array<{ id: string }>).map(ref => ref.id), ["voice-a", "voice-b"]);
        }
    });
}

test("audio citations and actual dispatcher receipt remain aligned with the filtered list", async t => {
    const refs = ["a", "b"].map((id, index) => ({
        id, assetId: id, label: `<Audio ${index + 1}>`, mediaType: "audio", role: "audio_reference",
        storageKey: `audio:${id}`, enabled: true,
    }));
    const f = skipFixture(t, [
        { id: "good", mode: "ref2va", prompt: "Use <Audio 1>. <d>Literal <Audio 2></d>", referenceBindings: refs },
        { id: "bad", mode: "ref2va", prompt: "Use <Audio 2>.", referenceBindings: refs },
    ]);
    for (const ref of refs) f.stores.media.store(Buffer.from(ref.id), {
        storageKey: ref.storageKey, mimeType: "audio/wav", category: "input", name: ref.id + ".wav",
    });
    f.stores.settings.set("ai.config", { videoModel: "engine::speech",
        channels: [{ id: "engine", models: [{ name: "speech", capability: "video", maxAudios: 1 }] }] });
    const input = { projectId: "p", nodeId: "n", segmentIds: ["good", "bad"] };
    const preview = f.runner.preview(input);
    assert.deepEqual(preview.readyTargets.map(row => row.segmentId), ["good"]);
    assert.ok(preview.diagnostics.some(row => row.segmentId === "bad" && row.code === "H3_AUDIO_REFERENCE_CONFLICT"));
    const parent = f.runner.start({ ...input, expectedPlanHash: preview.planHash }, "audio-citations");
    await f.settle(parent.id);
    assert.deepEqual(f.submitted, ["good"]);
    const [child] = f.stores.tasks.list({ kind: "canvas-video" });
    assert.deepEqual((child.input.audioReferences as Array<{ id: string }>).map(ref => ref.id), ["a"]);
    assert.equal(child.input.prompt, "Use <Audio 1>. <d>Literal <Audio 2></d>");
    const [log] = f.stores.logs.list({ projectId: "p" });
    assert.deepEqual((log.references as Array<{ id: string; token: string }>).map(ref => [ref.id, ref.token]), [["a", "<Audio 1>"]]);
});

test("completed H3 audio inputs cannot be reused after an effective voice-cap change", async t => {
    const { f, setLimit } = queuedAudioFixture(t);
    const input = { projectId: "p", nodeId: "n", segmentId: "clip", skipCompleted: true, requireMatchingOutput: true };
    setLimit(2);
    const first = f.runner.start(input, "voice-cache-first");
    assert.equal((await f.settle(first.id)).status, "succeeded");
    assert.equal(f.runner.preview(input).batch.readyCount, 0);
    const oldKey = f.segment("clip").resultStorageKey;
    const oldHash = f.segment("clip").cacheFingerprint;
    setLimit(3);
    assert.equal(f.runner.preview(input).batch.readyCount, 0, "irrelevant capability increases preserve reuse");
    setLimit(1);
    assert.equal(f.runner.preview(input).batch.readyCount, 1, "changed effective audio list cannot reuse old result");
    assert.equal(f.segment("clip").resultStorageKey, oldKey, "preview never clears the existing take");
    assert.equal(f.segment("clip").cacheFingerprint, oldHash);
    const second = f.runner.start(input, "voice-cache-second");
    assert.equal((await f.settle(second.id)).status, "succeeded");
    assert.deepEqual(f.submitted, ["clip", "clip"]);
    assert.notEqual(f.segment("clip").cacheFingerprint, oldHash);
    assert.equal(f.runner.preview(input).batch.readyCount, 0);
});

test("completed H3 take is not reused when the stable reference key receives different bytes", async t => {
    const { f, refs, setLimit } = queuedAudioFixture(t);
    setLimit(2);
    const input = { projectId: "p", nodeId: "n", segmentId: "clip", skipCompleted: true, requireMatchingOutput: true };
    const first = f.runner.start(input, "reference-bytes-first");
    assert.equal((await f.settle(first.id)).status, "succeeded");
    assert.equal(f.runner.preview(input).batch.readyCount, 0);
    const oldHash = f.segment("clip").cacheFingerprint;
    const oldKey = f.segment("clip").resultStorageKey;
    f.stores.media.store(Buffer.from("new-content"), { storageKey: refs[0].storageKey, mimeType: "audio/wav", category: "input", name: "replacement.wav" });
    assert.equal(f.runner.preview(input).batch.readyCount, 1, "same key does not certify changed media bytes");
    assert.equal(f.segment("clip").resultStorageKey, oldKey);
    assert.equal(f.segment("clip").cacheFingerprint, oldHash);
    const second = f.runner.start(input, "reference-bytes-second");
    assert.equal((await f.settle(second.id)).status, "succeeded");
    assert.deepEqual(f.submitted, ["clip", "clip"]);
    assert.notEqual(f.segment("clip").cacheFingerprint, oldHash);
    assert.equal(f.runner.preview(input).batch.readyCount, 0);
});

for (const mediaType of ["image", "video"] as const) {
    test(`completed H3 ${mediaType} reference content changes invalidate only its own take`, async t => {
        const storageKey = mediaType + ":asset";
        const mimeType = mediaType === "image" ? "image/png" : "video/mp4";
        const name = mediaType === "image" ? "asset.png" : "asset.mp4";
        const ref = { id: "asset", assetId: "asset", mediaType, role: "other", storageKey, enabled: true };
        const f = skipFixture(t, [{ id: "target", mode: "ref2va", prompt: "Use reference.", referenceBindings: [ref] },
            { id: "independent", mode: "t2v", prompt: "Independent." }]);
        const store = (bytes: string) => f.stores.media.store(Buffer.from(bytes), { storageKey, mimeType, name, category: "input" });
        store("original");
        const input = { projectId: "p", nodeId: "n", segmentIds: ["target", "independent"], skipCompleted: true, requireMatchingOutput: true };
        const first = f.runner.start(input, "archive-first");
        assert.equal((await f.settle(first.id)).status, "succeeded");
        assert.equal(f.runner.preview(input).batch.readyCount, 0);
        store("original");
        assert.equal(f.runner.preview(input).batch.readyCount, 0, "same bytes preserve reuse");
        store("modified");
        const preview = f.runner.preview(input);
        assert.deepEqual(preview.readyTargets.map(row => row.segmentId), ["target"]);
        assert.deepEqual(preview.reusedTargets.map(row => row.segmentId), ["independent"]);
        const second = f.runner.start({ ...input, expectedPlanHash: preview.planHash }, "archive-second");
        assert.equal((await f.settle(second.id)).status, "succeeded");
        assert.deepEqual(f.submitted, ["target", "independent", "target"]);
        assert.equal(f.runner.preview(input).batch.readyCount, 0);
    });
}
test("an omitted audio's replacement does not invalidate a completed take", async t => {
    const { f, refs, setLimit } = queuedAudioFixture(t);
    setLimit(1);
    const input = { projectId: "p", nodeId: "n", segmentId: "clip", skipCompleted: true, requireMatchingOutput: true };
    const first = f.runner.start(input, "archive-dropped-first");
    assert.equal((await f.settle(first.id)).status, "succeeded");
    f.stores.media.store(Buffer.from("new-omitted"), { storageKey: refs[1].storageKey,
        mimeType: "audio/wav", category: "input", name: "replacement.wav" });
    assert.equal(f.runner.preview(input).batch.readyCount, 0);
    assert.deepEqual(f.submitted, ["clip"]);
});
test("an accepted storyboard sheet records every panel archive and detects changes to a nonrepresentative panel", async t => {
    const { default: sharp } = await import("sharp");
    const refs = ["panel-a","panel-b"].map(id => ({ id, assetId: id, mediaType: "image", role: "storyboard", label: id,
        storageKey: "image:" + id, enabled: true }));
    const f = skipFixture(t, [{ id: "sheet", mode: "ref2va", prompt: "[Shot 1] <Picture 1>\n[Shot 2] <Picture 2>",
        storyboardCompositeEnabled: true, referenceBindings: refs }]);
    const store = async (key: string, color: string) => f.stores.media.store(await sharp({
        create: { width: 32, height: 32, channels: 3, background: color },
    }).png().toBuffer(), { storageKey: key, mimeType: "image/png", category: "input", name: "panel.png" });
    await store(refs[0].storageKey, "#ff0000");
    await store(refs[1].storageKey, "#0000ff");
    const input = { projectId: "p", nodeId: "n", segmentId: "sheet", skipCompleted: true, requireMatchingOutput: true };
    const first = f.runner.start(input, "sheet-archive-first");
    const done = await f.settle(first.id);
    assert.equal(done.status, "succeeded", done.error || "");
    assert.equal(f.runner.preview(input).batch.readyCount, 0);
    await store(refs[1].storageKey, "#008800");
    const changed = f.runner.preview(input);
    assert.equal(changed.batch.readyCount, 1);
    const thirdColor = await store(refs[1].storageKey, "#880088");
    assert.ok(thirdColor.sha256);
    assert.notEqual(f.runner.preview(input).planHash, changed.planHash, "preview includes all source-panel contents");
    assert.throws(() => f.runner.start({ ...input, expectedPlanHash: changed.planHash }, "stale-sheet"), /预检已过期/);
    assert.deepEqual(f.submitted, ["sheet"]);
    const second = f.runner.start(input, "sheet-archive-second");
    assert.equal((await f.settle(second.id)).status, "succeeded");
    assert.deepEqual(f.submitted, ["sheet", "sheet"]);
});

test("queued reference replacement does not repaint the accepted fingerprint of an already submitted child", async t => {
    const { f, refs, setLimit } = queuedAudioFixture(t);
    setLimit(2);
    const input = { projectId: "p", nodeId: "n", segmentId: "clip", skipCompleted: true, requireMatchingOutput: true };
    const off = f.events.subscribe(event => {
        if (event.type === "generation-log.created") f.stores.media.store(Buffer.from("new-voice"), {
            storageKey: refs[0].storageKey, mimeType: "audio/wav", category: "input", name: "replacement.wav",
        });
    });
    t.after(off);
    const first = f.runner.start(input, "archive-race");
    assert.equal((await f.settle(first.id)).status, "succeeded");
    assert.equal(f.runner.preview(input).batch.readyCount, 1);
    assert.deepEqual(f.submitted, ["clip"]);
});

test("reference changes during an accepted chain prevent submission of its remaining dependent work", async t => {
    const { f, refs, setLimit } = queuedAudioFixture(t, ["first", "second"]);
    setLimit(2);
    const input = { projectId: "p", nodeId: "n", segmentIds: ["first", "second"] };
    const preview = f.runner.preview(input);
    const off = f.events.subscribe(event => {
        if (event.type === "generation-log.created") f.stores.media.store(Buffer.from("changed-for-next"), {
            storageKey: refs[0].storageKey, mimeType: "audio/wav", category: "input", name: "replacement.wav",
        });
    });
    t.after(off);
    const parent = f.runner.start({ ...input, expectedPlanHash: preview.planHash }, "archive-chain");
    const done = await f.settle(parent.id);
    assert.equal(done.status, "failed", done.error || "");
    assert.match(done.error || "", /参考文件在提交前已变化/);
    assert.deepEqual(f.submitted, ["first"]);
    assert.ok(f.segment("first").resultStorageKey);
    assert.equal(f.segment("second").status, "error");
});

test("outgoing tail-to-video toggle preserves exact completed source reuse; creative edits still invalidate", async t => {
    const f = skipFixture(t, [{id:"source",mode:"t2v",prompt:"A quiet forest.",tailFrameContinuation:true,videoContinuation:false},
        {id:"consumer",mode:"t2v",prompt:"The river."}]);
    const input={projectId:"p",nodeId:"n",segmentId:"source",skipCompleted:true,requireMatchingOutput:true};
    const done=await f.settle(f.runner.start(input,"outgoing-source").id);
    assert.equal(done.status,"succeeded",done.error||"");
    const key=f.segment("source").resultStorageKey;
    f.stores.projects.applyOperations("p",undefined,[{type:"update_h3_segment",nodeId:"n",segmentId:"source",patch:{tailFrameContinuation:false,videoContinuation:true}}],{runtimeWrite:true});
    assert.equal(f.runner.preview(input).batch.readyCount,0,"source reuse does not depend on next clip's reference mode");
    assert.equal(f.segment("source").resultStorageKey,key);
    f.stores.projects.applyOperations("p",undefined,[{type:"update_h3_segment",nodeId:"n",segmentId:"source",patch:{prompt:"A different forest."}}],{runtimeWrite:true});
    assert.equal(f.runner.preview(input).batch.readyCount,1);
    assert.deepEqual(f.submitted,["source"]);
});

test("legacy archive fingerprints reuse unchanged assets only with exact historical content evidence", async t => {
    const { f, refs, setLimit } = queuedAudioFixture(t);
    setLimit(2);
    const input = { projectId: "p", nodeId: "n", segmentId: "clip", skipCompleted: true, requireMatchingOutput: true };
    const task = f.runner.start(input, "legacy-archive-cache");
    const done = await f.settle(task.id);
    assert.equal(done.status, "succeeded");
    const frozen = done.input as unknown as import("./h3-run-input.js").H3RunInput;
    const plan = { ...frozen.runPlan!.plans[0], referenceArchiveVersion: undefined };
    const planner = new H3RunPlanner(f.stores);
    const old = planner.clips.cacheState(frozen, plan, frozen.params || {}, new Map()).outputFingerprint;
    const completed = f.stores.tasks.events(done.id).find(event => event.type === "clip_completed")!;
    assert.notEqual(old, completed.payload.fingerprint);
    f.stores.tasks.addEvent(done.id, "clip_completed", { ...completed.payload, fingerprint: old });
    f.stores.projects.applyOperations("p", undefined, [{ type: "update_h3_segment", nodeId: "n", segmentId: "clip", patch: { cacheFingerprint: old } }], { runtimeWrite: true });
    assert.equal(f.runner.preview(input).batch.readyCount, 0);
    f.stores.media.store(Buffer.from("replacement"), { storageKey: refs[0].storageKey,
        mimeType: "audio/wav", category: "input", name: "replacement.wav" });
    const changed = planner.clips.cacheState(input, plan, {}, new Map());
    assert.equal(changed.output, null);
    assert.equal(changed.unprovenArchiveMismatch, false, "historic receipt proves a real change, not missing evidence");
    f.stores.media.store(Buffer.from(refs[0].id), { storageKey: refs[0].storageKey,
        mimeType: "audio/wav", category: "input", name: "restored.wav" });
    assert.equal(f.runner.preview(input).batch.readyCount, 0);
    // Removing the exact producing receipt's digest proof must not certify an old take.
    const parent = f.stores.tasks.get(done.id)!;
    const withoutDigests = { ...frozen, runPlan: { ...frozen.runPlan!, referenceDigests: {} } };
    // Store the legacy historical payload using the real task DB API.
    f.db.db.prepare("UPDATE tasks SET input_json = ? WHERE id = ?").run(JSON.stringify(withoutDigests), parent.id);
    const unknown = planner.clips.cacheState(input, plan, {}, new Map());
    assert.equal(unknown.output, null);
    assert.equal(unknown.unprovenArchiveMismatch, true);
    assert.deepEqual(f.submitted, ["clip"]);
});

test("legacy audio fingerprints reuse only with exact accepted audio evidence", async t => {
    const { f, setLimit } = queuedAudioFixture(t);
    setLimit(2);
    const input = { projectId: "p", nodeId: "n", segmentId: "clip", skipCompleted: true, requireMatchingOutput: true };
    const task = f.runner.start(input, "legacy-audio-cache");
    const done = await f.settle(task.id);
    assert.equal(done.status, "succeeded");
    const frozen = done.input as unknown as import("./h3-run-input.js").H3RunInput;
    const plan = { ...frozen.runPlan!.plans[0], audioCacheVersion: undefined };
    const legacy = new H3RunPlanner(f.stores).clips.cacheState(frozen, plan, frozen.params || {}, new Map()).outputFingerprint;
    const completed = f.stores.tasks.events(done.id).find(event => event.type === "clip_completed")!;
    assert.notEqual(legacy, completed.payload.fingerprint);
    f.stores.tasks.addEvent(done.id, "clip_completed", { ...completed.payload, fingerprint: legacy });
    f.stores.projects.applyOperations("p", undefined, [{ type: "update_h3_segment", nodeId: "n", segmentId: "clip",
        patch: { cacheFingerprint: legacy } }], { runtimeWrite: true });
    assert.equal(f.runner.preview(input).batch.readyCount, 0, "original task proves the unchanged selected voice list");
    setLimit(1);
    assert.equal(f.runner.preview(input).batch.readyCount, 1, "old fingerprint cannot conceal a changed audio list");
    assert.deepEqual(f.submitted, ["clip"]);
});

test("completed audio receipt keeps the accepted fingerprint even if capability changes after dispatch", async t => {
    const { f, setLimit } = queuedAudioFixture(t);
    setLimit(2);
    const input = { projectId: "p", nodeId: "n", segmentId: "clip", skipCompleted: true, requireMatchingOutput: true };
    // A generation-log event is emitted after the submission projection has
    // already been materialized and before completion is observed.
    const off = f.events.subscribe(event => {
        if (event.type === "generation-log.created") setLimit(1);
    });
    t.after(off);
    const task = f.runner.start(input, "accepted-audio");
    const done = await f.settle(task.id);
    assert.equal(done.status, "succeeded", done.error || "");
    const [child] = f.stores.tasks.list({ kind: "canvas-video" });
    assert.equal((child.input.audioReferences as unknown[]).length, 2);
    assert.equal(f.runner.preview(input).batch.readyCount, 1);
    setLimit(2);
    assert.equal(f.runner.preview(input).batch.readyCount, 0);
});

test("audio-cap drift blocks only unsubmitted work in a running H3 chain", async t => {
    const { f, setLimit } = queuedAudioFixture(t, ["head", "tail"]);
    setLimit(2);
    const input = { projectId: "p", nodeId: "n", segmentIds: ["head", "tail"] };
    const preview = f.runner.preview(input);
    assert.deepEqual(preview.clips.map(clip => clip.referenceMap.length), [2, 2]);
    const off = f.events.subscribe(event => {
        if (event.type === "generation-log.created") setLimit(1);
    });
    t.after(off);
    const task = f.runner.start({ ...input, expectedPlanHash: preview.planHash }, "audio-chain");
    const done = await f.settle(task.id);
    assert.equal(done.status, "failed", done.error || "");
    assert.match(done.error || "", /参考音频.*重新预检/);
    assert.deepEqual(f.submitted, ["head"]);
    assert.ok(f.segment("head").resultStorageKey);
    assert.equal(f.segment("tail").status, "error");
    assert.equal(f.runner.reconcileRecovery(), 0);
});

test("old H3 receipts without an audio selection can still run", async t => {
    const { f, setLimit } = queuedAudioFixture(t);
    setLimit(2);
    const input = { projectId: "p", nodeId: "n", segmentId: "clip" };
    const plan = new H3RunPlanner(f.stores).prepare(input, () => {}).runPlan;
    for (const item of plan.plans) delete item.audioSelectionHash;
    const task = f.runner.start(input, "legacy-audio", plan);
    const done = await f.settle(task.id);
    assert.equal(done.status, "succeeded", done.error || "");
    assert.deepEqual(f.submitted, ["clip"]);
});

const completedClip = (id: string) => ({ id, mode: "t2v", prompt: `${id} 已完成`, aspectRatio: "9:16", h3ParameterPolicy: "defaults", status: "success", result: `/media/${id}.mp4`, resultStorageKey: `video:${id}` });
const keyOnlyClip = (id: string) => ({ id, mode: "t2v", prompt: `${id} 已完成`, aspectRatio: "9:16", h3ParameterPolicy: "defaults", status: "success", resultStorageKey: `video:${id}` });
const pendingClip = (id: string) => ({ id, mode: "t2v", prompt: `${id} 待生成`, aspectRatio: "9:16", h3ParameterPolicy: "defaults" });

async function postH3Batch(t: TestContext, f: ReturnType<typeof skipFixture>) {
    const app = express();
    app.use(express.json());
    registerCanvasGenerationRoutes(app, new CanvasGenerationService({} as never, f.stores, f.events, undefined, undefined, f.runner));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}${CANVAS_GENERATION_BATCH_PATH}`;
    return async (selection: string | Array<{ nodeId: string; segmentId: string }>, skipCompleted = true, forceRegenerate = false, params?: Record<string, unknown>) => {
        const targets = typeof selection === "string" ? [{ nodeId: "n", segmentId: selection }] : selection;
        const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ command: { projectId: "p", mode: "video", operation: "h3-run", skipCompleted, forceRegenerate, params },
                targets }) });
        return { status: response.status, body: await response.json() as any };
    };
}

test("H3 batch skipCompleted ignores a broken unselected Clip; forced run keeps the selected Clip", async t => {
    const f = skipFixture(t, [
        { ...pendingClip("other"), taskMode: "ref2va", prompt: "坏引用 <Picture 4>", referenceBindings: [] },
        pendingClip("selected"),
    ]);
    const submit = await postH3Batch(t, f);
    const seedRun = await submit("selected", false, true);
    assert.equal((await f.settle(seedRun.body.tasks[0].taskId)).status, "succeeded");
    f.submitted.length = 0;
    const skipped = await submit("selected");
    assert.equal(skipped.status, 201, JSON.stringify(skipped.body));
    assert.equal(skipped.body.tasks[0].plans, 0);
    assert.deepEqual(skipped.body.tasks[0].outcomes, [{ nodeId: "n", segmentId: "selected", status: "reused" }]);
    await f.settle(skipped.body.tasks[0].taskId);
    assert.deepEqual(f.submitted, []);
    const forced = await submit("selected", true, true);
    assert.equal(forced.status, 201, JSON.stringify(forced.body));
    assert.equal((await f.settle(forced.body.tasks[0].taskId)).status, "succeeded");
    assert.deepEqual(f.submitted, ["selected"]);
    const failed = await submit("other");
    assert.equal(failed.status, 400, JSON.stringify(failed.body));
    assert.match(failed.body.failures[0].error, /Picture 4/);
    assert.equal(failed.body.tasks.length, 0);
    assert.deepEqual(f.submitted, ["selected"]);
});

test("H3 mixed batch can explicitly reshoot the previously skipped Clip without touching other clips", async t => {
    const f = skipFixture(t, [pendingClip("unfinished"), completedClip("finished"), completedClip("unselected")]);
    const submit = await postH3Batch(t, f);
    const seedRun = await submit("finished", false, true);
    assert.equal((await f.settle(seedRun.body.tasks[0].taskId)).status, "succeeded");
    f.submitted.length = 0;
    const mixed = await submit(["unfinished", "finished"].map(segmentId => ({ nodeId: "n", segmentId })));
    assert.equal(mixed.status, 201, JSON.stringify(mixed.body));
    assert.equal(mixed.body.tasks[0].plans, 1);
    assert.deepEqual(mixed.body.tasks[0].outcomes, [
        { nodeId: "n", segmentId: "unfinished", status: "scheduled" },
        { nodeId: "n", segmentId: "finished", status: "reused" },
    ]);
    assert.equal((await f.settle(mixed.body.tasks[0].taskId)).status, "succeeded");
    assert.deepEqual(f.submitted, ["unfinished"]);

    const reshoot = await submit("finished", false, true);
    assert.equal(reshoot.status, 201, JSON.stringify(reshoot.body));
    assert.equal(reshoot.body.tasks[0].plans, 1);
    assert.equal((await f.settle(reshoot.body.tasks[0].taskId)).status, "succeeded");
    assert.deepEqual(f.submitted, ["unfinished", "finished"]);
});

test("H3 batch verifies exact input identity and dispatches a new resolution, including a legacy result without proof", async t => {
    const model = { selectedVideoModelEnabled: true, selectedVideoModel: "engine-local::test-workflow" };
    const f = skipFixture(t, [{ ...pendingClip("known"), ...model }, { ...keyOnlyClip("legacy"), ...model }]);
    const submit = await postH3Batch(t, f);
    const at720p = await submit("known", true, false, { resolution: "720p" });
    assert.equal(at720p.status, 201, JSON.stringify(at720p.body));
    assert.equal((await f.settle(at720p.body.tasks[0].taskId)).status, "succeeded");
    assert.ok(f.segment("known").cacheFingerprint);
    assert.equal(f.requests[0].resolution, "720p");
    const unchanged = await submit("known", true, false, { resolution: "720p" });
    assert.equal(unchanged.status, 201, JSON.stringify(unchanged.body));
    assert.equal(unchanged.body.tasks[0].plans, 0);
    assert.equal((await f.settle(unchanged.body.tasks[0].taskId)).status, "succeeded");
    assert.deepEqual(f.submitted, ["known"]);

    const resized = await submit(["known", "legacy"].map(segmentId => ({ nodeId: "n", segmentId })), true, false, { resolution: "1080p" });
    assert.equal(resized.status, 201, JSON.stringify(resized.body));
    assert.equal(resized.body.tasks[0].plans, 2);
    assert.deepEqual(resized.body.tasks[0].outcomes.map((clip: any) => clip.status), ["scheduled", "scheduled"]);
    assert.equal((await f.settle(resized.body.tasks[0].taskId)).status, "succeeded");
    assert.deepEqual(f.submitted, ["known", "known", "legacy"]);
    for (const request of f.requests.slice(1)) {
        assert.equal(request.resolution, "1080p");
        assert.ok(Number(request.width) >= 1056 && Number(request.height) >= 1888, JSON.stringify(request));
    }
    const allMatched = await submit(["known", "legacy"].map(segmentId => ({ nodeId: "n", segmentId })), true, false, { resolution: "1080p" });
    assert.equal(allMatched.status, 201, JSON.stringify(allMatched.body));
    assert.equal(allMatched.body.tasks[0].plans, 0);
});

test("H3 batch cannot treat an unverified legacy video as a match even without resolution override", async t => {
    const f = skipFixture(t, [keyOnlyClip("legacy")]);
    const submit = await postH3Batch(t, f);
    const result = await submit("legacy");
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(result.body.tasks[0].plans, 1);
    assert.equal((await f.settle(result.body.tasks[0].taskId)).status, "succeeded");
    assert.deepEqual(f.submitted, ["legacy"]);
});

test("scheduler's keyed single-Clip command checks current resolution and only skips an exact match", async t => {
    const model = { selectedVideoModelEnabled: true, selectedVideoModel: "engine-local::test-workflow" };
    const f = skipFixture(t, [{ ...pendingClip("target"), ...model }, pendingClip("other")]);
    const service = new CanvasGenerationService({} as never, f.stores, f.events, undefined, undefined, f.runner);
    const command = { projectId: "p", nodeId: "n", segmentId: "target", segmentIds: ["target"],
        mode: "video", operation: "h3-run", skipCompleted: true } as const;
    const start = (idempotencyKey: string, params?: Record<string, unknown>) =>
        service.start({ ...command, segmentIds: [...command.segmentIds], idempotencyKey, params });
    const first = await start("initial", { resolution: "480p" });
    assert.equal((await f.settle(first.taskId)).status, "succeeded");
    const changed = await start("new-resolution", { resolution: "1080p" });
    assert.equal((await f.settle(changed.taskId)).status, "succeeded");
    const replay = await start("new-resolution", { resolution: "1080p" });
    assert.equal(replay.taskId, changed.taskId);
    const same = await start("same-resolution", { resolution: "1080p" });
    const receipt = await f.settle(same.taskId);
    assert.equal(receipt.status, "succeeded");
    assert.deepEqual(receipt.result?.plans, []);
    assert.deepEqual(f.submitted, ["target", "target"]);
    assert.equal(f.requests.at(-1)?.resolution, "1080p");
    assert.ok(Number(f.requests.at(-1)?.width) >= 1056);
});

test("H3 batch retains a tail consumer when the same run will generate its predecessor", t => {
    const f = skipFixture(t, []);
    const previous = { ...completedClip("previous"), tailFrameContinuation: true, inputOutdated: true };
    const next = completedClip("next");
    const independent = completedClip("independent");
    for (const clip of [next, independent]) f.stores.media.store(Buffer.from("fixture"), { storageKey: clip.resultStorageKey, mimeType: "video/mp4", category: "output", name: "selected.mp4" });
    const input = { projectId: "p", nodeId: "n", segmentIds: ["next", "independent", "previous"], skipCompleted: true, requireMatchingOutput: true };
    const snapshot = { project: { ...f.db.getCanvasProject("p")!, nodes: [
        { id: "n", type: "minimax-h3", metadata: { segments: [previous, next, independent] } },
    ] }, defaults: {} };
    const clips = new H3ClipInputs(f.stores, snapshot);
    const fingerprint = (segmentId: string, segmentIndex: number) => clips.cacheState(input, { nodeId: "n", segmentId, segmentIndex }, {}, new Map()).fingerprint;
    Object.assign(next, { cacheFingerprint: fingerprint("next", 1) });
    Object.assign(independent, { cacheFingerprint: fingerprint("independent", 2) });
    const planner = new H3RunPlanner(f.stores, snapshot);
    assert.deepEqual(planner.plansFor(input).map(plan => plan.segmentId), ["previous", "next"]);
    assert.deepEqual(planner.plansFor({ ...input, segmentIds: ["next", "independent"] }), []);
});

test("H3 batch occupancy guard uses the selected Clip instead of the first pending Clip", async t => {
    const f = skipFixture(t, [pendingClip("active-a"), pendingClip("free"), pendingClip("active-b")]);
    for (const segmentId of ["active-a", "active-b"]) {
        const task = f.stores.tasks.create(`task-${segmentId}`, "canvas-h3-run", { projectId: "p", nodeId: "n", segmentId }, {});
        f.stores.tasks.update(task.id, { status: "running", result: { plans: [{ nodeId: "n", segmentId }] } });
    }
    const submit = await postH3Batch(t, f);
    const free = await submit("free");
    assert.equal(free.status, 201, JSON.stringify(free.body));
    assert.equal(free.body.tasks[0].plans, 1);
    assert.equal((await f.settle(free.body.tasks[0].taskId)).status, "succeeded");
    assert.deepEqual(f.submitted, ["free"]);
    const occupied = await submit("active-b");
    assert.equal(occupied.status, 400);
    assert.equal(occupied.body.failures[0].code, "H3_CLIP_OCCUPIED");
    assert.match(occupied.body.failures[0].error, /task-active-b/);
    assert.deepEqual(f.submitted, ["free"]);
});

test("H3 batch rejects cross-node ambiguity and removed targets before dispatch", async t => {
    const f = skipFixture(t, [pendingClip("reused"), pendingClip("still-present")]);
    const project = f.stores.projects.get("p")!;
    f.stores.projects.applyOperations("p", Number(project.revision || 0), [{
        type: "add_node", id: "n2", nodeType: "minimax-h3:video", title: "other", position: { x: 300, y: 0 }, width: 300, height: 200,
        metadata: { segments: [pendingClip("reused"), pendingClip("other")] },
    }]);
    const other = (f.stores.projects.get("p")!.nodes as Array<{ id: string; metadata: { segments: Array<{ id: string }> } }>).find(node => node.id === "n2");
    assert.deepEqual(other?.metadata.segments.map(clip => clip.id), ["reused", "other"]);
    const submit = await postH3Batch(t, f);
    const selected = { nodeId: "n", segmentId: "reused" };
    const ambiguous = await submit([selected, { nodeId: "n2", segmentId: "other" }]);
    assert.equal(ambiguous.status, 400, JSON.stringify(ambiguous.body));
    assert.match(ambiguous.body.failures[0].error, /分别提交/);
    const missing = await submit([selected, { nodeId: "n", segmentId: "removed" }]);
    assert.equal(missing.status, 400, JSON.stringify(missing.body));
    assert.match(missing.body.failures[0].error, /不再存在/);
    assert.deepEqual(f.submitted, []);
    assert.equal(f.stores.tasks.list().length, 0);
});

test("skipCompleted 全完成：成功空跑，任务 succeeded 且不生成任何 Clip", async (t) => {
    const f = skipFixture(t, [completedClip("s1"), completedClip("s2")]);
    const task = f.runner.start({ projectId: "p", nodeId: "n", runFromCurrent: true, skipCompleted: true } as any, "parent-all-done");
    const finished = await f.settle(task.id);
    assert.equal(finished.status, "succeeded");
    assert.equal((finished.result as any)?.phase, "complete");
    assert.deepEqual(f.submitted, []);
    assert.ok(f.stores.tasks.events(task.id).some((event) => event.type === "h3_completed"));
    assert.ok(f.events.since().some((event) => event.entityId === task.id && event.type === "task.completed"));
    assert.equal(String(f.nodeMeta().status), "success");
    assert.equal(String(f.segment("s1").result), "/media/s1.mp4");
    assert.equal(String(f.segment("s2").result), "/media/s2.mp4");
});

test("skipCompleted：只有 resultStorageKey 的迁移后成片也算已完成，不再重复生成", async (t) => {
    const f = skipFixture(t, [keyOnlyClip("s1")]);
    const task = f.runner.start({ projectId: "p", nodeId: "n", runFromCurrent: true, skipCompleted: true } as any, "parent-key-only");
    const finished = await f.settle(task.id);
    assert.equal(finished.status, "succeeded");
    assert.deepEqual(f.submitted, [], "已有归档成片的段不能再提交一次");
});

test("skipCompleted 部分完成：只生成未完成段，已完成段保持原样", async (t) => {
    const f = skipFixture(t, [completedClip("s1"), pendingClip("s2")]);
    const task = f.runner.start({ projectId: "p", nodeId: "n", runFromCurrent: true, skipCompleted: true } as any, "parent-partial");
    const finished = await f.settle(task.id);
    assert.equal(finished.status, "succeeded");
    assert.deepEqual(f.submitted, ["s2"]);
    assert.equal(String(f.segment("s1").result), "/media/s1.mp4");
    assert.match(String(f.segment("s2").result), /^\/media\/h3-/);
    assert.notEqual(String(f.segment("s2").result), String(f.segment("s1").result));
});

test("skipCompleted 不跳过「需重新生成」的过期段：有结果但输入改过必须真重拍", async (t) => {
    // 制作台卡片按 inputOutdated 显示「需重新生成」；批量生成若把它当已完成跳过，
    // 用户会收到「都已有最新成片」而实际拍的是旧参数。
    const f = skipFixture(t, [{ ...completedClip("s1"), inputOutdated: true }, completedClip("s2")]);
    const task = f.runner.start({ projectId: "p", nodeId: "n", runFromCurrent: true, skipCompleted: true } as any, "parent-outdated");
    const finished = await f.settle(task.id);
    assert.equal(finished.status, "succeeded");
    assert.deepEqual(f.submitted, ["s1"], "只重拍过期段，新鲜成片仍跳过");
    assert.match(String(f.segment("s1").result), /^\/media\/h3-/);
    assert.equal(String(f.segment("s2").result), "/media/s2.mp4");
});

test("skipCompleted 全是过期段时不能收口成「全完成空跑」", async (t) => {
    const f = skipFixture(t, [{ ...keyOnlyClip("s1"), inputOutdated: true }]);
    const task = f.runner.start({ projectId: "p", nodeId: "n", runFromCurrent: true, skipCompleted: true } as any, "parent-outdated-only");
    const finished = await f.settle(task.id);
    assert.equal(finished.status, "succeeded");
    assert.equal((finished.result as any)?.phase, "complete");
    assert.deepEqual(f.submitted, ["s1"], "过期段必须进计划，而不是空跑");
});

test("没有符合条件的 Clip：错误 nodeId / 节点无 segments 仍抛原错误", (t) => {
    const f = skipFixture(t, [completedClip("s1")]);
    for (const nodeId of ["missing", "empty"]) {
        assert.throws(() => f.runner.start({ projectId: "p", nodeId, runFromCurrent: true, skipCompleted: true } as any, `parent-${nodeId}`), /没有符合条件的 H3 Clip/);
    }
    assert.deepEqual(f.submitted, []);
});

test("显式 segmentId 找不到：仍按原逻辑报错，不当成全完成空跑", (t) => {
    const f = skipFixture(t, [completedClip("s1")]);
    assert.throws(() => f.runner.start({ projectId: "p", nodeId: "n", segmentId: "nope", runFromCurrent: true, skipCompleted: true } as any, "parent-bad-segment"), /找不到所选 Clip/);
    assert.deepEqual(f.submitted, []);
});

test("blockedPlans 非空：即使目标全完成也不算成功空跑", (t) => {
    const f = skipFixture(t, [completedClip("s1")]);
    const input = { projectId: "p", nodeId: "n", runFromCurrent: true, skipCompleted: true } as any;
    assert.throws(() => new H3RunPlanner(f.stores).buildRunPlan(input, [{ nodeId: "n", segmentId: "s1", clipNumber: 1, reason: "参考素材不完整" }]), /没有可运行的 H3 Clip/);
});

test("skipCompleted：有结果、未标过期但输入指纹已变（手工改提示词漏标）仍进计划", async (t) => {
    // 第4集段1形态：已出片后手工保存了新提示词，编辑路径未落 inputOutdated=true。
    // 后端只看标志位会把它判已完成跳过；权威指纹现算与归档不一致时必须视为已过期进计划。
    const f = skipFixture(t, [{ ...completedClip("s1"), cacheFingerprint: "stale-fingerprint" }, completedClip("s2")]);
    const task = f.runner.start({ projectId: "p", nodeId: "n", runFromCurrent: true, skipCompleted: true } as any, "parent-fingerprint-changed");
    const finished = await f.settle(task.id);
    assert.equal(finished.status, "succeeded");
    assert.deepEqual(f.submitted, ["s1"], "指纹已变的段必须进计划，新鲜成片仍跳过");
});

// ---- 僵尸父任务看门狗回归：running 冻住、子任务未提交、无任何日志收口 ----

function staleParentFixture(t: TestContext, updatedAt: string) {
    const f = skipFixture(t, [pendingClip("s1")]);
    const parent = f.stores.tasks.create("parent-zombie", "canvas-h3-run", { projectId: "p", nodeId: "n", runPlan: { version: 1, project: { nodes: [], referenceCatalog: [] }, defaults: {}, plans: [{ nodeId: "n", segmentId: "s1", segmentIndex: 0 }] } } as any, {});
    f.stores.tasks.update(parent.id, { status: "running", result: { plans: [{ nodeId: "n", segmentId: "s1", segmentIndex: 0 }] } });
    // 画布段绑到该父任务（field-match 口径：status=loading、parentTaskId=父任务），
    // 与现场 b70a... 的投影一致；node 顶层 runtimeTaskId 同样指向父任务。
    // skipFixture 已建项目 p，这里直接以 ops 增量改投影，不重建整图。
    const project = f.db.getCanvasProject("p")!;
    f.stores.projects.applyOperations("p", Number(project.revision || 0), [
        { type: "update_node", id: "n", metadata: { runtimeTaskId: parent.id, status: "loading", runProgress: 0 } },
        { type: "update_h3_segment", nodeId: "n", segmentId: "s1", patch: { status: "loading", parentTaskId: parent.id, runtimeTaskId: parent.id } },
    ], { runtimeWrite: true, source: { clientId: `task:${parent.id}`, kind: "task", label: "僵尸父任务 fixture" } });
    f.db.db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(updatedAt, parent.id);
    return { ...f, parentId: parent.id };
}

test("空 child 僵尸：父 running + 无子任务 + updated_at 超阈值 → 巡检收口 failed 且段 errorDetails 非空", async (t) => {
    // 固定过期时长（6 分钟 > 5 分钟看门狗阈值）：不用常量派生，
    // 这样把阈值临时放大到极大值时本用例必红（红绿验证有效）。
    const staleAt = new Date(Date.now() - 6 * 60_000).toISOString();
    const f = staleParentFixture(t, staleAt);
    const stop = f.runner.startOrphanSweep(5);
    t.after(() => stop());
    const deadline = Date.now() + 2_000;
    let task = f.db.getTask(f.parentId)!;
    while (task.status !== "failed" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        task = f.db.getTask(f.parentId)!;
    }
    assert.equal(task.status, "failed");
    assert.match(String(task.error || ""), /长时间无子任务派发/);
    const seg = f.segment("s1") as Record<string, unknown>;
    assert.equal(String(seg.status), "error");
    assert.ok(String(seg.errorDetails || "").length > 0, "画布段 errorDetails 必须非空");
    assert.equal(String(seg.parentTaskId || ""), "");
});

test("空 child 未超阈值：父 running + 无子任务 + updated_at 刚更新 → 不收口，保持 running", async (t) => {
    const f = staleParentFixture(t, new Date().toISOString());
    const stop = f.runner.startOrphanSweep(5);
    t.after(() => stop());
    // 等巡检至少跑一轮（30ms 量级），任务仍应保持 running、段仍 loading。
    await new Promise((resolve) => setTimeout(resolve, 80));
    const task = f.db.getTask(f.parentId)!;
    assert.equal(task.status, "running");
    assert.equal(String(f.segment("s1").status), "loading");
});

test("无进展阈值一致性：Backend 兜底由引擎 effective 推导，不再是独立 10 分钟", () => {
    // 引擎默认 30 分钟（comfyui2api DEFAULT_PROGRESS_STALL_MS），Backend 兜底 = effective + 宽限。
    assert.equal(ENGINE_DEFAULT_PROGRESS_STALL_MS, 30 * 60_000, "与引擎 DEFAULT_PROGRESS_STALL_MS 同步（引擎改默认时两边一起改）");
    assert.equal(H3_CHILD_NO_PROGRESS_STALE_MS, 31 * 60_000, "兜底 = 30 分钟 + 1 分钟宽限，不许再写独立 10 分钟先判死");
    assert.equal(h3ChildNoProgressFallbackMs(ENGINE_DEFAULT_PROGRESS_STALL_MS), ENGINE_DEFAULT_PROGRESS_STALL_MS + H3_CHILD_NO_PROGRESS_GRACE_MS);
    assert.equal(h3ChildNoProgressFallbackMs(45 * 60_000), 46 * 60_000, "引擎调到 45 分钟时兜底随之变为 46 分钟");
    // 解析口径与引擎 resolveProgressStallMs 一致：未传/空恢复默认，0 关闭，钳制 1min–4h。
    assert.equal(resolveEngineStallMs(undefined), ENGINE_DEFAULT_PROGRESS_STALL_MS);
    assert.equal(resolveEngineStallMs(""), ENGINE_DEFAULT_PROGRESS_STALL_MS, "空串 = 恢复默认，不能静默关闭");
    assert.equal(resolveEngineStallMs(0), 0, "0 = 引擎关闭");
    assert.equal(resolveEngineStallMs(1), 60_000, "低于下限收敛到 1 分钟");
    assert.equal(resolveEngineStallMs(24 * 60 * 60_000), 4 * 60 * 60_000, "高于上限收敛到 4 小时");
    // 判定口径：引擎默认下 20 分钟无进展不判死（旧 10 分钟口径会误杀），超过 31 分钟兜底才判。
    const now = 100 * 60_000;
    assert.equal(isH3ChildNoProgressFallbackExceeded(now, now - 20 * 60_000, now - 20 * 60_000, ENGINE_DEFAULT_PROGRESS_STALL_MS), false, "20 分钟无进展：引擎还没判，Backend 不许先判死");
    assert.equal(isH3ChildNoProgressFallbackExceeded(now, now - 32 * 60_000, now - 5 * 60_000, ENGINE_DEFAULT_PROGRESS_STALL_MS), true, "超过 effective+宽限仍无终态 → 兜底收敛");
    assert.equal(isH3ChildNoProgressFallbackExceeded(now, now - 46 * 60_000, now - 46 * 60_000, 45 * 60_000), false, "引擎 45 分钟时 46 分钟整（含等号）不判，须严格超过");
    assert.equal(isH3ChildNoProgressFallbackExceeded(now, now - 47 * 60_000, now - 47 * 60_000, 45 * 60_000), true);
});

test("引擎关闭（stallTimeoutMs=0）时 Backend 不据无进展判死：纯判定 + 等待循环集成", async (t) => {
    assert.equal(h3ChildNoProgressFallbackMs(0), 0);
    assert.equal(isH3ChildNoProgressFallbackExceeded(Date.now(), 0, 0, 0), false, "effective=0 → 永不据无进展判死");
    // 集成：子任务 params 带 stallTimeoutMs=0 且 updated_at 钉死在很久以前，
    // 正常推进到 succeeded 应成功（旧 10 分钟口径会在首轮就误判失败）。
    const f = skipFixture(t, [pendingClip("s1")]);
    const dispatcher = {
        start(request: any, bind?: (task: any) => void) {
            const id = String(request?.clientTaskId || "video-stalloff-1");
            const child = f.stores.tasks.create(id, "canvas-video", { model: request?.model }, { ...(request?.params || {}), stallTimeoutMs: 0 });
            bind?.(child);
            f.stores.tasks.update(id, { status: "running", progress: 0 });
            f.db.db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?")
                .run(new Date(Date.now() - 60 * 60_000).toISOString(), id);
            setTimeout(() => {
                const cur = f.stores.tasks.get(id);
                if (cur && ["queued", "running"].includes(cur.status)) {
                    f.stores.media.store(Buffer.from("fake-video-off"), { name: `${id}.mp4`, storageKey: id, mimeType: "video/mp4", category: "output" });
                    f.stores.tasks.update(id, { status: "succeeded", progress: 1, result: { media: [{ url: `/media/${id}`, storageKey: id, mimeType: "video/mp4" }] } });
                }
            }, 120);
            return { taskId: id };
        },
        generationSettings() { return {}; },
        resume() {},
        cancel() {},
    };
    const runner2 = new CanvasH3Runner(f.stores, f.events, dispatcher as never);
    const task = runner2.start({ projectId: "p", nodeId: "n", runFromCurrent: true } as any, "parent-stall-off");
    const finished = await f.settle(task.id);
    assert.equal(finished.status, "succeeded", "引擎关闭时 Backend 仅等子任务终态，不得先判无进展死");
    assert.equal(String(f.segment("s1").status), "success");
});

test("兜底收敛仍生效：引擎已判停滞（子任务 failed）时父任务经既有路径收口，不重提", async (t) => {
    // 引擎权威判定后子任务进入终态 failed，waitForTerminal 直接返回该子任务，
    // 父任务按既有失败路径收口——与「Backend 先判死」无关，属正常透传引擎结论。
    const submitted: string[] = [];
    const f = skipFixture(t, [pendingClip("s1")]);
    const dispatcher = {
        start(request: any, bind?: (task: any) => void) {
            const id = String(request?.clientTaskId || `video-engine-stalled-1`);
            submitted.push(id);
            const child = f.stores.tasks.create(id, "canvas-video", { model: request?.model }, request?.params || {});
            bind?.(child);
            f.stores.tasks.update(id, { status: "running", progress: 0.3 });
            setTimeout(() => {
                const cur = f.stores.tasks.get(id);
                if (cur && ["queued", "running"].includes(cur.status)) {
                    f.stores.tasks.addEvent(id, "watchdog_stalled", { progress: 0.3, stagnantForMs: 30 * 60_000, queueState: "running" });
                    f.stores.tasks.update(id, { status: "failed", error: "ComfyUI 任务无进展超时：1800 秒没有任何进度/预览/节点事件" });
                }
            }, 80);
            return { taskId: id };
        },
        generationSettings() { return {}; },
        resume() {},
        cancel() {},
    };
    const runner2 = new CanvasH3Runner(f.stores, f.events, dispatcher as never);
    const task = runner2.start({ projectId: "p", nodeId: "n", runFromCurrent: true } as any, "parent-engine-stalled");
    const finished = await f.settle(task.id);
    assert.equal(finished.status, "failed", "引擎判停滞的子任务终态应透传为父失败");
    assert.equal(submitted.length, 1, "引擎终态透传后不得重复提交");
    assert.ok(String(f.segment("s1").errorDetails || "").length > 0);
});

test("孤儿情形仍收敛：子任务行不存在时 waitForTerminal 立即抛错收口", async (t) => {
    const f = skipFixture(t, [pendingClip("s1")]);
    const dispatcher = {
        start(request: any, bind?: (task: any) => void) {
            const id = String(request?.clientTaskId || "video-orphan-1");
            const child = f.stores.tasks.create(id, "canvas-video", { model: request?.model }, request?.params || {});
            bind?.(child);
            setTimeout(() => { try { f.db.db.prepare("DELETE FROM tasks WHERE id = ?").run(id); } catch { /* 已删 */ } }, 60);
            return { taskId: id };
        },
        generationSettings() { return {}; },
        resume() {},
        cancel() {},
    };
    const runner2 = new CanvasH3Runner(f.stores, f.events, dispatcher as never);
    const task = runner2.start({ projectId: "p", nodeId: "n", runFromCurrent: true } as any, "parent-orphan-child");
    const finished = await f.settle(task.id);
    assert.equal(finished.status, "failed", "子任务行消失属孤儿，Backend 兜底收敛，不必等任何阈值");
    assert.match(String(finished.error || ""), /子任务不存在|不存在/);
    assert.ok(String(f.segment("s1").errorDetails || "").length > 0);
});

test("waitForTerminal 子任务无进展超时：抛错后父任务 failed 收口，不重复提交", async (t) => {
    const submitted: string[] = [];
    const f = skipFixture(t, [pendingClip("s1")]);
    // 子任务在排队且永不终态、progress/updated_at 永不变化：模拟 dispatcher 提交前卡住。
    const dispatcher = {
        start(request: any, bind?: (task: any) => void) {
            const id = String(request?.clientTaskId || `video-stuck-${submitted.length + 1}`);
            submitted.push(id);
            const child = f.stores.tasks.create(id, "canvas-video", { model: request?.model }, request?.params || {});
            bind?.(child);
            f.stores.tasks.update(id, { status: "running", progress: 0 });
            // updated_at 钉死在 32 分钟前（> 引擎默认 30 分钟 + 1 分钟宽限的兜底）且不再变化：
            // waitForTerminal 的基线取首轮读到的值，此后每轮都读到同一 progress/updated_at，
            // 超过兜底后抛错。固定时长而非常量派生，保证阈值放宽时本用例必红；
            // 32 分钟 < 旧口径之外的任何「Backend 先判死」窗口，证明兜底确实随引擎 effective 走。
            f.db.db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?")
                .run(new Date(Date.now() - 32 * 60_000).toISOString(), id);
            return { taskId: id };
        },
        generationSettings() { return {}; },
        resume() {},
        cancel() {},
    };
    const runner2 = new CanvasH3Runner(f.stores, f.events, dispatcher as never);
    const task = runner2.start({ projectId: "p", nodeId: "n", runFromCurrent: true } as any, "parent-stuck-child");
    const finished = await f.settle(task.id);
    assert.equal(finished.status, "failed");
    assert.match(String(finished.error || ""), /长时间无进展且引擎侧已超过无进展阈值/);
    assert.match(String(finished.error || ""), /不重复提交生成/);
    assert.equal(submitted.length, 1, "看门狗触发后不得重复提交第二次生成");
    assert.ok(String(f.segment("s1").errorDetails || "").length > 0);
});

test("frozen preview and start use a private draft; seed normalization never edits the caller or live Clip", async t => {
    const f = skipFixture(t, [{ id: "a", mode: "t2v", prompt: "Live prompt" }]);
    const draft = f.stores.projects.get("p")!;
    const segment = (draft.nodes as Array<{ metadata: { segments: Record<string, unknown>[] } }>)[0].metadata.segments[0];
    Object.assign(segment, { prompt: "Frozen prompt", noiseSeedMode: "fixed", seed: 23 });
    const before = structuredClone(draft);
    const defaults = { selectedVideoModel: "fixture::frozen", selectedVideoModelEnabled: true };
    const input = { projectId: "p", nodeId: "n", segmentId: "a" };
    const preview = f.runner.previewFrozen(input, draft, defaults);
    assert.equal(preview.ready, true);
    assert.equal(preview.clips[0].effectiveRuntime.selectedVideoModel, "fixture::frozen");
    assert.notEqual(preview.planHash, f.runner.preview(input).planHash);
    assert.throws(() => f.runner.startFrozen({ ...input, expectedPlanHash: "stale" }, "reject", draft, defaults), /已变化/);
    assert.equal(f.stores.tasks.list().length, 0);
    const task = f.runner.startFrozen({ ...input, expectedPlanHash: preview.planHash }, "frozen", draft, defaults);
    const finished = await f.settle(task.id);
    assert.equal(finished.status, "succeeded", finished.error || "no video returned");
    assert.deepEqual(draft, before);
    const frozen = (finished.input.runPlan as { project: { nodes: typeof before.nodes } }).project;
    const saved = (frozen.nodes as Array<{ metadata: { segments: Record<string, unknown>[] } }>)[0].metadata.segments[0];
    assert.equal(saved.prompt, "Frozen prompt");
    assert.equal(saved.noiseSeed, 23);
    assert.equal(f.segment("a").prompt, "Live prompt");
    assert.notEqual(f.segment("a").noiseSeed, 23);
    assert.deepEqual(f.submitted, ["a"]);
});

test("frozen selection dispatches only selected Clips with distinct input hashes, while ordinary generation still uses live input", async t => {
    const f = skipFixture(t, ["a", "b", "c"].map(id => ({ id, mode: "t2v", prompt: "Live " + id })));
    const service = new CanvasGenerationService({} as never, f.stores, f.events, undefined, undefined, f.runner);
    const defaults = { selectedVideoModel: "fixture::saved", selectedVideoModelEnabled: true };
    f.stores.settings.set("plugin:minimax-h3:defaults:v1", defaults);
    const draft = f.stores.projects.get("p")!;
    const clips = (draft.nodes as Array<{ metadata: { segments: Record<string, unknown>[] } }>)[0].metadata.segments;
    clips[0].prompt = "Saved a";
    const frozen = await service.start({
        mode: "video", operation: "h3-run", projectId: "p", nodeId: "n", segmentIds: ["a", "c"], forceRegenerate: true,
    }, { productionManaged: true, executionProject: draft, executionDefaults: defaults });
    const finished = await f.settle(frozen.taskId);
    assert.equal(finished.status, "succeeded", finished.error);
    assert.deepEqual(f.submitted, ["a", "c"]);
    const children = f.stores.tasks.list({ kind: "canvas-video" });
    assert.equal(children.length, 2);
    for (const id of ["a", "c"]) {
        const task = children.find(child => (child.params.canvasBinding as { segmentId: string }).segmentId === id)!;
        assert.equal(task.input.prompt, id === "a" ? "Saved a" : "Live c");
        assert.equal(task.params.canvasInputHash, inputHash(effectiveTargetInput(draft, "n", id, defaults)));
        assert.equal(f.segment(id).inputOutdated, id === "a");
        assert.equal(f.segment(id).resultStorageKey, id === "a" ? undefined : task.id);
    }
    const live = await service.start({ mode: "video", operation: "h3-run", projectId: "p", nodeId: "n", segmentId: "a",
        params: { canvasFrozenInput: true, canvasInputDefaults: { selectedVideoModel: "fixture::ignored" } } });
    assert.equal((await f.settle(live.taskId)).status, "succeeded");
    const child = f.stores.tasks.list({ kind: "canvas-video" }).find(task => task.params.parentTaskId === live.taskId)!;
    assert.equal(child.input.prompt, "Live a");
    assert.equal(child.input.model, "fixture::saved");
    assert.deepEqual(f.submitted, ["a", "c", "a"]);
});

test("automatic fanout compares the current prompt, compiled picture and effective size; missing proof cannot skip", async t => {
    const { reusableScheduledVideos } = await import("../drama/pipeline/video-reuse.js");
    const ref = (key: string) => ({ id: "r", assetId: "a", role: "scene", mediaType: "image", label: "place", enabled: true, storageKey: key });
    const f = skipFixture(t, [
        { ...pendingClip("a"), prompt: "A street <Picture 1>", taskMode: "ref2va", referenceBindings: [ref("image:first")],
          productionClipProjection: { targetId: "A" } },
        { ...pendingClip("b"), productionClipProjection: { targetId: "B" } },
    ]);
    const source = { fps_num: 24, fps_den: 1, shots: [
        { id: "SA", duration_frames: 120 }, { id: "SB", duration_frames: 192 },
    ], segments: [{ id: "A", shot_ids: ["SA"] }, { id: "B", shot_ids: ["SB"] }] };
    f.db.db.prepare("INSERT INTO canvas_productions(project_id, revision, draft_json, updated_at) VALUES(?,1,?,?)")
        .run("p", JSON.stringify({ director: { source } }), new Date().toISOString());
    f.stores.media.store(Buffer.from("one"), { storageKey: "image:first", mimeType: "image/png", category: "input", name: "a.png" });
    const params = { resolution: "720p" };
    const service = new CanvasGenerationService({} as never, f.stores, f.events, undefined, undefined, f.runner);
    const original = await service.start({ mode: "video", operation: "h3-run", projectId: "p", nodeId: "n",
        segmentIds: ["a","b"], skipCompleted: true, params, idempotencyKey: "seed-two" });
    const done = await f.settle(original.taskId);
    assert.equal(done.status, "succeeded", done.error || "");
    const candidates = ["a","b"].map(id => ({ nodeId: "n", clipId: id, targetId: id.toUpperCase() }));
    const matches = (overrides = params) => [...reusableScheduledVideos(f.stores, "p", candidates, overrides)];
    assert.deepEqual(matches(), ["A", "B"]);
    assert.deepEqual(matches({ resolution: "1080p" }), []);
    f.stores.media.store(Buffer.from("changed-same-key"), { storageKey: "image:first", mimeType: "image/png", category: "input", name: "a.png" });
    assert.deepEqual(matches(), ["B"], "the scheduler uses the same archive identity as manual reuse");
    f.stores.media.store(Buffer.from("one"), { storageKey: "image:first", mimeType: "image/png", category: "input", name: "a.png" });
    assert.deepEqual(matches(), ["A", "B"], "restoring the actual original content reuses the original take");
    const patch = (id: string, fields: Record<string, unknown>) => f.stores.projects.applyOperations("p", undefined, [
        { type: "update_h3_segment", nodeId: "n", segmentId: id, patch: fields },
    ], { runtimeWrite: true });
    patch("a", { referenceBindings: [ref("image:changed")] });
    assert.deepEqual(matches(), ["B"]);
    patch("a", { referenceBindings: [ref("image:first")], prompt: "New street <Picture 1>" });
    assert.deepEqual(matches(), ["B"]);
    patch("b", { inputOutdated: true });
    assert.deepEqual(matches(), []);
    patch("b", { inputOutdated: false });
    assert.deepEqual(matches(), ["B"]);
    f.db.db.prepare("DELETE FROM media_files WHERE storage_key=?").run(String(f.segment("b").resultStorageKey));
    assert.deepEqual(matches(), []);
    patch("b", { inputOutdated: false, cacheFingerprint: "" });
    assert.deepEqual(matches(), []);
    assert.deepEqual(f.submitted, ["a","b"], "read-only comparison must not submit jobs");
});

test("scheduler checks the selected take's exact engine receipt and reads a shared workflow just once", async t => {
    const { verifyScheduledVideoReuse } = await import("../drama/pipeline/workflow-reuse.js");
    const { CanvasEngineClient, EngineRequestError } = await import("./engine-client.js");
    const model = "engine-local::film", baseUrl = "http://127.0.0.1:9", one = "v1:" + "a".repeat(64), two = "v1:" + "b".repeat(64);
    const f = skipFixture(t, ["a", "b"].map(id => ({ ...pendingClip(id), selectedVideoModel: model,
        productionClipProjection: { targetId: id.toUpperCase() } })));
    f.stores.settings.set("ai.config", { videoModel: model, channels: [{ id: "engine-local", kind: "api", apiFormat: "openai", baseUrl, models: [{ name: "film" }] }] });
    const source = { fps_num: 24, fps_den: 1, shots: [{ id: "sa", duration_frames: 120 }, { id: "sb", duration_frames: 120 }],
        segments: [{ id: "A", shot_ids: ["sa"] }, { id: "B", shot_ids: ["sb"] }] };
    f.db.db.prepare("INSERT INTO canvas_productions(project_id, revision, draft_json, updated_at) VALUES(?,1,?,?)")
        .run("p", JSON.stringify({ director: { source } }), new Date().toISOString());
    const request = { mode: "video" as const, operation: "h3-run" as const, projectId: "p", nodeId: "n", segmentIds: ["a", "b"], params: { resolution: "720p" } };
    const service = new CanvasGenerationService({} as never, f.stores, f.events, undefined, undefined, f.runner);
    const original = await service.start(request);
    const done = await f.settle(original.taskId);
    assert.equal(done.status, "succeeded", done.error || "");
    const children = f.stores.tasks.list({ kind: "canvas-video" });
    assert.equal(children.length, 2);
    const a = children.find(c => (c.params.canvasBinding as Record<string, unknown>).segmentId === "a")!;
    const b = children.find(c => c.id !== a.id)!;
    let current: string | undefined, unavailable = false, calls = 0, conflict = "", conflictTaskRef = false;
    t.mock.method(CanvasEngineClient.prototype, "modelInfo", async (name, plan) => {
        assert.equal(name, "film"); assert.deepEqual(plan, { referenceCount: 0 }); calls++;
        if (conflict) throw new EngineRequestError("conflict", 409, undefined, undefined, conflictTaskRef, conflict);
        if (unavailable) throw new Error("offline");
        return { id: name, workflowRevision: current };
    });
    const candidates = ["a","b"].map(id => ({ nodeId: "n", targetId: id.toUpperCase(), clipId: id }));
    const check = async () => {
        const before = calls;
        const result = await verifyScheduledVideoReuse(f.stores, "p", candidates, request.params);
        assert.equal(calls, before + 1);
        return result;
    };
    let d = await check();
    assert.deepEqual([...d.legacy], ["A","B"]); assert.deepEqual([...d.reusable], []);
    conflict = "workflow_revision_unavailable";
    d = await check(); assert.deepEqual([...d.held], ["A","B"]);
    f.stores.tasks.addEvent(a.id, "engine_submitted", { engineTaskId: "engine-" + a.id, baseUrl, model });
    d = await check(); assert.deepEqual([...d.legacy], ["A"]); assert.deepEqual([...d.held], ["B"]);
    assert.deepEqual([...d.verifiedReceipts!.keys()], ["A"]);
    const exactDynamic = d.verifiedReceipts!.get("A")!;
    assert.equal(exactDynamic.taskId, a.id); assert.equal(exactDynamic.version,"dynamic"); assert.equal(exactDynamic.stillSelected(),true);
    assert.equal(d.rerunPins.size, 0);
    conflictTaskRef = true;
    d = await check(); assert.deepEqual([...d.held], ["A","B"]);
    conflictTaskRef = false;
    // A request can carry a frozen revision even when an incomplete acceptance
    // event omitted that field; the original requirement still wins.
    f.stores.tasks.addEvent(a.id, "engine_video_request", { workflowRevision: one });
    d = await check(); assert.deepEqual([...d.held], ["A","B"]);
    conflict = "other_conflict";
    d = await check(); assert.deepEqual([...d.held], ["A","B"]);
    conflict = "";
    current = one;
    d = await check(); assert.deepEqual([...d.held], ["A","B"]); assert.equal(d.rerunPins.size, 0);
    const prove = (id: string, revision: string) => f.stores.tasks.addEvent(id, "engine_submitted", { engineTaskId: "engine-" + id, baseUrl, model, workflowRevision: revision });
    prove(a.id, one); prove(b.id, one);
    conflict = "workflow_revision_unavailable";
    d = await check(); assert.deepEqual([...d.held], ["A","B"]);
    conflict = "";
    d = await check(); assert.deepEqual([...d.reusable], ["A","B"]); assert.equal(d.held.size, 0);
    assert.deepEqual([...d.verifiedReceipts!.keys()], ["A","B"]);
    assert.equal(d.verifiedReceipts!.get("A")!.version,"fixed");
    assert.equal(exactDynamic.stillSelected(),false, "the accepted receipt changed since the earlier proof");
    current = two;
    d = await check(); assert.deepEqual([...d.reusable], []); assert.deepEqual(d.rerunPins.get("A"), { a: { model, baseUrl, engineModel: "film", revision: two } });
    assert.equal(d.verifiedReceipts!.size,0,"changed work cannot be settled by old footage");
    f.stores.tasks.addEvent(b.id, "engine_submitted", { engineTaskId: "x", baseUrl: baseUrl + "/another", model, workflowRevision: two });
    d = await check(); assert.deepEqual([...d.held], ["B"]); assert.equal(d.rerunPins.has("B"), false);
    current = undefined;
    d = await check(); assert.deepEqual([...d.held], ["A","B"]); assert.equal(d.legacy.size, 0);
    unavailable = true;
    d = await check(); assert.deepEqual([...d.held], ["A","B"]); assert.equal(d.rerunPins.size, 0);
    assert.deepEqual(f.submitted, ["a", "b"]);
});

test("an engine alias cannot reuse a historical take from a different mapped workflow", async t => {
    const { verifyScheduledVideoReuse } = await import("../drama/pipeline/workflow-reuse.js");
    const { CanvasEngineClient } = await import("./engine-client.js");
    const model = "engine-local::alias", baseUrl = "http://127.0.0.1:9", rev = "v1:" + "a".repeat(64);
    const f = skipFixture(t, [{ ...pendingClip("a"), selectedVideoModel: model,
        productionClipProjection: { targetId: "A" } }]);
    const configure = (engineModel: string) => f.stores.settings.set("ai.config", { videoModel: model, channels: [{
        id: "engine-local", kind: "api", baseUrl, models: [{ name: "alias", engineModel }]
    }] });
    configure("old-workflow");
    f.db.db.prepare("INSERT INTO canvas_productions(project_id, revision, draft_json, updated_at) VALUES(?,1,?,?)").run("p",
        JSON.stringify({ director: { source: { fps_num: 24, fps_den: 1, shots: [{ id: "sa", duration_frames: 120 }],
            segments: [{ id: "A", shot_ids: ["sa"] }] } } }), new Date().toISOString());
    const input = { projectId: "p", nodeId: "n", segmentId: "a" };
    const task = f.runner.start(input, "alias-first");
    assert.equal((await f.settle(task.id)).status, "succeeded");
    const [child] = f.stores.tasks.list({ kind: "canvas-video" });
    const acceptance = { engineTaskId: "job", requestId: "request", baseUrl, channelId: "engine-local", model, workflowRevision: rev };
    f.stores.tasks.addEvent(child.id, "engine_video_request", { requestId: "request", baseUrl, channelId: "engine-local", canvasModel: model, model: "old-workflow", workflowRevision: rev });
    f.stores.tasks.addEvent(child.id, "engine_submitted", acceptance);
    let currentRevision = rev;
    t.mock.method(CanvasEngineClient.prototype, "modelInfo", async (name: string) => ({ id: name, workflowRevision: currentRevision }));
    const verify = () => verifyScheduledVideoReuse(f.stores, "p", [{ targetId: "A", nodeId: "n", clipId: "a" }], {});
    const original = await verify();
    assert.deepEqual([...original.reusable], ["A"]);
    configure("new-workflow");
    const remapped = await verify();
    assert.equal(remapped.verifiedReceipts?.size, 0);
    assert.deepEqual([...remapped.held], ["A"], "same revision does not prove a different mapped workflow");
    assert.equal(remapped.rerunPins.size, 0);
    configure("old-workflow");
    f.stores.tasks.addEvent(child.id, "engine_submitted", { ...acceptance, engineModel: "new-workflow" });
    assert.deepEqual([...(await verify()).held], ["A"], "contradictory model evidence stays held");
    f.stores.tasks.addEvent(child.id, "engine_submitted", { ...acceptance, expectedWorkflowRevision: "v1:" + "f".repeat(64) });
    assert.deepEqual([...(await verify()).held], ["A"], "contradictory revision evidence stays held");
    f.stores.tasks.addEvent(child.id, "engine_submitted", { ...acceptance, requestId: "other-request" });
    assert.deepEqual([...(await verify()).held], ["A"], "another request cannot establish the original mapping");
    f.stores.tasks.addEvent(child.id, "engine_submitted", acceptance);
    currentRevision = "v1:" + "b".repeat(64);
    const changed = await verify();
    assert.deepEqual(changed.rerunPins.get("A"), { a: { model, baseUrl, engineModel: "old-workflow", revision: currentRevision } });
});
test("revision change never partially pins a latent group or reuses an unverifiable tail consumer", async () => {
    const { propagateWorkflowChanges } = await import("../drama/pipeline/workflow-reuse.js");
    const pin = { model: "film", baseUrl: "http://127.0.0.1:9", revision: "v1:"+"a".repeat(64) };
    const clip = (id: string, latentToNext=false, requiresPrevious=false) => ({id, clipId: "c"+id, archived: true, latentToNext, requiresPrevious});
    const clips = [clip("a",true),clip("b"),clip("c",false,true),clip("d",false,true),clip("unrelated")];
    const testChanges = (ids: string[]) => {
        const changed = new Set(["b"]), held = new Set<string>(), out = new Map();
        propagateWorkflowChanges(clips, changed, held, new Map(ids.map(id => [id,pin])), out);
        return {changed:[...changed].sort(), held:[...held], out};
    };
    let r = testChanges(["a","b","c"]);
    assert.deepEqual(r.changed, ["a","b","c","d"]);
    assert.deepEqual(r.held, ["d"]); assert.deepEqual(r.out.get("a"), {ca:pin, cb:pin});
    assert.deepEqual(r.out.get("b"), {cb:pin}); assert.deepEqual(r.out.get("c"), {cc:pin});
    assert.equal(r.out.has("d"), false);
    r = testChanges(["b"]); assert.deepEqual(r.held, ["a","b","c","d"]); assert.equal(r.out.size, 0);
});

test("workflow reuse follows formal cross-node continuation independent of canvas order", async () => {
    const { propagateWorkflowGraph } = await import("../drama/pipeline/workflow-reuse.js");
    const pin = { model: "film", baseUrl: "http://127.0.0.1:9", revision: "v1:" + "a".repeat(64) };
    const clip = (id: string, previousTargetId = "", latentToNext = false) => ({
        id, clipId: "clip-" + id, previousTargetId, requiresPrevious: Boolean(previousTargetId), archived: true, latentToNext,
    });
    const nodes = [[clip("c", "b")], [clip("b", "a", true), clip("d")], [clip("a")], [clip("hard-cut")]];
    for (const order of [nodes, [...nodes].reverse()]) {
        const changed = new Set(["a"]), held = new Set<string>(), rerun = new Map();
        propagateWorkflowGraph(order, changed, held, new Map(["a", "b", "c", "d"].map(id => [id, pin])), rerun);
        assert.deepEqual([...changed].sort(), ["a", "b", "c", "d"]);
        assert.deepEqual([...held], []);
        assert.deepEqual(rerun.get("b"), { "clip-b": pin, "clip-d": pin });
        assert.equal(rerun.has("hard-cut"), false);
        const unproven = new Set<string>(), partial = new Map();
        propagateWorkflowGraph(order, new Set(["a"]), unproven, new Map([["a", pin], ["b", pin], ["c", pin]]), partial);
        assert.deepEqual([...unproven].sort(), ["b", "c", "d"]);
        assert.deepEqual([...partial.keys()], ["a"]);
    }
});

test("H3 stall after an ambiguous POST remains an observation of the same child, never a retryable pipeline failure", async t => {
    const f = skipFixture(t, [pendingClip("s1"), pendingClip("s2")]);
    let posts = 0;
    const dispatcher = {
        generationSettings() { return {}; },
        start(request: any, bind?: (task: any) => void) {
            posts++;
            const id = String(request.clientTaskId);
            const child = f.stores.tasks.create(id, "canvas-video", { model: request.model }, request.params || {});
            bind?.(child);
            if (request.params.canvasBinding.segmentId === "s2") { f.completeChild(id); return { taskId: id }; }
            f.stores.tasks.update(id, { status: "running", error: "等待原任务核验", result: { submission: {
                version: 1, outcome: "unknown", retryClass: "reconcile_submission", provider: "local", intentAt: Date.now(),
            } } });
            f.db.db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(new Date(Date.now() - 60 * 60_000).toISOString(), id);
            return { taskId: id };
        },
        async reclaim(id: string) {
            f.completeChild(id);
            return f.stores.tasks.get(id)!;
        },
    };
    const runner = new CanvasH3Runner(f.stores, f.events, dispatcher as never);
    const parent = runner.start({ projectId: "p", nodeId: "n", segmentId: "s1" }, "parent-unverified");
    const done = await f.settle(parent.id);
    assert.equal(posts, 1);
    assert.match(done.error || "", /ENGINE_VIDEO_STATUS_UNVERIFIED/);
    const { jobRetryBlockReason } = await import("../drama/pipeline/execution.js");
    assert.ok(jobRetryBlockReason({ kind: "segment_video", error: done.error, task_id: done.id }));
    assert.equal(done.result?.phase, "awaiting_submission_reconciliation");
    assert.equal(f.segment("s1").status, "error");
    assert.equal(f.segment("s1").runtimeTaskId, done.result?.currentChildTaskId);
    assert.throws(() => runner.start({ projectId: "p", nodeId: "n", segmentId: "s1", forceRegenerate: true }, "do-not-repeat"), /ENGINE_VIDEO_STATUS_UNVERIFIED/);
    const sibling = runner.start({ projectId: "p", nodeId: "n", segmentId: "s2" }, "unrelated-sibling");
    assert.equal((await f.settle(sibling.id)).status, "succeeded");
    assert.equal(posts, 2);
    const restarted = new CanvasH3Runner(f.stores, f.events, dispatcher as never);
    // Re-enact a killed parent driver: the child is still an unresolved local observer.
    const zombie = f.stores.tasks.update(done.id, { status: "running" });
    assert.equal(await restarted.reconcileOrphanedRunning(zombie), true);
    assert.equal(f.stores.tasks.get(done.id)?.status, "failed");
    const recovered = await restarted.reclaim(done.id);
    assert.equal(recovered.id, done.id);
    assert.equal(recovered.status, "succeeded");
    assert.equal(f.segment("s1").resultStorageKey, done.result?.currentChildTaskId);
    assert.equal(posts, 2, "recovering the exact child did not submit generation");
});

test("runner verdict: only the failed Clip receives the resource correction and UI error", async t => {
    const f = skipFixture(t, [pendingClip("s1"), pendingClip("s2")]);
    const message = "执行实例缺少 Foo，请安装后重试";
    const runner = new CanvasH3Runner(f.stores, f.events, {
        start(request: any, bind?: (task: any) => void) {
            const child = f.stores.tasks.create(request.clientTaskId, "canvas-video", request, request.params);
            bind?.(child);
            f.stores.tasks.update(child.id, { status: "failed", error: message, result: { engineFailureCode: "comfy_missing_required_node" } });
            return { taskId: child.id };
        }, generationSettings() { return {}; },
    } as never);
    const parent = runner.start({ projectId: "p", nodeId: "n", segmentId: "s1" } as any, "runner-verdict");
    const terminal = await f.settle(parent.id);
    assert.equal(terminal.status, "failed");
    assert.deepEqual(terminal.result?.clipFailures, [{ nodeId: "n", segmentId: "s1", message, code: "comfy_missing_required_node" }]);
    assert.equal(f.segment("s1").errorDetails, message);
    assert.equal(f.segment("s1").failureLayer, "validation");
    assert.notEqual(f.segment("s2").status, "error");
});

test("formal river scene preview and captured H3 dispatch share Subject identity while first frame only occupies a Picture", async t => {
    const bindings = [
        { id: "river", role: "scene", subjectId: "scene-river", label: "<Picture 3> 澜河河底" },
        { id: "opening", role: "keyframe", subjectId: "not-an-owner", label: "开场画面", usage: "first_frame" },
        { id: "lu", role: "character_identity", subjectId: "char-lu", label: "陆沉" },
        { id: "mu", role: "character_identity", subjectId: "char-mu", label: "<Picture 2> 慕璃" },
    ].map(ref => ({ ...ref, assetId: ref.id, mediaType: "image", storageKey: `image:${ref.id}`, enabled: true }));
    const prompt = "subject_definitions:\n<Subject 1> is 陆沉 in <Picture 3>.\n<Subject 2> is 慕璃 in <Picture 4>.\n<Subject 3> is the submerged riverbed.\nsummary:\n<Subject 1> greets <Subject 2> in <Subject 3> using <Picture 2>.";
    const f = skipFixture(t, [{
        id: "river-clip", mode: "ref2va", prompt, styleTemplateId: null, referenceBindings: bindings,
        referenceOrder: bindings.map(ref => ref.id), productionClipProjection: { targetId: "formal-river" },
    }]);
    for (const { id, storageKey } of bindings) f.stores.media.store(Buffer.from(id), {
        storageKey, mimeType: "image/png", category: "input", name: id + ".png",
    });
    f.stores.projects.getStoryboardTrackResolver = () => () => ({ "river-clip": {
        duration: 8, storyboardModeEnabled: true, storyboardShots: [{ id: "shot-1", duration: 8 }], referenceBindings: bindings,
    } });
    const input = { projectId: "p", nodeId: "n", segmentId: "river-clip" };
    const preview = new H3RunPlanner(f.stores).preview(input);
    assert.deepEqual(preview.diagnostics, []);
    assert.deepEqual(preview.clips[0].subjectMap?.map(row => [row.id, row.ordinal, row.pictures]), [
        ["scene-river", 1, [1]], ["char-lu", 2, [3]], ["char-mu", 3, [4]],
    ]);
    assert.deepEqual(preview.clips[0].referenceMap.map(row => [row.id, row.token]), [
        ["river", "<Picture 1>"], ["opening", "<Picture 2>"], ["lu", "<Picture 3>"], ["mu", "<Picture 4>"],
    ]);
    const task = f.runner.start({ ...input, expectedPlanHash: preview.planHash }, "formal-river");
    const done = await f.settle(task.id);
    assert.equal(done.status, "succeeded", done.error || "");
    const child = f.stores.tasks.list({ kind: "canvas-video" }).find(task => task.params.parentTaskId === done.id)!;
    assert.match(String(child.input.prompt), /<Subject 2> greets <Subject 3> in <Subject 1> using <Picture 2>/);
    assert.equal(f.segment("river-clip").prompt, prompt);
});

test("H3 cancels Tela locally and never dispatches the next Clip", async t => {
    const f = skipFixture(t, [
        { id: "first", mode: "t2va", prompt: "First scene." },
        { id: "second", mode: "t2va", prompt: "Second scene." },
    ], { deferVideo: true });
    const task = f.runner.start({ projectId: "p", nodeId: "n" }, "h3-stop-after-tela");
    let childId = "";
    for (let i = 0; i < 200 && !childId; i++) {
        childId = String(f.stores.tasks.get(task.id)?.result?.currentChildTaskId || "");
        if (!childId) await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.ok(childId, "expected first Clip to start");
    const stopping = await f.runner.cancel(task.id);
    assert.equal(stopping.status, "cancelled");
    assert.equal((await f.runner.cancel(task.id)).status, "cancelled");
    assert.equal(f.stores.tasks.get(childId)?.status, "cancelled");
    assert.deepEqual(f.submitted, ["first"]);

    await f.runner.reconcileTerminal(stopping);
    // Let the existing parent wait loop observe the terminal state before closing its database.
    await new Promise(resolve => setTimeout(resolve, 550));
    const done = await f.settle(task.id);
    assert.equal(done.status, "cancelled");
    assert.equal(f.segment("first").status, "cancelled");
    assert.equal(f.segment("first").resultStorageKey || "", "");
    assert.equal(f.segment("second").runtimeTaskId || "", "");
    assert.deepEqual(f.submitted, ["first"]);
    assert.equal(f.stores.tasks.events(task.id).filter(e => e.type === "clip_completed").length, 0);
});

test("正文不变式允许引用编号映射与显式合图说明，拒绝任何文字追加", () => {
    const saved = "subject_definitions:/n<Subject 1> is Mu Li in <Picture 2>.\ndetailed_description:/n[Shot 1] <Picture 2> walks.\n";
    assert.equal(normalizePromptInvariant("subject_definitions:/n<subject 1> is Mu Li in <Picture 4>."),
        normalizePromptInvariant("subject_definitions:/n<Subject 1> is Mu Li in <Picture 1>."));
    assert.doesNotThrow(() => assertPromptBodyInvariant(saved, saved.replace("<Picture 2>", "<Picture 5>")));
    assert.doesNotThrow(() => assertPromptBodyInvariant("<Subject 1>和<Subject 2>对坐", "<Subject 1> 和<Subject 2> 对坐"));
    assert.throws(() => assertPromptBodyInvariant("<Subject 1>对坐", "<Subject 1> 站起"), /PROMPT_BODY_MUTATED/);
    assert.throws(() => assertPromptBodyInvariant("<d><Subject 1>对坐</d>", "<d><Subject 1> 对坐</d>"), /PROMPT_BODY_MUTATED/);
    assert.doesNotThrow(() => assertPromptBodyInvariant(saved, saved + "A single submitted image is a composite storyboard sheet.", "A single submitted image is a composite storyboard sheet."));
    assert.throws(() => assertPromptBodyInvariant(saved, saved + "wears the outfit from <Picture 3>."), /PROMPT_BODY_MUTATED/);
    assert.throws(() => assertPromptBodyInvariant(saved, saved.replace("walks", "runs")), /PROMPT_BODY_MUTATED/);
    assert.equal(h3ScenePrompt({ nodes: [{ id: "s", type: "scene", metadata: { sceneColorCardPrompt: "#112233 主色" } }] },
        {}, { compiledPrompt: saved } as never), saved);
});

test("multi-clip gateway journal registers the entire plan before dispatch and reports each exact writeback", async t => {
    const { CanvasEngineClient } = await import("./engine-client.js");
    const model="engine-local::film";
    const f=skipFixture(t,["a","b","c"].map(id=>({...pendingClip(id),selectedVideoModel:model})));
    f.stores.settings.set("ai.config",{videoModel:model,channels:[{id:"engine-local",kind:"api",apiFormat:"openai",baseUrl:"http://127.0.0.1:9",models:[{name:"film"}]}]});
    const registrations:any[]=[],reports:any[]=[];
    t.mock.method(CanvasEngineClient.prototype,"registerCanvasBatch",async manifest=>{
        assert.equal(f.submitted.length,0);registrations.push(manifest);return true;
    });
    t.mock.method(CanvasEngineClient.prototype,"reportCanvasBatch",async (id,report)=>{
        assert.equal(id,registrations[0].id);
        if(report.state==="written_back"){
            const i=registrations[0].segments.findIndex((s:any)=>s.key===report.key);
            assert.ok(i>=0);
            assert.ok(f.segment(["a","b","c"][i]).resultStorageKey);
            assert.equal(f.submitted.length,i+1,"do not wait for the rest of the batch before reporting this writeback");
        }
        reports.push(report);return true;
    });
    const service=new CanvasGenerationService({} as never,f.stores,f.events,undefined,undefined,f.runner);
    const original=await service.start({mode:"video",operation:"h3-run",projectId:"p",nodeId:"n",segmentIds:["a","b","c"]});
    const done=await f.settle(original.taskId);
    assert.equal(done.status,"succeeded",done.error||"");
    assert.equal(registrations.length,1);
    assert.equal(registrations[0].segments.length,3);
    assert.deepEqual(reports.map(r=>r.state),["written_back","written_back","written_back"]);
    const children=f.stores.tasks.list({kind:"canvas-video"});
    for(const child of children)assert.equal((child.input.canvasBatch as any).id,registrations[0].id);
    assert.equal(new Set(children.map(c=>(c.input.canvasBatch as any).key)).size,3);
});

test("batch journal recovers missing registration and per-clip reports without redispatching", async t => {
    const { CanvasEngineClient } = await import("./engine-client.js");
    const { replayEngineBatchJournal } = await import("./engine-batch-journal.js");
    const model="engine-local::film";
    const f=skipFixture(t,["a","b","c"].map(id=>({...pendingClip(id),selectedVideoModel:model})));
    f.stores.settings.set("ai.config",{videoModel:model,channels:[{id:"engine-local",kind:"api",apiFormat:"openai",baseUrl:"http://127.0.0.1:9",models:[{name:"film"}]}]});
    const registrations:any[]=[],reports:any[]=[];
    let available=false;
    t.mock.method(CanvasEngineClient.prototype,"registerCanvasBatch",async manifest=>{
        registrations.push(manifest);return available;
    });
    t.mock.method(CanvasEngineClient.prototype,"reportCanvasBatch",async (_id,report)=>{
        reports.push(report);return available;
    });
    const service=new CanvasGenerationService({} as never,f.stores,f.events,undefined,undefined,f.runner);
    const original=await service.start({mode:"video",operation:"h3-run",projectId:"p",nodeId:"n",segmentIds:["a","b","c"]});
    const done=await f.settle(original.taskId);
    assert.equal(done.status,"succeeded",done.error||"");
    assert.deepEqual(f.submitted,["a","b","c"]);
    assert.equal(done.params.engineBatchJournalPending,true);
    assert.ok(f.stores.tasks.listPendingEngineBatchJournalIds("",8).includes(done.id));
    assert.equal(reports.length,0);
    available=true;
    await replayEngineBatchJournal(f.stores,new H3RunPlanner(f.stores),f.stores.tasks.get(done.id)!);
    assert.deepEqual(registrations[0],registrations[1]);
    assert.deepEqual(reports.map(r=>r.state),["written_back","written_back","written_back"]);
    assert.deepEqual(f.submitted,["a","b","c"]);
    assert.equal(f.stores.tasks.get(done.id)!.params.engineBatchJournalPending,false);
    for(const id of ["a","b","c"])assert.ok(f.segment(id).resultStorageKey);
    assert.ok(!f.stores.tasks.listPendingEngineBatchJournalIds("",8).includes(done.id));
});

test("batch journal preserves an external tail dependency and retries a lost writeback report", async t => {
    const { CanvasEngineClient } = await import("./engine-client.js");
    const { registerEngineBatch, replayEngineBatchJournal, batchSegmentKey } = await import("./engine-batch-journal.js");
    const model="engine-local::film";
    const f=skipFixture(t,[{...completedClip("outside"),tailFrameContinuation:true,selectedVideoModel:model},...["a","b"].map(id=>({...pendingClip(id),selectedVideoModel:model}))]);
    f.stores.settings.set("ai.config",{videoModel:model,channels:[{id:"engine-local",kind:"api",apiFormat:"openai",baseUrl:"http://127.0.0.1:9",models:[{name:"film"}]}]});
    const manifests:any[]=[],reports:any[]=[];
    t.mock.method(CanvasEngineClient.prototype,"registerCanvasBatch",async manifest=>{manifests.push(manifest);return true;});
    let available=false;
    t.mock.method(CanvasEngineClient.prototype,"reportCanvasBatch",async (_id,report)=>{reports.push(report);return available;});
    const planner=new H3RunPlanner(f.stores);
    const input={projectId:"p",nodeId:"n",segmentIds:["a","b"]};
    const plans=[{nodeId:"n",segmentId:"a",segmentIndex:1},{nodeId:"n",segmentId:"b",segmentIndex:2}];
    const task=f.stores.tasks.create("journal-external","canvas-h3-run",{...input,runPlan:{version:1,plans,project:{...f.db.getCanvasProject("p")!,referenceCatalog:[]},defaults:{selectedVideoModel:model,selectedVideoModelEnabled:true}}},{});
    await registerEngineBatch(f.stores,planner,task,task.input as never,plans);
    assert.deepEqual(manifests[0].segments[0].externalDependency,{key:batchSegmentKey("n","outside"),kind:"tail_frame",label:"前置片段"});
    assert.equal(manifests[0].segments[0].dependsOn,undefined);
    f.stores.tasks.addEvent(task.id,"clip_completed",{nodeId:"n",segmentId:"a",output:{storageKey:"a-file"}});
    f.stores.tasks.update(task.id,{status:"failed",error:"independent clip failed"});
    await replayEngineBatchJournal(f.stores,planner,f.stores.tasks.get(task.id)!);
    assert.equal(f.stores.tasks.get(task.id)!.params.engineBatchJournalPending,true);
    available=true;
    await replayEngineBatchJournal(f.stores,planner,f.stores.tasks.get(task.id)!);
    assert.equal(f.stores.tasks.get(task.id)!.params.engineBatchJournalPending,false);
    assert.deepEqual(reports.slice(-2).map(r=>r.state),["written_back","blocked"]);
    assert.deepEqual(f.submitted,[]);
    assert.ok(manifests.every(m=>JSON.stringify(m)===JSON.stringify(manifests[0])));
});

async function independentQueueFixture(t:TestContext,ids:string[],options:{proof?:boolean;limit?:number;tail?:boolean;videoChain?:boolean;omitReceipt?:boolean}={}){
    const {CanvasEngineClient}=await import('./engine-client.js');
    const model='engine-local::film',revision='v1:'+'a'.repeat(64),queue='v1:'+'b'.repeat(64);
    const f=skipFixture(t,ids.map((id,i)=>({...pendingClip(id),selectedVideoModel:model,...(options.tail&&i===0?{tailFrameContinuation:true}:{}),...(options.videoChain&&i<2?{videoContinuation:true}:{})})),{deferVideo:true});
    f.stores.settings.set('ai.config',{videoModel:model,channelConcurrency:options.limit||0,channels:[{id:'engine-local',kind:'api',apiFormat:'openai',baseUrl:'http://127.0.0.1:9',models:[{name:'film'}]}]});
    const reports:any[]=[];
    t.mock.method(CanvasEngineClient.prototype,'registerCanvasBatch',async()=>true);
    t.mock.method(CanvasEngineClient.prototype,'reportCanvasBatch',async(_id,report)=>{reports.push(report);return true;});
    t.mock.method(CanvasEngineClient.prototype,'modelInfo',async()=>({id:'film',driver:'comfyui',executionOnlyAllowed:true,workflowRevision:revision,
        ...(options.proof!==false?{fixedLocalPromptQueue:queue}:{}),runTarget:'local',fields:[],outputNodes:[],imageInput:{counts:[],fieldIds:[]},mediaInputs:{images:[],videos:[],audios:[]}}));
    const children:string[]=[],cancelled:string[]=[];
    const dispatcher={generationSettings:()=>({}),start(request:any,bind:(child:any)=>void){
        const child=f.stores.tasks.create(request.clientTaskId,'canvas-video',request,request.params);bind(child);
        f.stores.tasks.update(child.id,{status:'running'});children.push(child.id);f.submitted.push(request.params.canvasBinding.segmentId);
        if(!options.omitReceipt)f.stores.tasks.addEvent(child.id,'engine_submitted',{engineTaskId:'remote-'+child.id,channelId:'engine-local',workflowRevision:revision});
        return {taskId:child.id};
    },cancel(id:string){cancelled.push(id);return f.stores.tasks.cancel(id);},resumeOriginalObservation(){},resume(){}};
    const runner=new CanvasH3Runner(f.stores,f.events,dispatcher as never);
    const wait=async(predicate:()=>boolean)=>{for(let i=0;i<250;i++){if(predicate())return;await new Promise(r=>setTimeout(r,10));}throw Error('timeout: '+JSON.stringify(f.stores.tasks.list({kind:'canvas-h3-run'}).map(task=>({status:task.status,error:task.error,result:task.result,params:task.params}))).slice(0,2500));};
    return {...f,runner,children,cancelled,reports,wait,revision,queue,dispatcher};
}

test('verified ordinary H3 clips fill the same local queue and write back each original result separately',async t=>{
    const f=await independentQueueFixture(t,['a','b','c','d']);
    const parent=f.runner.start({projectId:'p',nodeId:'n',segmentIds:['a','b','c','d'],executionOnly:true,forceRegenerate:true},'independent');
    await f.wait(()=>f.children.length===3);
    assert.deepEqual(f.submitted,['a','b','c']);
    assert.equal(f.segment('a').resultStorageKey,undefined);
    assert.ok(f.children.every(id=>f.stores.tasks.get(id)?.input.fixedLocalPromptQueue===f.queue));
    // Observe an out-of-order result (e.g. its archive arrived first). No need to await earlier clips.
    f.completeChild(f.children[1]);
    await f.wait(()=>Boolean(f.segment('b').resultStorageKey)&&f.children.length===4);
    assert.equal(f.segment('a').resultStorageKey,undefined);
    assert.equal(f.stores.tasks.get(parent.id)?.status,'running');
    assert.equal(f.segment('b').resultStorageKey,f.children[1]);
    for(const i of [2,0,3])f.completeChild(f.children[i]);
    const done=await f.settle(parent.id);
    assert.equal(done.status,'succeeded',done.error||'');
    assert.deepEqual((done.result?.media as any[]).map(x=>x.storageKey),f.children);
    for(let i=0;i<4;i++)assert.equal(f.segment(['a','b','c','d'][i]).resultStorageKey,f.children[i]);
    assert.equal(f.reports.filter(r=>r.state==='written_back').length,4);
    assert.equal(f.stores.tasks.events(parent.id).filter(e=>e.type==='clip_completed').length,4);
});

test('ordinary H3 preadmission does not cross unconfirmed original receipts and cancellation stops all exact children',async t=>{
    const f=await independentQueueFixture(t,['a','b','c','d'],{omitReceipt:true});
    const parent=f.runner.start({projectId:'p',nodeId:'n',segmentIds:['a','b','c','d'],executionOnly:true,forceRegenerate:true},'independent-cancel');
    await f.wait(()=>f.children.length===1);await new Promise(r=>setTimeout(r,650));
    assert.deepEqual(f.submitted,['a']);
    f.stores.tasks.addEvent(f.children[0],'engine_submitted',{engineTaskId:'remote-a',channelId:'engine-local',workflowRevision:f.revision});
    await f.wait(()=>f.children.length===2);
    await f.runner.cancel(parent.id);
    assert.deepEqual(f.cancelled,f.children);
    await new Promise(r=>setTimeout(r,550));
    assert.equal(f.children.length,2);
    for(const id of ['a','b','c','d'])assert.ok(!f.segment(id).parentTaskId);
});

test('ordinary H3 stays serial when the queue is not attested or the configured channel limit is one',async t=>{
    for(const options of [{proof:false},{limit:1}]){
        const f=await independentQueueFixture(t,['a','b'],options);
        const parent=f.runner.start({projectId:'p',nodeId:'n',segmentIds:['a','b'],executionOnly:true,forceRegenerate:true},'independent-fallback');
        await f.wait(()=>f.children.length===1);
        assert.equal(f.stores.tasks.get(parent.id)?.params.h3LocalQueue,undefined);
        await new Promise(r=>setTimeout(r,550));assert.equal(f.children.length,1);
        f.completeChild(f.children[0]);await f.wait(()=>f.children.length===2);f.completeChild(f.children[1]);
        assert.equal((await f.settle(parent.id)).status,'succeeded');
        t.mock.restoreAll();
    }
});

test('ordinary queue recovery reconciles every original child, never submits an unseen remainder',async t=>{
    const f=await independentQueueFixture(t,['a','b','c','d']);
    // Construct the exact persisted state at a process boundary, without a live old loop.
    const prepared=new H3RunPlanner(f.stores).prepare({projectId:'p',nodeId:'n',segmentIds:['a','b','c','d'],executionOnly:true,forceRegenerate:true},()=>{}).runPlan;
    const input={projectId:'p',nodeId:'n',segmentIds:['a','b','c','d'],executionOnly:true,forceRegenerate:true,runPlan:prepared};
    const parent=f.stores.tasks.create('restart-queue','canvas-h3-run',input,{h3LocalQueue:{version:1,id:f.queue,channelId:'engine-local',pin:{model:'engine-local::film',engineModel:'film',baseUrl:'http://127.0.0.1:9',revision:f.revision}}});
    f.stores.tasks.update(parent.id,{status:'running',result:{plans:prepared.plans}});
    const {createHash}=await import('node:crypto');
    for(const id of ['a','b','c','d']){
        const childId='h3-'+createHash('sha256').update(JSON.stringify([parent.id,'n',id,'first_pass',1])).digest('hex').slice(0,32);
        let owner=parent.id;
        if(id!=='d'){
            const log=f.stores.logs.create({projectId:'p',nodeId:'n',segmentId:id,status:'running',platform:'selected-video-model',source:'pipeline',workflow:'film',model:'film',taskMode:'t2v',prompt:id,references:[],inputCounts:{image:0,video:0,audio:0},startedAt:new Date().toISOString(),durationMs:0,outputs:[],params:{}});
            const child=f.stores.tasks.create(childId,'canvas-video',{fixedLocalPromptQueue:f.queue},{parentTaskId:parent.id,canvasBinding:{projectId:'p',nodeId:'n',segmentId:id,generationLogId:log.id}});
            f.stores.logs.update(log.id,{runtimeTaskId:childId});
            f.stores.tasks.addEvent(parent.id,'child_intent',{nodeId:'n',segmentId:id,childTaskId:childId,phase:'first_pass'});
            f.stores.tasks.update(childId,{status:'running'});
            if(id!=='c')f.stores.tasks.addEvent(childId,'engine_submitted',{engineTaskId:'remote-'+id,channelId:'engine-local',workflowRevision:f.revision});
            if(id==='a')f.completeChild(child.id);
            owner=childId;f.children.push(childId);
        }
        f.stores.projects.applyOperations('p',undefined,[{type:'update_h3_segment',nodeId:'n',segmentId:id,patch:{runtimeTaskId:owner,parentTaskId:parent.id,status:'loading'}}],{runtimeWrite:true});
    }
    assert.equal(await f.runner.reconcileOrphanedRunning(f.stores.tasks.get(parent.id)!),true);
    await f.wait(()=>Boolean(f.segment('a').resultStorageKey));
    f.completeChild(f.children[1]);
    const done=await f.settle(parent.id);
    assert.equal(done.status,'failed');
    assert.deepEqual((done.result?.clipFailures as any[]).map(x=>x.segmentId),['c','d']);
    assert.equal(f.segment('a').resultStorageKey,f.children[0]);assert.equal(f.segment('b').resultStorageKey,f.children[1]);
    assert.deepEqual(f.submitted,[]);
    assert.equal(f.stores.tasks.list({kind:'canvas-video'}).length,3);
});

for(const chain of [false,true])test(chain?'mixed video chain sends exact latent source receipt and separate MP4 writebacks through HTTP':'ordinary H3 batch uses actual HTTP gateway admissions before either original video has completed',async t=>{
    const {default:http}=await import('node:http');
    const {CanvasVideoDispatcher}=await import('./video-dispatcher.js');
    const revision='v1:'+'a'.repeat(64),queue='v1:'+'b'.repeat(64),model='engine-local::film';
    const ids=chain?['a','b','c','d']:['a','b','c'];
    const f=skipFixture(t,ids.map((id,i)=>({...pendingClip(id),...(chain&&i<2?{videoContinuation:true}:{})})));
    const requests:Array<{id:string;requestId:string;key:string;body:any}>=[],finished=new Set<string>(),reports:any[]=[];
    const manifestIds:string[]=[];
    const mp4=Buffer.from('00000018667479706d703432000000006d70343269736f6d','hex');
    const server=http.createServer(async(req,res)=>{
        const url=new URL(req.url||'/','http://127.0.0.1');
        const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
        const body=chunks.length?JSON.parse(Buffer.concat(chunks).toString()):{};
        const json=(status:number,data:unknown)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(data));};
        if(url.pathname.startsWith('/api/local-engines/calls/'))return json(200,{ok:true});
        if(url.pathname==='/api/canvas-video-batches'){manifestIds.push(body.id);return json(200,{ok:true});}
        if(url.pathname.endsWith('/report')){reports.push(body);return json(200,{ok:true});}
        if(url.pathname==='/v1/models/film')return json(200,{id:'film',driver:'comfyui',capability:'video',run_target:'local',execution_only:{allowed:true,textCalls:0},workflow_revision:revision,fixed_local_prompt_queue:queue,
            fields:[{id:'prompt',node:'1',input:'text',name:'Prompt',type:'text',isPrompt:true}],output_nodes:['2'],image_input:{counts:[0],field_ids:[]},media_inputs:{images:[],videos:[],audios:[]}});
        if(['/v1/videos/pinned','/v1/videos/pinned-continuation'].includes(url.pathname)&&req.method==='POST'){
            const id='engine-'+requests.length;
            requests.push({id,requestId:String(req.headers['x-canvas-video-request-id']||''),key:String(req.headers['x-canvas-batch-segment']||''),body});
            if(req.headers['x-canvas-fixed-local-queue']!==queue||body.expected_workflow_revision!==revision)return json(409,{error:'wrong queue'});
            return json(202,{id,workflow_revision:revision});
        }
        if(url.pathname.startsWith('/api/runs/')){
            const id=decodeURIComponent(url.pathname.split('/').at(-1)!).replace(/^task:/,'');
            return json(200,{taskId:id,status:finished.has(id)?'succeeded':'running',continuation:{saved:requests.find(r=>r.id===id)?.body.continuation?.save_latent===true}});
        }
        if(url.pathname.startsWith('/v1/videos/')){
            const id=url.pathname.split('/').at(-1)!;
            if(!finished.has(id))return json(200,{id,status:'queued',media:[]});
            return json(200,{id,status:'succeeded',media:[{url:`http://127.0.0.1:${(server.address() as any).port}/media/${id}`,mime_type:'video/mp4',filename:id+'.mp4',duration_ms:5000}]});
        }
        if(url.pathname.startsWith('/media/')){res.writeHead(200,{'content-type':'video/mp4'});return res.end(Buffer.concat([mp4,Buffer.from(url.pathname)]));}
        return json(404,{error:url.pathname});
    });
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>{server.closeAllConnections();server.close();});
    f.stores.settings.set('ai.config',{videoModel:model,channels:[{id:'engine-local',kind:'api',apiFormat:'openai',baseUrl:`http://127.0.0.1:${(server.address() as any).port}`,models:[{name:'film'}]}]});
    const dispatcher=new CanvasVideoDispatcher(f.stores,{} as never,{} as never);
    const runner=new CanvasH3Runner(f.stores,f.events,dispatcher);
    const service=new CanvasGenerationService({} as never,f.stores,f.events,undefined,dispatcher,runner);
    const parent=await service.start({mode:'video',operation:'h3-run',projectId:'p',nodeId:'n',segmentIds:ids,executionOnly:true,forceRegenerate:true,idempotencyKey:'http-ordinary-batch-'+chain});
    const wait=async(predicate:()=>boolean)=>{for(let i=0;i<600;i++){if(predicate())return;await new Promise(r=>setTimeout(r,10));}throw Error('HTTP queue timeout: '+JSON.stringify(f.stores.tasks.list({kind:'canvas-video'}).map(task=>({error:task.error,status:task.status,result:task.result}))).slice(0,1000));};
    await wait(()=>requests.length===(chain?2:3));
    assert.equal(finished.size,0);assert.equal(manifestIds.length,1);
    assert.equal(new Set(requests.map(r=>r.key)).size,requests.length);
    assert.equal(new Set(requests.map(r=>r.requestId)).size,requests.length);
    if(chain){
        assert.deepEqual(requests[0].body.continuation,{mode:'latent',save_latent:true});
        assert.equal(requests[1].body.continuation,undefined);
        finished.add(requests[1].id);
        await wait(()=>Boolean(f.segment('d').resultStorageKey));
        assert.equal(requests.length,2);
        finished.add(requests[0].id);
        await wait(()=>requests.length===3);
        const sourceSha=f.stores.media.meta(String(f.segment('a').resultStorageKey))?.sha256;
        assert.deepEqual(requests[2].body.continuation,{mode:'latent',save_latent:true,source_task_id:requests[0].id,source_sha256:sourceSha});
        finished.add(requests[2].id);
        await wait(()=>requests.length===4);
        assert.deepEqual(requests[3].body.continuation,{mode:'latent',save_latent:false,source_task_id:requests[2].id,source_sha256:f.stores.media.meta(String(f.segment('b').resultStorageKey))?.sha256});
        assert.ok(!f.segment('c').resultStorageKey);
    }else {
    finished.add(requests[1].id);
    await wait(()=>Boolean(f.segment('b').resultStorageKey));
    assert.ok(!f.segment('a').resultStorageKey);assert.ok(!f.segment('c').resultStorageKey);
    }
    for(const r of requests)finished.add(r.id);
    await wait(()=>f.stores.tasks.get(parent.taskId)?.status==='succeeded');
    assert.equal(reports.filter(r=>r.state==='written_back').length,ids.length);
    const keys=ids.map(id=>String(f.segment(id).resultStorageKey));assert.equal(new Set(keys).size,ids.length);
    for(const key of keys)assert.ok(f.stores.media.meta(key)?.sha256);
    assert.equal((await service.start({mode:'video',operation:'h3-run',projectId:'p',nodeId:'n',segmentIds:ids,executionOnly:true,forceRegenerate:true,idempotencyKey:'http-ordinary-batch-'+chain})).taskId,parent.taskId);
    assert.equal(requests.length,ids.length);
});

test('ordinary H3 independent queue preserves a newer selected take and isolates an unknown original receipt',async t=>{
    const f=await independentQueueFixture(t,['a','b','c','d']);
    const parent=f.runner.start({projectId:'p',nodeId:'n',segmentIds:['a','b','c','d'],executionOnly:true,forceRegenerate:true},'independent-hold');
    await f.wait(()=>f.children.length===3);
    const selected=f.stores.media.store(Buffer.from('new manual selection'),{name:'manual.mp4',mimeType:'video/mp4',category:'output'});
    f.stores.projects.applyOperations('p',undefined,[{type:'update_h3_segment',nodeId:'n',segmentId:'b',patch:{historySelectionId:'new-manual',resultStorageKey:selected.storageKey,result:f.stores.media.url(selected)}}],{runtimeWrite:true});
    f.stores.tasks.update(f.children[0],{status:'failed',error:'ENGINE_VIDEO_STATUS_UNVERIFIED: interrupted',result:{engineSubmissionPending:true}});
    f.completeChild(f.children[1]);f.completeChild(f.children[2]);
    await f.wait(()=>f.stores.tasks.events(parent.id).filter(e=>e.type==='clip_completed').length===2);
    assert.equal(f.segment('b').resultStorageKey,selected.storageKey);
    assert.ok((f.segment('b').results as any[]).some(r=>r.taskId===f.children[1]));
    const {batchSegmentKey,replayEngineBatchJournal}=await import('./engine-batch-journal.js');
    const bKey=batchSegmentKey('n','b');
    assert.equal(f.reports.find(r=>r.key===bKey)?.state,'selection_skipped','a candidate archived after a newer manual selection is not an adopted take');
    assert.equal(f.segment('c').resultStorageKey,f.children[2]);
    assert.equal(f.children.length,3,'unknown original blocks further preadmission');
    assert.ok(f.reports.some(r=>r.state==='reconciling'));
    f.stores.tasks.update(f.children[0],{status:'failed',error:'original provider failed',result:{engineSubmissionPending:false}});
    f.stores.tasks.addEvent(f.children[0],'engine_terminal_observed',{engineTaskId:'remote-'+f.children[0],status:'failed'});
    await f.wait(()=>f.children.length===4);f.completeChild(f.children[3]);
    const done=await f.settle(parent.id);
    assert.equal(done.status,'failed');assert.equal((done.result?.clipFailures as any[]).length,1);
    assert.equal(f.segment('a').status,'error');assert.equal(f.segment('d').resultStorageKey,f.children[3]);
    assert.equal(f.segment('b').resultStorageKey,selected.storageKey);
    // Even terminal replay must not relabel the archived candidate as adopted.
    f.reports.length=0;
    f.stores.tasks.update(parent.id,{params:{engineBatchJournalPending:true,engineBatchJournalAcknowledged:{},engineBatchJournalReports:{}}});
    await replayEngineBatchJournal(f.stores,new H3RunPlanner(f.stores),f.stores.tasks.get(parent.id)!);
    assert.equal(f.reports.find(r=>r.key===bKey)?.state,'selection_skipped');
    assert.equal(f.segment('b').resultStorageKey,selected.storageKey);
    assert.equal(f.children.length,4);
});

test('batch writeback reports edited inputs as a candidate and freezes the original adoption outcome',async t=>{
    const f=await independentQueueFixture(t,['a','b']);
    const parent=f.runner.start({projectId:'p',nodeId:'n',segmentIds:['a','b'],executionOnly:true,forceRegenerate:true},'independent-edited-input');
    await f.wait(()=>f.children.length===2);
    f.stores.projects.applyOperations('p',undefined,[
        {type:'update_h3_segment',nodeId:'n',segmentId:'a',patch:{prompt:'Edited after admission'}},
        {type:'update_h3_segment',nodeId:'n',segmentId:'b',patch:{tailFrameContinuation:true,videoContinuation:false}},
    ],{runtimeWrite:true});
    for(const child of f.children)f.completeChild(child);
    const done=await f.settle(parent.id);
    assert.equal(done.status,'succeeded',done.error||'');
    assert.equal(f.segment('a').prompt,'Edited after admission');
    assert.equal(f.segment('a').inputOutdated,true);
    assert.ok(!f.segment('a').resultStorageKey);
    assert.ok((f.segment('a').results as any[]).some(r=>r.taskId===f.children[0]));
    assert.equal(f.segment('b').resultStorageKey,f.children[1],"outgoing continuity is not a change to this clip's own input");
    assert.equal(f.segment('b').inputOutdated,false);
    const {batchSegmentKey,replayEngineBatchJournal}=await import('./engine-batch-journal.js');
    const aKey=batchSegmentKey('n','a'),bKey=batchSegmentKey('n','b');
    assert.equal(f.reports.find(r=>r.key===aKey)?.state,'selection_skipped');
    assert.equal(f.reports.find(r=>r.key===bKey)?.state,'written_back');
    // A later user selection cannot change the original completion receipt.
    const later=f.stores.media.store(Buffer.from('later selection'),{name:'later.mp4',mimeType:'video/mp4',category:'output'});
    f.stores.projects.applyOperations('p',undefined,[{type:'update_h3_segment',nodeId:'n',segmentId:'b',patch:{historySelectionId:'later',resultStorageKey:later.storageKey,result:f.stores.media.url(later)}}],{runtimeWrite:true});
    f.reports.length=0;
    f.stores.tasks.update(parent.id,{params:{engineBatchJournalPending:true,engineBatchJournalAcknowledged:{},engineBatchJournalReports:{}}});
    await replayEngineBatchJournal(f.stores,new H3RunPlanner(f.stores),f.stores.tasks.get(parent.id)!);
    assert.equal(f.reports.find(r=>r.key===aKey)?.state,'selection_skipped');
    assert.equal(f.reports.find(r=>r.key===bKey)?.state,'written_back');
    assert.equal(f.segment('b').resultStorageKey,later.storageKey);
    assert.equal(f.children.length,2);
});

test('same-queue video chain admits an independent Clip immediately and unlocks only the exact predecessor',async t=>{
    const f=await independentQueueFixture(t,['a','b','c','d'],{videoChain:true});
    const parent=f.runner.start({projectId:'p',nodeId:'n',segmentIds:['a','b','c','d'],executionOnly:true,forceRegenerate:true},'mixed-video-queue');
    await f.wait(()=>f.children.length===2);
    assert.deepEqual(f.submitted,['a','d']);
    const child=(id:string)=>f.stores.tasks.get(f.children[f.submitted.indexOf(id)])!;
    assert.deepEqual(child('a').input.continuation,{saveLatent:true});
    assert.equal(child('d').input.continuation,undefined);
    f.completeChild(child('d').id);
    await f.wait(()=>Boolean(f.segment('d').resultStorageKey));
    assert.ok(!f.segment('b').resultStorageKey);
    assert.deepEqual(f.submitted,['a','d']);
    f.completeChild(child('a').id);
    await f.wait(()=>f.children.length===3);
    assert.deepEqual(f.submitted,['a','d','b']);
    assert.deepEqual(child('b').input.continuation,{saveLatent:true,source:{storageKey:child('a').id,url:'/media/'+child('a').id,taskId:child('a').id}});
    f.completeChild(child('b').id);
    await f.wait(()=>f.children.length===4);
    assert.deepEqual(child('c').input.continuation,{saveLatent:false,source:{storageKey:child('b').id,url:'/media/'+child('b').id,taskId:child('b').id}});
    f.completeChild(child('c').id);
    const done=await f.settle(parent.id);
    assert.equal(done.status,'succeeded',done.error||'');
    assert.deepEqual((done.result?.media as any[]).map(x=>x.storageKey),['a','b','c','d'].map(id=>child(id).id));
    for(const id of ['a','b','c','d'])assert.equal(f.segment(id).resultStorageKey,child(id).id);
});

test('same-queue video chain blocks only descendants of a failed or manually replaced source',async t=>{
    for(const replaced of [false,true]){
        const f=await independentQueueFixture(t,['a','b','c','d'],{videoChain:true});
        const parent=f.runner.start({projectId:'p',nodeId:'n',segmentIds:['a','b','c','d'],executionOnly:true,forceRegenerate:true},'mixed-block');
        await f.wait(()=>f.children.length===2);
        assert.deepEqual(f.submitted,['a','d']);
        if(replaced){
            f.stores.media.store(Buffer.from('replacement'),{storageKey:'replacement',name:'replacement.mp4',mimeType:'video/mp4',category:'output'});
            f.stores.projects.applyOperations('p',undefined,[{type:'update_h3_segment',nodeId:'n',segmentId:'a',patch:{result:'/media/replacement',resultStorageKey:'replacement',historySelectionId:'manual'}}],{runtimeWrite:true});
            f.completeChild(f.children[0]);
        }else f.stores.tasks.update(f.children[0],{status:'failed',error:'engine failed'});
        f.completeChild(f.children[1]);
        const done=await f.settle(parent.id);
        assert.equal(done.status,'failed');
        assert.deepEqual(f.submitted,['a','d']);
        assert.equal(f.segment('d').resultStorageKey,f.children[1]);
        if(replaced)assert.equal(f.segment('a').resultStorageKey,'replacement');
        assert.ok(f.reports.some(r=>r.state==='blocked'));
        assert.equal(f.stores.tasks.events(parent.id).filter(e=>e.type==='h3_independent_failed').length,replaced?2:3);
        t.mock.restoreAll();
    }
});
