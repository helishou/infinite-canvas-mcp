import assert from "node:assert/strict";
import test from "node:test";
import { archiveClipShots, archivedClipShotsAreComplete, archiveFrozenClipTiming, restoreArchivedClipShots } from "./history-clip-inputs.js";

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
    assert.deepEqual(result.source.shots[1].keyframes, [{ id: "keep" }]);
    assert.deepEqual(result.source.shots[0], current.shots[0]);
    assert.equal(current.shots[1].camera, "pan");
});

test("moved, malformed and differently paced Shots are not restored", () => {
    const archived = archiveClipShots(source, group)!;
    assert.equal(restoreArchivedClipShots({ ...source, fps_num: 30 }, group, archived), undefined);
    assert.equal(restoreArchivedClipShots(source, group, { ...archived, targetId: "seg1" }), undefined);
    assert.equal(restoreArchivedClipShots(source, group, { ...archived, shots: [archived.shots[1], archived.shots[1]] }), undefined);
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

const ref = (id: string, start: number, end: number, textStart: number, textEnd: number) => ({
    utteranceId: id, role: "speaker", localStartFrame: start, localEndFrame: end, textStart, textEnd,
});
const line = (id: string, text: string, first: string, last: string) => ({
    id, speakerName: "演员", text, delivery: "轻声", voiceover: false,
    start: { shotId: first, localFrame: 0 }, end: { shotId: last, localFrame: 48 },
});
function dialogueSource(): Record<string, any> {
    const next = structuredClone(source) as Record<string, any>;
    Object.assign(next.shots[1], { action: "落座", transition: "硬切", imagePrompt: "剪影", dialogues: [{ speaker: "演员", text: "你好" }],
        subject_usages: [{ subjectId: "actorA" }], utterance_refs: [ref("lineA", 0, 96, 0, 2)] });
    Object.assign(next.shots[2], { dialogues: [{ speaker: "演员", text: "客人" }], utterance_refs: [ref("lineA", 0, 48, 2, 4)] });
    next.utterances = [line("lineA", "你好客人", "s2", "s3")];
    return next;
}

test("round trip: restore the ordered formal Shots, both halves of a spoken line, references and only this Clip's keyframes", () => {
    const a = dialogueSource(), snapshot = archiveClipShots(a, group)!;
    assert.ok(archivedClipShotsAreComplete(snapshot));
    const b = structuredClone(a);
    [b.shots[1], b.shots[2]] = [b.shots[2], b.shots[1]];
    b.segments[1].shot_ids.reverse();
    Object.assign(b.shots[1], { action: "later", camera: "later", keyframes: [], reshootOnly: "drop", utterance_refs: [] });
    Object.assign(b.shots[2], { duration_frames: 144, dialogues: [], subject_usages: [], action: null,
        utterance_refs: [ref("lineB", 0, 48, 0, 2)], keyframes: [{ id: "replaced" }] });
    b.utterances = [line("lineB", "今天", "s2", "s2"), line("other", "不动", "s1", "s1")];
    Object.assign(b.shots[0], { keyframes: [{ id: "belongs-to-other-clip" }], utterance_refs: [ref("other", 0, 48, 0, 2)] });
    const result = restoreArchivedClipShots(b, group, snapshot)!;
    assert.equal(result.full, true);
    assert.deepEqual(result.timing.shots.map(s => s.id), ["s2", "s3"]);
    assert.deepEqual(result.source.shots.slice(1), a.shots.slice(1));
    assert.deepEqual(result.source.segments, a.segments);
    assert.deepEqual(result.source.shots[0], b.shots[0]);
    assert.deepEqual(result.source.utterances, [b.utterances[1], a.utterances[0]]);
    assert.deepEqual(restoreArchivedClipShots(result.source, group, snapshot)!.source, result.source);
    assert.equal(b.shots[2].action, null);
});

test("historical dialogue ID now belongs to another Clip: restore a private reference without rewriting the neighbour or duplicating on replay", () => {
    const a = dialogueSource(), snapshot = archiveClipShots(a, group)!;
    const b = structuredClone(a);
    b.shots[0].utterance_refs = [ref("lineA", 0, 48, 0, 2)];
    b.shots[1].utterance_refs = []; b.shots[2].utterance_refs = [];
    b.utterances = [line("lineA", "别段", "s1", "s1")];
    const result = restoreArchivedClipShots(b, group, snapshot)!;
    const alias = result.source.shots[1].utterance_refs[0].utteranceId;
    assert.ok(result.full); assert.notEqual(alias, "lineA");
    assert.equal(result.source.shots[2].utterance_refs[0].utteranceId, alias);
    assert.deepEqual(result.source.shots[0], b.shots[0]);
    assert.deepEqual(result.source.utterances, [b.utterances[0], { ...a.utterances[0], id: alias }]);
    assert.deepEqual(restoreArchivedClipShots(result.source, group, snapshot)!.source, result.source);
});

test("unknown v2 dialogue or cross-Clip membership never counts as a complete restoration", () => {
    const a = dialogueSource(), snapshot = archiveClipShots(a, group)!;
    assert.equal(archivedClipShotsAreComplete({ ...snapshot, utterances: [] }), false);
    assert.equal(restoreArchivedClipShots(a, group, { ...snapshot, utterances: [] }), undefined);
    const moved = structuredClone(a); moved.segments[0].shot_ids.push("s2");
    assert.equal(restoreArchivedClipShots(moved, group, snapshot), undefined);
    const cross = structuredClone(a); cross.shots[0].utterance_refs = [ref("lineA", 0, 48, 0, 2)];
    assert.equal(archivedClipShotsAreComplete(archiveClipShots(cross, group)), false);
    assert.equal(restoreArchivedClipShots(cross, group, snapshot), undefined);
});

test("legacy eight-field archive restores only what it contains, never claims it restored dialogue", () => {
    const a = dialogueSource();
    const legacy = { version: 1, targetId: group.id, fpsNum: 24, fpsDen: 1,
        shots: [{ id: "s2", frames: 96, content: { visual: "old" } }, { id: "s3", frames: 120, content: {} }] };
    const result = restoreArchivedClipShots(a, group, legacy)!;
    assert.equal(result.full, false);
    assert.match(result.warning!, /部分描述.*对白/);
    assert.equal(result.source.shots[1].visual, "old");
    assert.deepEqual(result.source.shots[1].utterance_refs, a.shots[1].utterance_refs);
    assert.deepEqual(result.source.utterances, a.utterances);
});

test("a take with no dialogue restores silence and clears only the target Clip's newly added utterance", () => {
    const snapshot = archiveClipShots(source, group)!, b = dialogueSource();
    b.shots[0].utterance_refs = [ref("other", 0, 48, 0, 1)]; b.utterances.push(line("other", "嗯", "s1", "s1"));
    const result = restoreArchivedClipShots(b, group, snapshot)!;
    assert.equal(result.full, true);
    assert.deepEqual(result.source.shots.slice(1), source.shots.slice(1));
    assert.deepEqual(result.source.utterances, [b.utterances[1]]);
});
