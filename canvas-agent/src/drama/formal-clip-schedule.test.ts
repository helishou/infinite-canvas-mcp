import assert from "node:assert/strict";
import test from "node:test";
import { formalClipScheduleIssue, renderWriterClipSchedule, resyncClipPromptSchedule } from "./formal-clip-schedule.js";

const source = { fps_num: 24000, fps_den: 1001, segments: [{ id: "two", shot_ids: ["b", "a"] }, { id: "three", shot_ids: ["b", "a", "c"] }],
    shots: [{ id: "a", duration_frames: 72 }, { id: "b", duration_frames: 48 }, { id: "c", duration_frames: 24 }] };
const issue = (id: string, body: string) => formalClipScheduleIssue(source, id,
    "retention_analysis:\n[Shot 7] is only a reference here.\n\ndetailed_description:\n" + body + "\noverall_soundscape:\n[Shot 8] Wind.");
const two = "[Shot 1] 00:00.000–00:02.002 within this Clip. Frame as in [Shot 7].\n[Shot 2] At 00:02.002, covering 00:02.002–00:05.005 within this Clip.";
test("local timecodes follow ordered formal IDs and rational fps, independently of the source shot array", () => {
    assert.equal(issue("two", two), undefined);
    const three = two + "\n[Shot 3] 5.005–6.006s — Leave.";
    assert.equal(issue("two", three)?.code, "CLIP_SHOT_SCHEDULE_MISMATCH");
    assert.equal(issue("three", three), undefined);
    assert.ok(issue("three", two));
    assert.ok(issue("two", two.replace("[Shot 2]", "[Shot 1]")));
    for (const malformed of [
        two.replace("At 00:02.002", "At 00:02.100"),
        two.replace("covering 00:02.002", "covering 00:03.000"),
        two.replace("–00:05.005", "–00:04.005"),
        two.replace("–00:02.002", "–00:03.000"),
    ]) assert.ok(issue("two", malformed));
});

test("explicit timed cuts are compared to interior frame boundaries, including cuts without a numbered heading", () => {
    const exact = "At 2.002s, the shot hard-cuts to the door.";
    assert.equal(issue("two", exact), undefined);
    assert.ok(issue("two", exact.replace("2.002s", "2.052s")));
    assert.ok(issue("three", exact));
    assert.ok(issue("two", exact + " Cut at 4.004s to a third angle."));
    assert.equal(issue("two", "[Shot 1] Wait.\n[Shot 2] " + exact), undefined);
    assert.ok(issue("two", "[Shot 1] Wait.\n[Shot 2] At 1s, the camera cuts to a hand."));
    assert.ok(issue("three", "[Shot 1] Wait.\n[Shot 2] At 5.005s, the shot hard-cuts.\n[Shot 3] Leave."));
});
test("free-form prose, non-header Shot references, action timings and quoted dialogue are not shot structure", () => {
    assert.equal(issue("two", "Hold as in [Shot 9]. At 1s, she looks up.\nShot 7 is mentioned in the note."), undefined);
    assert.equal(issue("two", two + '\n<d>[English] Cut at 1s.\n[Shot 9] is the label.</d>'), undefined);
    assert.equal(issue("two", "Shot 1: Hold.\nShot 2: Turn."), undefined);
    assert.ok(issue("two", "Shot 1: Hold.\nShot 3: Turn."));
});

test("one-frame rounding tolerance: 7.833 vs 7.792 (188 vs 187 frames) passes, two frames off fails", () => {
    const src24 = { fps_num: 24, fps_den: 1, segments: [{ id: "seg", shot_ids: ["a", "b", "c"] }],
        shots: [{ id: "a", duration_frames: 60 }, { id: "b", duration_frames: 60 }, { id: "c", duration_frames: 67 }] };
    const body = "[Shot 1] 0–2.5s — First.\n[Shot 2] At 2.5s, covering 2.5–5s — Second.\n[Shot 3] covering 5–7.833s — Third.";
    // Official end is 187 frames (7.792s); prompt end 7.833 rounds to 188 — one frame of carry.
    assert.equal(formalClipScheduleIssue(src24, "seg", "detailed_description:\n" + body + "\noverall_soundscape:\nWind."), undefined);
    const twoOff = body.replace("5–7.833s", "5–7.875s"); // 189 frames: two off
    assert.ok(formalClipScheduleIssue(src24, "seg", "detailed_description:\n" + twoOff + "\noverall_soundscape:\nWind."));
});

