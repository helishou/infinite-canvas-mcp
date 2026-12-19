import test from "node:test";
import assert from "node:assert/strict";

import { CharacterGroupParseError, h3RefCandidates, normalizeDroppedH3Ref, orderedGroupStoryboardRefs, readCharacterGroupFromDrop, readH3ReferenceOrigin, writeH3ReferenceOrigin } from "./h3-refs.ts";

function transfer(payload: Record<string, unknown>) {
    const encoded = JSON.stringify(payload);
    return { dataTransfer: { getData: (kind: string) => kind === "application/x-infinite-canvas-ref" || kind === "text/plain" ? encoded : "" } };
}

test("缺少 characterNodeId 的角色 payload 结构化拒绝，不降级成普通图片", () => {
    assert.throws(() => readCharacterGroupFromDrop(transfer({ type: "character", characterImages: [{ url: "https://media.test/a.png" }] })), (error: unknown) => error instanceof CharacterGroupParseError && error.code === "character_group_source_missing");
});

test("角色 payload 保留完整服装目录和已有节点 ID", () => {
    const group = readCharacterGroupFromDrop(transfer({
        type: "character",
        characterName: "沈昭宁",
        characterNodeId: "character-1",
        characterImages: [
            { url: "https://media.test/a.png", outfit: "三年前", storageKey: "image:a" },
            { url: "https://media.test/b.png", outfit: "婚后", storageKey: "image:b" },
            { url: "https://media.test/c.png", outfit: "夜行", storageKey: "image:c" },
        ],
    }));
    assert.equal(group?.characterNodeId, "character-1");
    assert.equal(group?.outfits.length, 3);
});

test("只有声线的角色 payload 仍能建立角色组", () => {
    const group = readCharacterGroupFromDrop(transfer({
        type: "character",
        characterName: "沈昭宁",
        characterNodeId: "character-voice-only",
        characterImages: [],
        characterVoiceUrl: "https://media.test/voice.mp3",
        characterVoiceName: "沈昭宁声线",
    }));
    assert.equal(group?.outfits.length, 0);
    assert.equal(group?.voice?.name, "沈昭宁声线");
});

test("角色节点不产生无 groupId 的普通图片候选", () => {
    const candidates = h3RefCandidates([
        { id: "character-1", type: "character", title: "沈昭宁", metadata: { characterImages: [{ url: "https://media.test/a.png" }] } } as never,
    ], "h3-1");
    assert.equal(candidates.length, 0);
});

test("分镜候选自动带出生成快照中的参考角色", () => {
    const storyboard = {
        id: "storyboard-1",
        type: "config",
        title: "候选分镜",
        metadata: {
            smart: true,
            generationMode: "image",
            primaryImageId: "image-1",
            images: [{
                id: "image-1",
                content: "https://media.test/storyboard.png",
                generationSnapshot: {
                    references: [
                        { id: "character-1-image-0", name: "沈昭宁", type: "image/png" },
                        { id: "scene-1", name: "雪院", type: "image/png" },
                    ],
                },
            }],
        },
    } as never;
    const candidates = h3RefCandidates([
        storyboard,
    ], "h3-1", [
        storyboard,
        { id: "character-1", type: "character", title: "沈昭宁", metadata: {} },
        { id: "character-2", type: "character", title: "谢临渊", metadata: {} },
    ] as never);
    assert.deepEqual(candidates[0]?.ref.storyboardSubjectIds, ["character-1"]);
});

test("旧图片节点没有快照时沿生成输入连线回溯角色", () => {
    const image = { id: "image-1", type: "image", title: "候选分镜", metadata: { content: "https://media.test/storyboard.png" } } as never;
    const candidates = h3RefCandidates([image], "h3-1", [
        image,
        { id: "character-1", type: "character", title: "沈昭宁", metadata: {} },
        { id: "config-1", type: "config", title: "生图", metadata: {} },
    ] as never, [
        { id: "connection-1", fromNodeId: "character-1", toNodeId: "config-1" },
        { id: "connection-2", fromNodeId: "config-1", toNodeId: "image-1" },
    ] as never);
    assert.deepEqual(candidates[0]?.ref.storyboardSubjectIds, ["character-1"]);
});

