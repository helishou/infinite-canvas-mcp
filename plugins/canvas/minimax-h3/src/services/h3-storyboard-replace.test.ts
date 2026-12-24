import test from "node:test";
import assert from "node:assert/strict";

import { refsForSegment, replaceSegmentReference, withSegmentRefs } from "./h3-data";
import { clipFrameAnchorLabel, unboundClipFrames, assignStoryboardShotRef, assignStoryboardShotRefs, dropUnboundStoryboardReferences, rebindStoryboardShot, reorderStoryboardShots, removeStoryboardImageReference, removeStoryboardShot, storyboardTrackItems } from "./h3-storyboard-track";
import { remapPictureTags } from "../../../../../canvas-agent/src/canvas/storyboard-reference-order";
import type { H3Ref, H3Segment } from "../types";

function storyboardSegment(): H3Segment {
    const base: H3Segment = {
        id: "clip-1",
        duration: 8,
        taskMode: "ref2va",
        refItems: [],
        storyboardModeEnabled: true,
        storyboardShots: [],
    };
    const withRefs = withSegmentRefs(base, [
        { url: "https://media.test/board-a.png", storageKey: "image:board-a", type: "image", name: "分镜 A", role: "storyboard" },
        { url: "https://media.test/scene.png", storageKey: "image:scene", type: "image", name: "场景", role: "scene" },
        { url: "https://media.test/board-b.png", storageKey: "image:board-b", type: "image", name: "分镜 B", role: "storyboard" },
    ]);
    const ids = refsForSegment(withRefs).map((ref) => ref.bindingId!);
    return {
        ...withRefs,
        storyboardShots: [
            { id: "shot-1", referenceBindingId: ids[0], duration: 3 },
            { id: "shot-2", referenceBindingId: ids[2], duration: 5 },
        ],
        storyboardDurations: { [ids[0]]: 3, [ids[2]]: 5 },
    };
}

function boardsOf(segment: H3Segment) {
    return storyboardTrackItems(segment).map((item) => ({
        id: item.id,
        image: item.ref?.storageKey,
        duration: Number(item.duration.toFixed(6)),
    }));
}

test("交换分镜卡时 Picture 图片顺序跟随分镜轨，原编号可映射到原素材", () => {
    const segment = storyboardSegment();
    const [first, second] = storyboardTrackItems(segment);
    const reordered = reorderStoryboardShots(segment, first.id, second.id);
    assert.deepEqual(boardsOf(reordered).map((item) => item.image), ["image:board-b", "image:board-a"]);
    assert.deepEqual(refsForSegment(reordered).map((ref) => ref.storageKey), ["image:board-b", "image:board-a", "image:scene"]);
    assert.equal(remapPictureTags("<Picture 1> <Picture 2> <Picture 3>", refsForSegment(segment), refsForSegment(reordered),
        (ref) => ref.bindingId, (ref) => ref.type === "image"), "<Picture 2> <Picture 3> <Picture 1>");
});

test("给前面的空分镜绑图时，新增分镜图排在后续分镜图之前", () => {
    const segment = storyboardSegment();
    const first = storyboardTrackItems(segment)[0];
    const withoutFirst = { ...segment, storyboardShots: [
        { id: first.id, duration: first.duration },
        { id: storyboardTrackItems(segment)[1].id, duration: storyboardTrackItems(segment)[1].duration, referenceBindingId: storyboardTrackItems(segment)[1].referenceBindingId },
    ] };
    const updated = assignStoryboardShotRef(withoutFirst, first.id, { url: "https://media.test/board-new.png", storageKey: "image:board-new", type: "image", name: "分镜 新" });
    assert.deepEqual(boardsOf(updated).map((item) => item.image).slice(0, 2), ["image:board-new", "image:board-b"]);
    assert.deepEqual(refsForSegment(updated).filter((ref) => ref.role === "storyboard").map((ref) => ref.storageKey), ["image:board-new", "image:board-b", "image:board-a"]);
});

