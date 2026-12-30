import assert from "node:assert/strict";
import test from "node:test";
import { clipAuditScript, clipAuditActions, compareClipDialogue, finalDialoguePlan, finalDialogueRepairTargets } from "./clip-dialogue-audit.js";
import type { ClipTranscript } from "../runtime/subtitle-transcribe.js";

const at = (shotId: string, localFrame: number) => ({ shotId, localFrame });
const u = (id: string, text: string, start = at("a", 0), end = at("a", 50)) => ({ id, text, start, end });
const src = (...utterances: ReturnType<typeof u>[]) => ({ fps_num: 25, fps_den: 1,
    shots: [{ id: "a", duration_frames: 50 }, { id: "b", duration_frames: 50 }, { id: "c", duration_frames: 100 }],
    segments: [{ id: "ab", shot_ids: ["a", "b"] }, { id: "c", shot_ids: ["c"] }], utterances });
const script = (...lines: ReturnType<typeof u>[]) => clipAuditScript(src(...lines), "ab")!;
const w = (word: string, start: number, end: number, probability = 0.98) => ({ word, start, end, probability });
const tr = (...words: ReturnType<typeof w>[]): ClipTranscript => ({ words, durationSeconds: 4, warnings: [], text: "", storageKey: "video",
    noSpeechProbability: 0.05, language: "zh" });

test("uses Clip-relative frames, canonical lines once across cuts, exact full audio match and a legacy fallback", () => {
    const source = src(u("first", "等我，回来。", at("a", 37), at("b", 19)), u("next-clip", "邻段", at("c", 0), at("c", 24)));
    const a = clipAuditScript(source, "ab")!;
    assert.equal(a.length, 1);
    const r = compareClipDialogue(a, tr(w("等我", 1.48, 1.9), w("回来", 2.13, 2.65)));
    assert.equal(r.status, "matched");
    assert.deepEqual([r.lines[0].expectedStart, r.lines[0].expectedEnd, r.lines[0].heardStart, r.lines[0].heardEnd], [1.48, 2.76, 1.48, 2.65]);
    const old = src(); Object.assign(old.shots[1], { dialogues: [{ text: "Hello world" }] });
    const l = compareClipDialogue(clipAuditScript(old, "ab")!, tr(w("HELLO", 2, 2.4), w("World!", 2.5, 3)));
    assert.equal(l.status, "matched");
    assert.equal(l.lines[0].expectedStart, null);
    assert.deepEqual(clipAuditScript({ ...old, fps_num: 0 }, "ab"), undefined);
    assert.equal(compareClipDialogue([]).status, "inconclusive", "a silent plan alone is not output evidence");
});

test("recognised prefix ending at the media boundary, unmatched line and late onset have distinct evidence", () => {
    const result = compareClipDialogue(script(u("missing", "站住"), u("late", "跟着我"), u("tail", "别把我留下", at("b", 20), at("b", 50))),
        tr(w("跟着我", 1.0, 1.5), w("别把我", 3.5, 3.97)));
    assert.deepEqual(result.lines.map(l => [l.id, l.status]), [["missing", "suspected_omission"], ["late", "timing_mismatch"], ["tail", "suspected_truncation"]]);
    assert.equal(result.lines[0].heardStart, null);
    assert.deepEqual([result.lines[2].heardStart, result.lines[2].heardEnd], [3.5, 3.97]);
    assert.equal(result.status, "review");
});

test("low confidence, ambiguous partial wording and absent timestamps cannot prove an omission or a cut", () => {
    const s = script(u("1", "现在快走"));
    for (const transcript of [tr(), tr(w("现在", 3.6, 3.96, 0.2)), tr(w("现在", 1, 1.3)), tr(w("先快走", 0, 1)),
        { ...tr(w("现在快走", 0, 1)), noSpeechProbability: 0.91 },
        tr(w("现在快走", 1, 1)), tr(w("现在快走", -1, 1)), tr(w("现在快走", 0, 8))]) {
        assert.equal(compareClipDialogue(s, transcript).status, "inconclusive");
    }
    const cross = src(u("cross", "别把我留下", at("b", 43), at("c", 12)));
    assert.equal(compareClipDialogue(clipAuditScript(cross, "ab")!, tr(w("其他", 0, 1))).status, "inconclusive");
    assert.equal(compareClipDialogue(clipAuditScript(cross, "c")!, tr(w("其他", 0, 1))).status, "inconclusive");
});

