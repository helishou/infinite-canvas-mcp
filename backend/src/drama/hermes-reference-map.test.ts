import assert from "node:assert/strict";
import { buildReferenceIndex, hermesShotToBeat, normalizeHermesCamera } from "./hermes-reference-map.js";

const source = {
  character_registry: [{ id: "char-cs", name: "崇良" }, { id: "char-q", name: "蟒妻", aliases: ["妻"] }],
  asset_cards: [
    { id: "prop-bian", asset_kind: "prop", asset_name: "铁鞭" },
    { id: "scene-road", kind: "scene", asset_name: "荒野古道" },
  ],
  script_scenes: [{ id: "script-1", scene_id: "环境-古道", scene_name: "荒野古道" }],
};

const index = buildReferenceIndex(source);
assert.equal(index.characters.get("崇良"), "char-cs");
assert.equal(index.characters.get("妻"), "char-q", "别名也算");
assert.equal(index.props.get("铁鞭"), "prop-bian");
assert.equal(index.scenes.get("荒野古道"), "scene-road");

const beat = hermesShotToBeat({
  title: "鞭剑交锋", visual: "崇良挥鞭。", durationSec: 6,
  characterNames: ["崇良", "妻", "不存在的人"], propNames: ["铁鞭", "假道具"],
  sceneName: "荒野古道", size: "medium", framePrompt: "中景。", videoPrompt: "推镜。",
  dialogue: "我等你", speaker: "崇良",
}, index);
assert.deepEqual(beat.characterIds, ["char-cs", "char-q"], "按白名单转 ID，非法名丢弃");
assert.deepEqual(beat.propIds, ["prop-bian"]);
assert.equal(beat.sceneId, "scene-road");
assert.equal(beat.speaker, "崇良");
assert.equal(beat.imagePrompt, "中景。");

const direct = hermesShotToBeat({ title: "a", visual: "b", character_ids: ["char-cs", "bogus"] }, index);
assert.deepEqual(direct.characterIds, ["char-cs"], "直传 *_ids 也走白名单");

// Hermes 原始对白把说话人嵌在文本里（角色名：“对白”），chapter-storyboard 要求 speaker && text 才落库。
const quoted = hermesShotToBeat({
  title: "喘气提议", visual: "中景，崇良喘气。", durationSec: 8,
  camera: "Static Shot", dialogue: "崇良：“天色已暗，改日再战！”", voiceNames: ["崇良"],
}, index);
assert.equal(quoted.speaker, "崇良", "从对白文本拆出说话人");
assert.equal(quoted.dialogue, "天色已暗，改日再战！", "对白正文去掉角色名和引号");
assert.equal(quoted.camera, "固定", "运镜词透传并归一为中文枚举，不能被画面描述兜底覆盖");

// 没有显式 speaker 时用 voiceNames 兜底。
const voiced = hermesShotToBeat({ title: "b", visual: "b", dialogue: "算——了。", voiceNames: ["蟒妻"] }, index);
assert.equal(voiced.speaker, "蟒妻", "voiceNames 兜底说话人");
assert.equal(voiced.dialogue, "算——了。");

// drama-05-board 英文运镜枚举映射到制作台中文词表，和面板下拉对齐。
assert.equal(normalizeHermesCamera("Static Shot"), "固定");
assert.equal(normalizeHermesCamera("Push In"), "推");
assert.equal(normalizeHermesCamera("Tracking Shot"), "跟");
assert.equal(normalizeHermesCamera("Shake Slightly"), "手持");
assert.equal(normalizeHermesCamera("推"), "推", "已是中文原样保留");
assert.equal(normalizeHermesCamera(""), "");
const cam = hermesShotToBeat({ title: "c", visual: "v", camera: "Arc Shot" }, index);
assert.equal(cam.camera, "环绕", "落库运镜为中文枚举");