test("有序组绑定空分镜时依次插入全部图片并保留后续分镜", () => {
    const segment = storyboardSegment();
    const [first, second] = storyboardTrackItems(segment);
    const withBlank = { ...segment, storyboardShots: [
        { id: first.id, duration: first.duration },
        { id: second.id, duration: second.duration, referenceBindingId: second.referenceBindingId },
    ] };
    const updated = assignStoryboardShotRefs(withBlank, first.id, [
        { url: "https://media.test/new-b.png", storageKey: "image:new-b", type: "image", name: "B" },
        { url: "https://media.test/new-a.png", storageKey: "image:new-a", type: "image", name: "A" },
    ]);
    assert.deepEqual(boardsOf(updated).slice(0, 3).map((item) => item.image), ["image:new-b", "image:new-a", "image:board-b"]);
    assert.equal(boardsOf(updated)[0].id, first.id);
    assert.equal(boardsOf(updated)[2].id, second.id);
    assert.equal(boardsOf(updated)[0].duration, boardsOf(updated)[1].duration);
    assert.ok(boardsOf(updated).every((item) => item.duration >= 0.5));
    assert.equal(Number(boardsOf(updated).reduce((sum, item) => sum + item.duration, 0).toFixed(4)), 8);
    assert.deepEqual(refsForSegment(updated).filter((ref) => ref.role === "storyboard").slice(0, 3).map((ref) => ref.storageKey), ["image:new-b", "image:new-a", "image:board-b"]);
});

test("有序组图片数超过 Clip 可容纳的最短分镜时不写入部分结果", () => {
    const segment = { ...storyboardSegment(), duration: 1 };
    const first = storyboardTrackItems(segment)[0];
    const refs = Array.from({ length: 3 }, (_, index) => ({ url: `https://media.test/${index}.png`, type: "image" as const, name: String(index) }));
    assert.equal(assignStoryboardShotRefs(segment, first.id, refs), segment);
});

test("从画布替换分镜图后，分镜卡停在原位置且图片换成新素材", () => {
    const segment = storyboardSegment();
    const before = boardsOf(segment);
    assert.deepEqual(before.map((item) => item.image), ["image:board-a", "image:board-b"]);

    const target = refsForSegment(segment).find((ref) => ref.storageKey === "image:board-a")!;
    const updated = replaceSegmentReference(segment, target, [
        { url: "https://media.test/board-a2.png", storageKey: "image:board-a2", type: "image", name: "分镜 A 新版" },
    ]);

    const after = boardsOf(updated);
    // 卡片数量不变、顺序不变、时长不变，只有第一格换了图。
    assert.equal(after.length, 2);
    assert.deepEqual(after.map((item) => item.id), before.map((item) => item.id));
    assert.deepEqual(after.map((item) => item.image), ["image:board-a2", "image:board-b"]);
    assert.deepEqual(after.map((item) => item.duration), before.map((item) => item.duration));
    // 引用槽顺序与职责保持：新图仍在原槽位，场景参考没被挤走。
    assert.deepEqual(refsForSegment(updated).map((ref) => [ref.storageKey, ref.role]), [
        ["image:board-a2", "storyboard"],
        ["image:scene", "scene"],
        ["image:board-b", "storyboard"],
    ]);
    // 分镜轨不该留下指向已删 bindingId 的孤立引用。
    const bindingIds = new Set(refsForSegment(updated).map((ref) => ref.bindingId));
    for (const shot of updated.storyboardShots || []) {
        if (shot.referenceBindingId) assert.ok(bindingIds.has(shot.referenceBindingId), `孤立分镜引用 ${shot.referenceBindingId}`);
    }
});

test("替换时被换掉的分镜图素材已经在本 Clip 里则不改动", () => {
    const segment = storyboardSegment();
    const target = refsForSegment(segment).find((ref) => ref.storageKey === "image:board-a")!;
    const unchanged = replaceSegmentReference(segment, target, [
        { url: "https://media.test/scene.png", storageKey: "image:scene", type: "image", name: "场景" },
    ]);
    assert.equal(unchanged, segment);
});

test("角色组替换分镜图时把原分镜卡改绑到新插入的角色图，且沿用原时长", () => {
    const segment = storyboardSegment();
    const oldRef = refsForSegment(segment).find((ref) => ref.storageKey === "image:board-a")!;
    const oldShotDuration = storyboardTrackItems(segment).find((item) => item.referenceBindingId === oldRef.bindingId)?.duration;
    assert.equal(oldShotDuration, 3);
    // 模拟「先摘掉旧 ref、再插入一张拿不到原 bindingId 的角色图」这条路径。
    const withoutOld = withSegmentRefs(segment, refsForSegment(segment).filter((ref) => ref.bindingId !== oldRef.bindingId));
    const inserted = withSegmentRefs(withoutOld, [
        ...refsForSegment(withoutOld),
        { url: "https://media.test/outfit.png", storageKey: "image:char-outfit", type: "image", name: "沈侯 · 冬装", role: "storyboard" },
    ]);
    const replacementId = refsForSegment(inserted).find((ref) => ref.storageKey === "image:char-outfit")!.bindingId!;
    const rebound = rebindStoryboardShot(inserted, oldRef.bindingId, replacementId, oldShotDuration);

    const shots = rebound.storyboardShots || [];
    assert.ok(shots.some((shot) => shot.referenceBindingId === replacementId));
    assert.ok(!shots.some((shot) => shot.referenceBindingId === oldRef.bindingId));
    // 卡片数量与顺序不变，且被换的那格沿用原来的 3 秒，而不是重算出来的值。
    assert.deepEqual(boardsOf(rebound).map((item) => item.image), ["image:char-outfit", "image:board-b"]);
    assert.deepEqual(boardsOf(rebound).map((item) => item.duration), [3, 5]);
});