test("one recording of a repeated line cannot clear both occurrences; prefer the authored time", () => {
    const r = compareClipDialogue(script(u("early", "回来"), u("late", "回来", at("b", 20), at("b", 45))),
        tr(w("别走", 0, 1), w("回来", 2.88, 3.8)));
    assert.deepEqual(r.lines.map(l => l.status), ["suspected_omission", "matched"]);
});


test("incoming cross-Clip dialogue referenced by an intermediate Shot is not silence and is not counted twice", () => {
    const s = src(u("spanning", "还没有说完", at("before", 20), at("c", 12)));
    Object.assign(s.shots[0], { utterance_refs: [{ utteranceId: "spanning" }], dialogues: [{ text: "还没有说完" }] });
    const lines = clipAuditScript(s, "ab")!;
    assert.equal(lines.length, 1);
    assert.equal(lines[0].id, "spanning");
    assert.equal(compareClipDialogue(lines).status, "inconclusive");
});

test("a whole-line match preserves its status and gives the guarded ASR interval to replay", () => {
    const s = script(u("1", "且慢，动手。", at("a", 0), at("b", 50)));
    const gapped = compareClipDialogue(s, tr(w("且慢", 0.2, 0.48), w("动手", 3.61, 3.88)));
    assert.equal(gapped.status, "review");
    assert.equal(gapped.lines[0].status, "matched");
    assert.equal(gapped.lines[0].heardText, "且慢 动手");
    assert.deepEqual(gapped.lines[0].reviewCues, [{ kind: "intra_line_gap", start: 0.48, end: 3.61 }]);

    // Same tokens at natural cadence; a single timestamp covering many characters cannot be subdivided.
    for (const transcript of [tr(w("且慢", 0.2, 0.48), w("动手", 0.64, 0.98)), tr(w("且慢动手", 0.2, 3.88))]) {
        const r = compareClipDialogue(s, transcript);
        assert.equal(r.status, "matched");
        assert.deepEqual(r.lines[0].reviewCues, []);
    }
    // The threshold is inclusive; the cue does not displace an existing authored-window mismatch.
    const boundary = (start: number) => compareClipDialogue(script(u("1", "且慢动手")), tr(w("且慢", 0, 0.5), w("动手", start, 2.8))).lines[0];
    assert.deepEqual(boundary(2.49).reviewCues, []);
    assert.equal(boundary(2.5).status, "timing_mismatch");
    assert.deepEqual(boundary(2.5).reviewCues, [{ kind: "intra_line_gap", start: 0.5, end: 2.5 }]);
    // Separating two scripted utterances isn't a within-line cue.
    const two = script(u("1", "且慢"), u("2", "动手", at("b", 40), at("b", 50)));
    assert.deepEqual(compareClipDialogue(two, tr(w("且慢", 0.2, 0.48), w("动手", 3.61, 3.88))).lines.map(l => l.reviewCues), [[], []]);
});

test("uncertain, partial, skipped and overlapping timing evidence cannot create review cues", () => {
    const s = script(u("1", "且慢动手", at("a", 0), at("b", 50)));
    for (const transcript of [
        tr(w("且慢", 0.2, 0.48, 0.2), w("动手", 3.61, 3.88)),
        tr(w("且慢", 0.2, 0.48, 0.5), w("动手", 3.61, 3.88)),
        { ...tr(w("且慢", 0.2, 0.48), w("动手", 3.61, 3.88)), noSpeechProbability: 0.91 },
        tr(w("且", 0.2, 0.48), w("慢动", 3.61, 3.88)), // partial prefix
        tr(w("且慢", 0.2, 0.48), w("另", -1, 2), w("动手", 3.61, 3.88)),
        tr(w("且", 0.2, 3.7), w("慢", 0.3, 0.48), w("动手", 3.61, 3.88)),
        tr(w("啊", 0, 3.7), w("且慢", 0.2, 0.48), w("动手", 3.61, 3.88)), // outside this line but covers the gap
    ]) assert.deepEqual(compareClipDialogue(s, transcript).lines[0].reviewCues, []);
});

