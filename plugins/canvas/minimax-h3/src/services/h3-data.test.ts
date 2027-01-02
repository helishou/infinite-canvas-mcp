import test from "node:test";
import assert from "node:assert/strict";

import {
    applyCharacterGroupEdits,
    deriveProductionLookGroup,
    displayReferenceName,
    effectiveImageDisplay,
    fixedManualArchiveImage,
    referenceLaneInput,
    newReferenceCandidates,
    promoteCharacterSourceReferences,
    refsForSegment,
    refsForSubmission,
    refsFromCharacterGroup,
    resolveProductionLookChange,
    syncCharacterGroupFromSource,
    upsertCharacterGroup,
    withSegmentRefs,
    removeCharacterGroup,
    replaceSegmentReference,
    segmentRefsPatch,
} from "./h3-data";
import { ordinaryReferenceEditChanged, storyboardEditChanged, withoutStoryboardOverlay } from "../hooks/useH3LocalView";
import { withDerivedStoryboardTrack } from "../hooks/useDerivedStoryboardTracks";
import type { H3CharacterGroup, H3Ref, H3Segment } from "../types";

import { characterGroupBindings, compileReferenceSubmission } from "../../../../../canvas-agent/src/canvas/reference-contract";

test("ordinal-only H3 reference labels follow the current Clip order without renaming descriptive references", () => {
    assert.equal(displayReferenceName({ type: "image", name: "<Picture 6>" } as H3Ref, 5, "Ref 5"), "<Picture 5>");
    assert.equal(displayReferenceName({ type: "video", name: "<Video 2>" } as H3Ref, 1, "Ref 1"), "<Video 1>");
    assert.equal(displayReferenceName({ type: "image", name: "苏青璃·金色礼服" } as H3Ref, 5, "Ref 5"), "苏青璃·金色礼服");
    assert.equal(displayReferenceName({ type: "image", name: "" } as H3Ref, 5, "Ref 5"), "Ref 5");
});

function derivedFixture(): H3Segment {
    const groups = Object.fromEntries(["su", "shen"].map((id) => [id, {
        id, characterName: id, characterNodeId: `node-${id}`,
        outfits: [{ id: `outfit-${id}`, name: "四视图", url: `https://media.test/${id}?token=new`, storageKey: `image:${id}`, enabled: true }],
        voiceEnabled: false,
    }]));
    return { id: "derived", taskMode: "ref2va", h3CharacterGroups: groups, referenceBindings: [
        { id: "scene", assetId: "scene-asset", label: "场景", role: "scene", mediaType: "image", storageKey: "image:scene" },
        { id: "disabled", assetId: "disabled-asset", label: "保留", role: "other", mediaType: "image", storageKey: "image:disabled", enabled: false, tags: ["keep"] },
    ] };
}

test("referenceOrder 用保存 id 时，角色组派生行不沉底（Picture 2/3 不互换）", () => {
    const segment = derivedFixture();
    // 真实数据形态：保存绑定不存 groupId/outfitId，靠 subjectId + 同一 storageKey 与角色组孪生匹配；
    // 派生行保留重新生成的稳定 id（如 binding-nqz403），查不到保存 id 的 referenceOrder。
    segment.referenceBindings!.unshift(
        { id: "binding-10x6n8e", assetId: "muli-asset", label: "<Picture 2>", role: "character_identity", mediaType: "image", subjectId: "node-su", storageKey: "image:su", url: "https://media.test/su" },
    );
    // 顺序真值：角色组行排在场景之前；旧实现末尾按派生 id 查序会把组行沉到数组尾，
    // 变成 [scene, su, shen]，与 referenceOrder 的 [su, scene] 相反。
    segment.referenceOrder = ["binding-10x6n8e", "scene"];
    const refs = refsForSegment(segment);
    assert.deepEqual(refs.map((ref) => ref.storageKey), ["image:su", "image:scene", "image:shen"]);
});

test("manual character Ref order agrees in the editor, prompt ordinals and actual submission", () => {
    const segment = derivedFixture();
    const refs = refsForSegment(segment);
    segment.referenceOrder = [refs[2].bindingId!, refs[0].bindingId!, refs[1].bindingId!];
    const expected = ["image:shen", "image:scene", "image:su"];
    assert.deepEqual(refsForSubmission(segment).map(ref => ref.storageKey), expected);
    assert.deepEqual(compileReferenceSubmission({}, segment).references.map(ref => ref.storageKey), expected);
    assert.equal(segment.referenceBindings?.find(binding => binding.id === "disabled")?.enabled, false);
});