const ambiguous = buildReferenceIndex({
    character_registry: [{ id: "a", name: "同名" }, { id: "b", name: "同名" }],
    asset_plan: [{ id: "asset-a", entity_id: "a", kind: "character", asset_name: "同名" },
        { id: "asset-b", entity_id: "b", kind: "character", asset_name: "同名" }],
});
assert.equal(ambiguous.characters.has("同名"), false);
assert.deepEqual(hermesShotToBeat({ title: "x", visual: "x", characterNames: ["同名"] }, ambiguous).characterIds ?? [], []);
assert.deepEqual(hermesShotToBeat({ title: "x", visual: "x", character_ids: ["a", "b"] }, ambiguous).characterIds, ["a", "b"]);

import { test } from "node:test";
import { planChapterStoryboard, toSceneStoryboardOps } from "@basketikun/canvas-agent/drama/chapter-storyboard";
import { deriveSegmentReferenceBindings } from "./segment-reference-bindings.js";
import { assetCoverage } from "./asset-coverage.js";

test("Hermes identical titles and fitted continuation preserve each source beat's own reference traces", () => {
    const emptyIndex = buildReferenceIndex({});
    const line = "请把每一份材料都核对清楚。".repeat(16);
    const first = hermesShotToBeat({title:"反应", action:"甲翻书", durationSec:4, characterNames:["甲"], propNames:["书"], sceneName:"室内",
        speaker:"甲", dialogue:line}, emptyIndex);
    const second = hermesShotToBeat({title:"反应", action:"乙招手", durationSec:4, characterNames:["乙"], propNames:["伞"], sceneName:"室内"}, emptyIndex);
    const plan = planChapterStoryboard({chapterId:"ep-duplicate", scenes:[{sceneKey:"room",environmentId:"room",beats:[first,second]}],fps:24,clipSeconds:10});
    const shots = toSceneStoryboardOps(plan,new Map())[0].shots;
    assert.ok(shots.length>2);
    for (const shot of shots.slice(0,-1)) {
        assert.deepEqual(shot.hermesCharacterNames,["甲"]);
        assert.deepEqual(shot.hermesPropNames,["书"]);
    }
    assert.deepEqual(shots.at(-1)?.hermesCharacterNames,["乙"]);
    assert.deepEqual(shots.at(-1)?.hermesPropNames,["伞"]);
});

test("explicit Hermes offscreen narration has no visual image, including voiceNames outside the cast", () => {
    const src = {
        character_registry:[{id:"a",name:"甲"},{id:"b",name:"乙"}],
        scene_registry:[{id:"room",name:"房间"}],
        asset_plan:[{id:"pa",entity_id:"a",kind:"character",asset_name:"甲"},{id:"pb",entity_id:"b",kind:"character",asset_name:"乙"},
            {id:"pr",entity_id:"room",kind:"scene",asset_name:"房间"}],
        asset_cards:[{id:"pa",asset_kind:"character"},{id:"pb",asset_kind:"character"},{id:"pr",asset_kind:"scene"}],
    };
    const idx = buildReferenceIndex(src);
    const voice=hermesShotToBeat({title:"听者",action:"甲抬头，乙的声音从门外传来",characterNames:["甲"],voiceNames:["乙"],dialogue:"乙：“请进。”",sceneName:"房间"},idx);
    assert.deepEqual(voice.characterIds,["a"]);
    assert.equal(voice.hermesCharacterNames,undefined,"known cast IDs must not leave duplicate active fallback labels");
    assert.deepEqual(voice.offscreenCharacterIds,["b"]);
    const visible=hermesShotToBeat({title:"对话",action:"乙讲话",characterNames:["乙"],voiceNames:["乙"],dialogue:"请进。"},idx);
    assert.equal(visible.offscreenCharacterIds,undefined);
    const unknown=hermesShotToBeat({title:"历史稿",action:"乙讲话",voiceNames:["乙"],dialogue:"请进。"},idx);
    assert.equal(unknown.offscreenCharacterIds,undefined,"legacy omitted cast isn't evidence of an empty frame");
    const unresolved=hermesShotToBeat({title:"待核",action:"乙讲话",characterNames:["尚未登记"],voiceNames:["乙"],dialogue:"请进。"},idx);
    assert.equal(unresolved.offscreenCharacterIds,undefined,"unresolved cast must not imply speaker is offscreen");
    const plan=planChapterStoryboard({chapterId:"ep-voice",scenes:[{sceneKey:"room",environmentId:"room",beats:[voice]}],fps:24,clipSeconds:10});
    const op=toSceneStoryboardOps(plan,new Map())[0];
    const shots=op.shots;
    assert.deepEqual(shots[0].offscreen_character_ids,["b"]);
    const report=assetCoverage({...src,shots},op.shotInputs);
    assert.equal(report.find(d=>d.assetId==="pb")?.requiresImage,false);
    const bindings=deriveSegmentReferenceBindings(src,{assets:{pa:{storageKey:"image:a"},pb:{storageKey:"image:b"},pr:{storageKey:"image:r"}},shotInputs:op.shotInputs},"clip",[shots[0].id],shots);
    assert.deepEqual(bindings.bindings.map(b=>b.assetId),["pr","pa"]);
});

