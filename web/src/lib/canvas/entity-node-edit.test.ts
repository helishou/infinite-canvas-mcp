import assert from "node:assert/strict";
import test from "node:test";

import { CanvasNodeType, type CanvasEntityType, type CanvasNodeData } from "@/types/canvas";
import { applyCharacterEdit, dropEntityResource, savePictureEntityEdit } from "./entity-node-edit";

const picture = { name: "old", url: "old.png", storageKey: "old", width: 800, height: 500, bytes: 3, mimeType: "image/png" };
const node = (type: CanvasEntityType): CanvasNodeData => ({
    type, id: "target", title: "Original", position: { x: 0, y: 0 }, width: 200, height: 120,
    metadata: { productionEntity: { kind: type, entityId: "entity", ownerKind: "episode", ownerId: "ep" } },
});

test("drop semantics stay distinct across entities, including voice replacement and populated scenes", () => {
    const ref = { type: "image", url: "new.png", storageKey: "new" } as const;
    const character = node(CanvasNodeType.Character);
    const withOutfit = dropEntityResource(dropEntityResource(character, ref), ref);
    assert.deepEqual(withOutfit.metadata?.characterImages?.map(image => image.name), ["outfit-1", "outfit-2"]);
    assert.equal(character.metadata?.characterImages, undefined);
    const voice = { ...ref, type: "audio", url: "sound.wav" } as const;
    const withVoice = dropEntityResource({ ...withOutfit, metadata: { ...withOutfit.metadata, characterVoiceAssetId: "old" } }, voice);
    assert.equal(withVoice.metadata?.characterVoiceUrl, voice.url);
    assert.equal(withVoice.metadata?.characterVoiceAssetId, undefined);
    assert.equal(withVoice.metadata?.characterImages, withOutfit.metadata?.characterImages);

    const scene = dropEntityResource(node(CanvasNodeType.Scene), ref);
    assert.equal(scene.metadata?.sceneImage?.url, ref.url);
    assert.equal(dropEntityResource(scene, { ...ref, url: "replacement.png" }), scene);
    const prop = node(CanvasNodeType.Prop);
    prop.metadata!.propImage = picture;
    const replacement = dropEntityResource(prop, ref);
    assert.equal(replacement.metadata?.propImage?.url, ref.url);
    assert.equal(replacement.metadata?.propImage?.width, picture.width);
    assert.equal(replacement.metadata?.propImage?.mimeType, picture.mimeType);
    for (const target of [scene, prop]) assert.equal(dropEntityResource(target, voice), target);
});

test("clearing a character voice and role leaves the primary outfit, aliases and episode ownership intact", () => {
    const current = node(CanvasNodeType.Character);
    current.metadata = { ...current.metadata, characterRole: "lead", characterVoiceAssetId: "voice", characterVoiceStorageKey: "key" };
    const result = applyCharacterEdit(current, {
        title: "New", characterName: "New", characterDescription: "", characterImages: [{ ...picture, outfit: "Day", outfitDescription: "" }],
        characterPrimaryIndex: 0, characterVoiceName: "", characterVoiceUrl: "", characterVoiceDescription: "",
        characterVoiceAssetId: "", characterVoiceStorageKey: "", characterRole: "", characterAliases: ["Alias"],
    });
    assert.equal(result.metadata?.characterVoiceAssetId, undefined);
    assert.equal(result.metadata?.characterVoiceStorageKey, undefined);
    assert.equal(result.metadata?.characterRole, undefined);
    assert.equal(result.metadata?.characterPrimaryIndex, 0);
    assert.deepEqual(result.metadata?.characterAliases, ["Alias"]);
    assert.equal(result.metadata?.productionEntity, current.metadata?.productionEntity);
    assert.equal(current.metadata?.characterVoiceAssetId, "voice");
});

const propPatch = { title: "Edited", propName: "Edited", propDescription: "updated" };
const scenePatch = { title: "Edited", sceneName: "Edited", sceneDescription: "updated", sceneColorCardPrompt: "" };

