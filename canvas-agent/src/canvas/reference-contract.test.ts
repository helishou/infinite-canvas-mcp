import test from "node:test";
import assert from "node:assert/strict";

import { assertReferenceCompilation, characterGroupBindings, compileReferenceSubmission, normalizeReferenceRole } from "./reference-contract.js";

test("legacy director identity references normalize to H3 character_identity, not other", () => {
    assert.equal(normalizeReferenceRole("identity"), "character_identity");
    const result = compileReferenceSubmission({}, { taskMode: "ref2va", prompt: "<Picture 1>", referenceBindings: [
        { id: "cui", assetId: "cui", label: "Cuizi", role: "identity", subjectId: "C_CUI", tags: [], enabled: true, usage: "reference", mediaType: "image", url: "https://example.test/cui.png" },
    ] });
    assert.equal(result.references[0].role, "character_identity");
    assert.equal(result.references[0].subjectId, "C_CUI");
});

test("分镜图片固定占用最前 Picture 槽，旧提示词按绑定身份改写", () => {
    const binding = (id: string, role: "storyboard" | "character_identity") => ({
        id, assetId: id, label: id, role, tags: [], enabled: true, usage: "reference", mediaType: "image", url: `https://example.test/${id}.png`,
    });
    const result = compileReferenceSubmission({}, {
        taskMode: "ref2va",
        prompt: "<Picture 1> <Picture 2> <Picture 3> <Picture 4>",
        referenceBindings: [binding("person-a", "character_identity"), binding("board-a", "storyboard"), binding("person-b", "character_identity"), binding("board-b", "storyboard")],
        storyboardShots: [{ referenceBindingId: "board-b" }, { referenceBindingId: "board-a" }],
    });
    assert.deepEqual(result.references.map((ref) => [ref.token, ref.id]), [
        ["<Picture 1>", "board-b"], ["<Picture 2>", "board-a"], ["<Picture 3>", "person-a"], ["<Picture 4>", "person-b"],
    ]);
    assert.equal(result.semanticPrompt, "<Picture 1> <Picture 2> <Picture 3> <Picture 4>");
    assert.equal(result.compiledPrompt, "<Picture 3> <Picture 2> <Picture 4> <Picture 1>");
});

test("单张分镜图也排在人物图之前", () => {
    const refs = ["person-a", "person-b", "board"].map((id) => ({
        id, assetId: id, label: id, role: id === "board" ? "storyboard" : "other",
        tags: [], enabled: true, usage: "reference", mediaType: "image", url: `https://example.test/${id}.png`,
    }));
    const result = compileReferenceSubmission({}, { taskMode: "ref2va", prompt: "<Picture 1> <Picture 2> <Picture 3>", referenceBindings: refs });
    assert.deepEqual(result.references.map((ref) => ref.id), ["board", "person-a", "person-b"]);
    assert.equal(result.compiledPrompt, "<Picture 2> <Picture 3> <Picture 1>");
});

test("主体绑定图片排在普通场景图前并同步重映射提示词编号", () => {
    const binding = (id: string, role: "scene" | "character_identity", subjectId?: string) => ({
        id, assetId: id, label: id, role, subjectId, tags: [], enabled: true, usage: "reference", mediaType: "image", url: `https://example.test/${id}.png`,
    });
    const result = compileReferenceSubmission({}, {
        taskMode: "ref2va",
        prompt: "subject_definitions:\n<Subject 1> is Shen Yan, represented by <Picture 2>.\n<Subject 2> is Hong Xiao, represented by <Picture 3>.\n<Subject 3> is the cottage interior board, represented by <Picture 1>.\nsummary:\nUse all three references.",
        referenceBindings: [binding("cottage", "scene"), binding("shen-yan", "character_identity", "shen-yan"), binding("hong-xiao", "character_identity", "hong-xiao")],
    });
    assert.deepEqual(result.references.map((reference) => reference.id), ["shen-yan", "hong-xiao", "cottage"]);
    assert.match(result.compiledPrompt, /<Subject 1> is Shen Yan, represented by <Picture 1>/);
    assert.match(result.compiledPrompt, /<Subject 2> is Hong Xiao, represented by <Picture 2>/);
    assert.match(result.compiledPrompt, /<Subject 3> is the cottage interior board, represented by <Picture 3>/);
});

for (const boundCharacters of [1, 2]) {
    test(`换角提示词含场景和${boundCharacters}个绑定角色时，不追加冲突图片或改写 Subject 编号`, () => {
        const binding = (id: string, subjectId?: string) => ({
            id, assetId: id, label: id, subjectId, role: subjectId ? "character_identity" : "other",
            tags: [], enabled: true, usage: "reference", mediaType: "image", storageKey: `image:${id}`,
        });
        const prompt = [
            "subject_definitions:",
            "<Subject 1> is the man in <Picture 2>, replacing the red mannequin in <Video 1>.",
            "<Subject 2> is the woman in <Picture 1>, replacing the white mannequin in <Video 1>.",
            "<Subject 3> is the complete environment in <Picture 3>.",
            "summary:",
            "<Subject 1> and <Subject 2> retain the choreography from <Video 1> inside <Subject 3>.",
        ].join("\n");
        const segment = { taskMode: "ref2va", prompt, referenceBindings: [
            binding("woman", "woman"), binding("man", boundCharacters === 2 ? "man" : undefined), binding("scene"),
            { ...binding("dance"), mediaType: "video", storageKey: "video:dance" },
        ] };
        const before = structuredClone(segment);
        const result = compileReferenceSubmission({}, segment);
        assert.deepEqual(result.references.map((reference) => [reference.token, reference.storageKey]), [
            ["<Picture 1>", "image:woman"], ["<Picture 2>", "image:man"], ["<Picture 3>", "image:scene"], ["<Video 1>", "video:dance"],
        ]);
        assert.equal(result.compiledPrompt, prompt);
        assert.deepEqual(segment, before);
    });
}

