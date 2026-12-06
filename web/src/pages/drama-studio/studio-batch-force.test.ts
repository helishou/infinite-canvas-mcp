import assert from "node:assert/strict";
import test from "node:test";
import { batchForcePrompt, forcedBatchResult } from "./studio-batch-force";

test("整批被 skipCompleted 跳过时给出强制重拍入口", () => {
    const prompt = batchForcePrompt({ ok: 1, plannedClips: 0 });
    assert.ok(prompt, "计划为 0 必须能重拍");
    assert.equal(prompt!.skipped, 1);
    assert.match(prompt!.title, /这 1 段都已有最新成片/);
    assert.equal(prompt!.okText, "强制重拍");
});

test("有段真在跑、或整批失败时不弹强制重拍", () => {
    assert.equal(batchForcePrompt({ ok: 1, plannedClips: 3 }), null, "有计划就不打扰");
    assert.equal(batchForcePrompt({ ok: 0, plannedClips: 0 }), null, "提交失败走错误提示");
});

test("强制重拍结果按计划数与失败数给文案", () => {
    assert.deepEqual(forcedBatchResult({ plannedClips: 2, failures: 0 }), { tone: "success", text: "已提交 2 段强制重拍" });
    assert.deepEqual(forcedBatchResult({ plannedClips: 0, failures: 1 }), { tone: "warning", text: "强制重拍提交失败：1 段未进入执行" });
    assert.match(forcedBatchResult({ plannedClips: 0, failures: 0 }).text, /没有产生可执行计划/);
});
