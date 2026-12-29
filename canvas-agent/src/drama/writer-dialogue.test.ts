import assert from "node:assert/strict";
import test from "node:test";
import { buildSegmentDraft, projectWriterDialogue, writerDialogueWarnings } from "./segment-writer.js";

const shots = [{ id: "A", duration_frames: 48 }, { id: "B", duration_frames: 96 }, { id: "C", duration_frames: 40 }];

test("source-to-writer keeps cross-cut lines once, subject identity, literal whitespace and separate local coordinates", () => {
    const text = " 等我𠮷，别走。 ";
    const source = {
        character_registry: [{ id: "P", name: "月琴" }],
        subject_registry: [{ id: "SUB_P", entityRef: { id: "P" } }],
        utterances: [{ text, speakerSubjectId: "SUB_P", delivery: "缓慢", voiceover: true,
            start: { shotId: "B", localFrame: 12 }, end: { shotId: "C", localFrame: 6 } }],
    };
    const fps = 24000 / 1001;
    const plan = projectWriterDialogue(source, shots, fps);
    assert.equal(plan[1].dialogues[0].startSec, 60 / fps);
    assert.equal(plan[1].dialogues[0].endSec, 150 / fps);
    assert.equal(plan[1].dialogues[0].speaker, "月琴");
    const draft = buildSegmentDraft(plan.map(s => ({ ...s, visual: "reaction" })));
    assert.equal(draft.split(text).length - 1, 1);
    const quoted = "  “原文对白。”  ";
    const quotedDraft = buildSegmentDraft([{ startSec: 0, endSec: 3, visual: "reaction", dialogue: quoted }]);
    assert.equal(quotedDraft.split(quoted).length - 1, 1);
    assert.ok(!quotedDraft.includes("“  “"), "already quoted dialogue does not acquire another wrapper");
    assert.ok(draft.includes(`onset ${(60 / fps).toFixed(3)}s; end ${(150 / fps).toFixed(3)}s`));
    assert.match(draft, /2\.002–6\.006秒/);
    assert.match(draft, /voice-over.*delivery: 缓慢/);
    assert.equal((draft.match(/绝对无台词/g) || []).length, 1, "only shot A is silent");
    assert.match(draft, /Continuation: the previously cued line/);
});

test("sort known marks including zero, keep unknowns stable, never infer an authored end from a different or missing Shot", () => {
    const source = { utterances: [
        { text: "未知1", start: { shotId: "B", localFrame: null } },
        { text: "后说", start: { shotId: "B", localFrame: 24 }, end: { shotId: "missing", localFrame: 36 } },
        { text: "未知2", start: { shotId: "B", localFrame: -1 } },
        { text: "先说", start: { shotId: "B", localFrame: 0 }, end: { shotId: "B", localFrame: 0 } },
    ] };
    const [, b] = projectWriterDialogue(source, shots, 24);
    assert.deepEqual(b.dialogues.map(d => [d.text, d.startSec, d.endSec]), [
        ["先说", 2, undefined], ["后说", 3, undefined], ["未知1", undefined, undefined], ["未知2", undefined, undefined],
    ]);
});

test("legacy dialogue fallback is per Shot; canonical lines and their legacy mirrors do not double up", () => {
    const source = { utterances: [{ text: "我在。", start: { shotId: "A" } }] };
    const plan = projectWriterDialogue(source, [
        { ...shots[0], dialogues: [{ text: "我在。" }] },
        { ...shots[1], dialogues: [{ text: " 第一行 ", speaker: "甲" }, { text: "第二行", speaker: "乙" }] },
    ], 24);
    assert.deepEqual(plan.map(s => s.dialogues.map(d => d.text)), [["我在。"], [" 第一行 ", "第二行"]]);
});

test("breath and final syllable are budgeted; three unscheduled lines accumulate, estimates never mutate or gate", () => {
    const line = "一二三四五六七八九十甲乙";
    const shot = { startSec: 0, endSec: 9, dialogues: ["甲", "乙", "丙"].map(speaker => ({ text: line, speaker })) };
    const before = JSON.stringify(shot);
    const warnings = writerDialogueWarnings([shot]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /第 3 句（丙）.*估算需 3.17 秒.*延长镜头或移动整句/);
    assert.deepEqual(writerDialogueWarnings([{ ...shot, endSec: 10 }]), []);
    assert.equal(JSON.stringify(shot), before);
    const base = { startSec: 0, endSec: 3.5, dialogues: [{ text: line }] };
    assert.deepEqual(writerDialogueWarnings([base]), []);
    assert.equal(writerDialogueWarnings([{ ...base, dialogues: [{ text: line, delivery: "一字一顿" }] }]).length, 1);
    assert.equal(writerDialogueWarnings([{ ...base, dialogues: [{ text: "美梦", startSec: 3.15 }] }]).length, 1);
});