test("手工场景与两个角色组共享解析得到三张参考，ID 来源顺序对齐后台", () => {
    const segment = derivedFixture();
    const refs = refsForSegment(segment);
    assert.deepEqual(refs.map((ref) => ref.storageKey), ["image:scene", "image:su", "image:shen"]);
    const expected = Object.values(segment.h3CharacterGroups!).flatMap((group) => characterGroupBindings(group as unknown as Record<string, unknown>));
    assert.deepEqual(refs.slice(1).map((ref) => [ref.bindingId, ref.assetId, ref.nodeId]), expected.map((binding) => [binding.id, binding.assetId, binding.sourceNodeId]));
});

test("旧角色参考在场景之前时，参考卡与共享编译保留同一图片顺序", () => {
    const segment = derivedFixture();
    segment.referenceBindings!.unshift({
        ...characterGroupBindings(segment.h3CharacterGroups!.su as unknown as Record<string, unknown>)[0],
        id: "old-su", storageKey: "image:old", url: "https://media.test/old",
    });
    assert.deepEqual(refsForSegment(segment).map((ref) => ref.storageKey), ["image:su", "image:scene", "image:shen"]);
});

test("提示词引用序号与提交序号共用分镜优先顺序", () => {
    const segment: H3Segment = { id: "prompt-order", taskMode: "ref2va", referenceBindings: [
        { id: "hongxiao", assetId: "hongxiao", label: "红绡", role: "character_turnaround", subjectId: "hongxiao", mediaType: "image", storageKey: "image:hongxiao" },
        { id: "cottage", assetId: "cottage", label: "草庐", role: "scene", subjectId: "cottage", mediaType: "image", storageKey: "image:cottage" },
        { id: "shenyan", assetId: "shenyan", label: "沈砚", role: "character_turnaround", subjectId: "shenyan", mediaType: "image", storageKey: "image:shenyan" },
        { id: "board-2", assetId: "board-2", label: "Shot 2", role: "storyboard", mediaType: "image", storageKey: "image:board-2" },
        { id: "board-3", assetId: "board-3", label: "Shot 3", role: "storyboard", mediaType: "image", storageKey: "image:board-3" },
        { id: "sword", assetId: "sword", label: "佩剑", role: "prop", subjectId: "sword", mediaType: "image", storageKey: "image:sword" },
    ], storyboardShots: [
        { id: "SH-1" },
        { id: "SH-2", referenceBindingId: "board-2" },
        { id: "SH-3", referenceBindingId: "board-3" },
        { id: "SH-4" },
    ] };

    assert.deepEqual(refsForSegment(segment).map((ref) => ref.bindingId), ["hongxiao", "cottage", "shenyan", "board-2", "board-3", "sword"]);
    assert.deepEqual(refsForSubmission(segment).map((ref) => ref.bindingId), ["board-2", "board-3", "hongxiao", "cottage", "shenyan", "sword"]);
});

test("历史角色快照由当前组刷新且删除孤儿，手工编辑不双写派生项并保留禁用绑定", () => {
    const segment = derivedFixture();
    segment.referenceBindings!.push(
        { id: "old-su", assetId: "old-asset", label: "旧图", role: "character_turnaround", mediaType: "image", groupId: "su", outfitId: "outfit-su", storageKey: "image:old", url: "https://media.test/old?token=old" },
        { id: "orphan", assetId: "orphan-asset", label: "已删", role: "other", mediaType: "image", groupId: "deleted", storageKey: "image:orphan" },
    );
    const refs = refsForSegment(segment);
    assert.deepEqual(refs.map((ref) => ref.storageKey), ["image:scene", "image:su", "image:shen"]);
    const edited = withSegmentRefs(segment, [...refs, { type: "image", url: "", storageKey: "image:prop", name: "道具" }]);
    assert.equal(edited.referenceBindings?.some((binding) => binding.groupId), false);
    assert.deepEqual(edited.referenceBindings?.find((binding) => binding.id === "disabled"), segment.referenceBindings![1]);
    assert.equal(segmentRefsPatch(refs).referenceBindings?.length, 1);
    assert.deepEqual(refsForSegment(removeCharacterGroup(edited, "su")).map((ref) => ref.storageKey), ["image:scene", "image:prop", "image:shen"]);
});

