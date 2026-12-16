import assert from "node:assert/strict";
import test from "node:test";
import { backendMediaUrl } from "@/services/backend-api";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import { entityImageResource, pickEntityImage } from "./use-canvas-entity-editor";

const image = { status: "success", naturalWidth: 640, naturalHeight: 360, bytes: 1, mimeType: "image/png" } as const;
const source: CanvasNodeData = {
    id: "smart", title: "reference", type: CanvasNodeType.Config,
    position: { x: 0, y: 0 }, width: 320, height: 180,
    metadata: {
        smart: true, generationMode: "image", primaryImageId: "visible",
        smartImageReferenceSelection: { mode: "selected_result", resultId: "selected" },
        images: [
            { ...image, id: "visible", content: "visible.png", storageKey: "visible" },
            { ...image, id: "selected", content: "selected.png", storageKey: "selected" },
        ],
    },
};

test("one selection uses the explicitly chosen reference and preserves the scene slot and character-only smart source", () => {
    const target = { nodeId: "editor", picking: "image" } as const;
    assert.equal(entityImageResource(source)?.storageKey, "selected");
    const character = pickEntityImage({ ...target, type: CanvasNodeType.Character }, source, "fallback");
    const scene = pickEntityImage({ ...target, type: CanvasNodeType.Scene, picking: "colorCard" }, source, "fallback");
    const prop = pickEntityImage({ ...target, type: CanvasNodeType.Prop }, source, "fallback");
    for (const result of [character, scene, prop]) {
        assert.equal(result.nodeId, target.nodeId);
        assert.equal(result.picking, undefined);
        assert.equal(result.pick?.image.url, backendMediaUrl("selected"));
        assert.equal(result.pick?.image.storageKey, "selected");
        assert.equal(result.pick?.image.name, source.title);
        assert.ok(result.pick?.id);
        assert.equal(pickEntityImage(result, source, "fallback"), result, "a click after the pick completed must not apply a second time");
    }
    assert.ok(character.type === CanvasNodeType.Character);
    assert.equal(character.pick?.image.sourceNodeId, source.id);
    assert.equal(character.pick?.image.outfitDescription, "");
    assert.ok(scene.type === CanvasNodeType.Scene);
    assert.equal(scene.pick?.slot, "colorCard");
    assert.ok(!("sourceNodeId" in scene.pick!.image));
    assert.ok(!("sourceNodeId" in prop.pick!.image));
});

test("selecting the owner or a text node keeps the picker open; plain image picks have independent event IDs", () => {
    const editor = { nodeId: source.id, type: CanvasNodeType.Character, picking: "image" } as const;
    const text = { ...source, id: "text", type: CanvasNodeType.Text, metadata: { content: "plain text" } };
    assert.equal(entityImageResource(text), undefined);
    assert.equal(pickEntityImage(editor, source, "fallback"), editor);
    assert.equal(pickEntityImage(editor, text, "fallback"), editor);
    const plain = { ...source, type: CanvasNodeType.Image, id: "plain", title: "", metadata: { content: "local.png" } };
    const first = pickEntityImage(editor, plain, "fallback");
    assert.ok(first.type === CanvasNodeType.Character);
    assert.equal(first.pick?.image.name, "fallback");
    assert.equal(first.pick?.image.sourceNodeId, undefined);
    const second = pickEntityImage({ ...first, picking: "image" }, plain, "fallback");
    assert.notEqual(second.pick?.id, first.pick?.id);
});
