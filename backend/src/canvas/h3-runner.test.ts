import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { BackendDatabase } from "../db.js";
import { BackendEventBus } from "../events.js";
import { createStores } from "../stores/index.js";

import { appendPreviousReference, appendTailFramePrompt, boundH3ParentTaskIds, buildH3ContinuationTask, collectH3Refs, resolveClipContinuation, routeTailFrameInput, CanvasH3Runner } from "./h3-runner.js";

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
    const prompt = appendTailFramePrompt(original, "Clip 1", routed.tailImageOrdinal);
    assert.match(prompt, /<Picture 1> opening/);
    assert.match(prompt, /<Picture 2> closing/);
    assert.match(prompt, /\[Shot 1\] Open with <Picture 1>/);
    assert.match(prompt, /<Picture 3> is the ending frame/);
    assert.match(prompt, /pose, movement direction, scene layout, lighting and ongoing action/);
    assert.match(prompt, /defines the required opening state/);
    assert.match(prompt, /tail frame takes priority for the first-frame state/);
    assert.match(prompt, /Do not reset or repeat an action already completed/);
    assert.doesNotMatch(prompt, /hard-cut|shot-entry keyframe/);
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
    const prompt = appendTailFramePrompt(original, "Clip 1", routed.tailImageOrdinal);
    for (const preserved of ["approved sheet from <Picture 1>", "Panel 1 (row 1, column 1)", "<Picture 1> ([Shot 1]): fully_preserved", "[Shot 2] Continue with <Picture 2>", "A single submitted image is a composite storyboard sheet", "Wind."]) assert.ok(prompt.includes(preserved), preserved);
    assert.match(prompt, /Start this segment from the physical state shown in <Picture 3> from Clip 1/);
    assert.equal(original.includes("<Picture 3>"), false);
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

function skipFixture(t: TestContext, segments: Array<Record<string, unknown>>) {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    db.createCanvasProject({ id: "p", nodes: [
        { id: "n", type: "minimax-h3", metadata: { segments } },
        { id: "empty", type: "minimax-h3", metadata: { segments: [] } },
    ], connections: [] });
    const stores = createStores(db);
    stores.settings.set("plugin:minimax-h3:defaults:v1", { sampler: "er_sde", megapixels: 0.6, loraSlots: [{ name: "turbo", strength: 0.75, enabled: true }] });
    const submitted: string[] = [];
    // 假视频调度器：子任务立刻 succeeded，记录本次真正提交的目标段。
    const dispatcher = {
        start(request: any, bind?: (task: any) => void) {
            const id = String(request?.clientTaskId || `video-${submitted.length + 1}`);
            submitted.push(String(request?.params?.canvasBinding?.segmentId || id));
            const child = stores.tasks.create(id, "canvas-video", { model: request?.model }, request?.params || {});
            bind?.(child);
            stores.media.store(Buffer.from("fake-video"), { name: `${id}.mp4`, storageKey: id, mimeType: "video/mp4", category: "output" });
            stores.tasks.update(id, { status: "succeeded", progress: 1, result: { media: [{ url: `/media/${id}`, storageKey: id, mimeType: "video/mp4" }] } });
            return { taskId: id };
        },
        generationSettings() { return {}; },
        resume() {},
        cancel() {},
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
    return { db, stores, events, runner, submitted, segment, nodeMeta, settle };
}

const completedClip = (id: string) => ({ id, mode: "t2v", prompt: `${id} 已完成`, aspectRatio: "9:16", h3ParameterPolicy: "defaults", status: "success", result: `/media/${id}.mp4`, resultStorageKey: `video:${id}` });
const keyOnlyClip = (id: string) => ({ id, mode: "t2v", prompt: `${id} 已完成`, aspectRatio: "9:16", h3ParameterPolicy: "defaults", status: "success", resultStorageKey: `video:${id}` });
const pendingClip = (id: string) => ({ id, mode: "t2v", prompt: `${id} 待生成`, aspectRatio: "9:16", h3ParameterPolicy: "defaults" });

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
    assert.throws(() => (f.runner as any).buildRunPlan(input, [{ nodeId: "n", segmentId: "s1", clipNumber: 1, reason: "参考素材不完整" }]), /没有可运行的 H3 Clip/);
});
