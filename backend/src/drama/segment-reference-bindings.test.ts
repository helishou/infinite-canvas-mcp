/**
 * 段参考图绑定自动派生的纯函数单测：
 * 顺序/编号/去重、entity→asset 映射、缺 storageKey 跳过、9 张超限保留、id 稳定、
 * 中文参考图编号对齐与越界剔除。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { stableReferenceId } from "@basketikun/canvas-agent/reference-contract";
import { deriveSegmentReferenceBindings, alignPromptPictures } from "./segment-reference-bindings.js";

const SCENE_A = "ASSET_SCENE_A";
const SCENE_B = "ASSET_SCENE_B";
const CHAR_1 = "ASSET_CHAR_1";
const CHAR_2 = "ASSET_CHAR_2";
const PROP = "ASSET_PROP";

function fixture() {
    const source = {
        asset_plan: [
            { id: SCENE_A, kind: "scene", asset_name: "雪夜街道", entity_id: "ENV_A" },
            { id: SCENE_B, kind: "scene", asset_name: "山神庙", entity_id: "ENV_B" },
            { id: CHAR_1, kind: "character", asset_name: "崇良", entity_id: "CHAR_1" },
            { id: CHAR_2, kind: "character", asset_name: "蟒妻", entity_id: "CHAR_2" },
            { id: PROP, kind: "prop", asset_name: "油纸伞" },
        ],
        // 名字一律不能从 asset_cards.name 取（EP1 实测普遍为 None）。
        asset_cards: [
            { id: SCENE_A, name: null }, { id: SCENE_B, name: null },
            { id: CHAR_1, name: null }, { id: CHAR_2, name: null }, { id: PROP, name: null },
        ],
        character_registry: [{ id: "CHAR_1", name: "崇良" }, { id: "CHAR_2", name: "蟒妻" }],
        scene_registry: [{ id: "ENV_A", name: "雪夜街道" }, { id: "ENV_B", name: "山神庙" }],
        shots: [
            { id: "shot-1", scene_id: "ENV_A", characters: [{ id: "CHAR_1" }] },
            { id: "shot-2", scene_id: "ENV_B", characters: [{ id: "CHAR_2" }, "CHAR_1"] },
        ],
    };
    const director = {
        assets: {
            [SCENE_A]: { storageKey: "image:sceneA" },
            [SCENE_B]: { storageKey: "image:sceneB" },
            [CHAR_1]: { storageKey: "image:char1" },
            [CHAR_2]: { storageKey: "image:char2" },
            [PROP]: { storageKey: "image:prop" },
        },
        shotInputs: {
            "shot-1": { assetIds: [PROP] },
            "shot-2": { assetIds: [PROP] },
        },
    };
    return { source, director };
}

test("同场次第 N 次出现的 scene_id（ENV_A#6）仍解析到基础场景资产", () => {
    const { source, director } = fixture();
    const shots = [{ id: "shot-6", scene_id: "ENV_A#6", characters: ["CHAR_1"] }];
    const derived = deriveSegmentReferenceBindings(source, director, "seg-6", ["shot-6"], shots as any);
    assert.deepEqual(derived.bindings.map((b) => b.assetId), [SCENE_A, CHAR_1], "#6 后缀剥掉后仍拿到场景图与角色图");
});

test("includeMissing=true 保留未归档资产的占位绑定（读时 chip），提交默认仍跳过", () => {
    const { source, director } = fixture();
    const noMedia = { ...director, assets: {} };
    const submit = deriveSegmentReferenceBindings(source, noMedia, "seg-1", ["shot-1", "shot-2"], source.shots as any);
    assert.deepEqual(submit.bindings, [], "提交路径不绑未归档图");
    const view = deriveSegmentReferenceBindings(source, noMedia, "seg-1", ["shot-1", "shot-2"], source.shots as any, undefined, true);
    assert.deepEqual(view.bindings.map((b) => b.assetId), [SCENE_A, SCENE_B, CHAR_1, CHAR_2, PROP]);
    assert.deepEqual(view.bindings.map((b) => b.label), ["<Picture 1>", "<Picture 2>", "<Picture 3>", "<Picture 4>", "<Picture 5>"]);
    assert.ok(view.bindings.every((b) => !b.storageKey), "占位条目没有 storageKey，不伪造 URL");
});

test("按 [场景,角色,道具] 顺序派生：sceneA,sceneB,char1,char2,prop，label/order 编号连续", () => {
    const { source, director } = fixture();
    const derived = deriveSegmentReferenceBindings(source, director, "seg-1", ["shot-1", "shot-2"], source.shots as any);
    assert.deepEqual(derived.bindings.map((b) => b.assetId), [SCENE_A, SCENE_B, CHAR_1, CHAR_2, PROP]);
    assert.deepEqual(derived.bindings.map((b) => b.label), ["<Picture 1>", "<Picture 2>", "<Picture 3>", "<Picture 4>", "<Picture 5>"]);
    assert.deepEqual(derived.bindings.map((b) => b.order), [0, 1, 2, 3, 4]);
    assert.deepEqual(derived.referenceOrder, derived.bindings.map((b) => b.id));
    assert.deepEqual(derived.warnings, []);
});

test("entity→asset 映射取 asset_plan.asset_name，role 按 kind 映射，不读 asset_cards.name", () => {
    const { source, director } = fixture();
    const derived = deriveSegmentReferenceBindings(source, director, "seg-1", ["shot-1", "shot-2"], source.shots as any);
    assert.deepEqual(derived.legend.map((entry) => entry.name), ["雪夜街道", "山神庙", "崇良", "蟒妻", "油纸伞"]);
    assert.deepEqual(derived.legend.map((entry) => entry.role), ["scene", "scene", "character_identity", "character_identity", "prop"]);
    assert.deepEqual(derived.bindings.map((b) => b.role), derived.legend.map((e) => e.role));
    assert.deepEqual(derived.bindings.map((b) => b.storageKey), ["image:sceneA", "image:sceneB", "image:char1", "image:char2", "image:prop"]);
    assert.deepEqual(derived.referencesByShot, { "shot-1": [1, 3, 5], "shot-2": [2, 3, 4, 5] });
});

test("去重：同一 asset 多次出现只绑定一次，编号不跳号", () => {
    const { source, director } = fixture();
    const derived = deriveSegmentReferenceBindings(source, director, "seg-1", ["shot-1", "shot-1", "shot-2"], source.shots as any);
    assert.equal(derived.bindings.length, 5);
    assert.equal(new Set(derived.referenceOrder).size, 5);
});

test("空 registry / 无 storageKey → [] 不抛，并给出跳过告警", () => {
    const empty = deriveSegmentReferenceBindings({}, {}, "seg-empty", ["shot-1"], [{ id: "shot-1", scene_id: "ENV_A" }]);
    assert.deepEqual(empty.bindings, []);
    assert.deepEqual(empty.referenceOrder, []);
    assert.deepEqual(empty.legend, []);

    const { source } = fixture();
    const noMedia = deriveSegmentReferenceBindings(source, { assets: {}, shotInputs: {} }, "seg-no-media", ["shot-1", "shot-2"], source.shots as any);
    assert.deepEqual(noMedia.bindings, []);
    assert.ok(noMedia.warnings.some((warning) => warning.includes("没有 storageKey")));
});

test("镜头级 sceneAssetId 覆盖章节占位 scene_id", () => {
    const { source, director } = fixture();
    const shots = [{ id: "shot-x", scene_id: "CHAPTER_TITLE" }];
    director.shotInputs["shot-x"] = { assetIds: [], sceneAssetId: "ENV_B" };
    const derived = deriveSegmentReferenceBindings(source, director, "seg-x", ["shot-x"], shots as any);
    assert.deepEqual(derived.bindings.map((binding) => binding.assetId), [SCENE_B]);
    assert.deepEqual(derived.warnings, []);
});

test("多场景时章节占位不再回退第一张场景图", () => {
    const { source, director } = fixture();
    const shots = [{ id: "shot-x", scene_id: "CHAPTER_TITLE" }];
    const derived = deriveSegmentReferenceBindings(source, director, "seg-x", ["shot-x"], shots as any);
    assert.deepEqual(derived.bindings, []);
    assert.ok(derived.warnings.some((warning) => warning.includes("已跳过场景参考")));
});

test("多场景只有一张归档图时，也不能把它套给未解析场景的镜头", () => {
    const { source, director } = fixture();
    delete (director.assets as Record<string, unknown>)[SCENE_B];
    const shots = [{ id: "shot-x", scene_id: "CHAPTER_TITLE", characters: ["CHAR_1"] }];
    const result = deriveSegmentReferenceBindings(source, director, "seg-x", ["shot-x"], shots);
    assert.deepEqual(result.bindings.map(binding => binding.assetId), [CHAR_1]);
    assert.deepEqual(result.referencesByShot["shot-x"], [1]);
    assert.ok(result.warnings.some(warning => warning.includes("已跳过场景参考")));
});

test("失效或非场景的镜头级覆盖不掩盖已登记的镜头场景", () => {
    for (const sceneAssetId of ["STALE_SCENE", CHAR_2]) {
        const { source, director } = fixture();
        const withOverride = { ...director, shotInputs: { ...director.shotInputs, "shot-1": { assetIds: [], sceneAssetId } } };
        const result = deriveSegmentReferenceBindings(source, withOverride, "seg-x", ["shot-1"], source.shots);
        assert.deepEqual(result.bindings.map(binding => binding.assetId), [SCENE_A, CHAR_1]);
        assert.deepEqual(result.referencesByShot["shot-1"], [1, 2]);
    }
});

test("超过 9 张参考图全部保留，完整编号与告警", () => {
    const ids = Array.from({ length: 11 }, (_, i) => `PROP_${i + 1}`);
    const source = { asset_plan: ids.map((id) => ({ id, kind: "prop", asset_name: `道具${id}` })), shots: [{ id: "shot-1" }] };
    const director = {
        assets: Object.fromEntries(ids.map((id) => [id, { storageKey: `image:${id}` }])),
        shotInputs: { "shot-1": { assetIds: ids } },
    };
    const derived = deriveSegmentReferenceBindings(source, director, "seg-many", ["shot-1"], source.shots as any);
    assert.equal(derived.bindings.length, 11);
    assert.equal(derived.requiredImageCount, 11);
    assert.deepEqual(derived.bindings.map((b) => b.order), Array.from({length:11}, (_,i)=>i));
    assert.equal(derived.bindings.at(-1)!.label, "<Picture 11>");
    assert.ok(derived.warnings.some((warning) => warning.includes("超过 H3 上限 9 张")));
});

test("binding id 由 stableReferenceId 派生，重复调用完全一致", () => {
    const { source, director } = fixture();
    const first = deriveSegmentReferenceBindings(source, director, "seg-stable", ["shot-1", "shot-2"], source.shots as any);
    const second = deriveSegmentReferenceBindings(structuredClone(source), structuredClone(director), "seg-stable", ["shot-1", "shot-2"], structuredClone(source.shots) as any);
    assert.deepEqual(first.bindings, second.bindings);
    assert.equal(first.bindings[0].id, stableReferenceId("binding", "seg-stable:ASSET_SCENE_A", 0));
});

test("alignPromptPictures：中文参考图编号转 <Picture N>，越界编号剔除并返回告警", () => {
    const ok = alignPromptPictures("开场 参考图1，然后 参考图 2 收尾", 3);
    assert.equal(ok.text, "开场 <Picture 1>，然后 <Picture 2> 收尾");
    assert.deepEqual(ok.warnings, []);

    const bad = alignPromptPictures("参考图1、参考图12 与 @参考图 99", 3);
    assert.equal(bad.text, "<Picture 1>、 与 ");
    assert.equal(bad.warnings.length, 2);
    assert.ok(bad.warnings[0].includes("参考图12"));
    assert.ok(bad.warnings[1].includes("参考图99"));
});


test("去重：不同正式资产即使同一 storageKey 也保留独立编号", () => {
    const { source, director } = fixture();
    // 两个场景资产指向同一张归档图：实网 ep1 段1 的 <图1><图1> 重复，根因是按 assetId 去重漏掉这种情况。
    director.assets[SCENE_B] = { storageKey: "image:sceneA" };
    const derived = deriveSegmentReferenceBindings(source, director, "seg-dup", ["shot-1", "shot-2"], source.shots as any);
    const sceneBindings = derived.bindings.filter((b) => b.role === "scene");
    assert.equal(sceneBindings.length, 2, "不同正式场景资产不得只凭媒体去重");
    const keys = derived.bindings.map((b) => b.storageKey);
    assert.equal(keys.filter(key => key === "image:sceneA").length, 2);
    assert.deepEqual(derived.bindings.map((b) => b.label), derived.bindings.map((_, i) => `<Picture ${i + 1}>`), "编号连续不跳号/不重复");
});

test("storageOverride：绑定取共享画布节点真图，不读分集缓存的陈旧 storageKey", () => {
    const { source, director } = fixture();
    // 分集缓存里蟒妻是旧图 image:char2；共享画布节点真图是 image:char2-shared
    const override = new Map<string, string>([[CHAR_2, "image:char2-shared"]]);
    const derived = deriveSegmentReferenceBindings(source, director, "seg-vo", ["shot-2"], source.shots as any, override);
    const charBinding = derived.bindings.find((b) => b.assetId === CHAR_2);
    assert.ok(charBinding, "蟒妻绑定应存在");
    assert.equal(charBinding!.storageKey, "image:char2-shared", "绑定必须取共享节点真图而非缓存旧图");
});

test("治本：分镜写回早于资产登记时 shot 只留名字，资产齐全后按名字兜底派生绑定", () => {
    const { source, director } = fixture();
    // 模拟 Hermes 写回时 asset_plan 未就绪：shot 没有任何 ID 引用，scene_id 还是章节占位，
    // 只有 Hermes 原始名字留痕。资产此刻已齐全，派生应能从名字补回场景/角色/道具。
    const shots = [
        {
            id: "shot-1", scene_id: "第一章 占位",
            hermesSceneName: "雪夜街道", hermesCharacterNames: ["崇良"], hermesPropNames: ["油纸伞"],
        },
        { id: "shot-2", scene_id: "第一章 占位", hermesSceneName: "山神庙", hermesCharacterNames: ["蟒妻"] },
    ];
    const derived = deriveSegmentReferenceBindings(source, director, "seg-late", ["shot-1", "shot-2"], shots as any);
    assert.deepEqual(derived.bindings.map((b) => b.assetId), [SCENE_A, SCENE_B, CHAR_1, CHAR_2, PROP]);
    assert.equal(derived.bindings.length, 5, "名字留痕应兜底派出全部五张参考图，而非空绑定");
});

// 第4集实测：asset_plan 的共享角色 id 是 SHARED_…_LUCHEN，director.assets 缓存键却是
// SHARED_CHAR_…_LUCHEN，直接查缓存拿不到图 → 派生跳过陆沉，10 段只剩慕璃一张角色图。
test("缓存键多 SHARED_CHAR_ 前缀时仍解析到角色造型图", () => {
    const planId = "SHARED_production-shared-assets-x_library-AST-CHAR-LUCHEN";
    const cachedId = `SHARED_CHAR_${planId.slice("SHARED_".length)}`;
    const source = {
        asset_plan: [
            { id: SCENE_A, kind: "scene", asset_name: "雪夜街道", entity_id: "ENV_A" },
            { id: planId, kind: "character", asset_name: "陆沉", entity_id: "CHAR_LUCHEN" },
        ],
        character_registry: [{ id: "CHAR_LUCHEN", name: "陆沉" }],
        scene_registry: [{ id: "ENV_A", name: "雪夜街道" }],
        shots: [{ id: "shot-1", scene_id: "ENV_A", characters: ["CHAR_LUCHEN"] }],
    };
    const director = { assets: { [SCENE_A]: { storageKey: "image:sceneA" }, [cachedId]: { storageKey: "image:luchen" } }, shotInputs: {} };
    const derived = deriveSegmentReferenceBindings(source, director, "seg-1", ["shot-1"], source.shots as any);
    assert.deepEqual(derived.bindings.map((b) => b.assetId), [SCENE_A, planId]);
    assert.equal(derived.bindings[1].storageKey, "image:luchen", "前缀漂移不能把角色造型图当成无图跳过");
    assert.deepEqual(derived.warnings, []);
});

test("PROPERTY: 任意共享前缀组合下造型图按唯一实体键回查", () => {
    const prefixes = ["SHARED_", "SHARED_CHAR_", "CHAR_", ""];
    for (let i = 0; i < 120; i += 1) {
        const suffix = `production-shared-assets-${i}_library-AST-CHAR-C${i}`;
        const planId = `${prefixes[i % prefixes.length]}${suffix}`;
        const cachedId = `${prefixes[(i * 3 + 1) % prefixes.length]}${suffix}`;
        const source = {
            asset_plan: [{ id: planId, kind: "character", asset_name: `角色${i}`, entity_id: `CHAR_${i}` }],
            character_registry: [{ id: `CHAR_${i}`, name: `角色${i}` }],
            shots: [{ id: "shot-1", scene_id: "", characters: [`CHAR_${i}`] }],
        };
        const director = { assets: { [cachedId]: { storageKey: `image:c${i}` } }, shotInputs: {} };
        const derived = deriveSegmentReferenceBindings(source, director, "seg-x", ["shot-1"], source.shots as any);
        assert.deepEqual(derived.bindings.map((b) => b.assetId), [planId], `iter=${i}`);
        assert.equal(derived.bindings[0].storageKey, `image:c${i}`);
    }
});

test("visible borrowed clothing uses its formal binding even with legacy characters present", () => {
    const { source, director } = fixture();
    const black = { id: "black", assetId: CHAR_1, sourceNode: { nodeId: "black-node" }, provides: ["identity"], defaultFor: ["identity"] };
    const white = { id: "borrow-white", assetId: CHAR_2, sourceNode: { nodeId: "white-node" }, provides: ["clothing"] };
    const stale = { id: "old-look", assetId: CHAR_1, sourceNode: { nodeId: "black-node" }, provides: ["clothing"] };
    const formal = { ...source, subject_registry: [
        { id: "HOST", kind: "character", entityRef: { id: "CHAR_1" }, pictureBindings: [black, white, stale] },
        { id: "LENDER", kind: "character", entityRef: { id: "CHAR_2" }, pictureBindings: [
            { id: "lender-portrait", assetId: CHAR_2, sourceNode: { nodeId: "white-node" }, provides: ["identity"] },
        ] },
    ] };
    const usage = { subjectId: "HOST", presentation: "visible", pictureBindingMode: "explicit",
        pictureBindingIds: ["borrow-white"], referencePurpose: ["clothing"] };
    const shots = [
        { id: "white", scene_id: "ENV_A", characters: ["CHAR_1"], subject_usages: [usage] },
        { id: "black", scene_id: "ENV_A", characters: ["CHAR_1"], subject_usages: [{ subjectId: "HOST", presentation: "visible" }] },
    ];
    const { bindings, referencesByShot } = deriveSegmentReferenceBindings(formal, director, "clip", ["white", "black"], shots);
    assert.deepEqual(bindings.map(row => [row.storageKey, row.subjectId, row.pictureBindingId, row.sourceNodeId]), [
        ["image:sceneA", undefined, undefined, undefined],
        ["image:char2", "HOST", "borrow-white", "white-node"],
        ["image:char1", "HOST", "black", "black-node"],
    ]);
    assert.deepEqual(referencesByShot, { white: [1, 2], black: [1, 3] });
    const outsidePlan = { ...formal, asset_plan: formal.asset_plan.filter(row => row.id !== CHAR_2) };
    assert.equal(deriveSegmentReferenceBindings(outsidePlan, director, "clip", ["white"], shots).bindings[1].storageKey, "image:char2");
    for (const rejected of [
        { ...usage, pictureBindingIds: [] },
        { ...usage, pictureBindingIds: ["missing"] },
        { ...usage, presentation: "state_context" },
        { ...usage, presentation: "offscreen_voice" },
    ]) {
        const result = deriveSegmentReferenceBindings(formal, director, "clip", ["white"], [{ ...shots[0], subject_usages: [rejected] }]);
        assert.deepEqual(result.bindings.map(row => row.storageKey), ["image:sceneA"]);
    }
    const legacy = deriveSegmentReferenceBindings(formal, director, "clip", ["white"], [{ ...shots[0], subject_usages: [] }]);
    assert.equal(legacy.bindings[1].pictureBindingId, "black", "later same-asset look entries do not overwrite the identity");
});

test("two pinned outfits from one asset retain separate Picture identities and never use its cover", () => {
    const { source, director } = fixture();
    const formal = { ...source, subject_registry: [{ id: "actor", kind: "character", entityRef: { id: "CHAR_1" },
        pictureBindings: ["white", "red"].map(color => ({ id: color, assetId: CHAR_1, sourceNode: { nodeId: "actor-node" },
            provides: ["clothing"], selection: { mode: "selected_result", resultId: `actor-node:character-image:image:${color}` } })),
    }] };
    const shots = ["white", "red"].map(color => ({ id: color, scene_id: "ENV_A", subject_usages: [{
        subjectId: "actor", presentation: "visible", referencePurpose: ["clothing"], pictureBindingIds: [color],
    }] }));
    const result = deriveSegmentReferenceBindings(formal, director, "clip", ["white", "red"], shots);
    assert.deepEqual(result.bindings.map(row => row.storageKey), ["image:sceneA", "image:white", "image:red"]);
    assert.equal(new Set(result.referenceOrder).size, 3);
    assert.deepEqual(result.referencesByShot, { white: [1, 2], red: [1, 3] });
});

test("mixed legacy shotInputs cannot re-add a character's cover or attribute a borrowed image to its lender", () => {
    const { source, director } = fixture();
    const portraits = [
        { id: "default-black", assetId: CHAR_1, provides: ["identity"], defaultFor: ["identity"], sourceNode: { nodeId: "host" } },
        { id: "borrow-white", assetId: CHAR_2, provides: ["clothing"], sourceNode: { nodeId: "lender" } },
    ];
    const formal = { ...source, subject_registry: [
        { id: "HOST", name: "宿主", kind: "character", entityRef: { id: "CHAR_1" }, pictureBindings: portraits },
        { id: "LENDER", kind: "character", entityRef: { id: "CHAR_2" }, pictureBindings: [{ ...portraits[0], id: "lender", assetId: CHAR_2 }] },
    ] };
    const mixed = { ...director, shotInputs: { ...director.shotInputs, s: { assetIds: [CHAR_1 + "-legacyhash", CHAR_2, PROP] } } };
    const usage = { subjectId: "HOST", presentation: "visible", referencePurpose: ["clothing"], pictureBindingMode: "explicit" };
    const derive = (ids: string[], characters = ["CHAR_1"]) => deriveSegmentReferenceBindings(formal, mixed, "clip", ["s"],
        [{ id: "s", scene_id: "ENV_A", characters, subject_usages: [{ ...usage, pictureBindingIds: ids }] }]);
    for (const ids of [[], ["missing"]]) {
        const result = derive(ids);
        assert.deepEqual(result.bindings.map(row => row.assetId), [SCENE_A, PROP]);
        assert.deepEqual(result.referencesByShot, { s: [1, 2] });
    }
    const result = derive(["borrow-white"]);
    assert.deepEqual(result.bindings.map(row => [row.assetId, row.subjectId]), [[SCENE_A, undefined], [CHAR_2, "HOST"], [PROP, undefined]]);
    assert.equal(result.legend[1].name, "宿主的服装参考（仅取服装，不取图中人物的身份或面容）");
    assert.equal(result.bindings[1].name, result.legend[1].name);
    // Independently listing the lender in the cast is real evidence they appear too.
    const together = derive(["borrow-white"], ["CHAR_1", "CHAR_2"]);
    assert.deepEqual(together.bindings.filter(row => row.assetId === CHAR_2).map(row => row.subjectId), ["HOST", "LENDER"]);
    const legacy = deriveSegmentReferenceBindings(formal, mixed, "clip", ["s"], [{ id: "s", scene_id: "ENV_A" }]);
    assert.deepEqual(legacy.bindings.map(row => row.assetId), [SCENE_A, CHAR_1, CHAR_2, PROP]);
});

test("voice-only character explicitly marked on a shot never receives a visual reference", () => {
    const {source,director}=fixture();
    const shots=[{id:"voice-shot",scene_id:"ENV_A",offscreen_character_ids:["CHAR_1"],dialogues:[{speaker:"崇良",text:"听见了吗？"}]}];
    const result=deriveSegmentReferenceBindings(source,director,"voice",["voice-shot"],shots);
    assert.ok(!result.bindings.some(b=>b.assetId===CHAR_1));
});

test("explicit missing canonical image never falls through to stale director cache", () => {
    const { source, director } = fixture();
    const result=deriveSegmentReferenceBindings(source,director,"clip",["shot-1"],source.shots,new Map([[CHAR_1,""]]),true);
    assert.equal(result.bindings.find(row=>row.assetId===CHAR_1)?.storageKey,"");
    assert.deepEqual(result.missingImageAssetIds,[CHAR_1]);
});
test("dialogue-only mention and mixed legacy references do not resurrect explicitly offscreen cast", () => {
    const { source, director } = fixture();
    const shots=[{id:"s",scene_id:"ENV_A",visual:"空镜",dialogues:[{speaker:"崇良",text:"提到巨蟒"}],offscreen_character_ids:["CHAR_1"]}];
    const projected=deriveSegmentReferenceBindings(source,{...director,shotInputs:{s:{assetIds:[CHAR_1]}}},"clip",["s"],shots);
    assert.deepEqual(projected.bindings.map(row=>row.assetId),[SCENE_A]);
});

test("formal scene and prop selections supersede repeated legacy scene/prop IDs in the same shot", () => {
    const { source, director } = fixture();
    const formal = { ...source, subject_registry: [
        { id: "ROOM", kind: "scene", entityRef: { id: "ENV_A", kind: "scene" }, pictureBindings: [
            { id: "night", assetId: SCENE_A, sourceNode: { nodeId: "scene-node" }, provides: ["environment"],
                selection: { mode: "selected_result", resultId: "image:night" } },
        ] },
        { id: "OBJECT", kind: "prop", entityRef: { id: PROP, kind: "asset" }, pictureBindings: [
            { id: "detail", assetId: PROP, sourceNode: { nodeId: "prop-node" }, provides: ["prop"],
                selection: { mode: "selected_result", resultId: "image:detail" } },
        ] },
    ] };
    const usages = [
        { subjectId: "ROOM", presentation: "state_context", referencePurpose: ["environment"], pictureBindingIds: ["night"] },
        { subjectId: "OBJECT", presentation: "visible", referencePurpose: ["prop"], pictureBindingIds: ["detail"] },
    ];
    const shots = [{ id: "shot-1", scene_id: "ENV_A", subject_usages: usages }];
    const result = deriveSegmentReferenceBindings(formal, director, "clip", ["shot-1"], shots);
    assert.deepEqual(result.bindings.map(row => [row.role, row.subjectId, row.pictureBindingId, row.storageKey]), [
        ["scene", "ROOM", "night", "image:night"], ["prop", "OBJECT", "detail", "image:detail"],
    ]);
    assert.deepEqual(result.referencesByShot, { "shot-1": [1, 2] });
    const removed = deriveSegmentReferenceBindings(formal, director, "clip", ["shot-1"], [
        { ...shots[0], subject_usages: usages.map(usage => ({ ...usage, pictureBindingMode: "explicit", pictureBindingIds: [] })) },
    ]);
    assert.deepEqual(removed.bindings, [], "explicit unbinding cannot be undone by scene_id/legacy props");
    const singleton = { ...formal, asset_plan: formal.asset_plan.filter(row => row.id !== SCENE_B) };
    assert.deepEqual(deriveSegmentReferenceBindings(singleton, director, "clip", ["shot-1"], [
        { ...shots[0], scene_id: "", subject_usages: usages.map(usage => ({ ...usage, pictureBindingMode: "explicit", pictureBindingIds: [] })) },
    ]).bindings, [], "single-scene fallback cannot override deliberate unbinding");
});

test("formal scene state-context defaults select environment and prop defaults select prop", () => {
    const { source, director } = fixture();
    const formal = { ...source, subject_registry: [
        { id: "ROOM", kind: "scene", entityRef: { id: "ENV_B", kind: "scene" }, pictureBindings: [
            { id: "S", assetId: SCENE_B, sourceNode: { nodeId: "scene" }, provides: ["environment"], defaultFor: ["environment"] },
        ] },
        { id: "OBJECT", kind: "prop", entityRef: { id: PROP, kind: "asset" }, pictureBindings: [
            { id: "P", assetId: PROP, sourceNode: { nodeId: "prop" }, provides: ["prop"], defaultFor: ["prop"] },
        ] },
    ] };
    const result = deriveSegmentReferenceBindings(formal, director, "clip", ["s"], [{
        id: "s", scene_id: "ENV_A", subject_usages: [
            { subjectId: "ROOM", presentation: "state_context", referencePurpose: ["environment"] },
            { subjectId: "OBJECT", presentation: "visible", referencePurpose: ["prop"] },
        ],
    }]);
    assert.deepEqual(result.bindings.map(row => [row.role, row.pictureBindingId, row.storageKey]), [
        ["scene", "S", "image:sceneB"], ["prop", "P", "image:prop"],
    ]);
});

test("Hermes partial structured references retain exact late cast and prop bindings without duplicating formal slots", () => {
    const {source,director}=fixture();
    const expanded={...source, asset_plan:[...source.asset_plan,{id:"PROP_LATE",kind:"prop",entity_id:"PROP_ENTITY",asset_name:"竹篮"}],
        subject_registry:[{id:"CHAR_1",kind:"character",entityRef:{kind:"character",id:"CHAR_1"},pictureBindings:[
            {id:"p1",assetId:CHAR_1,sourceNode:{nodeId:"node1"},provides:["identity"],selection:{mode:"node_selection"}}]}]};
    const shot={id:"s",scene_id:"ENV_A",characters:["CHAR_1"],hermesReferenceTraceMode:"unresolved",hermesCharacterNames:["崇良","蟒妻"],hermesPropNames:["油纸伞","竹篮"],
        subject_usages:[{subjectId:"CHAR_1",presentation:"visible",pictureBindingIds:["p1"],referencePurpose:["identity"]}]};
    const actual={...director,assets:{...director.assets,PROP_LATE:{storageKey:"image:basket"}},shotInputs:{s:{assetIds:[PROP]}}};
    const result=deriveSegmentReferenceBindings(expanded,actual,"seg",["s"],[shot]);
    assert.deepEqual(result.bindings.map(b=>b.assetId),[SCENE_A,CHAR_1,CHAR_2,PROP,"PROP_LATE"]);
    assert.deepEqual(result.referencesByShot.s,[1,2,3,4,5]);
    const voice=deriveSegmentReferenceBindings(expanded,actual,"seg",["s"],[{...shot,offscreen_character_ids:["CHAR_2"]}]);
    assert.deepEqual(voice.bindings.map(b=>b.assetId),[SCENE_A,CHAR_1,PROP,"PROP_LATE"]);
    const legacy=deriveSegmentReferenceBindings(expanded,actual,"seg",["s"],[{...shot,hermesReferenceTraceMode:undefined}]);
    assert.deepEqual(legacy.bindings.map(b=>b.assetId),[SCENE_A,CHAR_1,PROP],"old resolved labels cannot undo structured edits");
});

test("shot-specific purpose slots preserve identity and exact reference order even for identical media", () => {
    const { source, director } = fixture();
    const purposeList = ["identity", "body", "clothing", "motion", "composition", "expression"];
    const pictures = purposeList.map(purpose => ({ id: purpose, assetId: CHAR_1, sourceNode: { nodeId: "actor" },
        provides: [purpose], defaultFor: [purpose], selection: { mode: "node_selection" } }));
    const formal = { ...source, subject_registry: [{ id: "P", name: "Host", kind: "character", entityRef: { id: "CHAR_1" }, pictureBindings: pictures }] };
    const shots = [
        { id: "close", scene_id: "ENV_A", characters: ["CHAR_1"], subject_usages: [{ subjectId: "P", presentation: "visible", referencePurpose: ["identity", "expression"] }] },
        { id: "wide", scene_id: "ENV_A", subject_usages: [{ subjectId: "P", presentation: "visible", referencePurpose: ["identity", "body", "clothing", "motion", "composition"] }] },
    ];
    const result = deriveSegmentReferenceBindings(formal, director, "clip", ["close", "wide"], shots);
    assert.deepEqual(result.bindings.slice(1).map(row => [row.pictureBindingId, row.role]), [
        ["identity", "character_identity"], ["expression", "other"], ["body", "character_turnaround"],
        ["clothing", "character_turnaround"], ["motion", "motion_reference"], ["composition", "blocking"],
    ]);
    assert.equal(new Set(result.referenceOrder).size, 7);
    assert.deepEqual(result.referencesByShot, { close: [1, 2, 3], wide: [1, 2, 4, 5, 6, 7] });
    assert.deepEqual(result.legend.slice(1).map(row => [row.subjectId, row.pictureBindingId, row.picturePurpose]), result.bindings.slice(1).map(row => [row.subjectId, row.pictureBindingId, row.picturePurpose]));
    assert.match(result.legend[2].name, /表情.*不取图中人物的身份/);
    assert.deepEqual(result.warnings, []);
});

test("Chinese reference normalization leaves literal dialogue untouched", () => {
    assert.deepEqual(alignPromptPictures("按参考图1拍摄。<d>请看看参考图9和参考图1</d>", 1),
        { text: "按<Picture 1>拍摄。<d>请看看参考图9和参考图1</d>", warnings: [] });
});

test("explicit Agent shot cast and props stay empty despite names in the authored visual text", () => {
    const {source,director}=fixture();
    const explicit={...source,subject_registry:[
        {id:"S",kind:"scene",entityRef:{id:"ENV_A",kind:"scene"},pictureBindings:[{id:"scene",assetId:SCENE_A,sourceNode:{nodeId:"scene"},provides:["environment"],defaultFor:["environment"]}]},
        {id:"Voice",kind:"character",entityRef:{id:"CHAR_2",kind:"character"},pictureBindings:[{id:"voice",assetId:CHAR_2,sourceNode:{nodeId:"voice"},provides:["identity"],defaultFor:["identity"]}]}
    ]};
    const shot={id:"s",scene_id:"ENV_A",referenceAuthority:"explicit",characters:[],offscreen_character_ids:["CHAR_2"],visual:"崇良的油纸伞已拿走。远处传来蟒妻声音。",
        subject_usages:[{subjectId:"S",presentation:"state_context",referencePurpose:["environment"]},{subjectId:"Voice",presentation:"offscreen_voice",pictureBindingMode:"explicit",pictureBindingIds:[]}]};
    const result=deriveSegmentReferenceBindings(explicit,{...director,shotInputs:{s:{sceneAssetId:SCENE_A,assetIds:[]}}},"clip",["s"],[shot]);
    assert.deepEqual(result.bindings.map(b=>b.assetId),[SCENE_A]);
    assert.deepEqual(result.referencesByShot.s,[1]);
});