test("已按提交顺序编写的人物与非主体场景定义不按旧参考顺序再次重映射", () => {
    const binding = (id: string, subjectId?: string) => ({
        id, assetId: id, label: id, subjectId, role: subjectId ? "character_identity" : "scene",
        tags: [], enabled: true, usage: "reference", mediaType: "image", storageKey: `image:${id}`,
    });
    const prompt = "subject_definitions:\n<Subject 1> is the woman in <Picture 1>; retain <Picture 1>.\n<Subject 2> is the man in <Picture 2>.\n<Subject 3> is the environment in <Picture 3>.\nsummary:\nKeep the dance.";
    const result = compileReferenceSubmission({}, {
        taskMode: "ref2va", prompt,
        referenceBindings: [binding("scene"), binding("woman", "woman"), binding("man", "man")],
    });
    assert.deepEqual(result.references.map((reference) => reference.id), ["woman", "man", "scene"]);
    assert.equal(result.compiledPrompt, prompt);
});

test("已按 Shot 与 Subject 明确绑定的正式提示词保持实际 Picture 顺序", () => {
    const binding = (id: string, label: string, role: string, subjectId?: string) => ({
        id, assetId: id, label, role, subjectId, tags: [], enabled: true, usage: "reference", mediaType: "image", url: `https://example.test/${id}.png`,
    });
    const prompt = [
        "subject_definitions:",
        "<Picture 1> is the persisted storyboard frame for [Shot 2].",
        "<Picture 2> is the persisted storyboard frame for [Shot 3].",
        "<Subject 1> is Hongxiao, represented by <Picture 3>.",
        "<Subject 2> is the cottage, represented by <Picture 4>.",
        "<Subject 3> is Shen Yan, represented by <Picture 5>.",
        "<Subject 4> is his sword, represented by <Picture 6>.",
        "summary:",
        "Use the references in the authored shot order.",
        "detailed_description:",
        "[Shot 2] Match the serpent frame with <Picture 1>.",
        "[Shot 3] Continue from the rod frame <Picture 2>.",
    ].join("\n");
    const result = compileReferenceSubmission({}, {
        taskMode: "ref2va",
        prompt,
        referenceBindings: [
            binding("hongxiao", "Hongxiao", "character_turnaround", "hongxiao"),
            binding("cottage", "Cottage", "scene", "cottage"),
            binding("shenyan", "Shen Yan", "character_turnaround", "shenyan"),
            binding("board-2", "Shot 2 frame", "storyboard"),
            binding("board-3", "Shot 3 frame", "storyboard"),
            binding("sword", "Sword", "prop", "sword"),
        ],
        storyboardShots: [
            { id: "SH-1" },
            { id: "SH-2", referenceBindingId: "board-2" },
            { id: "SH-3", referenceBindingId: "board-3" },
            { id: "SH-4" },
        ],
    });

    assert.deepEqual(result.references.map((reference) => reference.id), ["board-2", "board-3", "hongxiao", "cottage", "shenyan", "sword"]);
    assert.equal(result.compiledPrompt, prompt);
});

test("提示词使用公开编号标签，主体定义补入对应图片引用", () => {
    const project = { referenceCatalog: [
        { id: "a", label: "人物", mediaType: "image", role: "character_identity", tags: [], storageKey: "image:a" },
        { id: "b", label: "分镜", mediaType: "image", role: "storyboard", tags: [], storageKey: "image:b" },
    ] };
    const segment = { taskMode: "ref2va", prompt: "subject_definitions:\n<subject 1> 人物定义\nsummary:\n对照 <picture 1>", referenceBindings: [
        { id: "bind-b", assetId: "b", label: "分镜", role: "storyboard", tags: [], enabled: true, usage: "reference" },
        { id: "bind-a", assetId: "a", label: "人物", role: "character_identity", tags: [], enabled: true, usage: "reference", subjectId: "person-a" },
    ] };
    const result = compileReferenceSubmission(project, segment);
    assert.equal(result.compiledPrompt, "subject_definitions:\n<Subject 1> 人物定义 (<Picture 2>).\nsummary:\n对照 <Picture 1>");
    assert.deepEqual(result.references.map((ref) => ref.role), ["storyboard", "character_identity"]);
    assert.equal(result.issues.filter((issue) => issue.severity === "error").length, 0);
});

test("无图片锚点的旧主体定义可补图，但语义 Subject 标签不随图片序号重编号", () => {
    const result = compileReferenceSubmission({}, {
        taskMode: "ref2va",
        prompt: "subject_definitions:\n<Subject 7> is the traveller.\nsummary:\n<Subject 7> walks in.",
        referenceBindings: [{ id: "traveller", assetId: "traveller", label: "Traveller", subjectId: "traveller", role: "character_identity", tags: [], enabled: true, usage: "reference", mediaType: "image", storageKey: "image:traveller" }],
    });
    assert.equal(result.compiledPrompt, "subject_definitions:\n<Subject 7> is the traveller (<Picture 1>).\nsummary:\n<Subject 7> walks in.");
});

test("旧 refs 首次读取可归一化为 bindings，色卡只警告不阻断", () => {
    const result = compileReferenceSubmission({}, { taskMode: "ref2va", prompt: "<Picture 1>", refItems: [{ url: "http://local/palette.png", type: "image", name: "项目色卡" }] });
    assert.equal(result.migratedLegacyRefs, true);
    assert.equal(result.bindings.length, 1);
    assert.equal(result.bindings[0].role, "palette");
    assert.ok(result.issues.some((issue) => issue.code === "palette_as_runtime_reference" && issue.severity === "warning"));
});

test("公开编号标签规范化为 H3 接口大小写", () => {
    const result = compileReferenceSubmission({}, { taskMode: "ref2va", prompt: "<subject 1> from <picture 2>", referenceBindings: [] });
    assert.equal(result.compiledPrompt, "<Subject 1> from <Picture 2>");
});