test("writer fills only source-owned frame windows; quoted prose and unrelated sections survive byte for byte", () => {
    const text = "retention_analysis:\n[Shot 9] reference only\ndetailed_description:\nStyle.\n[Shot 1] <d>[Chinese] 你好🌧\n[Shot 7] Cut at 9s.</d>\n[Shot 2] At 3s, she turns.\noverall_soundscape:\n[Shot 8] music.";
    const rendered = renderWriterClipSchedule(source, "two", text);
    assert.equal(rendered, text.replace("[Shot 1] <d>", "[Shot 1] 0–2.002s — <d>").replace("[Shot 2] At", "[Shot 2] 2.002–5.005s — At"));
    assert.equal(renderWriterClipSchedule(source, "two", rendered), rendered, "recovery must not append times twice");
    assert.equal(formalClipScheduleIssue(source, "two", rendered), undefined);
    for (const bad of [
        text.replace("[Shot 2]", "[Shot 3]"),
        text.replace("[Shot 2] At", "[Shot 2] 2–4s At"),
        text.replace("[Shot 2] At", "[Shot 2]: 1–5s At"),
        text.replace("[Shot 2] At", "[Shot 2] from 1s to 5s At"),
        text.replace("At 3s, she turns.", ""),
        text.replace("At 3s, she turns", "At 3s, the camera cuts to a chair"),
        "detailed_description:\nTwo unaddressed paragraphs.",
    ]) assert.throws(() => renderWriterClipSchedule(source, "two", bad), /CLIP_SHOT_SCHEDULE_MISMATCH/);
    const single = { ...source, segments: [{ id: "one", shot_ids: ["b"] }] };
    assert.equal(renderWriterClipSchedule(single, "one", "detailed_description:\nWait.\noverall_soundscape:\nRain."),
        "detailed_description:\n[Shot 1] 0–2.002s — Wait.\noverall_soundscape:\nRain.");
    assert.equal(formalClipScheduleIssue(source, "two", "Two unaddressed paragraphs."), undefined, "ordinary human freeform is not model writeback");
});

test("resyncClipPromptSchedule moves only heading boundary timecodes onto resized Shot durations", () => {
    const src = { fps_num: 24, fps_den: 1, segments: [{ id: "seg", shot_ids: ["a", "b"] }],
        shots: [{ id: "a", duration_frames: 96 }, { id: "b", duration_frames: 48 }] };
    const prompt = "subject_definitions:\n<Subject 1> is the room.\n\ndetailed_description:\n"
        + "[Shot 1] 00:00.000-00:03.500.\nShe walks in at 1.2 seconds.\n<d>[Chinese] 你站住。</d>\n"
        + "[Shot 2] 00:03.500-00:05.500.\nShe turns.\n\noverall_soundscape:\nWind at 2s.";
    const resynced = resyncClipPromptSchedule(src, "seg", prompt);
    assert.equal(resynced, prompt
        .replace("[Shot 1] 00:00.000-00:03.500.", "[Shot 1] 00:00.000-00:04.000.")
        .replace("[Shot 2] 00:03.500-00:05.500.", "[Shot 2] 00:04.000-00:06.000."));
    assert.equal(formalClipScheduleIssue(src, "seg", resynced), undefined);
    assert.equal(resyncClipPromptSchedule(src, "seg", resynced), undefined, "already consistent prompts stay untouched");
});

test("resyncClipPromptSchedule keeps At/covering headings and follows shifted timed cuts", () => {
    const src = { fps_num: 24, fps_den: 1, segments: [{ id: "seg", shot_ids: ["a", "b", "c"] }],
        shots: [{ id: "a", duration_frames: 96 }, { id: "b", duration_frames: 72 }, { id: "c", duration_frames: 120 }] };
    const prompt = "detailed_description:\n[Shot 1] 00:00.000–00:03.500 within this Clip.\nAsk.\n"
        + "[Shot 2] At 00:03.500, covering 00:03.500–00:06.500 within this Clip.\nAnswer.\n"
        + "[Shot 3] At 00:06.500, covering 00:06.500–00:11.000 within this Clip.\nTurn.\n"
        + "At 00:06.500, the camera cuts to a close-up.\n\noverall_soundscape:\nWind.";
    const resynced = resyncClipPromptSchedule(src, "seg", prompt);
    assert.equal(resynced, prompt
        .replace("[Shot 1] 00:00.000–00:03.500 within", "[Shot 1] 00:00.000–00:04.000 within")
        .replace("[Shot 2] At 00:03.500, covering 00:03.500–00:06.500 within", "[Shot 2] At 00:04.000, covering 00:04.000–00:07.000 within")
        .replace("[Shot 3] At 00:06.500, covering 00:06.500–00:11.000 within", "[Shot 3] At 00:07.000, covering 00:07.000–00:12.000 within")
        .replace("At 00:06.500, the camera cuts", "At 00:07.000, the camera cuts"));
    assert.equal(formalClipScheduleIssue(src, "seg", resynced), undefined);
    assert.equal(resyncClipPromptSchedule(src, "seg", prompt.replace("[Shot 2]", "[Shot 3]")), undefined, "unmappable structure is left alone");
});
