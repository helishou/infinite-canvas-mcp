import test from "node:test";
import assert from "node:assert/strict";
import { nextPlayablePreviewIndex, previewSourceReady, readPreviewPlayback, restorePreviewPlayback, resumePreviewPlayback } from "./studio-preview-playback";

test("current preview handoff keeps original slot numbers, skips only missing media and never wraps", () => {
    const slots = [{clip:"a",src:"video:a"},{clip:"missing"},{clip:"c",src:"video:c"}];
    const playable = (s: typeof slots[number]) => !!s.src;
    assert.equal(nextPlayablePreviewIndex(slots,-1,playable),0);
    assert.equal(nextPlayablePreviewIndex(slots,0,playable),2);
    assert.equal(nextPlayablePreviewIndex(slots,2,playable),-1);
});

test("unmuted handoff retains playback settings and exposes rejected autoplay", async () => {
    const original = {muted:false,volume:.37,playbackRate:1.5};
    const next = {muted:true,volume:1,playbackRate:1,defaultPlaybackRate:1,play:async():Promise<void>=>{throw new Error("NotAllowedError");}};
    restorePreviewPlayback(next,readPreviewPlayback(original));
    assert.deepEqual(readPreviewPlayback(next),readPreviewPlayback(original));
    assert.equal(next.defaultPlaybackRate,1.5);
    next.playbackRate=next.defaultPlaybackRate; // browser resource-load reset
    assert.deepEqual(readPreviewPlayback(next),readPreviewPlayback(original));
    let blocked=0;
    await resumePreviewPlayback(next,()=>blocked++);
    assert.equal(blocked,1);
    assert.equal(next.muted,false);
    next.play=async()=>{};
    await resumePreviewPlayback(next,()=>blocked++);
    assert.equal(blocked,1);
});

test("a reused preview deck never consumes metadata from the previous source", () => {
    const video = { src:"https://example.test/b.mp4", currentSrc:"https://example.test/a.mp4", readyState:4 };
    assert.equal(previewSourceReady(video),false);
    video.currentSrc=video.src;video.readyState=0;
    assert.equal(previewSourceReady(video),false);
    video.readyState=1;
    assert.equal(previewSourceReady(video),true);
});