test("有序组按 groupSlots 导入全部可用分镜图，跳过非图片与失效槽位", () => {
    const group = { id: "group-1", type: "group", metadata: { orderedGroup: true, groupSlots: ["board-b", "video", "missing", "board-a"] } } as never;
    const boardA = { id: "board-a", type: "image", title: "分镜 A", metadata: { content: "https://media.test/a.png", storageKey: "image:a", groupId: "group-1" } } as never;
    const boardB = { id: "board-b", type: "image", title: "分镜 B", metadata: { content: "https://media.test/b.png", storageKey: "image:b", groupId: "group-1" } } as never;
    const video = { id: "video", type: "video", title: "视频", metadata: { content: "https://media.test/video.mp4", groupId: "group-1" } } as never;
    const refs = orderedGroupStoryboardRefs(group, [boardA, group, video, boardB], "h3-1");
    assert.deepEqual(refs.map((ref) => [ref.nodeId, ref.storageKey, ref.role]), [
        ["board-b", "image:b", "storyboard"],
        ["board-a", "image:a", "storyboard"],
    ]);
});

test("旧有序组无 groupSlots 时按成员顺序导入", () => {
    const group = { id: "group-1", type: "group", metadata: { orderedGroup: true, groupSlots: [] } } as never;
    const boardA = { id: "board-a", type: "image", metadata: { content: "https://media.test/a.png", groupId: "group-1" } } as never;
    const boardB = { id: "board-b", type: "image", metadata: { content: "https://media.test/b.png", groupId: "group-1" } } as never;
    assert.deepEqual(orderedGroupStoryboardRefs(group, [boardB, group, boardA], "h3-1").map((ref) => ref.nodeId), ["board-b", "board-a"]);
});

test("H3 media drops keep explicit roles and accept archived storage-only media", () => {
    const drop = (body: object) => normalizeDroppedH3Ref({ dataTransfer: {
        getData: (type: string) => type === "application/x-infinite-canvas-ref" ? JSON.stringify(body) : "",
    } } as Parameters<typeof normalizeDroppedH3Ref>[0]);
    const media = drop({ storageKey: "image:archive", role: "blocking", name: "frame composition" });
    assert.equal(media?.storageKey, "image:archive");
    assert.equal(media?.role, "blocking");
    assert.equal(media?.type, "image");
    assert.equal(drop({ storageKey: "image:archive", role: "not-a-role" })?.role, undefined);
    assert.equal(drop({ origin: "h3-output", storageKey: "video:old-clip" }), null);
});

test("H3 drag origin is scoped to canvas and node, not the reusable Clip ID or slot index", () => {
    const data = new Map<string, string>();
    const transfer = { setData: (kind: string, value: string) => void data.set(kind, value), getData: (kind: string) => data.get(kind) || "" };
    writeH3ReferenceOrigin(transfer, { projectId: "canvas", nodeId: "A", segmentId: "segment-1", bindingId: "binding" });
    assert.deepEqual(readH3ReferenceOrigin(transfer, "canvas", "A"), { segmentId: "segment-1", bindingId: "binding" });
    assert.equal(readH3ReferenceOrigin(transfer, "canvas", "B"), undefined);
    assert.equal(readH3ReferenceOrigin(transfer, "other-canvas", "A"), undefined);
});

test("drag copies retain a storage-only scene's provenance and a reference usage", () => {
    const data = { type: "image", nodeId: "scene-1", storageKey: "image:scene", role: "scene", usage: "first_frame" };
    const ref = normalizeDroppedH3Ref({ dataTransfer: {
        getData: (kind: string) => kind === "application/x-infinite-canvas-ref" ? JSON.stringify(data) : "",
    } } as Parameters<typeof normalizeDroppedH3Ref>[0]);
    assert.deepEqual([ref?.type, ref?.nodeId, ref?.storageKey, ref?.role, ref?.usage], ["image", "scene-1", "image:scene", "scene", "first_frame"]);
});
