import assert from "node:assert/strict";
import test from "node:test";
import { archiveClipShots, archiveFrozenClipTiming, restoreArchivedClipShots } from "./history-clip-inputs.js";

const group = { id: "seg2", shotIds: ["s2", "s3"] };
const source = {
    fps_num: 24, fps_den: 1, prompt_assembly: { version: 2 },
    segments: [{ id: "seg1", shot_ids: ["s1"] }, { id: "seg2", shot_ids: ["s2", "s3"] }],
    shots: [
        { id: "s1", duration_frames: 120, visual: "unrelated" },
        { id: "s2", duration_frames: 96, visual: "return", camera: { framing: "wide" }, keyframes: [{ id: "keep" }] },
        { id: "s3", duration_frames: 120, visual: "leave", camera: "locked" },
    ],
};

test("shot snapshot restores uneven cuts and framing for one Clip only", () => {
    const archived = archiveClipShots(source, group)!;
    const current = structuredClone(source);
    Object.assign(current.shots[1], { duration_frames: 120, camera: "pan", keyframes: [{ id: "new" }] });
    current.shots[2].duration_frames = 96;
    const result = restoreArchivedClipShots(current, group, archived)!;
    assert.equal(result.full, true);
    assert.equal(result.timing.duration, 9);
    assert.deepEqual(result.timing.shots.map(shot => shot.duration), [4, 5]);
    assert.deepEqual(result.source.shots[1].camera, { framing: "wide" });
    assert.deepEqual(result.source.shots[1].keyframes, [{ id: "new" }]);
    assert.deepEqual(result.source.shots[0], current.shots[0]);
    assert.equal(current.shots[1].camera, "pan");
});

test("moved, malformed and differently paced Shots are not restored", () => {
    const archived = archiveClipShots(source, group)!;
    assert.equal(restoreArchivedClipShots({ ...source, fps_num: 30 }, group, archived), undefined);
    assert.equal(restoreArchivedClipShots(source, group, { ...archived, targetId: "seg1" }), undefined);
    assert.equal(restoreArchivedClipShots(source, group, { ...archived, shots: [...archived.shots].reverse() }), undefined);
    assert.equal(restoreArchivedClipShots(source, group, { ...archived, shots: [null, archived.shots[1]] }), undefined);
    assert.equal(restoreArchivedClipShots(source, group, { ...archived, shots: [{ ...archived.shots[0], frames: -1 }, archived.shots[1]] }), undefined);
});

test("old run snapshots can recover exact timings, not visual or camera content", () => {
    const clip = { duration: 9, sourceShotId: "s2~s3", storyboardShots: [{ id: "s2", duration: 5 }, { id: "s3", duration: 4 }] };
    const cuts = archiveFrozenClipTiming(group.id, clip, source);
    const result = restoreArchivedClipShots(source, group, cuts)!;
    assert.equal(result.full, false);
    assert.deepEqual(result.timing.shots.map(shot => shot.duration), [5, 4]);
    assert.deepEqual(result.source.shots[1].camera, source.shots[1].camera);
    assert.equal(archiveFrozenClipTiming(group.id, { ...clip, duration: 10 }, source), undefined);
});
