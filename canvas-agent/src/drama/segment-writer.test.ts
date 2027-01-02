/**
 * 一镜多句台词保真单测：buildSegmentDraft / buildSegmentWriterPrompt
 * 必须把同一镜头的 2–3 句台词逐句写进素材稿，而不是只取第一句。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { buildH3SixSectionCondensePrompt, buildSegmentDraft, buildSegmentWriterPrompt, restoreQuotedDialogueLines, validateH3SixSectionPrompt, writerPictureLegend, writerSpeechIssue, writerQualityWarnings, cleanWrittenPrompt, validH3Condensation, type SegmentWriterShot } from "./segment-writer.js";

const shot = (overrides: Partial<SegmentWriterShot> = {}): SegmentWriterShot => ({
    startSec: 0,
    endSec: 3,
    visual: "雪夜街道，主角撑伞远去",
    camera: "缓慢推镜",
    ...overrides,
});

const draftOf = (shots: SegmentWriterShot[]) => buildSegmentDraft(shots);
const linesOf = (draft: string) => draft.split("\n").filter(line => line.startsWith("台词："));

test("buildSegmentDraft：一镜三句台词逐句一行，全部保留且顺序不变", () => {
    const draft = draftOf([shot({
        dialogues: [
            { text: "第一句台词", speaker: "甲" },
            { text: "第二句台词", speaker: "乙" },
            { text: "第三句台词", speaker: "甲" },
        ],
    })]);
    assert.deepEqual(linesOf(draft), [
        "台词：甲：“第一句台词”",
        "台词：乙：“第二句台词”",
        "台词：甲：“第三句台词”",
    ]);
    assert.ok(!draft.includes("绝对无台词"), "有多句台词时不写「绝对无台词」");
});

test("buildSegmentDraft：一镜两句台词同样全进，单条 dialogue 兼容路径输出不变", () => {
    const multi = draftOf([shot({
        dialogues: [{ text: "你回来了。", speaker: "妻" }, { text: "我回来了。", speaker: "夫" }],
    })]);
    assert.deepEqual(linesOf(multi), ["台词：妻：“你回来了。”", "台词：夫：“我回来了。”"]);

    const single = draftOf([shot({ dialogue: "我等你", speaker: "甲" })]);
    assert.deepEqual(linesOf(single), ["台词：甲：“我等你”"], "旧单条路径逐字输出保持原样");
});

test("buildSegmentDraft：无台词才写「绝对无台词」；dialogues 优先且忽略空文本", () => {
    assert.deepEqual(linesOf(draftOf([shot()])), ["台词：绝对无台词"]);
    const mixed = draftOf([shot({
        dialogue: "旧单条",
        speaker: "旧人",
        dialogues: [
            { text: "逐字第一句", speaker: "甲" },
            { text: "   ", speaker: "乙" },
            { text: "逐字第三句" },
        ],
    })]);
    assert.deepEqual(linesOf(mixed), ["台词：甲：“逐字第一句”", "台词：“逐字第三句”"]);
    assert.ok(!mixed.includes("旧单条"), "存在有效 dialogues 时不回退到单条字段，避免重复输出");
});

test("buildSegmentDraft：多镜各镜台词独立成行，不串台、不截尾", () => {
    const draft = draftOf([
        shot({ startSec: 0, endSec: 2, dialogues: [{ text: "镜一一", speaker: "甲" }, { text: "镜一二", speaker: "乙" }] }),
        shot({ startSec: 2, endSec: 4, dialogues: [{ text: "镜二一", speaker: "丙" }, { text: "镜二二", speaker: "丁" }, { text: "镜二三", speaker: "丙" }] }),
    ]);
    assert.deepEqual(linesOf(draft), [
        "台词：甲：“镜一一”",
        "台词：乙：“镜一二”",
        "台词：丙：“镜二一”",
        "台词：丁：“镜二二”",
        "台词：丙：“镜二三”",
    ]);
    assert.equal(draft.match(/0\.0–2\.0秒/g)?.length, 1);
    assert.equal(draft.match(/2\.0–4\.0秒/g)?.length, 1);
});

test("buildSegmentWriterPrompt：缺省输出 H3 六段式，素材稿台词仍逐字进来", () => {
    const { system, user } = buildSegmentWriterPrompt({
        index: 0,
        count: 1,
        title: "第一段",
        totalSec: 3,
        shots: [shot({
            dialogues: [
                { text: "第一句台词", speaker: "甲" },
                { text: "第二句台词", speaker: "乙" },
                { text: "第三句台词", speaker: "甲" },
            ],
        })],
    });
    assert.match(system, /MiniMax H3 reference-to-video/);
    for (const section of [
        "subject_definitions:",
        "summary:",
        "retention_analysis:",
        "detailed_description:",
        "overall_soundscape:",
        "non_diegetic_music:",
    ]) {
        assert.ok(user.includes(section), `缺省 user 应包含六段名 ${section}`);
    }
    assert.ok(!user.includes("【视觉与首帧】"), "缺省不再输出旧素材稿栏目");
    const draftSection = user.slice(user.indexOf("SOURCE DRAFT"));
    assert.deepEqual(linesOf(draftSection), [
        "台词：甲：“第一句台词”",
        "台词：乙：“第二句台词”",
        "台词：甲：“第三句台词”",
    ], "多句台词全部进入 writer 提示词，一句都不能丢");
});

test("buildSegmentWriterPrompt：显式 material 才走旧中文素材稿模板（不再是默认）", () => {
    const { system, user } = buildSegmentWriterPrompt({
        index: 0,
        count: 1,
        title: "第一段",
        totalSec: 3,
        outputFormat: "material",
        shots: [shot({ dialogues: [{ text: "第一句台词", speaker: "甲" }] })],
    });
    assert.match(system, /分镜导演兼表演指导/);
    assert.ok(user.includes("【视觉与首帧】"), "显式 material 保留旧模板");
    const draftSection = user.slice(user.indexOf("【本段素材稿】"));
    assert.deepEqual(linesOf(draftSection), ["台词：甲：“第一句台词”"]);
});

test("validateH3SixSectionPrompt：完整六段（含 non_diegetic_music=N/A 短正文）通过", () => {
    const ok = [
        "subject_definitions:\n<Subject 1> is 甲 in <Picture 1>",
        "summary:\n[Ref2VA] 甲撑伞。",
        "retention_analysis:\n<Picture 1> (shots): fully_preserved",
        "detailed_description:\n[Shot 1] 0.0-2.0s 甲撑伞",
        "overall_soundscape:\n雨声",
        "non_diegetic_music:\nN/A",
    ].join("\n\n");
    assert.deepEqual(validateH3SixSectionPrompt(ok), { ok: true });
});

test("validateH3SixSectionPrompt：用户实测残稿（尾随 [detailed_description_placeholder]）判失败且点名缺段", () => {
    // 复刻 2026-12-12 第4集第14/14段模型原文：前三段完整，第四段只剩占位符字面，后三段整段缺失。
    const bad = [
        "subject_definitions:\n<Subject 1> is the fallen seated woman",
        "summary:\n[Ref2VA] patterns dim and withdraw.",
        "retention_analysis:\nthe woman (Shot 1): partially_preserved, fixed identity",
        "[detailed_description_placeholder]",
    ].join("\n\n");
    const r = validateH3SixSectionPrompt(bad);
    assert.equal(r.ok, false);
    if (!r.ok) {
        assert.deepEqual(r.placeholders, ["[detailed_description_placeholder]"]);
        assert.deepEqual(r.missing, ["detailed_description", "overall_soundscape", "non_diegetic_music"]);
        assert.match(r.error, /PROMPT_INCOMPLETE_H3_SIX_SECTION/);
    }
});

test("validateH3SixSectionPrompt：六段名齐全但某段正文为空判失败；裸 *_placeholder 字面同样判失败", () => {
    const emptySection = [
        "subject_definitions:\nS1",
        "summary:\n[Ref2VA] x",
        "retention_analysis:\nR",
        "detailed_description:\n\noverall_soundscape:\n雨声\nnon_diegetic_music:\nN/A",
    ].join("\n\n");
    const r1 = validateH3SixSectionPrompt(emptySection);
    assert.equal(r1.ok, false);
    if (!r1.ok) assert.deepEqual(r1.missing, ["detailed_description"]);

    const bare = emptySection.replace("detailed_description:\n", "detailed_description:\ndetailed_description_placeholder\n");
    const r2 = validateH3SixSectionPrompt(bare);
    assert.equal(r2.ok, false);
    if (!r2.ok) assert.ok(r2.placeholders.includes("detailed_description_placeholder"), "裸占位符字面必须被点名");
});

test("buildSegmentWriterPrompt：六段式模板明文禁止 *_placeholder 并要求一次写完六段", () => {
    const { user } = buildSegmentWriterPrompt({ index: 13, count: 14, title: "古床内室", totalSec: 5, shots: [shot()] });
    assert.ok(user.includes("*_placeholder"), "模板须禁止输出任何 *_placeholder 字面");
    assert.ok(user.includes("[detailed_description_placeholder]"), "模板须点名实测过的占位符字面");
    assert.ok(/all six sections/i.test(user), "模板须要求一次写完全部六段");
});

// ==== 分镜可拍性字段必须进素材稿，否则等于白生成 ====
test("素材稿带出 action / imagePrompt / videoPrompt / sourceQuote", () => {
    const draft = buildSegmentDraft([{
        startSec: 0, endSec: 5,
        visual: "崇良拨开人群走到告示墙前",
        camera: "推",
        action: "揭下告示转身",
        imagePrompt: "崇良正面偏左站位，右手捏住黄纸下缘，正午顶光",
        videoPrompt: "0-2 秒拨开人群，2-5 秒揭榜",
        sourceQuote: "崇良一把揭下悬赏告示",
    }]);
    assert.ok(draft.includes("动作：揭下告示转身"), "动作必须进素材稿");
    assert.ok(draft.includes("起幅：崇良正面偏左站位"), "起幅画面必须进素材稿");
    assert.ok(draft.includes("镜内运动：0-2 秒拨开人群"), "镜内运动必须进素材稿");
    assert.ok(draft.includes("原文依据：崇良一把揭下悬赏告示"), "原文依据必须进素材稿");
});

test("缺少可拍字段时不输出空标签，只留画面与运镜", () => {
    const draft = buildSegmentDraft([{ startSec: 0, endSec: 4, visual: "崇良揭榜", camera: "固定" }]);
    assert.ok(draft.includes("运镜：固定"));
    assert.ok(draft.includes("画面：崇良揭榜"));
    assert.ok(!draft.includes("动作："));
    assert.ok(!draft.includes("起幅："));
    assert.ok(!draft.includes("镜内运动："));
    assert.ok(!draft.includes("原文依据："));
});

test("可拍字段与台词共存：台词逐字保留，不被新字段挤掉", () => {
    const draft = buildSegmentDraft([{
        startSec: 0, endSec: 6,
        visual: "崇良站在告示墙前",
        imagePrompt: "正午顶光，人群虚化",
        dialogues: [{ text: "我揭了这榜", speaker: "崇良" }, { text: "你当真要去？", speaker: "路人" }],
    }]);
    assert.ok(draft.includes("起幅：正午顶光"));
    assert.ok(draft.includes("台词：崇良：“我揭了这榜”"));
    assert.ok(draft.includes("台词：路人：“你当真要去？”"));
});

test("撰写期把尾帧首状态锚点写进三章节义务，且禁止编造尾帧 Picture 编号", () => {
    const { user } = buildSegmentWriterPrompt({
        index: 1, count: 2, title: "第二段", totalSec: 5, shots: [shot()],
        tailFrameReference: true,
    });
    assert.match(user, /nothing is appended at generation time/);
    assert.match(user, /subject_definitions:[\s\S]*inherits the previous segment's ending pose/);
    assert.match(user, /retention_analysis:[\s\S]*partial-preservation entry/);
    assert.match(user, /detailed_description:[\s\S]*starts from that physical state/);
    assert.match(user, /Never reset or repeat an action already completed/);
    assert.match(user, /never invent a <Picture N> token/);
    assert.match(user, /plus the authored physical-state continuity entry/);
});

test("撰写期把所选风格模板正文交给写作模型，未选风格时禁止预设风格词", () => {
    const styleText = "Visual style: cold and ethereal xianxia, low-saturation Morandi tonality.";
    const withStyle = buildSegmentWriterPrompt({
        index: 0, count: 1, title: "第一段", totalSec: 3, shots: [shot()], styleText,
    }).user;
    assert.ok(withStyle.includes(styleText), "所选风格正文必须进入撰写提示词");
    assert.match(withStyle, /Write this exact visual style text in summary: immediately after the \[Ref2VA\] marker/);
    assert.match(withStyle, /keep the opening style sentence of detailed_description consistent/);
    assert.match(withStyle, /nothing is appended at generation time/);

    const noStyle = buildSegmentWriterPrompt({
        index: 0, count: 1, title: "第一段", totalSec: 3, shots: [shot()], styleText: "",
    }).user;
    assert.match(noStyle, /no style template is selected\. Do not inject preset style wording/);

    const undeclared = buildSegmentWriterPrompt({
        index: 0, count: 1, title: "第一段", totalSec: 3, shots: [shot()],
    }).user;
    assert.ok(!undeclared.includes("VISUAL STYLE:"), "源稿未声明风格时撰写提示词不擅自加风格要求");
});

test("撰写期把场景色卡与无字幕约束写进可见正文，运行时不再追加", () => {
    const user = buildSegmentWriterPrompt({
        index: 0, count: 1, title: "第一段", totalSec: 3, shots: [shot()],
        sceneColorNotes: ["【场景色彩：龙宫】\n主色 青灰 #758A88"],
    }).user;
    assert.ok(user.includes("主色 青灰 #758A88"), "场景色卡必须交给写作模型");
    assert.match(user, /nothing is appended at generation time/);
    assert.match(user, /no-extra-captions \/ no-on-screen-text \/ no-watermark \/ no-logo/);
});

test("精简提示词保留撰写期写入的风格与尾帧连续性正文", () => {
    const condense = buildH3SixSectionCondensePrompt("subject_definitions:\nsummary:\n[Ref2VA]\n", 1000);
    assert.match(condense, /Authored visual style wording in summary:/);
    assert.match(condense, /authored physical-state continuity wording/);
    assert.match(condense, /none of them are re-injected at generation time/);
    assert.match(condense, /authored scene color\/lighting wording/);
    assert.match(condense, /authored no-extra-caption\/no-watermark\/no-logo constraint/);
});


test("writer uses exact formal owner and independent reference purposes", () => {
    const legend = writerPictureLegend([
        {id:"identity",ordinal:1,subjectId:"c1",role:"character_identity",picturePurpose:["identity"]},
        {id:"wardrobe",ordinal:2,subjectId:"c1",role:"character_turnaround",picturePurpose:["wardrobe"],name:"unrelated model"},
        {id:"tail",ordinal:3,role:"other",usage:"continuity_reference"},
        {id:"disabled",ordinal:4,enabled:false},
    ], {}, [{id:"c1",name:"凤凌霄",kind:"character"}]);
    assert.equal(legend.length,3);
    assert.match(legend[0], /<Picture 1>：凤凌霄 .*purpose=identity; formal owner=c1/);
    assert.match(legend[1], /<Picture 2>：凤凌霄 .*purpose=clothing; formal owner=c1; only the listed purpose/);
    assert.match(legend[2], /purpose=motion/);
    const {user} = buildSegmentWriterPrompt({index:1,count:2,title:"test",totalSec:3,shots:[shot()],referenceLegend:legend,referenceCount:3,tailFrameReference:true});
    assert.match(user,/govern appearance/);
    assert.match(user,/no speech\/no narration/);
    assert.match(user,/never replaces the official identity/);
});

test("model speech cannot add or discard any source words, including on silent clips", () => {
    const prompt = (speech = "") => ["subject_definitions:\nS", "summary:\n[Ref2VA] S", "retention_analysis:\nR", "detailed_description:\n[Shot 1] " + speech, "overall_soundscape:\nRain", "non_diegetic_music:\nN/A"].join("\n\n");
    const planned = [shot({dialogues:[{text:"看参考图 1，你听我说。",speaker:"甲"}]})];
    const exact = prompt("<d>[Chinese] 看参考图 1，你听我说。</d>");
    assert.equal(writerSpeechIssue(cleanWrittenPrompt(exact),planned),undefined);
    assert.equal(writerSpeechIssue(prompt("<d>[Chinese] 看参考图 1，</d><d>[Chinese] 你听我说。</d>"),planned),undefined);
    assert.match(writerSpeechIssue(exact,[shot()]) || "", /CLIP_DIALOGUE_MISMATCH/);
    assert.equal(writerSpeechIssue(prompt("No speech."),[shot()]),undefined);
    assert.match(writerSpeechIssue(prompt("<d>[Chinese] 固定</d>"),planned) || "", /CLIP_DIALOGUE_MISMATCH/);
    assert.match(writerSpeechIssue(exact.replace("Rain","<d>固定</d>"),planned) || "", /CLIP_DIALOGUE_MISMATCH/);
    assert.match(writerSpeechIssue(exact.replace("</d>",""),planned) || "", /CLIP_DIALOGUE_MISMATCH/);
    assert.equal(validH3Condensation(exact,exact.replace("你听我说","听我说")),false);
});

test("restoreQuotedDialogueLines：写作模型剥掉的成对弯引号按源稿恢复，词面不同整段不动", () => {
    const prompt = (speech: string) => ["subject_definitions:\nS", "summary:\n[Ref2VA] S", "retention_analysis:\nR", "detailed_description:\n[Shot 1] " + speech, "overall_soundscape:\nRain", "non_diegetic_music:\nN/A"].join("\n\n");
    const planned = [
        shot({ dialogues: [{ text: "“现在知道叫主人了？”", speaker: "陆沉" }] }),
        shot({ dialogues: [{ text: "“现在知道叫主人了？”", speaker: "陆沉" }] }),
    ];
    const stripped = prompt("<Subject 2> (S1) says: <d>[Chinese] 现在知道叫主人了？</d>\n<Subject 2> (S1) says: <d>[Chinese] 现在知道叫主人了？</d>");
    const fixed = restoreQuotedDialogueLines(stripped, planned);
    assert.equal(writerSpeechIssue(fixed, planned), undefined, "恢复引号后逐字校验必须通过");
    assert.equal(fixed.match(/<d>\[Chinese\] “现在知道叫主人了？”<\/d>/g)?.length, 2);
    // 词面不同（多一个字）不是引号问题：整段原样交回校验拒收。
    const wrongWords = prompt("<Subject 2> (S1) says: <d>[Chinese] 现在知道叫主人了？</d>\n<Subject 2> (S1) says: <d>[Chinese] 现在知道叫主人了吧？</d>");
    assert.equal(restoreQuotedDialogueLines(wrongWords, planned), wrongWords);
    // 条数不符也不动。
    const fewer = prompt("<Subject 2> (S1) says: <d>[Chinese] 现在知道叫主人了？</d>");
    assert.equal(restoreQuotedDialogueLines(fewer, planned), fewer);
    // 已逐字（含引号）的原样通过。
    const exact = prompt("<Subject 2> (S1) says: <d>[Chinese] “现在知道叫主人了？”</d>\n<Subject 2> (S1) says: <d>[Chinese] “现在知道叫主人了？”</d>");
    assert.equal(restoreQuotedDialogueLines(exact, planned), exact);
});

test("selects only relevant director guides and preserves actual multi-shot contract", () => {
    const input = {index:0,count:1,title:"test",totalSec:3,shots:[shot()],directorMethods:{shots:"SHOT METHOD",performance:"PERFORM METHOD",model:"MODEL METHOD",effects:"EFFECTS METHOD",assets:"ASSETS METHOD",continuity:"CONTINUITY METHOD"}};
    const ordinary = buildSegmentWriterPrompt(input).user;
    assert.match(ordinary,/SHOT METHOD/);
    assert.match(ordinary,/PERFORM METHOD/);
    assert.doesNotMatch(ordinary,/EFFECTS METHOD|ASSETS METHOD|CONTINUITY METHOD/);
    const effects = buildSegmentWriterPrompt({...input,shots:[shot({features:{vfx:true}}),shot()],tailFrameReference:true,referenceLegend:["Picture"]}).user;
    assert.match(effects,/EFFECTS METHOD/);
    assert.match(effects,/ASSETS METHOD/);
    assert.match(effects,/CONTINUITY METHOD/);
    assert.match(effects,/trigger, path, contact\/reaction/);
    assert.match(effects,/current multi-shot Clip contract/);
});

test("visible prompt quality diagnostics are scoped and do not mistake dialogue for direction", () => {
    const p = "subject_definitions:\n<Subject 1> in <Picture 1>\nsummary:\n[Ref2VA] X\nretention_analysis:\nR\ndetailed_description:\n[Shot 1] 0–3s —\n固定。\n<Subject 3> moves. <d>[Chinese] 参考图9</d> <Picture 4>\noverall_soundscape:\nRain\nnon_diegetic_music:\nN/A";
    const warnings = writerQualityWarnings(p,2).join("\n");
    assert.match(warnings,/未覆盖参考图 2/);
    assert.match(warnings,/未定义 Subject 3/);
    assert.match(warnings,/参考图4/);
    assert.doesNotMatch(warnings,/参考图9/);
    assert.match(warnings,/摄影描述/);
    assert.match(warnings,/对白标签外中文/);
});