test("角色服装声线关闭与重开不泄漏快照也不删除可恢复目录", () => {
    const segment = derivedFixture();
    segment.h3CharacterGroups!.su.voice = { url: "https://media.test/voice", storageKey: "audio:su", name: "声线" };
    segment.h3CharacterGroups!.su.voiceEnabled = true;
    const off = applyCharacterGroupEdits(segment, "su", { outfitEnabled: false, voiceEnabled: false });
    assert.ok(off.h3CharacterGroups?.su);
    assert.deepEqual(refsForSegment(off).map((ref) => ref.storageKey), ["image:scene", "image:shen"]);
    const on = applyCharacterGroupEdits(off, "su", { outfitEnabled: true, voiceEnabled: true });
    assert.deepEqual(refsForSegment(on).map((ref) => ref.storageKey), ["image:scene", "image:su", "audio:su", "image:shen"]);
    assert.equal(on.referenceBindings?.some((binding) => binding.groupId), false);
});

test("legacy buckets 和禁用手工引用仍兼容，token 更新按 storageKey 去重", () => {
    const segment = derivedFixture();
    const bindings = segment.referenceBindings!;
    segment.referenceBindings = undefined;
    segment.refItems = [];
    segment.refs = { image: [
        { type: "image", url: "", storageKey: "image:scene", name: "场景" },
        { type: "image", url: "", storageKey: "image:disabled", name: "保留", enabled: false },
        { type: "image", url: "https://media.test/su?token=old", storageKey: "image:su", name: "旧角色", groupId: "su", outfitId: "outfit-su" },
    ] };
    const refs = refsForSegment(segment);
    assert.deepEqual(refs.map((ref) => ref.storageKey), ["image:scene", "image:su", "image:shen"]);
    assert.equal(refs[1].url, "https://media.test/su?token=new");
    const edited = withSegmentRefs(segment, refs);
    assert.equal(edited.referenceBindings?.find((binding) => binding.storageKey === "image:disabled")?.enabled, false);
    assert.equal(edited.referenceBindings?.some((binding) => binding.groupId), false);
    const canonical = { ...segment, referenceBindings: bindings };
    assert.deepEqual(segmentRefsPatch(refsForSegment(canonical), canonical).referenceBindings?.find((binding) => binding.id === "disabled"), bindings[1]);
});

const sourceOutfits = [
    { url: "https://media.test/shen-zhao-1.png", name: "三年前·退婚", storageKey: "image:shen-zhao-1" },
    { url: "https://media.test/shen-zhao-2.png", name: "婚后·常服", storageKey: "image:shen-zhao-2" },
    { url: "https://media.test/shen-zhao-3.png", name: "夜行·斗篷", storageKey: "image:shen-zhao-3" },
];

test("图片源转角色后原位接入角色组，保留绑定、顺序和 Clip 职责", () => {
    const segment: H3Segment = { id: "converted", taskMode: "ref2va", referenceBindings: [
        { id: "before", assetId: "a", label: "场景", role: "scene", mediaType: "image", url: "https://media.test/scene.png" },
        { id: "original", assetId: "b", label: "智能生成", role: "other", mediaType: "image", sourceNodeId: "converted-source", url: sourceOutfits[1].url, storageKey: sourceOutfits[1].storageKey, tags: ["keep"] },
        { id: "disabled", assetId: "c", label: "保留参考", role: "other", mediaType: "image", url: "https://media.test/disabled.png", enabled: false },
    ] };
    const source = { characterName: "沈昭宁", characterNodeId: "converted-source", outfits: sourceOutfits };
    const converted = promoteCharacterSourceReferences(segment, source);
    const refs = refsForSegment(converted);
    assert.deepEqual(refs.map((ref) => ref.bindingId), ["before", "original"]);
    assert.equal(refs[1].name, "沈昭宁 · 婚后·常服");
    assert.equal(refs[1].role, "character_turnaround");
    assert.equal(refs[1].subjectId, "converted-source");
    assert.equal(refs[1].assetId, "b");
    assert.deepEqual(refs[1].tags, ["keep"]);
    assert.deepEqual(converted.referenceBindings?.[2], segment.referenceBindings?.[2]);
    assert.deepEqual(groupFrom(converted).outfits.map((outfit) => outfit.enabled), [false, true, false]);
    assert.equal(promoteCharacterSourceReferences(converted, source), converted);
    const refreshed = syncCharacterGroupFromSource(converted, groupFrom(converted).id, source);
    assert.deepEqual(refsForSegment(refreshed).map((ref) => ref.bindingId), ["before", "original"]);
    const storyboard = { ...segment, referenceBindings: segment.referenceBindings!.map((binding) => binding.id === "original" ? { ...binding, role: "storyboard" as const } : binding) };
    assert.equal(promoteCharacterSourceReferences(storyboard, source), storyboard);
    const unrelated = { ...source, characterNodeId: "unrelated" };
    assert.equal(promoteCharacterSourceReferences(segment, unrelated), segment);
});