test("reliable unaligned text prompts review without turning a matched line into an accusation", () => {
    const planned = script(u("1", "先别走"));
    const result = compareClipDialogue(planned, tr(w("先别走", 0.1, 0.8), w("去哪里", 2.5, 3.1)));
    assert.equal(result.status, "review");
    assert.equal(result.lines[0].status, "matched");
    assert.deepEqual(result.unmatchedSpeech, [{ start: 2.5, end: 3.1, text: "去哪里" }]);
    assert.deepEqual(compareClipDialogue(planned, tr(w("先别走", 0.1, 0.8), w("去哪里", 2.5, 3.1, 0.5))).unmatchedSpeech, []);
    assert.deepEqual(compareClipDialogue(planned, tr(w("先别走去哪里", 0.1, 0.8))).unmatchedSpeech, [],
        "never invent a separate playback interval for characters from the same recognized word");
    const cross = [...planned, { ...planned[0], id: "cross", crossBoundary: true }];
    assert.deepEqual(compareClipDialogue(cross, tr(w("先别走", 0.1, 0.8), w("去哪里", 2.5, 3.1))).unmatchedSpeech, [],
        "the extra-looking text may be continuation from another Clip");
    assert.equal(compareClipDialogue([], tr(w("去哪里", 2.5, 3.1))).status, "review");
});

 test("final dialogue offsets follow assembled Clip lengths, without stretching the authored dialogue", () => {
    const source = src(u("a1", "前句", at("a", 0), at("a", 25)), u("cross", "跨段说完", at("b", 25), at("c", 25)), u("c1", "后句", at("c", 25), at("c", 50)));
    const plan = finalDialoguePlan(source, [{targetId:"ab",duration:5},{targetId:"c",duration:3.5}])!;
    assert.deepEqual(plan.discrepancies, [{targetId:"ab",planned:4,assembled:5},{targetId:"c",planned:4,assembled:3.5}]);
    assert.equal(plan.duration,8.5);
    assert.deepEqual(plan.plan.map(l=>[l.id,l.expectedStart,l.expectedEnd]), [["a1",0,1],["cross",3,6],["c1",6,7]]);
    assert.equal(finalDialoguePlan(source,[{targetId:"c",duration:5},{targetId:"ab",duration:4}]),undefined);
    assert.equal(finalDialoguePlan(source,[{targetId:"ab",duration:0},{targetId:"c",duration:4}]),undefined);
});

test("planned silent Clips require actual audio evidence, and flag confident unexpected speech", () => {
    const unexpected = compareClipDialogue([], tr(w("重复台词", 1.2, 2.2)));
    assert.equal(unexpected.status, "review");
    assert.deepEqual(unexpected.unmatchedSpeech, [{ start: 1.2, end: 2.2, text: "重复台词" }]);
    assert.equal(compareClipDialogue([], tr()).status, "no_dialogue");
    assert.equal(compareClipDialogue([], tr(w("不清楚", 0.5, 1.1, 0.2))).status, "inconclusive");
    assert.equal(compareClipDialogue([], { ...tr(), text: "只有粗略文本" }).status, "inconclusive");
    assert.equal(compareClipDialogue([], { ...tr(), durationSeconds: 0 }).status, "inconclusive");
});
test("部分匹配的台词不会掩盖同一段里的额外朗读候选", () => {
    const planned = script(u("1", "也配来讨火"));
    // 与第 9 段真实 Whisper 结果同形：计划台词只匹配到句首，另有两个独立发声片段。
    const transcript = tr(
        w("他", 2.06, 2.62, 0.52), w("亲", 2.62, 2.90, 0.51), w("笑", 2.90, 3.16, 0.74),
        w("出", 3.16, 3.48, 0.98), w("声", 3.48, 4.02, 0.72),
        w("也配来", 4.78, 5.80, 0.90), w("逃", 5.80, 6.06, 0.81), w("火", 6.06, 6.64, 0.74),
        w("热", 9.82, 10.38, 0.94), w("狼", 10.38, 10.56, 0.81),
        w("正", 10.56, 11.04, 0.99), w("面", 11.04, 11.28, 0.99),
    );
    const report = compareClipDialogue(planned, { ...transcript, durationSeconds: 12 });
    assert.equal(report.lines[0].status, "inconclusive");
    assert.equal(report.status, "review");
    assert.equal(report.unmatchedSpeech.length, 2);
    assert.equal(report.unmatchedSpeech[0].text, "他 亲 笑 出 声");
    assert.match(report.unmatchedSpeech[1].text, /热 狼 正 面/);
});

