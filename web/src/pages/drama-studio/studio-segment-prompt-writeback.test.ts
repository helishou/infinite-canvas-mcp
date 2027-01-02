import assert from "node:assert/strict";
import test from "node:test";
import {
    selectCondensedSegmentPrompt,
    buildSegmentPromptPatch,
    SegmentPromptWritebackError,
    isSegmentPromptWritebackError,
    segmentPromptFailureLabel,
    segmentPromptWritebackRetry,
    assertCompleteH3SixSectionPrompt,
    assertManualSaveSixSectionPrompt,
} from "./studio-segment-prompt-writeback.js";
// 白名单真值在 canvas-agent/schemas 导出（edit-validation 本身不单独成包入口）：用它锁「合法 patch 可写、basePrompt 被拒」。
import { validateH3Edit } from "@basketikun/canvas-agent/schemas";

test("写回 patch 只含白名单字段：LLM 撰写与手动保存都不写 basePrompt", () => {
    const llm = buildSegmentPromptPatch("模型稿正文", false, "hash-1");
    assert.deepEqual(llm, { prompt: "模型稿正文", promptCustom: false, promptSourceHash: "hash-1" });
    assert.doesNotThrow(() => validateH3Edit(llm as Record<string, unknown>), "合法 patch 必须过后端白名单校验");

    const manual = buildSegmentPromptPatch("手写改写正文", true, "hash-2");
    assert.deepEqual(manual, { prompt: "手写改写正文", promptCustom: true, promptSourceHash: "hash-2" });
    assert.doesNotThrow(() => validateH3Edit(manual as Record<string, unknown>));

    const noHash = buildSegmentPromptPatch("正文", false, "");
    assert.deepEqual(noHash, { prompt: "正文", promptCustom: false });
    assert.equal("basePrompt" in llm || "basePrompt" in manual || "basePrompt" in noHash, false);
});

test("旧双轨写法 patch.basePrompt 被后端白名单拒绝（回归锁）", () => {
    assert.throws(
        () => validateH3Edit({ prompt: "x", promptCustom: false, basePrompt: "模型稿" }),
        /INVALID_CLIP_FIELD: patch\.basePrompt 不属于可编辑 Clip 配置/,
    );
});

test("写回失败保留正文并点明阶段，与模型失败文案可区分", () => {
    const err = new SegmentPromptWritebackError(new Error("HTTP 400 INVALID_CLIP_FIELD"), "已撰写正文");
    assert.equal(isSegmentPromptWritebackError(err), true);
    assert.match(err.message, /提示词已撰写成功，但写回画布失败/);
    assert.match(err.message, /无需重新调用模型/);
    assert.equal(err.promptText, "已撰写正文");
    const label = segmentPromptFailureLabel(err);
    assert.match(label, /写回失败/);
    assert.deepEqual(
        segmentPromptWritebackRetry(err, "seg-1"),
        { segmentId: "seg-1", promptText: "已撰写正文" },
        "重试写回只携带已撰写正文，不重调模型",
    );

    const modelErr = new Error("撰写超时");
    assert.equal(isSegmentPromptWritebackError(modelErr), false);
    assert.equal(segmentPromptFailureLabel(modelErr), "撰写失败：撰写超时");
    assert.equal(segmentPromptWritebackRetry(modelErr, "seg-1"), null);
});

test("写回重试保留原任务回执和源稿哈希，不降级成手动编辑", () => {
    const write = { promptWriteTaskId: "task-write-12", sourceHash: "source-before-edit" };
    const first = segmentPromptWritebackRetry(new SegmentPromptWritebackError(new Error("暂时断开"), "已撰写正文", write), "seg-12");
    assert.deepEqual(first, { segmentId: "seg-12", promptText: "已撰写正文", write });
    assert.deepEqual(
        segmentPromptWritebackRetry(new SegmentPromptWritebackError(new Error("源稿已改变"), first!.promptText, first!.write), "seg-12"),
        first,
        "再次失败不能把旧稿绑定到当前源稿或绕过原任务归属",
    );
});

test("assertCompleteH3SixSectionPrompt：残稿（含 [detailed_description_placeholder]）抛错拒绝写回，完整六段放行", () => {
    const complete = [
        "subject_definitions:\n<Subject 1> is 甲 in <Picture 1>",
        "summary:\n[Ref2VA] 甲撑伞。",
        "retention_analysis:\n<Picture 1> (shots): fully_preserved",
        "detailed_description:\n[Shot 1] 0.0-2.0s 甲撑伞",
        "overall_soundscape:\n雨声",
        "non_diegetic_music:\nN/A",
    ].join("\n\n");
    assert.equal(assertCompleteH3SixSectionPrompt(complete), complete);

    const draft = [
        "subject_definitions:\n<Subject 1> is the fallen seated woman",
        "summary:\n[Ref2VA] patterns dim and withdraw.",
        "retention_analysis:\nthe woman (Shot 1): partially_preserved",
        "[detailed_description_placeholder]",
    ].join("\n\n");
    assert.throws(() => assertCompleteH3SixSectionPrompt(draft), /PROMPT_INCOMPLETE_H3_SIX_SECTION: 缺段\[detailed_description,overall_soundscape,non_diegetic_music\] 占位符\[\[detailed_description_placeholder\]\]/, "残稿必须点名缺段与占位符并拒写回，调用方保留原提示词可重试");
});

test("assertManualSaveSixSectionPrompt：当前正文是六段式时手动摘要被拒，草稿自由段不受影响", () => {
    const complete = [
        "subject_definitions:\n<Subject 1> is 甲 in <Picture 1>",
        "summary:\n[Ref2VA] 甲撑伞。",
        "retention_analysis:\n<Picture 1> (shots): fully_preserved",
        "detailed_description:\n[Shot 1] 0.0-2.0s 甲撑伞",
        "overall_soundscape:\n雨声",
        "non_diegetic_music:\nN/A",
    ].join("\n\n");
    const summary309 = "雨夜官道，马车侧翻，众人惊呼，镜头缓推。".repeat(12).slice(0, 309);
    assert.throws(
        () => assertManualSaveSixSectionPrompt(complete, summary309),
        (error: any) => error.code === "PROMPT_INCOMPLETE_H3_SIX_SECTION" && Array.isArray(error.missing) && error.missing.length > 0,
        "六段式正式段手动存 309 字摘要必须被拒并带 code",
    );
    assert.equal(assertManualSaveSixSectionPrompt(complete, complete.replace("甲撑伞", "甲慢步撑伞")), complete.replace("甲撑伞", "甲慢步撑伞"), "六段完整新正文放行");
    assert.equal(assertManualSaveSixSectionPrompt("草稿自由文本", summary309), summary309, "草稿自由段不受六段闸影响");
    assert.equal(assertManualSaveSixSectionPrompt("", summary309), summary309, "当前无正文的段不受影响");
});

test("automatic shortening preserves explicit visual citations without adding absent slot numbers to manual drafts", () => {
    const short = ["subject_definitions:\nThe boat.", "summary:\nIt turns.", "retention_analysis:\nKeep <Picture 4>.",
        "detailed_description:\n[Shot 1] It drifts.", "overall_soundscape:\nWaves.", "non_diegetic_music:\nN/A"].join("\n");
    const original = short.replace("It turns.", "It turns. " + "The sun shines. ".repeat(10));
    const omitted = short.replace("<Picture 4>", "the hull");
    assert.equal(selectCondensedSegmentPrompt(original, omitted), original);
    assert.equal(selectCondensedSegmentPrompt(original, short), short);
    assert.equal(assertManualSaveSixSectionPrompt(original, omitted), omitted);
});