test("非角色 Subject 定义只需在提示词中声明，不按角色卡数量卡控", () => {
    const result = compileReferenceSubmission({}, {
        taskMode: "ref2va",
        prompt: "subject_definitions:\n<Subject 1> 一把旧雨伞\nsummary:\n<Subject 1> 被拿起",
        referenceBindings: [],
    });
    assert.equal(result.issues.filter((issue) => issue.code === "prompt_reference_missing" && issue.severity === "error").length, 0);
});

test("公开编号标签引用未启用的素材时预检报错", () => {
    const result = compileReferenceSubmission({}, { taskMode: "ref2va", prompt: "<Picture 1>", referenceBindings: [] });
    assert.ok(result.issues.some((issue) => issue.code === "prompt_reference_missing" && issue.severity === "error"));
});

test("T2V 提示词引用参考素材时预检阻断", () => {
    const result = compileReferenceSubmission({}, { taskMode: "t2v", prompt: "沿用 <Picture 1> 的人物", referenceBindings: [] });
    assert.ok(result.issues.some((issue) => issue.code === "t2v_prompt_uses_reference" && issue.severity === "error"));
});

test("Clip 绑定职责覆盖项目资产默认职责，但媒体读取项目资产最新版本", () => {
    const project = { referenceCatalog: [{ id: "asset-1", label: "项目素材", mediaType: "image", role: "scene", tags: ["项目标签"], storageKey: "image:new" }] };
    const segment = { taskMode: "ref2va", prompt: "<picture 1>", referenceBindings: [{ id: "binding-1", assetId: "asset-1", label: "旧快照", role: "blocking", tags: ["本镜站位"], enabled: true, usage: "reference", storageKey: "image:old" }] };
    const result = compileReferenceSubmission(project, segment);

    assert.equal(result.references[0].role, "blocking");
    assert.deepEqual(result.references[0].tags, ["本镜站位"]);
    assert.equal(result.references[0].storageKey, "image:new");
});

test("同一媒体在不同 Clip 保留各自名称与主体，来源节点的新主图在提交时解析", () => {
    const project = {
        referenceCatalog: [{ id: "shared", label: "全局名称", mediaType: "image", role: "other", tags: [], storageKey: "image:old" }],
        nodes: [{ id: "smart", type: "config", metadata: { smart: true, generationMode: "image", primaryImageId: "new", images: [{ id: "new", content: "/media/new", storageKey: "image:new", mimeType: "image/png" }] } }],
    };
    const binding = (label: string, subjectId: string) => [{
        id: `bind-${subjectId}`, assetId: "shared", label, role: "character_identity", tags: [subjectId],
        subjectId, sourceNodeId: "smart", enabled: true, usage: "reference",
    }];
    const first = compileReferenceSubmission(project, { taskMode: "ref2va", prompt: "<Picture 1>", referenceBindings: binding("角色甲", "a") });
    const second = compileReferenceSubmission(project, { taskMode: "ref2va", prompt: "<Picture 1>", referenceBindings: binding("角色乙", "b") });
    assert.deepEqual([first.references[0].label, second.references[0].label], ["角色甲", "角色乙"]);
    assert.deepEqual([first.references[0].subjectId, second.references[0].subjectId], ["a", "b"]);
    assert.deepEqual([first.references[0].storageKey, second.references[0].storageKey], ["image:new", "image:new"]);
});

// 角色组参考绑定是 h3CharacterGroups 的派生视图：写工具整组替换 bindings 时不必重建它们。
// 这是 h3_set_reference_bindings 26/64 失败（character_group_binding_count /
// character_group_binding_source_mismatch）的根因修复。
const characterNode = {
    id: "character-1",
    type: "character",
    metadata: {
        characterAssetId: "asset-char-1",
        characterName: "沈侯",
        characterImages: [
            { url: "http://media.test/a.png", storageKey: "image:a", outfit: "常服", role: "character_turnaround" },
            { url: "http://media.test/b.png", storageKey: "image:b", outfit: "夜行", role: "character_turnaround" },
        ],
    },
};
const groupProject = { nodes: [characterNode] };
const groupSegment = (bindings: unknown[]) => ({
    taskMode: "ref2va",
    prompt: "<Subject 1> 走出画面\n<d>[Chinese] 既然如此，我谢家与你们再无干系。</d>",
    h3CharacterGroups: {
        "group-1": {
            id: "group-1",
            characterName: "沈侯",
            characterAssetId: "asset-char-1",
            characterNodeId: "character-1",
            subjectId: "shen-hou",
            outfitEnabled: true,
            outfits: [
                { id: "outfit-1", url: "http://media.test/a.png", storageKey: "image:a", name: "常服", role: "character_turnaround", enabled: true },
                { id: "outfit-2", url: "http://media.test/b.png", storageKey: "image:b", name: "夜行", role: "character_turnaround", enabled: true },
            ],
            voiceEnabled: false,
        },
    },
    referenceBindings: bindings,
});

test("整组替换 bindings 不含角色组派生行时，编译器仍提交角色组服装并零报错", () => {
    const result = compileReferenceSubmission(groupProject, groupSegment([
        { id: "bind-scene", assetId: "asset-scene", label: "雪庭院", role: "scene", tags: [], enabled: true, usage: "reference", storageKey: "image:scene" },
    ]));
    const errors = result.issues.filter((issue) => issue.severity === "error");
    assert.deepEqual(errors, [], errors.map((issue) => issue.message).join("；"));
    const groupRefs = result.references.filter((ref) => ref.groupId === "group-1");
    assert.equal(groupRefs.length, 2);
    assert.deepEqual(groupRefs.map((ref) => ref.outfitId), ["outfit-1", "outfit-2"]);
    assert.deepEqual([...new Set(groupRefs.map((ref) => ref.sourceNodeId))], ["character-1"]);
    assert.deepEqual([...new Set(groupRefs.map((ref) => ref.subjectId))], ["shen-hou"]);
    assert.ok(result.references.some((ref) => ref.label === "雪庭院"));
});