function groupFrom(segment: H3Segment): H3CharacterGroup {
    const group = Object.values(segment.h3CharacterGroups || {})[0];
    assert.ok(group);
    return group;
}

test("同源 upsert 不能用当前选中的一套覆盖完整服装目录", () => {
    const initial = upsertCharacterGroup({ id: "clip-1", taskMode: "ref2va", refItems: [] }, {
        characterName: "沈昭宁",
        characterNodeId: "character-shen-zhaoning",
        outfits: sourceOutfits,
    });
    const initialGroup = groupFrom(initial);
    const selectedOnly = upsertCharacterGroup(initial, {
        characterName: "沈昭宁",
        characterNodeId: "character-shen-zhaoning",
        outfits: [sourceOutfits[0]],
    });

    const group = groupFrom(selectedOnly);
    assert.equal(initialGroup.outfits.length, 3);
    assert.equal(group.outfits.length, 3);
    assert.deepEqual(group.outfits.map((outfit) => outfit.storageKey), sourceOutfits.map((outfit) => outfit.storageKey));
});

test("编辑当前 Clip 的选择只改变 enabled，不删除目录项", () => {
    const initial = upsertCharacterGroup({ id: "clip-2", taskMode: "ref2va", refItems: [] }, {
        characterName: "沈昭宁",
        characterNodeId: "character-shen-zhaoning",
        outfits: sourceOutfits,
    });
    const group = groupFrom(initial);
    const edited = applyCharacterGroupEdits(initial, group.id, {
        outfitEnabledById: {
            [group.outfits[0].id]: true,
            [group.outfits[1].id]: false,
            [group.outfits[2].id]: false,
        },
    });

    const editedGroup = groupFrom(edited);
    assert.equal(editedGroup.outfits.length, 3);
    assert.deepEqual(refsForSegment(edited).filter((ref) => ref.type === "image").map((ref) => ref.storageKey), ["image:shen-zhao-1"]);
});

test("角色只有声线没有服装时仍保留角色组和声线引用", () => {
    const initial = upsertCharacterGroup({ id: "clip-voice-only", taskMode: "ref2va", refItems: [] }, {
        characterName: "沈昭宁",
        characterNodeId: "character-shen-zhaoning",
        outfits: [],
        voice: { url: "https://media.test/voice.mp3", name: "沈昭宁声线", storageKey: "audio:voice" },
    });

    const group = groupFrom(initial);
    assert.equal(group.outfits.length, 0);
    assert.equal(group.outfitEnabled, false);
    assert.equal(group.voiceEnabled, true);
    assert.deepEqual(refsForSegment(initial).map((ref) => ref.type), ["audio"]);
});

test("关闭服装参考只移除图片引用并保留声线引用", () => {
    const initial = upsertCharacterGroup({ id: "clip-outfit-off", taskMode: "ref2va", refItems: [] }, {
        characterName: "沈昭宁",
        characterNodeId: "character-shen-zhaoning",
        outfits: sourceOutfits,
        voice: { url: "https://media.test/voice.mp3", name: "沈昭宁声线", storageKey: "audio:voice" },
    });
    const group = groupFrom(initial);
    const edited = applyCharacterGroupEdits(initial, group.id, { outfitEnabled: false });

    assert.ok(Object.keys(edited.h3CharacterGroups || {}).length);
    assert.equal(groupFrom(edited).voiceEnabled, true);
    assert.deepEqual(refsForSegment(edited).filter((ref) => ref.type === "image"), []);
    assert.deepEqual(refsForSegment(edited).filter((ref) => ref.type === "audio").map((ref) => ref.storageKey), ["audio:voice"]);
});

