import assert from "node:assert/strict";
import test from "node:test";
import { extractClipDialogues, planLinePatches, auditSegment, sourceLinesForSegment } from "./production-lines.js";

// EP4 回归真值（活体只读对账素材）：本地 fixture 镜像第4章一段的源稿与 Clip 语义正文形态，
// 验收口径与活体一致——源稿 9 句新词在源稿与 Clip 全在、旧词归零时逐段 consistent:true；
// Clip 层手改一句后该段 consistent:false 且指出差句。
const NEW_LINE = "谁敢动龙背，我便先动谁。";
const OLD_LINE = "谁敢上龙背，我便弄死谁。";

function ep4LikeSource() {
    return {
        shots: [
            { id: "SH1", duration_frames: 96, dialogues: [{ speaker: "陆沉", text: NEW_LINE }], sourceQuote: `他说：「${NEW_LINE}」`, videoPrompt: `陆沉开口：${NEW_LINE}`, action: "陆沉护龙", utterance_refs: [] },
            { id: "SH2", duration_frames: 96, dialogues: [{ speaker: "陆沉", text: "退开。" }], utterance_refs: [{ utteranceId: "U_OS", role: "speaker", localStartFrame: 0, localEndFrame: 48, textStart: 0, textEnd: 5 }] },
        ],
        segments: [{ id: "SEG1", shot_ids: ["SH1", "SH2"] }],
        utterances: [
            { id: "U_OS", speakerName: "陆沉", text: "不能硬拼。", voiceover: true, start: { shotId: "SH2", localFrame: 0 }, end: { shotId: "SH2", localFrame: 48 } },
            { id: "U_OUT", speakerName: "陆沉", text: "退开。", voiceover: false, start: { shotId: "SH2", localFrame: 48 }, end: { shotId: "SH2", localFrame: 96 } },
        ],
    } as any;
}
const ep4ClipPrompt = `<Subject 1> says: <d>[Chinese] ${NEW_LINE}</d>\n<Subject 1> says: <d>[Chinese] 退开。</d>\n<Subject 1> thinks: <d>[Chinese] 不能硬拼。</d>`;

test("extractClipDialogues 完整标签提取并拒绝嵌套", () => {
    const ok = extractClipDialogues("x <d>[Chinese] 第一句</d> y <d>[Chinese]第二句</d>");
    assert.deepEqual(ok.lines, ["第一句", "第二句"]);
    assert.equal(ok.malformed, 0);
    const nested = extractClipDialogues("<d>[Chinese] 坏 <d>嵌套</d> 尾</d> <d>[Chinese] 好句</d>");
    assert.equal(nested.malformed, 1);
    assert.deepEqual(nested.lines, ["好句"]);
    for (const broken of ["<d>[Chinese] 残句", "孤立闭合</d>", "<d>[Chinese] </d>"]) {
        assert.deepEqual(extractClipDialogues(broken), { lines: [], malformed: 1 });
    }
});

test("EP4 回归：新词在源稿与 Clip 全在、旧词归零时 consistent:true", () => {
    const source = ep4LikeSource();
    const audit = auditSegment({ segment: source.segments[0], clipNumber: 1, source, clipPrompt: ep4ClipPrompt, oldText: OLD_LINE, newText: NEW_LINE });
    assert.equal(audit.consistent, true);
    assert.deepEqual(audit.missingInClip, []);
    assert.deepEqual(audit.extraInClip, []);
    assert.equal(audit.counts!.oldText, 0);
    assert.ok((audit.counts!.newText || 0) >= 2, "新词在 dialogues 与复述字段中应多处出现");
    // OS 独白在源稿侧标 os、不混入出声
    const lines = sourceLinesForSegment(source, source.segments[0]);
    assert.ok(lines.some((l) => l.kind === "os" && l.text === "不能硬拼。"));
});

test("EP4 回归：Clip 层手改一句后该段 consistent:false 并指出差句与 shotId", () => {
    const source = ep4LikeSource();
    const tampered = ep4ClipPrompt.replace(NEW_LINE, "谁敢碰龙背，我便先弄谁。");
    const audit = auditSegment({ segment: source.segments[0], clipNumber: 1, source, clipPrompt: tampered });
    assert.equal(audit.consistent, false);
    assert.ok(audit.missingInClip.some((m) => m.shotId === "SH1" && m.text === NEW_LINE));
    assert.ok(audit.extraInClip.some((t) => t.includes("谁敢碰龙背")));
});