test("关闭服装总开关不提交图片，保留单件选择且不关闭声线", () => {
    const segment = groupSegment([]);
    const group = segment.h3CharacterGroups["group-1"];
    const enabledRefs = characterGroupBindings(group);
    segment.referenceBindings = enabledRefs;
    group.outfitEnabled = false;
    const withVoice = { ...segment, h3CharacterGroups: { "group-1": {
        ...group, voiceEnabled: true, voice: { url: "http://media.test/voice.mp3", storageKey: "audio:voice" },
    } } };
    const before = structuredClone(withVoice);
    const result = compileReferenceSubmission(groupProject, withVoice);
    assert.deepEqual(result.references.map((ref) => ref.mediaType), ["audio"]);
    assert.deepEqual(result.issues.filter((issue) => issue.severity === "error"), []);
    assert.deepEqual(withVoice, before, "编译不得清空服装目录或单件选择");
    group.outfitEnabled = true;
    assert.deepEqual(compileReferenceSubmission(groupProject, segment).references.map((ref) => ref.storageKey), ["image:a", "image:b"]);
});

test("段级音色覆写只给 voiceStorageKey（无 url）时仍派生参考音频绑定", () => {
    const group = { id: "group-voice-only", characterName: "路人", characterNodeId: "character-1", subjectId: "SUB_ROAD",
        outfits: [], voiceEnabled: true, voice: { storageKey: "voice:路人-指定", name: "指定音色" } };
    const refs = characterGroupBindings(group as any);
    const audio = refs.find((ref) => ref.mediaType === "audio");
    assert.ok(audio, "只有 storageKey 的手动指定音色也必须进入参考绑定");
    assert.equal(audio!.storageKey, "voice:路人-指定");
    assert.equal(audio!.groupId, "group-voice-only");
});

for (const role of ["scene", "storyboard"] as const) {
    test(`刷新旧角色绑定保持 Picture 的媒体语义，兼容${role}排序`, () => {
        const segment = groupSegment([]);
        const outfits = characterGroupBindings(segment.h3CharacterGroups["group-1"]);
        segment.referenceBindings = [
            { ...outfits[1], id: "legacy-outfit-b", storageKey: "image:stale-b" },
            { id: "scene", assetId: "scene", label: "场景", role, mediaType: "image", storageKey: "image:scene", enabled: true, tags: [], usage: "reference" },
            { ...outfits[0], id: "legacy-outfit-a", storageKey: "image:stale-a" },
        ];
        segment.prompt = "<Picture 1> / <Picture 2> / <Picture 3>";
        const before = structuredClone(segment);
        const result = compileReferenceSubmission(groupProject, segment);
        const media = [...result.compiledPrompt.matchAll(/<Picture (\d+)>/g)]
            .map((match) => result.references.filter((ref) => ref.mediaType === "image")[Number(match[1]) - 1].storageKey);
        assert.deepEqual(media, ["image:b", "image:scene", "image:a"]);
        assert.deepEqual(result.issues.filter((issue) => issue.severity === "error"), []);
        assert.deepEqual(segment, before, "生成编译不得改写已保存提示词和参考快照");
    });
}

test("角色组派生 binding 的存量快照被逐条覆盖，id 与顺序保持稳定", () => {
    const stale = [{
        id: "stale-binding-id", assetId: "asset-x", label: "旧快照", role: "character_turnaround", tags: [],
        enabled: true, usage: "reference", groupId: "group-1", outfitId: "outfit-1", sourceNodeId: "wrong-node", subjectId: "wrong-subject",
    }];
    const first = compileReferenceSubmission(groupProject, groupSegment(stale));
    const second = compileReferenceSubmission(groupProject, groupSegment([]));
    assert.deepEqual(first.references.map((ref) => ref.id), second.references.map((ref) => ref.id));
    assert.ok(!first.references.some((ref) => ref.id === "stale-binding-id"));
    const outfit1 = first.references.find((ref) => ref.outfitId === "outfit-1");
    assert.equal(outfit1?.sourceNodeId, "character-1");
    assert.equal(outfit1?.subjectId, "shen-hou");
});

test("disabling an earlier outfit keeps the saved Picture slot for the selected replacement", () => {
    const segment = groupSegment([]);
    const group = segment.h3CharacterGroups["group-1"];
    const second = characterGroupBindings(group)[1];
    const scene = { id: "scene", assetId: "scene", label: "Scene", role: "scene", enabled: true, usage: "reference",
        tags: [], storageKey: "image:room", mediaType: "image" };
    segment.referenceBindings = [scene, second];
    Object.assign(segment, { referenceOrder: [second.id, scene.id] });
    group.outfits[0].enabled = false;
    segment.prompt = "<Picture 1> is the actor; <Picture 2> is the room.";
    const result = compileReferenceSubmission(groupProject, segment);
    assert.deepEqual(result.references.map(ref => [ref.token, ref.storageKey]), [["<Picture 1>", "image:b"], ["<Picture 2>", "image:room"]]);
    assert.equal(result.compiledPrompt, segment.prompt);
});

test("角色组没有任何启用服装时只提交手工参考，不产生空派生行", () => {
    const segment = groupSegment([]);
    segment.h3CharacterGroups["group-1"].outfits.forEach((outfit) => { outfit.enabled = false; });
    const result = compileReferenceSubmission(groupProject, segment);
    assert.equal(result.references.filter((ref) => ref.groupId === "group-1").length, 0);
    assert.equal(result.issues.filter((issue) => issue.severity === "error").length, 0);
});

