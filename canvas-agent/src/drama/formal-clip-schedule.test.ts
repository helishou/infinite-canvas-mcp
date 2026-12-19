import assert from "node:assert/strict";
import test from "node:test";
import { formalClipScheduleIssue } from "./formal-clip-schedule.js";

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
