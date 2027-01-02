import test from "node:test";
import assert from "node:assert/strict";
import { clipDialogueWarnings, dialogueRepeatWarnings, verifyWrittenSpeech } from "./clip-dialogue-window.js";

test("不能用镜内动作说明替代第二句发声，也不能重复第一句", () => {
    const shots = [{ dialogues: [{ text: "建大棚？" }] }, { dialogues: [{ text: "好，天亮了。" }] }];
    const draft = "detailed_description:\n[Shot 1] <d>[Chinese] 建大棚？</d>\n[Shot 2] 好，天亮了。";
    assert.throws(() => verifyWrittenSpeech(draft + "\noverall_soundscape:\n<d>好，天亮了。</d>", shots), /CLIP_DIALOGUE_MISMATCH/);
    assert.throws(() => verifyWrittenSpeech(draft + "<d>建大棚？</d>", shots), /CLIP_DIALOGUE_MISMATCH/);
    verifyWrittenSpeech(draft + "<d>[Chinese] 好，</d><d>[Chinese] 天亮了。</d>", shots);
    const punctuation = draft + "<d>[Chinese] 好,天亮了。</d>\noverall_soundscape:\nAmbient.";
    assert.equal(verifyWrittenSpeech(punctuation, shots), punctuation.replace("好,天亮了。", "好，天亮了。"));
});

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

test("静态检查拦截正文中同一句对白超出剧本预期次数", () => {
    const s = source(line("u", "既然知罪，就把龙宫财宝还给百姓", shot("a", 10), shot("a", 90)));
    const prompt = "detailed_description:/n<Subject 1> says: <d>[Chinese] 既然知罪，就把龙宫财宝还给百姓</d>\n"
        + "<Subject 1> says again: <d>[Chinese] 既然知罪，就把龙宫财宝还给百姓</d>";
    const warnings = dialogueRepeatWarnings(prompt, s, "clip-1");
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].code, "DIALOGUE_REPEATED");
    assert.match(warnings[0].message, /出现 2 次，正式剧本预期 1 次/);
    const clean = "detailed_description:\n<Subject 1> says: <d>[Chinese] 既然知罪，就把龙宫财宝还给百姓</d>\n";
    assert.deepEqual(dialogueRepeatWarnings(clean, s, "clip-1"), []);
});

test("formal ordinals, coupled speaker and the original long line survive warnings without exposing internal ids as text", () => {
    const utterance = { ...line("UTT:opaque:1", "我还没有想到为什么这扇门永远打不开。".repeat(9), shot("c", 10), shot("c", 60), "轻声"),
        speakerSubjectId: "SUB_X", voiceover: true };
    const s = { ...source(utterance, utterance), shots: [{ id: "c", story_order: 20, duration_frames: 100 }, { id: "a", story_order: 10, duration_frames: 100 }, { id: "b", story_order: 15, duration_frames: 100 }],
        subject_registry: [{ id: "SUB_X", entityRef: { id: "X", kind: "character" } }], character_registry: [{ id: "X", name: "林舟" }] };
    const warnings = clipDialogueWarnings(s, "clip-2");
    assert.equal(warnings.length, 1);
    const warning = warnings[0], detail = warning.dialogue!;
    assert.match(warning.message, /第3镜（本段第1镜） · 林舟（画外音\/OS）/);
    assert.match(warning.message, /时窗只有 2\.00 秒，估算需/);
    assert.ok(warning.message.includes(utterance.text));
    assert.ok(!warning.message.includes(utterance.id));
    assert.equal(detail.utteranceId, utterance.id);
    assert.deepEqual(detail.shots, [{ shotId: "c", shotNumber: 3, shotInClip: 1 }]);
    assert.equal(detail.clipNumber, 2);
    assert.equal(detail.availableSeconds, 2);
    assert.ok(detail.estimatedSeconds! > 2 && detail.estimatedSeconds! < 180);
});

test("one shared sentence spanning two shots is one warning, different utterance IDs are not collapsed", () => {
    const first = { ...line("same1", "为什么还没有打开门？", shot("a", 98), shot("b", 8)), speakerName: "甲" };
    const second = { ...line("same2", first.text, shot("b", 20), shot("b", 28)), speakerSubjectId: "unresolved" };
    const s = source(first, second);
    const warnings = clipDialogueWarnings(s, "clip-1");
    assert.equal(warnings.length, 2);
    assert.deepEqual(warnings.map(row => row.dialogue!.utteranceId), ["same1", "same2"]);
    assert.deepEqual(warnings[0].dialogue!.shots.map(row => row.shotNumber), [1, 2]);
    assert.match(warnings[0].message, /第1–2镜 · 甲/);
    assert.match(warnings[1].message, /第2镜 · 说话人未登记/);
    assert.equal(warnings[1].dialogue!.speakerSubjectId, "unresolved");
    assert.equal(warnings[1].dialogue!.text, first.text);
    assert.doesNotMatch(warnings[1].message, /unresolved/);
});

test("Shot.dialogues supersedes stale legacy utterances for pacing and repeat checks", () => {
    const legacyUtterance = line("u1", "为什么突然有种被锁死的感觉……这股力量不对，本宫逃得掉吗？", shot("b", 0), shot("b", 100), "内心独白，压抑急促");
    const s = {
        fps_num: 25, fps_den: 1,
        shots: [
            { id: "a", duration_frames: 100 },
            { id: "b", duration_frames: 100, dialogues: [{ speaker: "旁白", text: "为什么突然有种被锁死的感觉？" }],
                utterance_refs: [{ utteranceId: "u1", localStartFrame: 0, localEndFrame: 100 }] },
            { id: "c", duration_frames: 100 },
        ],
        segments: [{ id: "clip-1", shot_ids: ["a", "b"] }, { id: "clip-2", shot_ids: ["c"] }],
        utterances: [legacyUtterance],
    };
    assert.deepEqual(clipDialogueWarnings(s, "clip-1"), [], "legacy text/window from a superseded utterance is not a tight window");
    const prompt = "detailed_description:/n<d>[Chinese] 为什么突然有种被锁死的感觉？</d>\n";
    assert.deepEqual(dialogueRepeatWarnings(prompt, s, "clip-1"), [], "expected dialogue comes from Shot.dialogues");
    assert.equal(dialogueRepeatWarnings(prompt + "<d>[Chinese] 为什么突然有种被锁死的感觉？</d>", s, "clip-1").length, 1);

});