test("角色组派生 ref 保留真实源节点和角色四视图语义", () => {
    const group: H3CharacterGroup = {
        id: "group-1",
        characterName: "沈昭宁",
        characterNodeId: "character-shen-zhaoning",
        subjectId: "subject-shen-zhaoning",
        outfits: [{ id: "outfit-1", ...sourceOutfits[0], enabled: true }],
        voiceEnabled: false,
    };

    const [ref] = refsFromCharacterGroup(group);
    assert.equal(ref?.nodeId, "character-shen-zhaoning");
    assert.equal(ref?.role, "character_turnaround");
    assert.equal(ref?.subjectId, "subject-shen-zhaoning");
    assert.equal(ref?.groupId, "group-1");
    assert.equal(ref?.outfitId, "outfit-1");
    assert.equal(ref?.url, sourceOutfits[0].url);
});

test("源角色刷新不因临时切换到文生视频而清空已选参考", () => {
    const initial = upsertCharacterGroup({ id: "clip-mode", taskMode: "ref2va", refItems: [] }, {
        characterName: "沈昭宁",
        characterNodeId: "character-shen-zhaoning",
        outfits: sourceOutfits,
        selectedOutfitKeys: [sourceOutfits[0].storageKey!],
        voice: { url: "https://media.test/voice.mp3", name: "声线", storageKey: "audio:voice" },
    });
    const before = refsForSegment(initial).map((ref) => ref.storageKey);
    const group = groupFrom(initial);
    const textMode = { ...initial, mode: "t2v" as const, taskMode: "t2v" as const };
    const refreshed = syncCharacterGroupFromSource(textMode, group.id, {
        characterName: "沈昭宁",
        characterNodeId: "character-shen-zhaoning",
        outfits: sourceOutfits,
        voice: { url: "https://media.test/voice.mp3", name: "声线", storageKey: "audio:voice" },
    });

    assert.deepEqual(refsForSegment(refreshed).map((ref) => ref.storageKey), before);
    assert.equal(groupFrom(refreshed).outfitEnabled, true);
    assert.equal(groupFrom(refreshed).voiceEnabled, true);
    assert.deepEqual(refsForSegment({ ...refreshed, mode: "ref2va", taskMode: "ref2va" }).map((ref) => ref.storageKey), before);
});

test("源角色原位置换已选形象图后，H3 参考槽显示新图并保留服装绑定", () => {
    const initial = upsertCharacterGroup({ id: "clip-replace", taskMode: "ref2va", refItems: [] }, {
        characterName: "苏青璃", characterNodeId: "character-su", outfits: sourceOutfits,
        selectedOutfitKeys: [sourceOutfits[0].storageKey!],
    });
    const group = groupFrom(initial);
    const before = refsForSegment(initial).find((ref) => ref.type === "image")!;
    const replacement = { url: "https://media.test/new-appearance.png", storageKey: "image:new-appearance", name: "新形象" };
    const updated = syncCharacterGroupFromSource(initial, group.id, {
        characterName: "苏青璃", characterNodeId: "character-su", outfits: [replacement, ...sourceOutfits.slice(1)],
    });
    const after = refsForSegment(updated).find((ref) => ref.type === "image")!;
    assert.equal(after.storageKey, replacement.storageKey);
    assert.equal(after.url, replacement.url);
    assert.equal(after.outfitId, before.outfitId);
    assert.equal(after.bindingId, before.bindingId);
    assert.equal(groupFrom(updated).outfits.length, sourceOutfits.length);
    assert.equal(syncCharacterGroupFromSource(updated, group.id, { characterName: "苏青璃", characterNodeId: "character-su", outfits: [replacement, ...sourceOutfits.slice(1)] }), updated);
});

