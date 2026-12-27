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
