import assert from "node:assert/strict";
import test from "node:test";
import {
    activeReviewNotes,
    collectReviewNotes,
    FINAL_REVIEW_NOTES_KEY,
    formatReviewFocus,
    parseReviewNotes,
    reviewNotesByShot,
    type FinalReviewNote,
} from "./studio-final-review-notes";
import type { FinalPreviewShot } from "./studio-final-preview";

const shot = (key: string, no: number, videoKey = "", segmentIndex = 0): FinalPreviewShot => ({
    key, id: key, no, start: 0, end: 1, sec: 1,
    segmentIndex, clipKey: "", videoKey, clipLocalStart: 0, clipStart: 0, clipEnd: 0, clipDuration: 0,
    framing: "", movement: "", visual: "", action: "", imagePrompt: "", description: "", dialogue: "", speaker: "",
});

test("成片修改意见：只读合法条目，脏数据不编造", () => {
    assert.deepEqual(reviewNotesByShot(null), {});
    assert.deepEqual(reviewNotesByShot({ 1: "x" }), {});
    assert.deepEqual(reviewNotesByShot([
        null, "bad", { text: "缺 shotId" }, { shotId: "a", text: 12 },
        { shotId: "b", text: "" }, { shotId: "c", text: "  要改运镜  " },
    ]), { c: "  要改运镜  " });
    assert.equal(FINAL_REVIEW_NOTES_KEY, "finalReviewNotes");
});

test("成片修改意见：过滤空白、按镜号排序、用镜 key 标识", () => {
    const shots = [shot("s1", 1), shot("s2", 2), shot("s3", 3)];
    const notes = collectReviewNotes(shots, { s3: " 加快节奏 ", s1: "  ", s2: "改近景" }, "2026-01-01T00:00:00Z");
    assert.deepEqual(notes, [
        { shotId: "s2", no: 2, text: "改近景", at: "2026-01-01T00:00:00Z" },
        { shotId: "s3", no: 3, text: "加快节奏", at: "2026-01-01T00:00:00Z" },
    ]);
});

test("成片修改意见：落库时带上写入时的段视频身份（输入时优先，回退当前镜）", () => {
    const shots = [shot("s1", 1, "log-new"), shot("s2", 2, "")];
    const notes = collectReviewNotes(shots, { s1: "改运镜", s2: "删旁白" }, "t", { s1: "log-old" });
    assert.deepEqual(notes.map((n) => [n.shotId, n.videoKey]), [["s1", "log-old"], ["s2", undefined]]);
    const fallback = collectReviewNotes([shot("s1", 1, "log-new")], { s1: "改运镜" }, "t");
    assert.equal(fallback[0].videoKey, "log-new");
});

test("成片修改意见：段视频重新生成后，对旧视频写的意见判为过期", () => {
    const raw = [
        { shotId: "s1", no: 1, text: "旧视频的运镜意见", at: "t1", videoKey: "log-old" },
        { shotId: "s2", no: 2, text: "另一段意见", at: "t2", videoKey: "log-b" },
        { shotId: "s3", no: 3, text: "无身份的老意见", at: "t3" },
        { shotId: "s4", no: 4, text: "已删镜的意见", at: "t4", videoKey: "log-x" },
    ];
    const parsed = parseReviewNotes(raw);
    assert.equal(parsed.s1.at, "t1");
    const shots = [shot("s1", 1, "log-new"), shot("s2", 2, "log-b"), shot("s3", 3, "log-c")];
    const { active, staleIds } = activeReviewNotes(parsed, shots);
    // s1 的视频换了 → 过期；s2 身份一致保留；s3 老数据没身份 → 不臆断，保留；s4 不在时间轴 → 不在这里判过期。
    assert.deepEqual(staleIds, ["s1"]);
    assert.deepEqual(Object.keys(active).sort(), ["s2", "s3", "s4"]);
    assert.equal(active.s1, undefined);
});

test("成片修改意见：该段还没有视频时不判过期", () => {
    const parsed = parseReviewNotes([{ shotId: "s1", no: 1, text: "意见", at: "t", videoKey: "log-old" }]);
    assert.deepEqual(activeReviewNotes(parsed, [shot("s1", 1, "")]).staleIds, []);
});

test("成片修改意见：已删除的镜不会残留旧批注", () => {
    const notes = collectReviewNotes([shot("s1", 1)], { s1: "保留", gone: "已删镜的意见" }, "t");
    assert.deepEqual(notes.map((n) => n.shotId), ["s1"]);
});

test("成片修改意见：给导演的 focus 逐镜列清并要求写回制作稿", () => {
    assert.equal(formatReviewFocus([]), "");
    const notes: FinalReviewNote[] = [
        { shotId: "s2", no: 2, text: "改近景", at: "t" },
        { shotId: "s5", no: 5, text: "删旁白", at: "t" },
    ];
    const focus = formatReviewFocus(notes);
    assert.match(focus, /共 2 条/);
    assert.match(focus, /第 2 镜：改近景/);
    assert.match(focus, /第 5 镜：删旁白/);
    assert.match(focus, /写回制作稿/);
});