test("planLinePatches spoken：唯一命中同步替换 sourceQuote/videoPrompt，旧词残留拒写", () => {
    const source = ep4LikeSource();
    const [hit] = planLinePatches(source, [{ shotId: "SH1", kind: "spoken", oldText: NEW_LINE, newText: "龙背之上，不许任何人碰。", speakerName: "陆沉" }]);
    assert.equal(hit.hit, "HIT");
    assert.equal(hit.status, "planned");
    assert.equal((hit.sourcePatch!.videoPrompt as string).includes("龙背之上，不许任何人碰。"), true);
    assert.equal((hit.sourcePatch!.sourceQuote as string).includes(NEW_LINE), false);

    const [miss] = planLinePatches(source, [{ shotId: "SH1", kind: "spoken", oldText: "不存在的台词。", newText: "x" }]);
    assert.equal(miss.hit, "MISS");
    assert.equal(miss.status, "rejected");

    const dup: any = structuredClone(source);
    dup.shots[0].dialogues.push({ speaker: "慕璃", text: NEW_LINE });
    const [amb] = planLinePatches(dup, [{ shotId: "SH1", kind: "spoken", oldText: NEW_LINE, newText: "y" }]);
    assert.equal(amb.hit, "AMBIGUOUS");
    assert.equal(amb.status, "rejected");

    const residue: any = structuredClone(source);
    residue.shots[0].visual = `画面：${NEW_LINE}`;
    const [rej] = planLinePatches(residue, [{ shotId: "SH1", kind: "spoken", oldText: NEW_LINE, newText: "z" }]);
    assert.equal(rej.status, "rejected");
    assert.match(rej.reason || "", /OLD_TEXT_REMAINS/);
});

test("planLinePatches os：帧窗越界拒写，且同 shot 已有出声行不覆盖", () => {
    const source = ep4LikeSource();
    source.shots[1].utterance_refs.push({ utteranceId: "U_OUT", role: "speaker", localStartFrame: 48, localEndFrame: 96, textStart: 0, textEnd: 3 });
    const [okRow] = planLinePatches(source, [{ shotId: "SH2", kind: "os", speakerName: "陆沉", newText: "先稳住气息。", localStartFrame: 96 - 48, localEndFrame: 96 }]);
    // 注意帧窗与出声行重叠由调用方负责选窗；计划层只保全行不删
    assert.equal(okRow.status, "planned");
    const texts = okRow.utterances!.map((u) => u.text);
    assert.ok(texts.includes("退开。"), "已有出声行须在同一 utterances 数组带回");
    assert.ok(texts.includes("先稳住气息。"));
    assert.ok(okRow.utterances!.some((u) => u.voiceover === true && u.speakerName === "陆沉" && !u.speakerSubjectId));

    const [bad] = planLinePatches(source, [{ shotId: "SH2", kind: "os", speakerName: "陆沉", newText: "越界。", localStartFrame: 0, localEndFrame: 999 }]);
    assert.equal(bad.status, "rejected");
    assert.match(bad.reason || "", /FRAME_WINDOW_INVALID/);
});

test("对白补丁不会用旧式 dialogues 覆盖 v2，也不会提交同镜竞争写入", () => {
    const source = { shots: [{ id: "S1", dialogues: [{ speaker: "甲", text: "原文" }] }] };
    const line = { shotId: "S1", kind: "spoken" as const, oldText: "原文", newText: "新文" };
    assert.match(planLinePatches({ ...source, prompt_assembly: { version: 2 } }, [line])[0].reason || "", /STRUCTURED_DIALOGUE_EDIT_REQUIRED/);
    const conflicting = planLinePatches(source, [line, { ...line, newText: "另一句" }]);
    assert.equal(conflicting.length, 2);
    assert.ok(conflicting.every(row => row.status === "rejected" && !row.sourcePatch));
});