test("正式制作段无角色组快照时从节点目录派生展示组，勾选按当前绑定 storageKey 命中", () => {
    // 正式投影段：referenceBindings 是后端独立绑定（有 pictureBindingId/subjectId/sourceNodeId），
    // 没有 groupId/outfitId，h3CharacterGroups 也可能为空。
    const segment: H3Segment = {
        id: "prod-1", taskMode: "ref2va",
        referenceBindings: [
            { id: "b-look-a", assetId: "a1", label: "慕璃 · 常服", role: "character_turnaround", tags: [], enabled: true, usage: "reference", mediaType: "image", storageKey: "image:look-a", sourceNodeId: "char-1", subjectId: "P", picturePurpose: ["clothing"] },
            { id: "b-scene", assetId: "a2", label: "内景", role: "scene", tags: [], enabled: true, usage: "reference", mediaType: "image", storageKey: "image:scene", sourceNodeId: "scene-1" },
        ],
    };
    const currentRef: H3Ref = { type: "image", url: "https://media.test/a", name: "慕璃 · 常服", storageKey: "image:look-a", nodeId: "char-1", subjectId: "P", bindingId: "b-look-a", role: "character_turnaround" };
    const source = {
        characterName: "慕璃", characterNodeId: "char-1",
        outfits: [
            { url: "https://media.test/a", name: "常服", storageKey: "image:look-a" },
            { url: "https://media.test/b", name: "嫁衣", storageKey: "image:look-b" },
        ],
    };

    const group = deriveProductionLookGroup(source, segment, currentRef);
    assert.equal(group.id, "derived:char-1");
    assert.equal(group.characterNodeId, "char-1");
    assert.equal(group.subjectId, "P");
    assert.equal(group.voiceEnabled, false, "派生组不带声线（声线不进造型弹窗）");
    assert.deepEqual(group.outfits.map((outfit) => [outfit.id, outfit.enabled]), [["image:look-a", true], ["image:look-b", false]]);

    // 勾选嫁衣（常服仍勾着）：解析为从当前 look-a 切到新选 look-b。
    const switched = resolveProductionLookChange(
        { outfitEnabled: true, outfitEnabledById: { "image:look-a": true, "image:look-b": true }, voiceEnabled: false },
        "image:look-a",
    );
    assert.deepEqual(switched, { storageKey: "image:look-b", fromStorageKey: "image:look-a" });

    // 全部取消：后端无清除显式选择 op，返回 cleared 由 UI 提示去制作台，不发明空选写入。
    assert.deepEqual(
        resolveProductionLookChange({ outfitEnabledById: { "image:look-a": false, "image:look-b": false } }, "image:look-a"),
        { cleared: true },
    );

    // 没有相对当前套的变化（只勾当前套）：null，不回写。
    assert.equal(
        resolveProductionLookChange({ outfitEnabledById: { "image:look-a": true } }, "image:look-a"),
        null,
    );
});

test("editing another H3 reference preserves the host, the borrowed outfit pin and its submitted Picture", () => {
    const pin = { mode: "selected_result", resultId: "lender:character-image:image:white" } as const;
    const clip: H3Segment = { id: "clip", taskMode: "ref2va", referenceBindings: [{
        id: "borrow", assetId: "lender", sourceNodeId: "lender", subjectId: "host", pictureBindingId: "guest-costume",
        picturePurpose: ["clothing"], resultSelectionPolicy: pin, label: "白衣", role: "character_turnaround",
        enabled: true, usage: "reference", tags: [], mediaType: "image", storageKey: "image:white",
    }] };
    const next = withSegmentRefs(clip, [...refsForSegment(clip), { type: "image", url: "", storageKey: "image:lantern", name: "灯笼" }]);
    assert.deepEqual(next.referenceBindings?.[0]?.resultSelectionPolicy, pin);
    const project = { nodes: [{ id: "lender", type: "character" }], referenceCatalog: [
        { id: "lender", name: "出借人", mediaType: "image", storageKey: "image:wrong-cover" },
    ] };
    assert.deepEqual(compileReferenceSubmission(project, next).references.map(row =>
        [row.token, row.storageKey, row.subjectId, row.pictureBindingId]), [
        ["<Picture 1>", "image:white", "host", "guest-costume"],
        ["<Picture 2>", "image:lantern", undefined, undefined],
    ]);
});


test("picking a node can add the same image for another purpose without duplicating existing slots", () => {
    const image: H3Ref = { type: "image", url: "", storageKey: "image:shared", name: "场景", role: "scene", usage: "reference" };
    const first: H3Ref = { ...image, usage: "first_frame" };
    const blocking: H3Ref = { ...image, role: "blocking" };
    assert.deepEqual(newReferenceCandidates([first], [image, image, first, blocking]), [image, blocking]);
    assert.deepEqual(newReferenceCandidates([image], [first]), [first]);
    const clip = withSegmentRefs({ id: "clip", taskMode: "ref2va" }, [first, ...newReferenceCandidates([first], [image])]);
    assert.deepEqual(refsForSubmission(clip).map(ref => [ref.storageKey, ref.usage]), [["image:shared", "first_frame"], ["image:shared", "reference"]]);
    assert.deepEqual(newReferenceCandidates(refsForSubmission(clip), [image, first]), []);
});

