import assert from "node:assert/strict";
import test from "node:test";

import type { VideoPrerunItem, VideoPrerunReport } from "../../services/backend-api";
import { batchPrerunTargetKey, reviewStudioBatchPrerun, sameBatchPrerunTargets, type BatchPrerunTarget } from "./studio-batch-prerun";

const ep = "episode-current";
const targets: BatchPrerunTarget[] = [
    { nodeId: "node-a", segmentId: "clip-a", targetId: "seg-a" },
    { nodeId: "node-a", segmentId: "clip-b", targetId: "seg-b" },
    { nodeId: "node-b", segmentId: "clip-a", targetId: "seg-c" },
];
const noop = () => {};
const mkReport = (rows: Array<VideoPrerunItem["status"]>, given = targets): VideoPrerunReport => {
    const failed = rows.filter(status => status === "error").length;
    return {
        episodeId: ep, ok: !failed, failed, warnings: rows.filter(status => status === "warning").length,
        total: given.length, items: given.map((target, index) => ({
            ...target, index, episodeId: ep, status: rows[index], title: target.targetId,
            ...(rows[index] === "error" ? { issues: ["参考图缺失"] } : {}),
        })), notes: [], summary: "", next: "",
    };
};

test("选择范围内的 14 段，3 段失败：体检不发生成请求，仅 11 段可明确确认", async () => {
    const requested = Array.from({ length: 14 }, (_, i) => ({ nodeId: "node", segmentId: `clip-${i}`, targetId: `segment-${i}` }));
    const report = mkReport(requested.map((_, i) => i < 3 ? "error" : "ok"), requested);
    const calls: string[][] = [];
    const result = await reviewStudioBatchPrerun(ep, requested, async incoming => {
        calls.push(incoming.map(batchPrerunTargetKey));
        if (incoming.length === 14) return report;
        return { ...mkReport(Array(11).fill("ok"), requested.slice(3)), planHash: "a".repeat(64) };
    }, noop);
    assert.equal(result.report.failed, 3);
    assert.equal(result.planHash, "a".repeat(64), "the dispatch token is from the exact final subset");
    assert.equal(result.report.planHash, undefined, "avoid presenting the subset token as the combined report's token");
    assert.deepEqual(result.eligible, requested.slice(3));
    assert.deepEqual(result.failures.map(item => item.targetId), requested.slice(0, 3).map(target => target.targetId));
    assert.equal(result.failures[0].issues?.[0], "参考图缺失");
    assert.deepEqual(calls, [requested, requested.slice(3)].map(list => list.map(batchPrerunTargetKey)));
});

test("拿掉失败前段后，重新校验精确子集，保留尾帧阻挡与普通提醒", async () => {
    const calls: string[][] = [];
    const result = await reviewStudioBatchPrerun(ep, targets, async incoming => {
        calls.push(incoming.map(batchPrerunTargetKey));
        if (incoming.length === 3) return mkReport(["error", "ok", "warning"]);
        if (incoming.length === 2) {
            const report = mkReport(["error", "warning"], targets.slice(1));
            report.items[0].issues = ["依赖上一段尾帧"];
            return report;
        }
        return mkReport(["warning"], targets.slice(2));
    }, noop);
    assert.deepEqual(calls, [targets, targets.slice(1), targets.slice(2)].map(group => group.map(batchPrerunTargetKey)));
    assert.deepEqual(result.eligible, [targets[2]]);
    assert.deepEqual(result.failures.map(row => row.issues), [["参考图缺失"], ["依赖上一段尾帧"]]);
    assert.equal(result.report.warnings, 1);
});

test("全失败没有可提交项；全通过不重复体检；后端顺序不决定前端目标", async () => {
    const blocked = await reviewStudioBatchPrerun(ep, targets, async () => mkReport(["error", "error", "error"]), noop);
    assert.equal(blocked.eligible.length, 0);
    let called = 0;
    const passed = await reviewStudioBatchPrerun(ep, targets, async () => {
        called++;
        return mkReport(["warning", "ok", "ok"], [...targets].reverse());
    }, noop);
    assert.equal(called, 1);
    assert.deepEqual(passed.eligible, targets);
    assert.equal(passed.report.items[2].status, "warning");
});

test("漏段、重复、错节点/制作段、错集、未知状态和前后矛盾的回执拒绝全部提交", async () => {
    const tamper: Array<(report: VideoPrerunReport) => void> = [
        report => report.items.pop(),
        report => { report.items[2] = report.items[0]; },
        report => { report.items[1].nodeId = "unselected"; },
        report => { report.items[1].targetId = "wrong-production-target"; },
        report => { report.episodeId = "other-episode"; },
        report => { report.items[1].episodeId = "other-episode"; },
        report => { report.items[1].status = "unknown" as VideoPrerunItem["status"]; },
        report => { report.ok = false; },
        report => { report.failed = 3; },
        report => { report.warnings = 2; },
    ];
    for (const mutate of tamper) {
        const report = mkReport(["ok", "ok", "ok"]);
        mutate(report);
        await assert.rejects(reviewStudioBatchPrerun(ep, targets, async () => report, noop), /逐一匹配/);
    }
    await assert.rejects(reviewStudioBatchPrerun(ep, [targets[0], { ...targets[0], targetId: "collision" }],
        async () => { throw new Error("不允许请求"); }, noop), /唯一/);
});

test("重检前制作段和精确画布目标必须仍是原批准对象，更换范围或中止后不能接受晚到回执", async () => {
    assert.equal(sameBatchPrerunTargets(targets, [...targets].reverse()), true);
    assert.equal(sameBatchPrerunTargets(targets, targets.slice(1)), false);
    assert.equal(sameBatchPrerunTargets(targets, [targets[0], { ...targets[1], nodeId: "new" }, targets[2]]), false);
    const controller = new AbortController();
    await assert.rejects(reviewStudioBatchPrerun(ep, targets, async () => {
        controller.abort();
        return mkReport(["ok", "ok", "ok"]);
    }, () => controller.signal.throwIfAborted()), /aborted/i);
});

test("Agent 主导集的精确体检保留执行模式和最终范围哈希", async () => {
    const result = await reviewStudioBatchPrerun(ep, targets, async incoming => {
        const subset = targets.filter(target => incoming.some(row => batchPrerunTargetKey(row) === batchPrerunTargetKey(target)));
        return { ...mkReport(subset.map(target => target.targetId === "seg-b" ? "error" : "ok"), subset),
            executionOnly: true, ...(subset.length === 2 ? { planHash: "a".repeat(64) } : {}) };
    }, noop);
    assert.equal(result.report.executionOnly, true);
    assert.equal(result.planHash, "a".repeat(64));
    assert.deepEqual(result.eligible.map(target => target.targetId), ["seg-a", "seg-c"]);
});