test("自愈：指向已删引用的分镜卡清掉绑定后变成可绑图的空卡", () => {
    const segment = storyboardSegment();
    // 真实脏数据：图已被删掉，卡片却还记着它的 bindingId
    const target = refsForSegment(segment).find((ref) => ref.storageKey === "image:board-a")!;
    const withoutRef = withSegmentRefs(segment, refsForSegment(segment).filter((ref) => ref.bindingId !== target.bindingId));
    const stale = { ...withoutRef, storyboardShots: [{ id: "shot-1", referenceBindingId: target.bindingId, duration: 3 }, ...(withoutRef.storyboardShots || []).slice(1)] };
    const healed = dropUnboundStoryboardReferences(stale);
    const first = (healed.storyboardShots || [])[0];
    assert.equal(first.referenceBindingId, undefined);
    assert.equal(first.duration, 3);
    // 仍然保持一张空卡（可以重新绑图），而不是整格消失。
    assert.deepEqual(boardsOf(healed).map((item) => item.image ?? null), [null, "image:board-b"]);
});

test("删除已经脱离分镜卡的残留 storyboard 引用时仍从运行参考中移除", () => {
    const segment = storyboardSegment();
    const target = refsForSegment(segment).find((ref) => ref.storageKey === "image:board-a")!;
    const orphaned = { ...segment, storyboardShots: [
        { id: "shot-1", duration: 3 },
        { id: "shot-2", referenceBindingId: refsForSegment(segment).find((ref) => ref.storageKey === "image:board-b")!.bindingId, duration: 5 },
    ] };
    assert.equal(refsForSegment(orphaned).some((ref) => ref.bindingId === target.bindingId), true);
    const updated = removeStoryboardImageReference(orphaned, target);
    assert.equal(refsForSegment(updated).some((ref) => ref.bindingId === target.bindingId), false);
    assert.deepEqual(boardsOf(updated), [
        { id: "shot-1", image: undefined, duration: 3 },
        { id: "shot-2", image: "image:board-b", duration: 5 },
    ]);
});

test("删除分镜图只解除选中的绑定，保留同图的其他镜头与普通参考", () => {
    const base = storyboardSegment();
    const first = refsForSegment(base)[0];
    const ordered = [first, { ...first, bindingId: "second-frame" },
        { ...first, bindingId: "scene-use", role: "scene" as const }];
    const segment = { ...withSegmentRefs(base, ordered), storyboardShots: [
        { id: "first", duration: 3, referenceBindingId: first.bindingId },
        { id: "second", duration: 5, referenceBindingId: "second-frame" },
    ] };
    const updated = removeStoryboardImageReference(segment, first);
    assert.deepEqual(refsForSegment(updated).map(ref => ref.bindingId), ["second-frame", "scene-use"]);
    assert.deepEqual(boardsOf(updated), [
        { id: "first", image: undefined, duration: 3 },
        { id: "second", image: first.storageKey, duration: 5 },
    ]);
});

test("两个格子共用同一个绑定时，格内清图只解除所选格，直到最后一格才删除引用", () => {
    const base = storyboardSegment();
    const target = refsForSegment(base)[0];
    const segment = { ...base, storyboardShots: [
        { id: "first", duration: 3, referenceBindingId: target.bindingId },
        { id: "second", duration: 5, referenceBindingId: target.bindingId },
    ] };
    const cleared = removeStoryboardImageReference(segment, target, "first");
    assert.deepEqual(boardsOf(cleared).map(item => item.image), [undefined, target.storageKey]);
    assert.equal(refsForSegment(cleared).some(ref => ref.bindingId === target.bindingId), true);
    assert.equal(removeStoryboardImageReference(cleared, target, "first"), cleared);
    const last = removeStoryboardImageReference(cleared, target, "second");
    assert.deepEqual(boardsOf(last).map(item => [item.image, item.duration]), [[undefined, 3], [undefined, 5]]);
    assert.equal(refsForSegment(last).some(ref => ref.bindingId === target.bindingId), false);
});