test("同一主体同一张图占两个 Picture 槽位只提示不阻断，不同主体共用只报警", () => {
    const binding = (id: string, subjectId: string) => ({
        id, assetId: id, label: id, role: "character_identity", tags: [], enabled: true, usage: "reference", mediaType: "image",
        subjectId, storageKey: "image:dup", url: "https://example.test/dup.png",
    });
    const duplicated = compileReferenceSubmission({}, { taskMode: "ref2va", prompt: "x",
        referenceBindings: [binding("bind-a", "SUB_MULI"), binding("bind-b", "SUB_MULI")] });
    assert.ok(duplicated.issues.some((issue) => issue.code === "duplicate_reference_media" && issue.severity === "warning"),
        duplicated.issues.map((issue) => `${issue.code}:${issue.message}`).join("；"));

    const shared = compileReferenceSubmission({}, { taskMode: "ref2va", prompt: "x",
        referenceBindings: [binding("bind-a", "SUB_MULI"), binding("bind-b", "SUB_LONGWANG")] });
    assert.ok(shared.issues.some((issue) => issue.code === "shared_reference_media" && issue.severity === "warning"));
    assert.equal(shared.issues.some((issue) => issue.code === "duplicate_reference_media"), false);
});

test("绑定快照被资产库或源节点媒体覆盖时报 binding_storage_key_overridden 警告", () => {
    const project = {
        referenceCatalog: [{ id: "asset-1", label: "角色主图", mediaType: "image", role: "character_identity", tags: [], storageKey: "image:main" }],
        nodes: [{ id: "smart", type: "config", metadata: { smart: true, generationMode: "image", primaryImageId: "new", images: [{ id: "new", content: "/media/new", storageKey: "image:node", mimeType: "image/png" }] } }],
    };
    const binding = (extra: Record<string, unknown>) => ({ id: "b1", assetId: "asset-1", label: "片段级造型", role: "character_identity", tags: [], enabled: true, usage: "reference", storageKey: "image:outfit", subjectId: "SUB", ...extra });
    // 资产库主图覆盖绑定快照：警告说明覆盖来源与两个 storageKey。
    const byAsset = compileReferenceSubmission(project, { taskMode: "ref2va", prompt: "<Picture 1>", referenceBindings: [binding({})] });
    const assetWarning = byAsset.issues.find((issue) => issue.code === "binding_storage_key_overridden");
    assert.ok(assetWarning, byAsset.issues.map((issue) => issue.message).join("；"));
    assert.equal(assetWarning!.severity, "warning");
    assert.match(assetWarning!.message, /项目参考库快照/);
    assert.match(assetWarning!.message, /image:outfit/);
    assert.match(assetWarning!.message, /image:main/);
    // 源节点媒体参与合并时优先报告为覆盖来源。
    const bySource = compileReferenceSubmission(project, { taskMode: "ref2va", prompt: "<Picture 1>", referenceBindings: [binding({ sourceNodeId: "smart" })] });
    const sourceWarning = bySource.issues.find((issue) => issue.code === "binding_storage_key_overridden");
    assert.ok(sourceWarning);
    assert.match(sourceWarning!.message, /源节点媒体/);
    assert.match(sourceWarning!.message, /image:node/);
    // 快照与生效媒体一致、或绑定本就没有快照时不误报。
    const consistent = compileReferenceSubmission(project, { taskMode: "ref2va", prompt: "<Picture 1>", referenceBindings: [binding({ storageKey: "image:main" })] });
    assert.equal(consistent.issues.some((issue) => issue.code === "binding_storage_key_overridden"), false);
    const noSnapshot = compileReferenceSubmission(project, { taskMode: "ref2va", prompt: "<Picture 1>", referenceBindings: [binding({ storageKey: undefined })] });
    assert.equal(noSnapshot.issues.some((issue) => issue.code === "binding_storage_key_overridden"), false);
});

test("角色组造型显式选图命中造型目录时保留片段存储键，不被资产主图覆盖", () => {
    const segment = groupSegment([]);
    const outfitBinding = characterGroupBindings(segment.h3CharacterGroups["group-1"]).find((ref) => ref.outfitId === "outfit-2");
    assert.ok(outfitBinding);
    segment.referenceBindings = [{ ...outfitBinding, id: "explicit-outfit-2" }];
    const project = {
        nodes: [...groupProject.nodes],
        referenceCatalog: [{ id: outfitBinding!.assetId, label: "沈侯主图", mediaType: "image", role: "character_identity", tags: [], storageKey: "image:main" }],
    };
    const result = compileReferenceSubmission(project, segment);
    const ref = result.references.find((item) => item.outfitId === "outfit-2");
    assert.equal(ref?.storageKey, "image:b");
    assert.equal(result.issues.some((issue) => issue.code === "binding_storage_key_overridden"), false);
});

test("制作稿投影独立绑定的非默认造型标识：look 后缀为唯一权威，默认造型仍跟随资产主图", () => {
    const project = {
        referenceCatalog: [{ id: "asset-muli", label: "慕璃主图", mediaType: "image", role: "character_identity", tags: [], storageKey: "image:main" }],
    };
    // look 后缀权威：快照 storageKey 与 url 都指向别图（image:look），后缀 image:X 才生效。
    const explicit = compileReferenceSubmission(project, { taskMode: "ref2va", prompt: "<Picture 1>", referenceBindings: [{
        id: "explicit-look", assetId: "asset-muli", label: "慕璃造型", role: "character_identity", tags: ["clothing"], enabled: true, usage: "reference",
        storageKey: "image:look", url: "/media/image%3Alook?token=x", subjectId: "SUB-MULI",
        pictureBindingId: "picture:SUB-MULI:look:image%3AX", picturePurpose: ["clothing"],
    }] });
    assert.equal(explicit.references[0]?.storageKey, "image:X");
    assert.equal(explicit.references[0]?.url, "/media/image%3AX");
    assert.equal(explicit.issues.some((issue) => issue.code === "binding_storage_key_overridden"), false);

    const defaulted = compileReferenceSubmission(project, { taskMode: "ref2va", prompt: "<Picture 1>", referenceBindings: [{
        id: "default-outfit", assetId: "asset-muli", label: "慕璃默认", role: "character_identity", tags: [], enabled: true, usage: "reference",
        storageKey: "image:look", url: "/media/image%3Alook?token=x", subjectId: "SUB-MULI",
        pictureBindingId: "picture:SUB-MULI:outfit:%E9%BB%98%E8%AE%A4",
    }] });
    assert.equal(defaulted.references[0]?.storageKey, "image:main");
    assert.ok(defaulted.issues.some((issue) => issue.code === "binding_storage_key_overridden" && issue.severity === "warning"));
});