test("manual picks, drops and replacements pin an archive without changing live bindings", () => {
    const chosen: H3Ref = { type: "image", url: "", storageKey: "image:chosen", name: "构图", role: "blocking", nodeId: "source", assetId: "changing-catalog" };
    const pin = fixedManualArchiveImage(chosen);
    const dropped = fixedManualArchiveImage({ ...chosen, nodeId: undefined, assetId: undefined });
    const before = withSegmentRefs({ id: "clip", duration: 5, taskMode: "ref2va" }, [{ ...chosen, storageKey: "image:old" }]);
    const target = refsForSegment(before)[0];
    const overwritten = replaceSegmentReference(before, target, [chosen]);
    const project = { nodes: [{ id: "source", type: "image", metadata: { storageKey: "image:next" } }],
        referenceCatalog: [{ id: "changing-catalog", label: "更新后的主图", mediaType: "image", storageKey: "image:next" }] };
    for (const segment of [withSegmentRefs(before, [pin]), withSegmentRefs(before, [dropped]), overwritten]) {
        const binding = segment.referenceBindings![0];
        assert.equal(binding.mediaBinding, "fixed_archive");
        assert.equal(binding.sourceNodeId, undefined);
        // Even an older/imported catalog with a source on the same asset ID cannot move a pin.
        const candidate = { ...segment, referenceBindings: [{ ...binding, assetId: "changing-catalog", sourceNodeId: "source" }] };
        assert.deepEqual(compileReferenceSubmission(project, candidate).references.map(ref => ref.storageKey), ["image:chosen"]);
    }
    assert.equal(overwritten.referenceBindings![0].id, target.bindingId);
    assert.equal(compileReferenceSubmission(project, before).references[0].storageKey, "image:next");
    const scene = { ...chosen, role: "scene" as const };
    assert.equal(fixedManualArchiveImage(scene, true), scene);
    const storyboard = { ...chosen, role: "storyboard" as const };
    assert.equal(fixedManualArchiveImage(storyboard), storyboard);
});

test("read-only H3 media resolves legacy live slots like Studio/submission, without rewriting stored references", () => {
    const image: H3Ref = { url: "/media/image%3Aold", storageKey: "image:old", type: "image", name: "图片", role: "blocking", nodeId: "source", assetId: "catalog" };
    const pinned = fixedManualArchiveImage({ ...image, usage: "first_frame" });
    const legacy = { ...image, usage: "last_frame" as const };
    const catalogOnly = { ...image, assetId: "catalog-only", nodeId: undefined, name: "独立目录图", storageKey: "image:catalog-old" };
    const segment = withSegmentRefs({ id: "formal", duration: 7, prompt: "图 <Picture 1> 与 <Picture 2>" }, [pinned, legacy, catalogOnly]);
    const original = structuredClone(segment);
    const [fixed, live, byCatalog] = refsForSubmission(segment);
    assert.equal(live.storageKey, "image:old");
    const graph = { nodes: [{ id: "source", type: "image", metadata: { storageKey: "image:new" } }],
        referenceCatalog: [{ id: "catalog-only", label: "目录图", mediaType: "image", storageKey: "image:catalog-new" }] };
    const overlay = effectiveImageDisplay(graph, segment);
    assert.deepEqual(overlay.get(live.bindingId!), { storageKey: "image:new", url: "/media/image%3Anew", mimeType: undefined });
    assert.equal(overlay.get(byCatalog.bindingId!)?.storageKey, "image:catalog-new");
    assert.equal(overlay.has(fixed.bindingId!), false, "fixed image still displays its archived input");
    assert.deepEqual(compileReferenceSubmission(graph, segment).references.map(ref => ref.storageKey), ["image:old", "image:new", "image:catalog-new"]);
    assert.deepEqual(segment, original);
    assert.equal(live.usage, "last_frame");
});