test("格子通过绑定继承分镜时长时，清图也保留时间分配", () => {
    const base = storyboardSegment();
    const target = refsForSegment(base)[0];
    const segment = { ...base, storyboardShots: [
        { id: "first", referenceBindingId: target.bindingId },
        { id: "second" },
    ] };
    assert.deepEqual(boardsOf(segment).map(item => item.duration), [3, 5]);
    const updated = removeStoryboardImageReference(segment, target, "first");
    assert.deepEqual(boardsOf(updated).map(item => item.duration), [3, 5]);
});

test("旧分镜轨清图也保留原来的格子、时长和顺序", () => {
    const { storyboardShots: _shots, ...legacy } = storyboardSegment();
    const [target] = refsForSegment(legacy);
    const expected = boardsOf(legacy).map((item, index) => index === 0 ? { ...item, image: undefined } : item);
    const updated = removeStoryboardImageReference(legacy, target);
    assert.deepEqual(boardsOf(updated), expected);
    assert.equal(refsForSegment(updated).some(ref => ref.bindingId === target.bindingId), false);
});

test("删除分镜卡时同步删掉它的参考素材，不该残留在 ref 区", () => {
    const segment = storyboardSegment();
    const updated = removeStoryboardShot(segment, "shot-1");
    // 分镜轨只剩一张。
    assert.deepEqual(boardsOf(updated).map((item) => item.image), ["image:board-b"]);
    // 被删分镜图的引用必须一起消失，不能靠改 role 躲进 ref 区。
    const remaining = refsForSegment(updated) as H3Ref[];
    assert.equal(remaining.some((ref) => ref.storageKey === "image:board-a"), false, "被删分镜图仍留在 refs 里");
    assert.deepEqual(remaining.map((ref) => [ref.storageKey, ref.role]), [
        ["image:scene", "scene"],
        ["image:board-b", "storyboard"],
    ]);
    // 剩余分镜卡的时长吸收被删卡的时长，总时长不变。
    assert.equal(Number((updated.storyboardShots || []).reduce((sum, shot) => sum + Number(shot.duration || 0), 0).toFixed(6)), 8);
});

test("替换出的第一个候选沿用原 bindingId，后续候选顺序插在其后", () => {
    const segment = storyboardSegment();
    const target = refsForSegment(segment).find((ref) => ref.storageKey === "image:scene")!;
    const updated = replaceSegmentReference(segment, target, [
        { url: "https://media.test/other.png", storageKey: "image:other", type: "image", name: "替换场景" },
        { url: "https://media.test/extra.png", storageKey: "image:extra", type: "image", name: "额外素材" },
    ]);
    const refs = refsForSegment(updated) as H3Ref[];
    assert.equal(refs[1].storageKey, "image:other");
    assert.equal(refs[1].bindingId, target.bindingId);
    assert.equal(refs[2].storageKey, "image:extra");
});

test("同一张图可替换尾帧，已存在的同用途候选则不重复占槽", () => {
    const img = (id: string, key: string, usage: H3Ref["usage"], enabled = true) => ({
        id, assetId: key, label: id, role: "scene" as const, storageKey: key, usage, enabled, mediaType: "image" as const, tags: [],
    });
    const segment: H3Segment = {
        id: "clip", taskMode: "ref2va", prompt: "尾帧 <Picture 1>，场景 <Picture 2>，另一个尾帧 <Picture 3>",
        referenceBindings: [
            img("reference", "image:same", "reference"), img("tail", "image:original", "last_frame"),
            img("another-tail", "image:in-use", "last_frame"), img("disabled", "image:disabled", "reference", false),
        ],
        referenceOrder: ["tail", "reference", "disabled", "another-tail"],
    };
    const target = refsForSegment(segment).find(ref => ref.bindingId === "tail")!;
    const candidate = (storageKey: string): H3Ref => ({ url: "", storageKey, type: "image", name: "画布图", role: "scene", usage: "reference" });
    // Both candidates originate as ordinary images. Compare duplicates only after
    // adopting the destination's last-frame role/use, not before.
    assert.equal(replaceSegmentReference(segment, target, [candidate("image:in-use")]), segment);
    const updated = replaceSegmentReference(segment, target, [candidate("image:in-use"), candidate("image:same"), candidate("image:same")]);
    assert.deepEqual(refsForSegment(updated).map(ref => [ref.bindingId, ref.storageKey, ref.usage, ref.enabled]), [
        ["tail", "image:same", "last_frame", true], ["reference", "image:same", "reference", true],
        ["another-tail", "image:in-use", "last_frame", true],
    ]);
    assert.deepEqual(updated.referenceOrder, segment.referenceOrder);
    assert.equal(updated.referenceBindings?.find(ref => ref.id === "disabled")?.enabled, false);
    assert.equal(updated.prompt, segment.prompt);
});