test("单一数据源：look 无 url / url 指别图 / 后缀与快照不一致均以 :look: 后缀为准", () => {
    const project = {
        referenceCatalog: [{ id: "asset-muli", label: "慕璃主图", mediaType: "image", role: "character_identity", tags: [], storageKey: "image:4d78fc18-0000-4000-8000-000000000000" }],
    };
    const lookKey = "image:ac29d98b-db1b-410b-ba08-d09a590d8f00";
    const base = {
        id: "binding-g5pt6k", assetId: "asset-muli", label: "慕璃 · 人首龙身", role: "character_identity", tags: ["clothing"], enabled: true, usage: "reference",
        subjectId: "SUB-MULI", pictureBindingId: `picture:SUB-MULI:look:${encodeURIComponent(lookKey)}`, picturePurpose: ["clothing"],
    };
    // a) look 绑定无 url、快照同指：保留 look 图，url 恒派生。
    const noUrl = compileReferenceSubmission(project, { taskMode: "ref2va", prompt: "<Picture 1>", referenceBindings: [{ ...base, storageKey: lookKey }] });
    assert.equal(noUrl.references[0]?.storageKey, lookKey);
    assert.equal(noUrl.references[0]?.url, `/media/${encodeURIComponent(lookKey)}`);
    assert.equal(noUrl.issues.some((issue) => issue.code === "binding_storage_key_overridden"), false);
    // b) look 绑定 url 指向别的图（旧判定会误选）也不影响：权威后缀胜出。
    const wrongUrl = compileReferenceSubmission(project, { taskMode: "ref2va", prompt: "<Picture 1>", referenceBindings: [{ ...base, storageKey: lookKey, url: "/media/image%3A4d78fc18-0000-4000-8000-000000000000" }] });
    assert.equal(wrongUrl.references[0]?.storageKey, lookKey);
    assert.equal(wrongUrl.references[0]?.url, `/media/${encodeURIComponent(lookKey)}`);
    // c) 后缀与 storageKey 不一致时以 look 后缀为准（不再回落资产主图）。
    const diverged = compileReferenceSubmission(project, { taskMode: "ref2va", prompt: "<Picture 1>", referenceBindings: [{ ...base, storageKey: "image:stale-snapshot", url: "/media/image%3Astale-snapshot" }] });
    assert.equal(diverged.references[0]?.storageKey, lookKey);
    assert.equal(diverged.issues.some((issue) => issue.code === "binding_storage_key_overridden"), false);
    // e) 优先保证慕璃真实形态：look=ac29d98b 时解析结果 ac29d98b。
    assert.ok(noUrl.references[0]?.storageKey.includes("ac29d98b"));
    // d) 默认绑定跟随资产主图新图：旧 storageKey/url 被忽略，只发 overridden 警告。
    const defaulted = compileReferenceSubmission(project, { taskMode: "ref2va", prompt: "<Picture 1>", referenceBindings: [{
        id: "binding-default", assetId: "asset-muli", label: "慕璃默认人形", role: "character_identity", tags: [], enabled: true, usage: "reference",
        storageKey: "image:old-primary", url: "/media/image%3Aold-primary", subjectId: "SUB-MULI",
        pictureBindingId: "picture:SUB-MULI:outfit:%E9%BB%98%E8%AE%A4",
    }] });
    assert.equal(defaulted.references[0]?.storageKey, "image:4d78fc18-0000-4000-8000-000000000000");
    assert.ok(defaulted.issues.some((issue) => issue.code === "binding_storage_key_overridden" && issue.severity === "warning"));
});

test("same archived ordinary scene collapses to one Ref2VA slot and remaps old prompts", () => {
    const ref = (id: string, key: string, extra = {}) => ({
        id, assetId: id, label: id, mediaType: "image", enabled: true, role: "scene", usage: "reference",
        storageKey: "image:" + key, ...extra,
    });
    const referenceBindings = [
        ref("person-a", "person-a", { role: "character_identity" }),
        ref("person-b", "person-b", { role: "character_identity" }),
        ref("scene-from-shot-1", "river"),
        ref("scene-from-shot-2", "river"),
        ref("angle", "angle", { role: "other" }),
    ];
    const prompt = "河底参考 <Picture 3> 和 <Picture 4>，构图 <Picture 5>。";
    const result = compileReferenceSubmission({}, { taskMode: "ref2va", prompt, referenceBindings }, { collapseSceneSlots: true });
    assert.deepEqual(result.references.map(r => [r.id, r.ordinal]), [
        ["person-a", 1], ["person-b", 2], ["scene-from-shot-1", 3], ["angle", 4],
    ]);
    assert.equal(result.compiledPrompt, "河底参考 <Picture 3> 和 <Picture 3>，构图 <Picture 4>。");
    assert.equal(result.semanticPrompt, prompt);
    assert.equal(result.bindings.length, 5);
    assert.equal(result.sceneReferenceAliases?.["scene-from-shot-2"], "scene-from-shot-1");
    assert.equal(result.sceneAuthoredOrdinals?.angle, 5);
    assert.equal(result.issues.some(i => i.severity === "error"), false);
    const preserved = compileReferenceSubmission({}, { taskMode: "ref2va", prompt, referenceBindings });
    assert.equal(preserved.references.length, 5);
    assert.equal(preserved.compiledPrompt, prompt);
    const shared = compileReferenceSubmission({}, { taskMode: "ref2va", referenceBindings: [
        ref("first", "river", { usage: "first_frame" }), ref("scene", "river"),
        ref("subject-a", "river", { subjectId: "A" }), ref("subject-b", "river", { subjectId: "B" }),
        ref("other-image", "river-other", { label: "scene" }),
    ] }, { collapseSceneSlots: true });
    assert.equal(shared.references.length, 5);
    assert.equal(shared.sceneReferenceAliases, undefined);
});

