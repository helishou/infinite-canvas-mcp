import assert from "node:assert/strict";
import test from "node:test";
import { mergeAutoReferenceBindings, referenceBindingsChanged } from "./auto-reference-bindings.js";

const binding = (id: string, storageKey: string, extra: Record<string, unknown> = {}) =>
    ({ id, assetId: id, label: id, role: "character_identity", enabled: true, mediaType: "image", usage: "reference", storageKey, ...extra });

test("画布已有绑定原样保留，派生只补缺并追加到末尾", () => {
    const existing = [binding("A", "image:a1"), binding("B", "image:b1")];
    const merged = mergeAutoReferenceBindings(existing, [binding("C", "image:c1"), binding("A", "image:new")]);
    assert.deepEqual(merged.map(item => item.assetId), ["A", "B", "C"], "顺序不变、只追加缺失资产");
    assert.equal(merged[0].storageKey, "image:a1", "已有资产不被派生值覆盖");
    assert.deepEqual(merged.map(item => item.order), [0, 1, 2]);
});

test("同一资产画布媒体为空时用派生值回填，不覆盖已有非空值", () => {
    const existing = [binding("A", ""), binding("B", "image:b1")];
    const merged = mergeAutoReferenceBindings(existing, [binding("A", "image:a-real"), binding("B", "image:b-new")]);
    assert.equal(merged[0].storageKey, "image:a-real", "空媒体被回填");
    assert.equal(merged[1].storageKey, "image:b1", "非空媒体保持画布值");
});

test("派生为空时原样保留画布绑定（老剧目手绑段不被清空）", () => {
    const existing = [binding("manual", "image:manual")];
    const merged = mergeAutoReferenceBindings(existing, []);
    assert.deepEqual(merged.map(item => item.storageKey), ["image:manual"]);
});

test("用户手动关闭的参考图保持关闭，不被自动补绑重新启用", () => {
    const existing = [binding("A", "image:a1", { enabled: false })];
    const merged = mergeAutoReferenceBindings(existing, [binding("A", "image:a1"), binding("B", "image:b1")]);
    assert.equal(merged[0].enabled, false, "关闭状态属于用户选择，自动补绑不得改写");
    assert.equal(merged.length, 2);
});

test("历史派生 id（资产本体 + 后缀哈希）与资产计划 id 认成同一行并归一", () => {
    const existing = [{ id: "b1", assetId: "asset-character-526xuk-7f3a9b", label: "<Picture 2>", role: "character_identity", enabled: true, storageKey: "image:same" }];
    const merged = mergeAutoReferenceBindings(existing, [binding("asset-character-526xuk", "image:same")]);
    assert.equal(merged.length, 1, "同一张图不得追加幽灵绑定");
    assert.equal(merged[0].assetId, "asset-character-526xuk", "行内资产键归一到资产计划 id");
});

test("storageKey 相同但不同资产身份和角色不得归并", () => {
    const existing = [{ id: "old", assetId: "asset-scene-legacy", role: "scene", enabled: true, storageKey: "image:room" }];
    const merged = mergeAutoReferenceBindings(existing, [binding("asset-scene-1w0ilak", "image:room")]);
    assert.equal(merged.length, 2);
    assert.deepEqual(merged.map(item => item.assetId), ["asset-scene-legacy", "asset-scene-1w0ilak"]);
});

test("referenceBindingsChanged 只在资产集合或媒体真值变化时为真", () => {
    const before = [binding("A", "image:a1"), binding("B", "image:b1")];
    assert.equal(referenceBindingsChanged(before, mergeAutoReferenceBindings(before, [binding("A", "image:a1"), binding("B", "image:b1")])), false, "无变化不写画布");
    assert.equal(referenceBindingsChanged(before, mergeAutoReferenceBindings(before, [binding("C", "image:c1")])), true, "补入新资产才算变化");
    assert.equal(referenceBindingsChanged(before, mergeAutoReferenceBindings(before, [binding("A", "image:a2")])), false, "已有资产换图不由本次合并改写");
});

test("duplicate <Picture N> labels are renumbered after the current max without touching existing ones", () => {
    const existing = [binding("A", "image:a1", { label: "<Picture 1>" }), binding("B", "image:b1", { label: "<Picture 2>" })];
    const incoming = [binding("C", "image:c1", { label: "<Picture 2>" }), binding("D", "image:d1", { label: "<Picture 3>" })];
    const merged = mergeAutoReferenceBindings(existing, incoming);
    assert.deepEqual(merged.map(item => item.label), ["<Picture 1>", "<Picture 2>", "<Picture 4>", "<Picture 3>"], "kept labels stay, duplicate shifts after max");
    assert.deepEqual(merged.map(item => item.assetId), ["A", "B", "C", "D"]);
});
test("formal pictures do not collapse multiple outfits for one asset or different Subjects sharing media", () => {
    const first = { id: "host-winter", assetId: "shared", subjectId: "host", pictureBindingId: "winter", storageKey: "image:white", sourceNodeId: "lender" };
    const second = { ...first, id: "host-summer", pictureBindingId: "summer", storageKey: "image:black" };
    const lender = { ...first, id: "lender-white", subjectId: "lender", pictureBindingId: "portrait" };
    const result = mergeAutoReferenceBindings([first], [second, lender, first]);
    assert.deepEqual(result.map(row => row.id), [first.id, second.id, lender.id]);
    assert.deepEqual(mergeAutoReferenceBindings(result, [first, second, lender]), result);
});

test("相同图片、相同名称或资产前缀不等于相同来源，保留手选与禁用", () => {
    const prior = binding("asset-a-x", "image:shared", { sourceNodeId: "first", sourceProjectId: "project", enabled: false });
    const next = binding("asset-a", "image:shared", { sourceNodeId: "second", sourceProjectId: "project" });
    const result = mergeAutoReferenceBindings([prior], [next]);
    assert.deepEqual(result.map(x => x.assetId), ["asset-a-x", "asset-a"]);
    assert.equal(result[0].enabled, false);
});