test("正式分镜按绑定身份读取关键帧；独立首尾帧、同图其他用途和禁用帧不填空镜头", () => {
    const ref = (id: string, role: "keyframe" | "scene", usage: "reference" | "first_frame" | "last_frame", enabled = true) => ({
        id, assetId: id, label: id, role, usage, enabled, mediaType: "image" as const, storageKey: "image:shared", tags: [],
    });
    const clip: H3Segment = { id: "clip", duration: 9, productionClipProjection: { targetId: "clip" },
        storyboardShots: [{ id: "first", duration: 2 }, { id: "second", duration: 4, referenceBindingId: "owned" },
            { id: "last", duration: 3, referenceBindingId: "disabled" }],
        referenceBindings: [ref("intro", "scene", "first_frame"), ref("owned", "keyframe", "reference"),
            ref("outro", "keyframe", "last_frame"), ref("independent", "keyframe", "reference"), ref("disabled", "keyframe", "reference", false)],
    };
    const original = structuredClone(clip);
    assert.deepEqual(storyboardTrackItems(clip).map(row => [row.id, row.ref?.bindingId]), [
        ["first", undefined], ["second", "owned"], ["last", undefined],
    ]);
    const anchors = unboundClipFrames(refsForSegment(clip), storyboardTrackItems(clip));
    assert.deepEqual(anchors.map(ref => [ref.bindingId, clipFrameAnchorLabel(ref)]), [
        ["intro", "Clip 首帧"], ["outro", "Clip 尾帧"], ["independent", "Clip 关键帧"],
    ]);
    assert.equal(dropUnboundStoryboardReferences(clip).storyboardShots?.[1].referenceBindingId, "owned");
    assert.deepEqual(clip, original);
});


test("standalone reference edits leave the prompt text document untouched, including storyboard swaps and replacement", async () => {
    const { syncStoryboardPrompt } = await import("./h3-storyboard-track");
    const previous = storyboardSegment();
    const refs = refsForSegment(previous);
    const ctx = { node: { id: "H3" }, textDocument() { assert.fail("reference saves must not even flush/read the prompt document"); } };
    const [first, second] = storyboardTrackItems(previous);
    const changes = [
        withSegmentRefs(previous, [...refs, { url: "/prop", storageKey: "image:prop", name: "道具", type: "image" }]),
        withSegmentRefs(previous, refs.filter(ref => ref !== refs[0])),
        withSegmentRefs(previous, refs.map((ref, n) => n ? ref : { ...ref, storageKey: "image:replaced", url: "/replaced" })),
        reorderStoryboardShots(previous, first.id, second.id),
    ];
    for (const changed of changes) assert.equal(await syncStoryboardPrompt(ctx as never, changed, previous), true);
});

test("assigning an existing image to two Shots preserves the ordinary reference and allows independent replacement", () => {
    const base = storyboardSegment();
    const [a,b] = storyboardTrackItems(base);
    const ordinary = refsForSegment(base).find(ref => ref.storageKey === "image:scene")!;
    const empty = { ...base, storyboardShots: [{ id: a.id, duration: a.duration }, { id: b.id, duration: b.duration }] };
    const one = assignStoryboardShotRef(empty, a.id, ordinary);
    const both = assignStoryboardShotRef(one, b.id, ordinary);
    const [first, second] = storyboardTrackItems(both);
    assert.notEqual(first.referenceBindingId, second.referenceBindingId);
    assert.equal(first.ref?.storageKey, ordinary.storageKey);
    assert.equal(second.ref?.storageKey, ordinary.storageKey);
    assert.equal(refsForSegment(both).find(ref => ref.bindingId === ordinary.bindingId)?.role, ordinary.role);
    assert.equal(assignStoryboardShotRef(both, b.id, ordinary), both);
    const replaced = assignStoryboardShotRef(both, b.id, { type: "image", name: "new", url: "", storageKey: "image:other" });
    assert.deepEqual(storyboardTrackItems(replaced).map(item => [item.id,item.duration,item.ref?.storageKey]),
        [[a.id,a.duration,ordinary.storageKey],[b.id,b.duration,"image:other"]]);
    assert.equal(storyboardTrackItems(replaced)[1].referenceBindingId, second.referenceBindingId);
});