test("a confirmed video-only archive cannot satisfy a required spoken line", () => {
    const silent: ClipTranscript = { ...tr(), audioTrack: "absent", noSpeechProbability: 1 };
    const report = compareClipDialogue(script(u("1", "出发")), silent);
    assert.equal(report.status, "review");
    assert.equal(report.lines[0].status, "suspected_omission");
    assert.match(report.lines[0].message, /没有音频流/);
    const plannedSilent = compareClipDialogue([], silent);
    assert.equal(plannedSilent.status, "no_dialogue");
    assert.match(plannedSilent.note, /没有音频流/);
    const cross = src(u("cross", "别把我留下", at("b", 43), at("c", 12)));
    assert.equal(compareClipDialogue(clipAuditScript(cross, "ab")!, silent).status, "inconclusive");
});

test("final review gives exact implicated Clip targets instead of retrying the whole episode", () => {
    const source=src(u("first","第一条",at("a",0),at("a",25)),u("second","第二条",at("c",0),at("c",25)));
    const timing=finalDialoguePlan(source,[{targetId:"ab",duration:4},{targetId:"c",duration:4}])!;
    const transcript={...tr(w("第一条",0.1,0.8),w("第二条",4.1,4.7),w("重复台词",6.2,7.1)),durationSeconds:8};
    const matched=compareClipDialogue(timing.plan,transcript);
    assert.equal(matched.status,"review");
    assert.deepEqual(finalDialogueRepairTargets(timing,matched),["c"]);
    const missing=compareClipDialogue(timing.plan,{...tr(w("第一条",0.1,0.8)),durationSeconds:8});
    assert.deepEqual(finalDialogueRepairTargets(timing,missing),["c"]);
});

test("unresolved line masks its possible continuation, not a distant unexpected phrase sharing a character", () => {
    const planned = script(u("1", "也配来讨火"));
    const report = compareClipDialogue(planned, { ...tr(w("也配来", 0.1, 0.9), w("逃", 0.9, 1.15), w("火", 1.15, 1.4),
        w("动作", 3, 3.4), w("火光", 3.4, 3.9)), durationSeconds: 4 });
    assert.equal(report.lines[0].status, "inconclusive");
    assert.deepEqual(report.unmatchedSpeech, [{ start: 3, end: 3.9, text: "动作 火光" }]);
    assert.equal(report.status, "review");
});

test("a whole planned line plus substantial weak unmatched speech is inconclusive, not a repair accusation", () => {
    const report = compareClipDialogue(script(u("1", "先别走")), tr(w("先别走", 0.1, 0.8), w("不清楚", 2.5, 3.1, 0.5)));
    assert.equal(report.lines[0].status, "matched");
    assert.deepEqual(report.unmatchedSpeech, []);
    assert.equal(report.status, "inconclusive");
    assert.match(report.note, /置信度不足/);
});

test("audio evidence tiers do not confuse planned silence, absent audio and uncertain ASR with human listening", () => {
    const planned=script(u("short","跪"));
    const unchecked=compareClipDialogue(planned);
    assert.equal(unchecked.assessment.state,"not_checked");
    assert.equal(unchecked.issues[0].certainty,"insufficient");
    assert.deepEqual([unchecked.issues[0].start,unchecked.issues[0].end],[null,null]);
    const absent=compareClipDialogue(planned,{...tr(),audioTrack:"absent"});
    assert.equal(absent.assessment.state,"verified_no_audio");
    assert.equal(absent.assessment.source,"ffprobe");
    assert.equal(absent.issues[0].kind,"missing_audio");
    assert.equal(absent.issues[0].certainty,"confirmed");
    assert.deepEqual([absent.issues[0].start,absent.issues[0].end],[0,4]);
    assert.equal(absent.assessment.humanListening,false);
    const silent=compareClipDialogue([],tr());
    assert.equal(silent.assessment.state,"no_dialogue_detected");
    assert.equal(silent.assessment.humanListening,false);
    const uncertain=compareClipDialogue(planned,tr());
    assert.equal(uncertain.assessment.state,"insufficient");
    assert.ok(uncertain.issues.every(i=>i.certainty==="insufficient"));
});