for (const type of [CanvasNodeType.Scene, CanvasNodeType.Prop] as const) {
    test(`${type}: synchronize the episode Subject first, then edit the latest canvas node and flush once`, async t => {
        const original = node(type);
        const scene = type === CanvasNodeType.Scene;
        if (scene) original.metadata!.sceneImage = picture;
        else original.metadata!.propImage = picture;
        const calls: string[] = [];
        const subject = { id: "subject", entityRef: { ownerKind: "episode", ownerId: "ep", kind: scene ? "scene" : "asset", id: "entity" } };
        t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
            const path = new URL(url).pathname;
            calls.push(path);
            if (init.method === "GET") return Response.json({ production: { revision: 17, draft: { director: { source: { subject_registry: [subject] } } } } });
            const { expectedRevision, operationId, ops } = JSON.parse(String(init.body));
            assert.equal(expectedRevision, 17);
            assert.ok(operationId);
            assert.equal(ops.length, 1);
            assert.equal(ops[0].type, "upsert_director_subject");
            const binding = ops[0].subject.pictureBindings[0];
            assert.deepEqual(binding.sourceNode, { projectId: "canvas", nodeId: "target" });
            assert.equal(binding.selection.mode, "node_selection");
            return Response.json({ ok: true });
        });
        const patch = scene ? { ...scenePatch, sceneImage: { ...picture, storageKey: "new" }, sceneColorPalette: ["#334455"] } : propPatch;
        await savePictureEntityEdit("canvas", original, patch, apply => {
            calls.push("canvas");
            const changed = apply({ ...original, metadata: { ...original.metadata, prompt: "remote" } });
            assert.equal(changed.title, patch.title);
            assert.equal(changed.metadata?.prompt, "remote");
            if (scene) {
                assert.equal(changed.metadata?.sceneImage?.storageKey, "new");
                assert.deepEqual(changed.metadata?.sceneColorPalette, ["#334455"]);
            } else assert.equal(Object.hasOwn(changed.metadata!, "propImage"), false);
        }, async id => { calls.push("flush:" + id); });
        assert.deepEqual(calls, ["/drama/episodes/ep/production", "/drama/episodes/ep/production/ops", "canvas", "flush:canvas"]);
    });
}

test("no redundant rebind for a changed preview URL with the same storage key, no episode I/O for an ordinary node", async t => {
    const requests = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected request"); });
    const calls: string[] = [];
    const original = node(CanvasNodeType.Scene);
    original.metadata!.sceneImage = picture;
    const update = () => { calls.push("canvas"); };
    const flush = async () => { calls.push("flush"); };
    await savePictureEntityEdit("canvas", original, { ...scenePatch, sceneImage: { ...picture, url: "new-preview" } }, update, flush);
    await savePictureEntityEdit("canvas", { ...original, metadata: {} }, { ...scenePatch, sceneImage: picture }, update, flush);
    assert.equal(requests.mock.callCount(), 0);
    assert.deepEqual(calls, ["canvas", "flush", "canvas"]);
});

test("a rejected episode binding must not replace the canvas image or flush pending edits", async t => {
    const subject = { id: "s", entityRef: { kind: "asset", id: "entity", ownerKind: "episode", ownerId: "ep" } };
    t.mock.method(globalThis, "fetch", async (_: string, init: RequestInit) => init.method === "GET"
        ? Response.json({ production: { revision: 5, draft: { director: { source: { subject_registry: [subject] } } } } })
        : Response.json({ error: "stale episode" }, { status: 409 }));
    const original = node(CanvasNodeType.Prop);
    const rejectWrite = () => assert.fail("canvas must not be written");
    await assert.rejects(savePictureEntityEdit("canvas", original, { ...propPatch, propImage: picture }, rejectWrite, rejectWrite), /stale episode/);
    assert.equal(original.metadata?.propImage, undefined);
});