test("Ref2VA coalesces distinct scene archive keys only when trusted digests and uses match", () => {
    const ref = (id: string, storageKey: string, extra = {}) => ({
        id, assetId: id, label: "澜河河底（纯环境）", mediaType: "image", enabled: true,
        role: "scene", usage: "reference", storageKey, ...extra,
    });
    const original = "水底 <Picture 1> <Picture 2>，下一角度 <Picture 3>，尾帧 <Picture 4>。";
    const segment = { taskMode: "ref2va", prompt: original, referenceBindings: [
        ref("base", "image:A"), ref("copy", "image:B"), ref("new-angle", "image:C"), ref("end", "image:B", { usage: "last_frame" }),
    ] };
    const digestByKey: Record<string, string> = { "image:A": "a".repeat(64), "image:B": "a".repeat(64), "image:C": "c".repeat(64) };
    const compiled = compileReferenceSubmission({}, segment, { collapseSceneSlots: true, sceneDigest: key => digestByKey[key] });
    assert.deepEqual(compiled.references.map(r => r.id), ["base", "new-angle", "end"]);
    assert.equal(compiled.compiledPrompt, "水底 <Picture 1> <Picture 1>，下一角度 <Picture 2>，尾帧 <Picture 3>。");
    assert.equal(compileReferenceSubmission({}, segment, { collapseSceneSlots: true }).references.length, 4);
    assert.equal(compileReferenceSubmission({}, segment, { collapseSceneSlots: true, sceneDigest: () => "not-a-digest" }).references.length, 4);
});

test("appending/reordering the source catalog keeps enabled media slots and Picture ordinals unchanged", () => {
    const base = groupSegment([]);
    const outfits = characterGroupBindings(base.h3CharacterGroups["group-1"]);
    const scene = { id: "scene", assetId: "scene", label: "雪庭院", role: "scene", mediaType: "image", storageKey: "image:scene", enabled: true, tags: [], usage: "reference" };
    const segment = { ...base, referenceBindings: [outfits[1], scene, outfits[0]], referenceOrder: [outfits[1].id, scene.id, outfits[0].id],
        prompt: "<Picture 1> / <Picture 2> / <Picture 3>" };
    const original = structuredClone(segment);
    const read = (project: Record<string, unknown>) => {
        const compiled = compileReferenceSubmission(project, segment);
        assertReferenceCompilation(compiled);
        return [compiled.compiledPrompt, compiled.references.map(ref => [ref.id, ref.token, ref.storageKey])];
    };
    const value = read(groupProject);
    const older = characterNode.metadata.characterImages;
    const project = { nodes: [{ ...characterNode, metadata: { ...characterNode.metadata,
        characterImages: [{ ...older[0], storageKey: "image:new" }, older[1], older[0]],
    } }] };
    assert.deepEqual(read(project), value);
    assert.deepEqual(segment, original);
});

test("a URL-only selected group outfit does not follow a conflicting catalog cover or legacy binding", () => {
    const selectedUrl = "https://media.test/exact.png";
    const source = { ...characterNode, metadata: { ...characterNode.metadata, characterImages: [{ url: selectedUrl, outfit: "常服" }] } };
    const segment = groupSegment([]);
    const group = segment.h3CharacterGroups["group-1"];
    group.outfits = [{ ...group.outfits[0], url: selectedUrl, storageKey: "" }];
    const [derived] = characterGroupBindings(group);
    const project = { nodes: [source], referenceCatalog: [{ id: derived.assetId, mediaType: "image", role: "character_identity",
        label: "主图", tags: [], storageKey: "image:wrong", url: "https://media.test/wrong.png" }] };
    const result = compileReferenceSubmission(project, { ...segment, referenceBindings: [{ ...derived, storageKey: "image:wrong" }] });
    assertReferenceCompilation(result);
    assert.equal(result.references[0]?.url, selectedUrl);
    assert.equal(result.references[0]?.storageKey, undefined);
});

test("missing selected group media remains blocked instead of quietly switching to a same-name outfit", () => {
    const segment = groupSegment([]);
    const prior = characterNode.metadata.characterImages;
    const project = { nodes: [{ ...characterNode, metadata: { ...characterNode.metadata, characterImages: [
        { ...prior[0], storageKey: "image:other-copy" }, prior[1],
    ] } }] };
    const result = compileReferenceSubmission(project, segment);
    assert.throws(() => assertReferenceCompilation(result), /image:a.*h3CharacterGroups/);
    assert.ok(!result.references.some(ref => ref.storageKey === "image:other-copy"));
});

const formalSlot = (id: string, label: string, role: string, subjectId?: string, usage = "reference") => ({
    id, assetId: id, label, role, subjectId, usage, mediaType: "image", enabled: true,
    storageKey: `image:${id}`,
});
const riverSlots = [
    formalSlot("sc", "<Picture 3> 澜河河底", "scene", "scene-river"),
    formalSlot("kf", "跨骑首帧", "keyframe", "not-a-subject", "first_frame"),
    formalSlot("lu", "陆沉", "character_identity", "char-lu"),
    formalSlot("mu", "<Picture 2> 慕璃", "character_identity", "char-mu"),
];
const riverPrompt = [
    "subject_definitions:",
    "<Subject 1> is 陆沉, represented by <Picture 3>.",
    "<Subject 2> is 慕璃, represented by <Picture 4>.",
    "<Subject 3> is the submerged riverbed.",
    "summary:",
    "<Subject 1> turns toward <Subject 2> within <Subject 3>; start from <Picture 2>.",
].join("\n");
const riverSegment = (prompt = riverPrompt) => ({
    prompt, taskMode: "ref2va", referenceBindings: riverSlots, referenceOrder: riverSlots.map(ref => ref.id),
    productionClipProjection: { targetId: "SEG-1" },
});