test("short one-character line is matched once; separate high-confidence repetition is a candidate, shared word is insufficient", () => {
    const planned=script(u("short","跪。"));
    const first=compareClipDialogue(planned,tr(w("跪",.12,.26)));
    assert.equal(first.assessment.state,"asr_matched");
    assert.deepEqual(first.issues,[]);
    const repeated=compareClipDialogue(planned,tr(w("跪",.12,.26),w("跪",2.6,2.77)));
    assert.equal(repeated.assessment.state,"asr_review");
    assert.deepEqual(repeated.issues.map(i=>[i.kind,i.certainty,i.start,i.end]),[["repeated_speech","suspected",2.6,2.77]]);
    const ambiguous=compareClipDialogue(planned,tr(w("跪跪",.12,.5)));
    assert.equal(ambiguous.assessment.state,"insufficient");
    assert.deepEqual(ambiguous.unmatchedSpeech,[]);
    assert.deepEqual(ambiguous.issues.map(i=>[i.kind,i.certainty,i.start,i.end]),[["uncertain_speech","insufficient",.12,.5]]);
});

test("literal action-readout candidates include exact local time; do not mislabel fuzzy homophones or another shot", ()=>{
    const source=src(u("short","剑修？"));
    Object.assign(source.shots[0],{action:"固定。她轻笑出声。"});
    Object.assign(source.shots[1],{visual:"环形气浪以她为心炸开"});
    const actions=clipAuditActions(source,"ab");
    assert.deepEqual(actions.map(a=>[a.shotId,a.start,a.end]),[["a",0,2],["b",2,4]]);
    const planned=clipAuditScript(source,"ab")!;
    const report=compareClipDialogue(planned,tr(w("剑修",.1,.3),w("固定",.4,.8),w("她轻笑出声",1.6,1.99),w("环形气浪以她为心炸开",3,3.9)),{actions});
    assert.deepEqual(report.issues.map(i=>[i.kind,i.certainty,i.start,i.end]),[
        ["action_readout","suspected",.4,.8],["action_readout","suspected",1.6,1.99],["action_readout","suspected",3,3.9]]);
    const wrong=compareClipDialogue(planned,tr(w("剑修",.1,.3),w("他亲笑出声",1,1.8),w("固定",3.1,3.8)),{actions});
    assert.deepEqual(wrong.issues.map(i=>i.kind),["extra_speech","extra_speech"]);
    const final=finalDialoguePlan(source,[{targetId:"ab",duration:4},{targetId:"c",duration:4}])!;
    assert.deepEqual(final.actions.map(a=>[a.shotId,a.start,a.end]),actions.map(a=>[a.shotId,a.start,a.end]));
});

test("issue windows stay on actual Clip clock and do not invent timing for invalid recognition", ()=>{
    const planned=script(u("1","等我回来",at("b",0),at("b",50)));
    const tail=compareClipDialogue(planned,tr(w("等我",3.5,4.08)));
    assert.equal(tail.issues[0].kind,"truncation");
    assert.deepEqual([tail.issues[0].start,tail.issues[0].end],[3.5,4]);
    const invalid=compareClipDialogue(planned,tr(w("等我",-1,1)));
    assert.equal(invalid.assessment.state,"insufficient");
    assert.ok(invalid.issues.every(i=>i.certainty==="insufficient"));
    const malformed=compareClipDialogue(planned,tr(w("等我回来",0,1,Number.NaN)));
    assert.equal(malformed.assessment.state,"insufficient");
});

test("short unaligned interjection remains a timestamped uncertainty without accusing repetition",()=>{
    const report=compareClipDialogue(script(u("one","跪")),tr(w("跪",.1,.3),w("啊",2.6,2.74)));
    assert.equal(report.assessment.state,"insufficient");
    assert.deepEqual(report.issues.map(i=>[i.kind,i.start,i.end]),[["uncertain_speech",2.6,2.74]]);
});