test("Hermes linked prop maps both entity and name to canonical asset IDs before formal storyboard registration", async () => {
    const src = {
        asset_plan: [
            { id: "asset-book", entity_id: "entity-book", kind: "prop", asset_name: "账本" },
            { id: "asset-pen", entity_id: "entity-pen", kind: "prop", asset_name: "钢笔" },
        ],
        asset_cards: [
            { id: "asset-book", asset_kind: "prop", asset_name: "账本" },
            { id: "asset-pen", asset_kind: "prop", asset_name: "钢笔" },
        ],
    };
    const idx = buildReferenceIndex(src);
    assert.equal(idx.props.get("账本"), "asset-book");
    assert.equal(idx.props.get("entity-book"), "asset-book");
    assert.equal(idx.props.get("asset-book"), "asset-book");
    const beat = hermesShotToBeat({ title: "记账", visual: "翻开账本，拿起钢笔", propNames: ["账本", "entity-pen", "asset-book"] }, idx);
    assert.deepEqual(beat.propIds, ["asset-book", "asset-pen"]);
    assert.equal(beat.hermesPropNames, undefined);
    const plan = planChapterStoryboard({chapterId:"ep-props",scenes:[{sceneKey:"room",environmentId:"room",beats:[beat]}],fps:24,clipSeconds:10});
    const op = toSceneStoryboardOps(plan,new Map())[0];
    assert.deepEqual((op.shotInputs[String(op.shots[0].id)] as Record<string,unknown>).assetIds, ["asset-book", "asset-pen"]);
    const assets = { "asset-book": { nodeId:"node-book",storageKey:"image:book" }, "asset-pen": { nodeId:"node-pen",storageKey:"image:pen" } };
    const {registerStoryboardSubjects} = await import("./pipeline.js");
    const subjects = registerStoryboardSubjects(src,[op],"ep-props","canvas",assets);
    assert.deepEqual((op.shots[0].subject_usages as Array<Record<string,unknown>>).map(u=>u.subjectId),["asset-book","asset-pen"]);
    const bindings = deriveSegmentReferenceBindings({...src,subject_registry:subjects},{assets,shotInputs:op.shotInputs},"seg",[String(op.shots[0].id)],op.shots);
    assert.deepEqual(bindings.bindings.map(b=>b.assetId),["asset-book","asset-pen"]);
    assert.ok(assetCoverage({...src,shots:op.shots},op.shotInputs).filter(d=>d.kind==="prop").every(d=>d.status==="registered"));
    const ambiguous = buildReferenceIndex({asset_plan:[
        {id:"a",entity_id:"e",kind:"prop",asset_name:"同名"},
        {id:"b",entity_id:"e",kind:"prop",asset_name:"同名"},
    ]});
    assert.equal(ambiguous.props.has("同名"),false);
    assert.equal(ambiguous.props.has("e"),false);
    assert.deepEqual(hermesShotToBeat({propIds:["a","b"]},ambiguous).propIds,["a","b"]);
});
