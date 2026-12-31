import test from "node:test";
import assert from "node:assert/strict";
import { nextPlayablePreviewIndex, readPreviewPlayback, restorePreviewPlayback, resumePreviewPlayback } from "./studio-preview-playback";

test("current preview handoff keeps original slot numbers, skips only missing media and never wraps", () => {
    const slots = [{clip:"a",src:"video:a"},{clip:"missing"},{clip:"c",src:"video:c"}];
    const playable = (s: typeof slots[number]) => !!s.src;
    assert.equal(nextPlayablePreviewIndex(slots,-1,playable),0);
    assert.equal(nextPlayablePreviewIndex(slots,0,playable),2);
    assert.equal(nextPlayablePreviewIndex(slots,2,playable),-1);
});

test("unmuted handoff retains playback settings and exposes rejected autoplay", async () => {
    const original = {muted:false,volume:.37,playbackRate:1.5};
    const next = {muted:true,volume:1,playbackRate:1,play:async():Promise<void>=>{throw new Error("NotAllowedError");}};
    restorePreviewPlayback(next,readPreviewPlayback(original));
    assert.deepEqual(readPreviewPlayback(next),readPreviewPlayback(original));
    let blocked=0;
    await resumePreviewPlayback(next,()=>blocked++);
    assert.equal(blocked,1);
    assert.equal(next.muted,false);
    next.play=async()=>{};
    await resumePreviewPlayback(next,()=>blocked++);
    assert.equal(blocked,1);
});
