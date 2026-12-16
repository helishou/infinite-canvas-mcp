import assert from "node:assert/strict";
import test from "node:test";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import { NODE_DEFAULT_SIZE } from "@/constant/canvas";
import { backendMediaUrl } from "@/services/backend-api";
import { appendConvertedEntity, convertImageNodeToEntity } from "./entity-node-conversion";

const imageNode = (patch: Partial<CanvasNodeData> = {}): CanvasNodeData => ({
    id: "image-1",
    type: CanvasNodeType.Image,
    title: "铜钥匙",
    position: { x: 123, y: 456 },
    width: 512,
    height: 288,
    metadata: {
        status: "success",
        prompt: "一把有磨损痕迹的铜钥匙",
        images: [{ id: "result-1", status: "success", content: "", storageKey: "media/key.png", naturalWidth: 1920, naturalHeight: 1080, bytes: 500, mimeType: "image/png" }],
        primaryImageId: "result-1",
        smart: true,
        generationMode: "image",
    },
    ...patch,
});

test("image-to-prop conversion retains node geometry and the original storage-backed image", () => {
    const converted = convertImageNodeToEntity(imageNode(), CanvasNodeType.Prop);
    assert.ok(converted);
    assert.equal(converted.type, CanvasNodeType.Prop);
    assert.deepEqual(converted.position, { x: 123, y: 456 });
    assert.equal(converted.width, 512);
    assert.equal(converted.height, 288);
    assert.equal(converted.title, "铜钥匙");
    assert.equal(converted.metadata?.propName, "铜钥匙");
    assert.equal(converted.metadata?.propDescription, "一把有磨损痕迹的铜钥匙");
    assert.equal(converted.metadata?.propImage?.storageKey, "media/key.png");
    assert.equal(converted.metadata?.propImage?.width, 1920);
    assert.equal(converted.metadata?.propImage?.height, 1080);
    assert.equal(converted.metadata?.smart, undefined);
    assert.equal(converted.metadata?.generationMode, undefined);
    assert.equal(converted.metadata?.images, undefined);
});

test("conversion rejects non-image nodes and images without a usable image handle", () => {
    assert.equal(convertImageNodeToEntity(imageNode({ type: CanvasNodeType.Video }), CanvasNodeType.Prop), null);
    assert.equal(convertImageNodeToEntity(imageNode({ metadata: { status: "success" } }), CanvasNodeType.Prop), null);
});

test("smart image nodes can be converted without losing storage identity", () => {
    const node = imageNode({
        type: CanvasNodeType.Config,
        metadata: {
            status: "success",
            smart: true,
            generationMode: "image",
            images: [{ id: "result-2", status: "success", content: "", storageKey: "media/smart.png", naturalWidth: 800, naturalHeight: 600, bytes: 300, mimeType: "image/png" }],
            primaryImageId: "result-2",
        },
    });
    assert.equal(convertImageNodeToEntity(node, CanvasNodeType.Prop)?.metadata?.propImage?.storageKey, "media/smart.png");
});

test("conversion copies the displayed result without carrying over generation or production ownership", () => {
    const source = imageNode({ type: CanvasNodeType.Config });
    const first = source.metadata!.images![0];
    source.metadata = {
        ...source.metadata,
        images: [first, { ...first, id: "other", storageKey: "other.png" }],
        smartImageReferenceSelection: { mode: "selected_result", resultId: "other" },
        productionEntity: { kind: "scene", entityId: "e", ownerKind: "episode", ownerId: "ep" },
        productionLayoutUnitId: "unit",
        sharedLibraryAssetId: "asset",
        runtimeTaskId: "task",
        canvasReferenceNodeIds: ["old-ref"],
    };
    const before = structuredClone(source);
    const obstacle = imageNode({ id: "obstacle", position: { x: source.position.x + source.width + 48, y: source.position.y } });
    const nodes = [source, obstacle];
    for (const type of [CanvasNodeType.Character, CanvasNodeType.Scene, CanvasNodeType.Prop] as const) {
        const result = appendConvertedEntity(nodes, source.id, type, "new");
        const entity = result[2];
        assert.equal(result.length, 3);
        assert.equal(result[0], source);
        assert.equal(result[1], obstacle);
        assert.equal(entity.type, type);
        assert.equal(entity.id, "new");
        assert.deepEqual(entity.position, { x: obstacle.position.x + obstacle.width + 48, y: source.position.y });
        const spec = type === CanvasNodeType.Prop ? source : NODE_DEFAULT_SIZE[type];
        assert.deepEqual([entity.width, entity.height], [spec.width, spec.height]);
        const metadata = entity.metadata!;
        const image = metadata.characterImages?.[0] || metadata.sceneImage || metadata.propImage;
        assert.equal(image?.storageKey, first.storageKey);
        assert.equal(image?.url, type === CanvasNodeType.Prop ? "" : backendMediaUrl(first.storageKey!));
        assert.equal(metadata[`${type}Description`], source.metadata?.prompt);
        if (type === CanvasNodeType.Character) {
            assert.equal(metadata.characterImages?.[0].outfit, "");
            assert.equal(metadata.characterPrimaryIndex, 0);
        }
        for (const key of ["images", "primaryImageId", "smartImageReferenceSelection", "runtimeTaskId", "sharedLibraryAssetId", "productionEntity", "productionLayoutUnitId", "canvasReferenceNodeIds"]) {
            assert.equal(Object.hasOwn(metadata, key), false, key);
        }
    }
    assert.deepEqual(source, before);
});

test("a removed source or a smart node switched to video cannot create a stale converted node", () => {
    const nodes = [imageNode({ type: CanvasNodeType.Config, metadata: { smart: true, generationMode: "video", content: "video.mp4" } })];
    assert.equal(appendConvertedEntity(nodes, "missing", CanvasNodeType.Character, "new"), nodes);
    assert.equal(appendConvertedEntity(nodes, nodes[0].id, CanvasNodeType.Scene, "new"), nodes);
});
