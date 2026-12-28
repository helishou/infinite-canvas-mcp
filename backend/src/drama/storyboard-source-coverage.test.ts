import assert from "node:assert/strict";
import test from "node:test";
import { episodeOwnsSource, sourceSpans, sourceMentionDiagnostics } from "./storyboard-source-coverage.js";
import { buildStoryboardBatches, buildDecisionPrompt, mergeDecisionReplies, type LayeredInput } from "./storyboard-layers.js";

const refs = { characterRefs: [{ id: "A", name: "老张" }, { id: "B", name: "老赵" }],
    propRefs: [{ id: "P", name: "合同" }], environments: [{ id: "ROOM", name: "会议室" }] };
const raw = (beats: Array<Record<string, unknown>>) => JSON.stringify({ scenes: [{ sceneName: "会议室", beats }] });
const beat = (quote: string, action: string, character_ids: string[] = [], prop_ids: string[] = []) => ({
    title: action, action, sourceQuote: quote, character_ids, prop_ids, offscreen_character_ids: [], seconds: 3,
});
const inputFor = (source: string): LayeredInput => ({
    ...refs, originalSource: source, chapterTitle: "第 1 集",
    chapterBody: "梗概中未包含老赵的反应。\n\n【小说原文】\n" + source,
});
function merge(source: string, beats: Array<Record<string, unknown>>) {
    const input = inputFor(source);
    return mergeDecisionReplies([{ batchIndex: 0, model: "mock", raw: raw(beats) }], buildStoryboardBatches(input), input);
}

test("source ownership requires a synthetic per-episode body or exclusive assigned chapter IDs", () => {
    const chapters = [{ id: "chapter-1", body: "老赵点头。"}];
    const own = { id: "E1", chapterIds: ["chapter-1"] };
    assert.equal(episodeOwnsSource("E1", chapters, [own, { id: "E2", chapterIds: ["chapter-2"] }]), true);
    assert.equal(episodeOwnsSource("E1", chapters, [own, { id: "E2", chapterIds: ["chapter-1"] }]), false);
    assert.equal(episodeOwnsSource("E1", chapters, [own, { id: "E2" }]), false);
    assert.equal(episodeOwnsSource("E1", chapters, undefined), false);
    assert.equal(episodeOwnsSource("E1", chapters, [{ ...own, chapterIds: ["chapter-1", "missing"] }]), false);
    assert.equal(episodeOwnsSource("E1", [{ id: "episode-source:E1", body: chapters[0].body }]), true);
    assert.equal(episodeOwnsSource("E1", [{ id: "episode-source:E2", body: chapters[0].body }]), false);
});

test("source scopes preserve all original bytes, including silent action beyond the old 1200 character limit", () => {
    const source = ("老张坐在会议室翻开合同。\n").repeat(100) + '老张说：“稍等。等我把话讲完。”\n老赵数着条款里的分红比例，也眉开眼笑。\n';
    const batches = buildStoryboardBatches(inputFor(source), { maxBatchChars: 50 });
    assert.ok(batches.length > 15);
    assert.equal(batches.map(b => b.bodyText).join(""), source);
    assert.ok(batches.every(b => b.originalSpan && source.slice(b.originalSpan.start, b.originalSpan.end) === b.originalSpan.text));
    assert.ok(sourceSpans(source, 20).some(span => span.text.includes('“稍等。等我把话讲完。”')), "quoted speech must not split inside quotation");
    const last = batches.at(-1)!;
    const prompt = buildDecisionPrompt(inputFor(source), last);
    assert.match(prompt.user, /老赵数着条款里的分红比例，也眉开眼笑/);
    assert.doesNotMatch(prompt.user, /梗概中未包含/);
    assert.match(prompt.system, /sourceQuote/);
    assert.match(prompt.system, /character_ids/);
    assert.match(prompt.system, /无对白角色/);
});

test("omitted silent action fails the textual coverage gate and an ambiguous literal name does not invent a binding", () => {
    const a = "老张掀开合同。", b = "老赵数着条款里的分红比例，也眉开眼笑。";
    const source = a + b;
    assert.throws(() => merge(source, [beat(a, "打开合同", ["A"], ["P"])]), /原文位置.*未覆盖.*老赵/);
    const corrected = merge(source, [beat(a, "打开合同", ["A"], ["P"]), beat(b, "老赵数着条款并微笑", ["B"])]);
    assert.deepEqual(corrected.scenes[0].beats.map(beat => beat.characterIds), [["A"], ["B"]]);
    assert.equal(corrected.scenes[0].environmentId, "ROOM");
    assert.deepEqual(sourceMentionDiagnostics({ start: 0, end: source.length, text: source }, corrected.scenes, 0, refs), []);
    const mentioned = "老张回想老赵的背影。";
    const result = merge(mentioned, [beat(mentioned, "老张回想往日的事", ["A"])]);
    const diagnostics = sourceMentionDiagnostics({ start: 0, end: mentioned.length, text: mentioned }, result.scenes, 0, refs);
    assert.equal(diagnostics[0].id, "B");
    assert.deepEqual(result.scenes[0].beats[0].characterIds, ["A"], "literal name reference is a review cue only");
    const speech = '老张说：“老赵已经走了。”';
    const speaker = merge(speech, [{ ...beat(speech, "老张开口", ["A"]), speaker: "老张", dialogue: "老赵已经走了。" }]);
    assert.deepEqual(sourceMentionDiagnostics({ start: 0, end: speech.length, text: speech }, speaker.scenes, 0, refs), []);
});

test("rejects guessed IDs, missing explicit classifications and fabricated, overlapping or out-of-order quotes", () => {
    const a = "老张翻开合同。", b = "老赵抬头。";
    assert.throws(() => merge(a, [beat(a, "翻开", ["老张"])]), /未登记 ID/);
    for (const field of ["character_ids", "prop_ids", "offscreen_character_ids"]) {
        const partial = beat(a, "翻开", ["A"], ["P"]);
        delete (partial as any)[field];
        assert.throws(() => merge(a, [partial]), /明确分类/);
    }
    assert.throws(() => merge(a, [{ ...beat(a, "翻开", ["A"]), offscreen_character_ids: ["A"] }]), /不能同时出镜/);
    assert.throws(() => merge(a, [beat("老张关上合同。", "翻开", ["A"])]), /原文锚点不在本批/);
    assert.throws(() => merge(a+b, [beat(b, "抬头", ["B"]), beat(a, "翻开", ["A"])]), /原文位置.*未覆盖/);
    assert.throws(() => merge(a+b, [beat(a, "翻开", ["A"]), beat(a+b, "接着抬头", ["A","B"])]), /原文锚点不在本批/);
});

test("identical actions at different source offsets are not de-duplicated as repeated model output", () => {
    const sentence = "老赵坐在会议室数着合同条款里的分红比例。\n";
    const input = inputFor(sentence.repeat(2));
    const batches = buildStoryboardBatches(input, { maxBatchChars: 20 });
    assert.equal(batches.length, 2);
    const result = mergeDecisionReplies(batches.map(batch => ({ batchIndex: batch.index, model: "mock", raw: raw([beat(batch.bodyText.trim(), "数条款并笑", ["B"], ["P"])]) })), batches, input);
    assert.equal(result.scenes[0].beats.length, 2);
    assert.equal(result.fullEpisodeReply, false);
});
