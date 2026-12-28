import test from "node:test";
import assert from "node:assert/strict";
import { buildStoryboardBatches, mergeDecisionReplies, type LayeredInput } from "./storyboard-layers.js";
import { auditStoryboardBatch, summarizeSemanticAudits, type SemanticAuditReceipt } from "./storyboard-semantic-audit.js";

const input: LayeredInput = {
    chapterTitle: "第 1 集", chapterBody: "原文", originalSource: "老张逐页翻开书本。老赵数着条款里的比例，也眉开眼笑。",
    characterRefs: [{ id: "A", name: "老张" }, { id: "B", name: "老赵" }], propRefs: [{ id: "P", name: "条款" }],
    environments: [{ id: "E", name: "会议室" }],
};
const batch = buildStoryboardBatches(input)[0];
const raw = JSON.stringify({ scenes: [{ sceneName: "会议室", beats: [
    { title: "翻书", action: "老张翻开书本", seconds: 4, sourceQuote: "老张逐页翻开书本。", dialogue: "", speaker: "", character_ids: ["A"], offscreen_character_ids: [], prop_ids: [] },
    { title: "反应", action: "老张坐在桌旁", seconds: 5, sourceQuote: "老赵数着条款里的比例，也眉开眼笑。", dialogue: "", speaker: "", character_ids: ["A"], offscreen_character_ids: [], prop_ids: [] },
] }] });
const reply = { batchIndex: 0, model: "original", raw };
const verdict = { shots: [{ index: 0, status: "covered" }, {
    index: 1, status: "omission", evidence: "老赵数着条款里的比例，也眉开眼笑", missingAction: "老赵数着条款里的比例，眉开眼笑", visible: ["B"], offscreen: [], props: ["P"],
}] };

test("semantic audit supplements only an evidenced omission, preserving all unaffected output and no second model call", async () => {
    let calls = 0, saved: SemanticAuditReceipt | undefined;
    const args = { input, batch, reply, modelKey: "mock", save: (r: SemanticAuditReceipt) => { saved = structuredClone(r); },
        generate: async (prompt: string) => { calls++; assert.match(prompt, /禁止凭名字命中/); return JSON.stringify(verdict); } };
    const receipt = await auditStoryboardBatch(args);
    assert.equal(receipt.status, "repair_applied");
    assert.equal(calls, 1);
    const original = JSON.parse(raw).scenes[0].beats;
    const changed = JSON.parse(receipt.repairedRaw!).scenes[0].beats;
    assert.deepEqual(changed[0], original[0]);
    assert.deepEqual(changed[1], { ...original[1], action: "老张坐在桌旁；老赵数着条款里的比例，眉开眼笑", character_ids: ["A", "B"], prop_ids: ["P"] });
    const scoped = mergeDecisionReplies([{ ...reply, raw: receipt.repairedRaw! }], [batch], input).scenes[0].beats;
    assert.equal(scoped[1].sourceAnchor?.start, original[0].sourceQuote.length);
    const replay = await auditStoryboardBatch({ ...args, prior: saved });
    assert.deepEqual(replay, receipt);
    assert.equal(calls, 1);
    assert.equal(summarizeSemanticAudits([receipt], true).semanticVerified, false);
    assert.equal(summarizeSemanticAudits([receipt], true).status, "repair_applied_unverified");
});

test("semantic audit cannot guess IDs, fabricate evidence, change classification, skip shots or mutate dialogue", async () => {
    const bad = [
        { shots: [verdict.shots[1]] },
        { shots: [verdict.shots[0], { ...verdict.shots[1], evidence: "场外人" }] },
        { shots: [verdict.shots[0], { ...verdict.shots[1], visible: ["UNKNOWN"] }] },
        { shots: [verdict.shots[0], { ...verdict.shots[1], offscreen: ["A"] }] },
        { shots: [verdict.shots[0], { ...verdict.shots[1], dialogue: "新句" }] },
    ];
    for (const malformed of bad) {
        let calls = 0;
        const args = { input, batch, reply, modelKey: "mock", save: () => {}, generate: async () => { calls++; return JSON.stringify(malformed); } };
        const receipt = await auditStoryboardBatch(args);
        assert.equal(receipt.status, "review_required");
        assert.equal(receipt.repairedRaw, undefined);
        await auditStoryboardBatch({ ...args, prior: receipt });
        assert.equal(calls, 1);
    }
});

test("pending repair persisted before local patch resumes without model call; changed input invalidates audit receipt", async () => {
    let pending: SemanticAuditReceipt | undefined;
    const first = await auditStoryboardBatch({ input, batch, reply, modelKey: "mock",
        save: receipt => { if (receipt.status === "repair_pending") pending = structuredClone(receipt); },
        generate: async () => JSON.stringify(verdict) });
    assert.equal(pending?.status, "repair_pending");
    let calls = 0;
    const args = { input, batch, reply, modelKey: "mock", prior: pending, save: () => {},
        generate: async () => { calls++; return JSON.stringify(verdict); } };
    assert.deepEqual(await auditStoryboardBatch(args), first);
    assert.equal(calls, 0);
    await auditStoryboardBatch({ ...args, modelKey: "changed", prior: first });
    assert.equal(calls, 1);
});

test("review and model-covered receipts never claim verified semantic production; stale claim is not swallowed", async () => {
    const args = { input, batch, reply, modelKey: "mock", save: () => {},
        generate: async () => JSON.stringify({ shots: [{ index: 0, status: "covered" }, { index: 1, status: "review", reason: "场景错，不能凭空替换" }] }) };
    const receipt = await auditStoryboardBatch(args);
    assert.equal(receipt.status, "review_required");
    assert.equal(summarizeSemanticAudits([receipt], true).status, "review_required");
    assert.equal(summarizeSemanticAudits([], false).status, "not_requested");
    const stale = new Error("stale");
    await assert.rejects(() => auditStoryboardBatch({ ...args, generate: async () => { throw stale; }, isStale: error => error === stale }), /stale/);
});
