import test from "node:test";
import assert from "node:assert/strict";
import { clipDialogueWarnings } from "./clip-dialogue-window.js";

const shot = (shotId: string, localFrame: number) => ({ shotId, localFrame });
const line = (id: string, text: string, start: ReturnType<typeof shot>, end: ReturnType<typeof shot>, delivery?: string) =>
    ({ id, text, start, end, delivery });
const source = (...utterances: ReturnType<typeof line>[]) => ({
    fps_num: 25, fps_den: 1, shots: [{ id: "a", duration_frames: 100 }, { id: "b", duration_frames: 100 }, { id: "c", duration_frames: 100 }],
    segments: [{ id: "clip-1", shot_ids: ["a", "b"] }, { id: "clip-2", shot_ids: ["c"] }], utterances,
});

test("dialogue spanning two shots in the same clip uses only the remaining frames of each shot", () => {
    const s = source(line("u", "你还想夺走我的能力和性命吧？", shot("a", 95), shot("b", 30)));
    const warnings = clipDialogueWarnings(s, "clip-1");
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].code, "DIALOGUE_WINDOW_TIGHT");
    assert.match(warnings[0].message, /1\.40 秒/);
    assert.deepEqual(clipDialogueWarnings(s, "clip-2"), []);
});

test("a slower delivery can be tight and the last line needs an end buffer without adding a shot", () => {
    const s = source(line("u", "结束了。", shot("b", 73), shot("b", 98), "迟疑、轻声"));
    assert.deepEqual(clipDialogueWarnings(s, "clip-1").map(x => x.code), ["DIALOGUE_WINDOW_TIGHT", "DIALOGUE_CLIP_TAIL_TIGHT"]);
    const normal = source(line("u", "结束了。", shot("b", 60), shot("b", 85)));
    assert.deepEqual(clipDialogueWarnings(normal, "clip-1"), []);
});

test("cross-Clip dialogue is annotated for both clips; absent and invalid legacy timing is not guessed", () => {
    const s = source(line("u", "我还没有说完。", shot("b", 82), shot("c", 40)), line("legacy", "坏时间", shot("c", -1), shot("c", 40)));
    assert.deepEqual(clipDialogueWarnings(s, "clip-1").map(x => x.code), ["DIALOGUE_CROSSES_CLIP"]);
    assert.deepEqual(clipDialogueWarnings(s, "clip-2").map(x => x.code), ["DIALOGUE_CROSSES_CLIP"]);
    assert.deepEqual(clipDialogueWarnings(undefined, "clip-1"), []);
});
