import assert from "node:assert/strict";
import test from "node:test";
import { dialogueLineWindow, dialoguePlaybackRange } from "./studio-dialogue-playback";

test("listen to the owning shot when a planned line has no authored or ASR timestamps", () => {
    const shot = { shotStart: 6, shotEnd: 8, expectedStart: null, expectedEnd: null };
    assert.deepEqual(dialogueLineWindow(shot), { start: 6, end: 8 });
    assert.deepEqual(dialogueLineWindow({ ...shot, expectedStart: 7 }), { start: 7, end: 8 });
    assert.deepEqual(dialogueLineWindow({ ...shot, expectedStart: 7, expectedEnd: 8, heardStart: 6.4, heardEnd: 6.7 }), { start: 6.4, end: 6.7 });
    assert.equal(dialogueLineWindow({ expectedStart: 2 }), undefined, "an absent window must not silently seek to the beginning");
});

test("listen to adjacent context while clipping the playback range to playable video", () => {
    assert.deepEqual(dialoguePlaybackRange({ start: 0.8, end: 3 }, 5), { start: 0.55, end: 3.25 });
    assert.deepEqual(dialoguePlaybackRange({ start: 0.1, end: 4.9 }, 5), { start: 0, end: 5 });
    assert.equal(dialoguePlaybackRange({ start: 5.01, end: 6 }, 5), undefined);
    assert.equal(dialoguePlaybackRange({ start: 3, end: 2 }, 5), undefined);
    assert.equal(dialoguePlaybackRange({ start: 1, end: 2 }, Number.NaN), undefined, "video metadata must load first");
});