test("formal Clip canonicalizes body and definition together, separately from first-frame Picture slot", () => {
    const segment = riverSegment();
    const result = compileReferenceSubmission({}, segment);
    assert.deepEqual(result.subjectMap.map(row => [row.id, row.ordinal, row.pictures]), [
        ["scene-river", 1, [1]], ["char-lu", 2, [3]], ["char-mu", 3, [4]],
    ]);
    assert.equal(result.references[0].label, "<Picture 1> 澜河河底");
    assert.equal(result.references[3].label, "<Picture 4> 慕璃");
    assert.equal(result.semanticPrompt, riverPrompt);
    assert.match(result.compiledPrompt, /<Subject 1> is the submerged riverbed \(<Picture 1>\)/);
    assert.match(result.compiledPrompt, /<Subject 2> turns toward <Subject 3> within <Subject 1>; start from <Picture 2>/);
    assert.doesNotThrow(() => assertReferenceCompilation(result));
    const strict = compileReferenceSubmission({}, segment, { strictAuthoredReferences: true });
    assert.ok(strict.issues.some(issue => issue.code === "prompt_subject_reference_conflict" && issue.message.includes("陆沉")));
});

test("formal role declarations repair rotated Picture numbers despite stale labels and unchanged raw order", () => {
    const authored = [
        "subject_definitions:",
        "<Subject 1> is 慕璃 represented by <Picture 1>.",
        "<Subject 2> is 陆沉 represented by <Picture 2>.",
        "<Subject 3> is 澜河河底 represented by <Picture 3>.",
        "summary:",
        "Follow <Subject 1> (<Picture 1>), then <Subject 2> (<Picture 2>) by <Picture 3>.",
    ].join("\n");
    const [scene, , lu, mu] = riverSlots;
    const segment = { ...riverSegment(authored), referenceBindings: [scene, lu, mu], referenceOrder: [scene.id, lu.id, mu.id] };
    const repaired = compileReferenceSubmission({}, segment);
    assert.match(repaired.compiledPrompt, /Follow <Subject 3> \(<Picture 3>\), then <Subject 2> \(<Picture 2>\) by <Picture 1>/);
    assert.deepEqual(repaired.issues.filter(issue => issue.severity === "error"), []);
    assert.equal(compileReferenceSubmission({}, { ...segment, prompt: repaired.authoredReferencePrompt }).compiledPrompt, repaired.compiledPrompt);
    const strict = compileReferenceSubmission({}, segment, { strictAuthoredReferences: true });
    assert.ok(strict.issues.some(issue => issue.code === "prompt_subject_reference_conflict" && issue.message.includes("慕璃")));
});

test("formal ambiguous outfit pictures preserve authored prompt and stop before submission", () => {
    const segment = riverSegment();
    const alt = formalSlot("mu-alt", "慕璃 · 白衣", "character_turnaround", "char-mu");
    const result = compileReferenceSubmission({}, { ...segment, prompt: riverPrompt.replace("慕璃, represented by <Picture 4>", "慕璃, represented by <Picture 8>"),
        referenceBindings: [...riverSlots, alt], referenceOrder: [...segment.referenceOrder, alt.id] });
    assert.equal(result.authoredReferencePrompt, undefined);
    assert.equal(result.compiledPrompt, result.semanticPrompt);
    assert.throws(() => assertReferenceCompilation(result), /慕璃.*Picture 8/);
});

test("formal writing can use stable IDs; dialogue is never interpreted as an ID or numbering declaration", () => {
    const prompt = "subject_definitions:\n{{subject:scene-river}} is 澜河河底 in {{picture:sc}}.\n{{subject:char-mu}} is 慕璃 in {{picture:mu}}.\nsummary:\n{{subject:char-mu}} looks down. <d>[Chinese]念出 {{picture:unknown}} 和 <Subject 13></d>";
    const result = compileReferenceSubmission({}, riverSegment(prompt), { strictAuthoredReferences: true });
    assert.doesNotThrow(() => assertReferenceCompilation(result));
    assert.match(result.authoredReferencePrompt || "", /<Subject 3> is 慕璃 in <Picture 4>/);
    assert.match(result.compiledPrompt, /<d>\[Chinese\]念出 \{\{picture:unknown\}\} 和 <Subject 13><\/d>/);
    const missing = compileReferenceSubmission({}, riverSegment(prompt.replace("{{picture:mu}}", "{{picture:absent}}")),
        { strictAuthoredReferences: true });
    assert.ok(missing.issues.some(issue => issue.code === "prompt_subject_reference_conflict" && issue.message.includes("absent")));
});

test("a borrowed wardrobe Picture ordered before the face cannot rename its wearer", () => {
    const props = [
        { ...formalSlot("coat", "Bob · winter coat", "character_turnaround", "wearer-a"), picturePurpose: ["clothing"] },
        formalSlot("bob", "Bob", "character_identity", "wearer-b"),
        formalSlot("alice", "Alice", "character_identity", "wearer-a"),
    ];
    const segment = { ...riverSegment("subject_definitions:\n<Subject 1> is Alice in <Picture 3>.\n<Subject 2> is Bob in <Picture 2>.\nsummary:\n<Subject 1> enters in the coat from <Picture 1>."),
        referenceBindings: props, referenceOrder: props.map(ref => ref.id) };
    const result = compileReferenceSubmission({}, segment, { strictAuthoredReferences: true });
    assert.deepEqual(result.subjectMap.map(row => [row.id, row.name, row.ordinal, row.pictures]), [
        ["wearer-a", "Alice", 1, [1, 3]], ["wearer-b", "Bob", 2, [2]],
    ]);
    assert.deepEqual(result.issues.filter(issue => issue.severity === "error"), []);
    const wrong = compileReferenceSubmission({}, { ...segment, prompt: segment.prompt.replace("Alice in <Picture 3>", "Alice in <Picture 2>") },
        { strictAuthoredReferences: true });
    assert.ok(wrong.issues.some(issue => issue.code === "prompt_subject_reference_conflict" && issue.message.includes("Alice")));
});
