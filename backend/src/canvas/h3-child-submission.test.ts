import assert from "node:assert/strict";
import test from "node:test";
import { h3ContinuationIntent } from "./h3-child-submission.js";
import type { H3Segment } from "./h3-run-input.js";

const segment = (videoContinuation: boolean) => ({ videoContinuation }) as unknown as H3Segment;
const source = { storageKey: "video:prev", url: "/media/video%3Aprev", taskId: "canvas-old" };

test("outgoing latent switch alone does not invent a predecessor video", () => {
    // Clip 7 尾帧参考 + Clip 8 自身「视频续写到下一段」开着时，本次运行不应
    // 携带无来源的 continuation，否则 Tela 抛 "requires the selected predecessor MP4"。
    assert.deepEqual(h3ContinuationIntent(segment(true), undefined),{saveLatent:true});
});

test("incoming video continuation without outgoing switch keeps source only", () => {
    assert.deepEqual(h3ContinuationIntent(segment(false), source), { saveLatent: false, source });
});

test("incoming and outgoing switches both set source and saveLatent", () => {
    assert.deepEqual(h3ContinuationIntent(segment(true), source), { saveLatent: true, source });
});

test("neither switch set yields no continuation", () => {
    assert.equal(h3ContinuationIntent(segment(false), undefined), undefined);
});