test("a delayed Shot track refresh never replaces current ordinary H3 references", () => {
    const image = (id: string, role: H3Ref["role"], value: string) => ({
        id, assetId: value, label: id, mediaType: "image" as const, role: role!, storageKey: value,
        enabled: true, usage: "reference" as const, tags: [],
    });
    const keyframe = image("kf", "storyboard", "image:kf-previous");
    const current = image("manual", "blocking", "image:current");
    const newOrdinary = image("new", "prop", "image:added");
    const clip = { id: "clip", referenceBindings: [current, keyframe, newOrdinary] };
    const staleTrack = { clip: { referenceBindings: [image("manual", "blocking", "image:old"), image("kf", "storyboard", "image:kf-new")],
        storyboardShots: [{ id: "shot", referenceBindingId: "kf", duration: 4 }], duration: 4 } };
    const overlay = withDerivedStoryboardTrack(clip, staleTrack);
    assert.deepEqual(overlay.referenceBindings?.map(ref => [ref.id, ref.storageKey]), [
        ["manual", "image:current"], ["kf", "image:kf-new"], ["new", "image:added"],
    ]);
    assert.deepEqual(clip.referenceBindings, [current, keyframe, newOrdinary]);
});

test("an H3 ordinary add or replace never writes a stale projected Shot frame", () => {
    const archive = (id: string, role: "storyboard" | "blocking", storageKey: string) => ({
        id, assetId: id, label: id, mediaType: "image" as const, role, storageKey,
        enabled: true, usage: "reference" as const, tags: [],
    });
    const raw = { id: "clip", duration: 4, productionClipProjection: { targetId: "SOURCE" },
        storyboardShots: [{ id: "shot", duration: 4, referenceBindingId: "frame" }],
        referenceBindings: [archive("frame", "storyboard", "image:old"), archive("ordinary", "blocking", "image:original")] };
    const visible = withDerivedStoryboardTrack(raw, { clip: { duration: 4, storyboardShots: raw.storyboardShots,
        referenceBindings: [archive("frame", "storyboard", "image:new")] } });
    const refs = refsForSegment(visible);
    const extra: H3Ref = { url: "", storageKey: "image:new-ordinary", type: "image", role: "blocking", name: "inserted" };
    for (const edited of [withSegmentRefs(visible, [...refs, extra]), withSegmentRefs(visible,
        refs.map(ref => ref.bindingId === "ordinary" ? { ...ref, storageKey: "image:replaced" } : ref))]) {
        assert.equal(storyboardEditChanged(visible, edited), false, "the drop did not edit the visible Shot");
        assert.equal(storyboardEditChanged(raw, edited), true, "raw canvas alone would misroute this drop");
        const ordinaryWrite = withoutStoryboardOverlay(raw, edited, visible);
        assert.equal(storyboardEditChanged(raw, ordinaryWrite), false, "the metadata router must not write a Shot");
        assert.equal(ordinaryReferenceEditChanged(raw, ordinaryWrite), true, "the edit must reach the persisted ordinary policy");
        assert.equal(ordinaryWrite.referenceBindings[0].storageKey, "image:old", "do not store the read overlay in the canvas");
        const reopened = withDerivedStoryboardTrack(ordinaryWrite as H3Segment, { clip: { duration: 4,
            storyboardShots: raw.storyboardShots, referenceBindings: [archive("frame", "storyboard", "image:new")] } });
        assert.equal(reopened.referenceBindings?.[0].storageKey, "image:new");
        assert.ok(reopened.referenceBindings?.some(ref => ["image:new-ordinary", "image:replaced"].includes(ref.storageKey || "")));
    }
});

test("formal reference-lane picks and drops accept storyboard filenames without editing any Shot", () => {
    const formal: H3Segment = { id: "clip", productionClipProjection: { targetId: "C1" }, storyboardModeEnabled: true,
        storyboardShots: [{ id: "shot", duration: 2 }], duration: 2, taskMode: "ref2va" };
    const image: H3Ref = { url: "/board", name: "分镜01.png", type: "image", storageKey: "image:board", nodeId: "source" };
    for (const candidate of [image, { ...image, role: "keyframe" as const, bindingId: "other-shot-slot" }]) {
        const picked = referenceLaneInput(formal, candidate);
        assert.equal(picked.role, "other");
        assert.equal(picked.bindingId, undefined);
        assert.equal(picked.mediaBinding, "fixed_archive");
        const edited = withSegmentRefs(formal, [picked]);
        assert.deepEqual(edited.storyboardShots, formal.storyboardShots);
        assert.equal(storyboardEditChanged(formal, edited), false);
        assert.equal(ordinaryReferenceEditChanged(formal, edited), true);
        assert.equal(edited.referenceBindings![0].storageKey, image.storageKey);
    }
    const scene = referenceLaneInput(formal, image, true);
    assert.equal(scene.role, "scene");
    assert.equal(scene.nodeId, image.nodeId, "an actual scene node still follows its source");
});