test("repeat auto-binding does not append the same alternate role or source again", () => {
    const first = binding("original", "image:a", { assetId: "asset", sourceNodeId: "actor", role: "character_identity" });
    const second = binding("pose", "image:a", { assetId: "asset", sourceNodeId: "actor", role: "blocking" });
    const third = binding("remote", "image:a", { assetId: "asset", sourceNodeId: "actor", sourceProjectId: "remote", role: "prop" });
    const once = mergeAutoReferenceBindings([first], [second, third]);
    assert.deepEqual(once.map(row => row.id), ["original", "pose", "remote"]);
    assert.deepEqual(mergeAutoReferenceBindings(once, [second, third]), once);
});

test("auto-binding preserves explicit media roles, owners, pinned archives and first/last frames sharing one asset", () => {
    const base = binding("base", "image:a", { assetId: "same", subjectId: "host", sourceNodeId: "node" });
    const others = [
        { ...base, id: "lender", subjectId: "lender" },
        { ...base, id: "first", usage: "first_frame" },
        { ...base, id: "last", usage: "last_frame" },
        { ...base, id: "archive", mediaBinding: "fixed_archive" },
        { ...base, id: "chosen", resultSelectionPolicy: { mode: "selected_result", resultId: "r" } },
    ];
    const merged = mergeAutoReferenceBindings([base], others);
    assert.deepEqual(merged.map(row => row.id), ["base", ...others.map(row => row.id)]);
    assert.deepEqual(mergeAutoReferenceBindings(merged, others), merged);
});

test("a formal picture cannot adopt another subject's legacy binding with matching media and node", () => {
    const prior = binding("prior", "image:a", { assetId: "same", sourceNodeId: "node", subjectId: "lender", enabled: false });
    const next = binding("next", "image:a", { assetId: "same", sourceNodeId: "node", subjectId: "host", pictureBindingId: "host-picture" });
    const result = mergeAutoReferenceBindings([prior], [next]);
    assert.deepEqual(result.map(row => [row.id, row.subjectId, row.enabled]), [["prior", "lender", false], ["next", "host", true]]);
});

test("an ambiguous legacy asset-only refresh does not create endless anonymous slots", () => {
    const existing = [binding("a", "image:a", { assetId: "same" }), binding("b", "image:b", { assetId: "same" })];
    const incoming = [{ assetId: "same", storageKey: "image:c" }];
    const result = mergeAutoReferenceBindings(existing, incoming);
    assert.deepEqual(result.map(row => row.id), ["a", "b"]);
    assert.deepEqual(mergeAutoReferenceBindings(result, incoming), result);
});

test("existing same-ID conflicts preserve the canvas row without introducing duplicate IDs", () => {
    const existing = [binding("one", "image:a", { subjectId: "host", enabled: false })];
    const incoming = [binding("one", "image:a", { subjectId: "lender" })];
    assert.deepEqual(mergeAutoReferenceBindings(existing, incoming), [{ ...existing[0], order: 0 }]);
});

test("repeated scene/character automatic refresh remains stable with distinct roles and manual ordering", () => {
    const existing = [binding("room", "image:room", { assetId: "scene", role: "scene", sourceNodeId: "room-node" }),
        binding("actor", "image:person", { assetId: "actor-plan", role: "character_identity", sourceNodeId: "actor-node" })];
    const incoming = [
        { ...existing[0], id: "room-derived", role: "environment" },
        { ...existing[1], id: "actor-derived", role: "identity" },
        { ...existing[1], id: "actor-pose", role: "blocking" },
    ];
    let result = mergeAutoReferenceBindings(existing, incoming);
    assert.deepEqual(result.map(row => row.id), ["room", "actor", "actor-pose"]);
    const first = structuredClone(result);
    for (let i = 0; i < 100; i++) result = mergeAutoReferenceBindings(result, [...incoming].reverse());
    assert.deepEqual(result, first);
});


test("matching formal slot fills missing purpose without replacing manual media or order", () => {
    const existing = [binding("one", "image:a", { subjectId: "host", pictureBindingId: "portrait", role: "character_identity" })];
    const incoming = [{ ...existing[0], picturePurpose: ["identity"], storageKey: "image:new" }];
    const next = mergeAutoReferenceBindings(existing, incoming);
    assert.deepEqual(next.map(row => [row.id, row.storageKey, row.picturePurpose]), [[existing[0].id, "image:a", ["identity"]]]);
    assert.equal(referenceBindingsChanged(existing, next), true);
    assert.deepEqual(mergeAutoReferenceBindings(next, incoming), next);
});

test("formal refresh enriches a complete legacy scene and cast list instead of appending it", () => {
    const legacy = ["room", "actor", "dragon"].map((name, index) => binding("old-" + name, "image:" + name,
        { assetId: name, role: index === 0 ? "scene" : "character_identity" }));
    const incoming = legacy.map(row => ({ ...row, id: "formal-" + row.assetId, subjectId: row.assetId,
        pictureBindingId: "picture-" + row.assetId, sourceNodeId: "node-" + row.assetId }));
    const merged = mergeAutoReferenceBindings(legacy, incoming);
    assert.deepEqual(merged.map(row => row.id), legacy.map(row => row.id));
    assert.deepEqual(merged.map(row => row.pictureBindingId), incoming.map(row => row.pictureBindingId));
    assert.deepEqual(mergeAutoReferenceBindings(merged, legacy), merged);
    assert.deepEqual(mergeAutoReferenceBindings(merged, incoming), merged);
});
