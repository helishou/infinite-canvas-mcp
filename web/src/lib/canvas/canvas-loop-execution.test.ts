import assert from "node:assert/strict";
import test from "node:test";

import { loopForGenerationCommand, loopInputIssue, resolveLoopInputPlan, runLoopGenerationRounds, singleLoopOutputBinding, upstreamLoopForGeneration } from "./canvas-loop-execution";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";

function node(id: string, type: CanvasNodeData["type"], metadata: CanvasNodeData["metadata"] = {}): CanvasNodeData {
    return { id, type, title: id, position: { x: 0, y: 0 }, width: 100, height: 100, metadata };
}

test("轮数按输入槽位自动计算，旧手动次数不再覆盖结果", () => {
    assert.equal(resolveLoopInputPlan({ loopCount: 2, loopCountMode: "manual", loopMediaMode: "auto" }, 7, 0).rounds, 7);
    assert.equal(resolveLoopInputPlan({ loopStart: 2, loopImageBatchSize: 2 }, 7, 0).rounds, 3);
    assert.equal(resolveLoopInputPlan({ loopStart: 8 }, 7, 0).rounds, 0);
    assert.equal(resolveLoopInputPlan({}, 0, 0, 3).rounds, 3);
    assert.equal(resolveLoopInputPlan({}, 0, 0, 0, 4).rounds, 4);
    assert.equal(resolveLoopInputPlan({}, 0, 0, 0, 0).rounds, 1);
    assert.equal(resolveLoopInputPlan({}, 0, 0, 0, 0).rounds <= 100, true);
    assert.equal(resolveLoopInputPlan({ loopMediaMode: "off", loopImageBatchSize: 1 }, 2, 0).rounds, 2,
        "旧画布关闭图片开关时，有序组的两张可用图仍须逐张执行");
});

test("结果槽通过元数据定位所属循环，无需散连回循环节点", () => {
    const loop = node("loop", CanvasNodeType.Loop);
    const output = node("result-slot", CanvasNodeType.Config, { smart: true, loopOutputSlot: true, loopSourceId: loop.id });
    const nodes = [loop, output];
    const connections: CanvasConnection[] = [];
    assert.equal(upstreamLoopForGeneration(output.id, nodes, connections)?.id, loop.id);
    assert.equal(upstreamLoopForGeneration(loop.id, nodes, connections)?.id, loop.id);
});

test("单独生成输出槽只运行本槽，循环节点和普通下游入口仍运行循环", () => {
    const loop = node("loop", CanvasNodeType.Loop);
    const slot = node("slot", CanvasNodeType.Config, { smart: true, loopOutputSlot: true, loopSourceId: loop.id });
    const downstream = node("downstream", CanvasNodeType.Config, { smart: true });
    const ordinary = node("ordinary", CanvasNodeType.Image);
    const nodes = [loop, slot, downstream, ordinary];
    const connections = [{ id: "edge", fromNodeId: loop.id, toNodeId: downstream.id }] as CanvasConnection[];
    assert.equal(loopForGenerationCommand(slot.id, nodes, connections), undefined);
    assert.equal(loopForGenerationCommand(loop.id, nodes, connections)?.id, loop.id);
    assert.equal(loopForGenerationCommand(downstream.id, nodes, connections)?.id, loop.id);
    assert.equal(loopForGenerationCommand(ordinary.id, nodes, connections), undefined);
});

test("单槽提交使用当前组中真实槽位，而不是旧的轮次索引", () => {
    const loop = node("loop", CanvasNodeType.Loop);
    const slot = node("slot", CanvasNodeType.Config, { smart: true, loopOutputSlot: true, loopSourceId: loop.id, loopOutputGroupId: "group", groupId: "group", loopSlotIndex: 0 });
    const group = node("group", CanvasNodeType.Group, { orderedGroup: true, loopOutputGroup: true, loopSourceId: loop.id, groupSlots: ["other", "slot"] });
    assert.deepEqual(singleLoopOutputBinding(slot, [loop, group, slot]), { loopNodeId: "loop", outputGroupId: "group", slotNodeId: "slot", slotIndex: 1, roundIndex: 2, totalRounds: 2 });
    assert.throws(() => singleLoopOutputBinding(slot, [loop, slot]), /槽位不存在/);
    assert.equal(singleLoopOutputBinding(loop, [loop, group, slot]), undefined);
});

test("串行或并行执行中的失败会停止领取后续轮次", async () => {
    const controller = new AbortController();
    const started: number[] = [];
    await assert.rejects(runLoopGenerationRounds(4, 2, controller, async (round) => {
        started.push(round);
        if (round === 0) throw new Error("generation failed");
        if (round === 1) await new Promise<void>((_, reject) => controller.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true }));
    }), /generation failed/);
    assert.equal(controller.signal.aborted, true);
    assert.deepEqual(started, [0, 1]);
});

test("最后一轮运行期间停止不会误报整批完成", async () => {
    const controller = new AbortController();
    await assert.rejects(runLoopGenerationRounds(1, 1, controller, async () => {
        controller.abort();
    }), { name: "AbortError" });
});

test("并行轮次有上限，失败取消时已领取任务各自收尾", async () => {
    const controller = new AbortController();
    const started: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const running = runLoopGenerationRounds(3, 2, controller, async (round) => {
        started.push(round);
        if (round < 2) await gate;
    });
    assert.deepEqual(started, [0, 1]);
    release();
    await running;
    assert.deepEqual(started, [0, 1, 2]);
});

test("循环预检先拒绝混合媒体，再检查类型与起始槽；文字和自身输入无需图片", () => {
    const image = { type: "image" } as const;
    const video = { type: "video" } as const;
    const audio = { type: "audio" } as const;
    const empty = resolveLoopInputPlan({}, 0, 0);
    const images = resolveLoopInputPlan({}, 1, 0);
    assert.equal(loopInputIssue({}, "video", [video, image], images), "canvas.loopNode.mixedMedia");
    assert.equal(loopInputIssue({}, "audio", [image], images), "canvas.loopNode.mediaMismatch");
    assert.equal(loopInputIssue({}, "image", [audio], resolveLoopInputPlan({}, 0, 0, 1)), "canvas.loopNode.mediaMismatch");
    assert.equal(loopInputIssue({}, "video", [video], images), "canvas.loopNode.mediaMismatch");
    assert.equal(loopInputIssue({}, "text", [image], images), undefined);
    assert.equal(loopInputIssue({}, "video", [image], images), undefined);
    assert.equal(loopInputIssue({}, "image", [image], resolveLoopInputPlan({ loopStart: 2 }, 1, 0)), "canvas.loopNode.noMediaAtStart");
    assert.equal(loopInputIssue({}, "image", [], empty), "canvas.loopNode.noInput");
    assert.equal(loopInputIssue({ model: "fixture" }, "image", [], empty), undefined);
    assert.equal(loopInputIssue({ loopPromptEnabled: true, loopPrompt: "legacy", loopPrompts: [] }, "image", [], empty), "canvas.loopNode.noInput");
    assert.equal(loopInputIssue({}, "text", [{ type: "text" }], empty), undefined);
});
