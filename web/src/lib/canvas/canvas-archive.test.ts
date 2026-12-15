import assert from "node:assert/strict";
import test from "node:test";
import { compileReferenceSubmission } from "@basketikun/canvas-agent/reference-contract";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";
import { createZip, readZip } from "../zip";
import { canvasArchiveMediaKeys, canvasArchiveSha256, createImportedCanvasProject, portableCanvasArchiveProject, prepareCanvasArchive, rebaseCanvasArchiveMedia } from "./canvas-archive";

const mediaUrl = (key: string) => `https://old.example.invalid/media/${encodeURIComponent(key)}?token=synthetic`;
const image = (key: string) => ({ storageKey: key, url: mediaUrl(key), name: key });
const ref = { assetId: "asset-role", dramaId: "drama", sourceProjectId: "source", sourceNodeId: "shared-role", writeThrough: true };
const segment = { id: "clip", prompt: "<Picture 1>", taskMode: "ref2va", referenceBindings: [
    { id: "scene-bind", assetId: "scene-only", label: "Scene", role: "scene", tags: [], enabled: true, usage: "reference" },
] };
const source = {
    id: "original", title: "Portable", connections: [{ id: "conn", fromNodeId: "consumer-role", toNodeId: "clip-node" }],
    nodes: [
        { id: "consumer-role", type: "character", title: "Same name", metadata: { sharedAssetReference: ref, characterAssetId: ref.assetId, characterName: "Same name",
            characterImages: [image("image:outfit"), image("image:cover")], characterPrimaryIndex: 1, characterGenerationTargetIndex: 0 } },
        { id: "different-role", type: "character", title: "Same name", metadata: { characterImages: [image("image:other")], characterPrimaryIndex: 0 } },
        { id: "scene", type: "scene", metadata: { sharedAssetReference: { ...ref, assetId: "scene" }, sceneImage: image("image:scene") } },
        { id: "prop", type: "prop", metadata: { sharedAssetOrigin: { ...ref, assetId: "prop", approvedId: "approved" }, propImage: image("image:prop") } },
        { id: "clip-node", type: "minimax-h3:video", metadata: { segments: [segment], characterReferences: { "consumer-role": { imageKeys: ["image:outfit"] }, "different-role": { imageKeys: [] } } } },
    ],
    referenceCatalog: [{ id: "scene-only", label: "External scene", mediaType: "image", role: "scene", tags: ["kept"], ...image("image:catalog-only") }],
} as unknown as CanvasProject;

async function packageFixture(project = source, manifestOverrides?: (files: Array<Record<string, unknown>>, entries: Map<string, Blob>) => void, portable = true) {
    const keys = canvasArchiveMediaKeys(project);
    const entries = new Map<string, Blob>();
    const files = await Promise.all(keys.map(async storageKey => {
        const path = `media/${encodeURIComponent(storageKey)}.png`;
        const blob = new Blob([`archive-${storageKey}`], { type: "image/png" });
        entries.set(path, blob);
        return { storageKey, path, mimeType: "image/png", bytes: blob.size, sha256: await canvasArchiveSha256(blob) };
    }));
    manifestOverrides?.(files, entries);
    entries.set("projects.json", new Blob([JSON.stringify({ app: "infinite-canvas", version: 3, ...(portable ? { assetSnapshot: "portable-v1" } : {}), projects: [{ project, files }] })]));
    async function* records() { for (const [name, data] of entries) yield { name, data }; }
    return readZip(await createZip(records()));
}

test("portable ZIP preserves selected look, cover, entity provenance and catalog-only Clip reference", async () => {
    const archive = await prepareCanvasArchive(await packageFixture(), key => `http://import.test/media/${encodeURIComponent(key)}`);
    const project = createImportedCanvasProject(archive.projects[0], "new-id", new Date(0).toISOString(), "Untitled");
    assert.equal(project.id, "new-id");
    assert.notEqual(project.referenceCatalog, archive.projects[0].referenceCatalog);
    const [role, distinct, scene, prop, clip] = project.nodes.map(node => node.metadata as Record<string, any>);
    assert.equal(role.sharedAssetReference, undefined);
    assert.equal(role.characterAssetId, undefined);
    assert.equal(role.sharedAssetArchiveOrigin.sharedAssetReference.sourceNodeId, "shared-role");
    assert.equal(role.sharedAssetArchiveOrigin.sharedAssetReference.writeThrough, undefined);
    assert.equal(role.storageKey, "image:cover");
    assert.equal(role.characterImages[0].url, "http://import.test/media/image%3Aoutfit");
    assert.equal(role.characterGenerationTargetIndex, 0);
    assert.equal(distinct.characterImages[0].storageKey, "image:other");
    assert.equal(scene.sceneImage.storageKey, "image:scene");
    assert.equal(prop.propImage.storageKey, "image:prop");
    assert.equal(prop.sharedAssetOrigin, undefined);
    assert.equal(prop.sharedAssetArchiveOrigin.sharedAssetOrigin.approvedId, "approved");
    assert.deepEqual(canvasArchiveMediaKeys({ imageKeys: ["https://example.invalid/legacy.png", "data:image/png;base64,AAAA", "image:chosen"] }), ["image:chosen"]);
    assert.deepEqual(clip.characterReferences, { "consumer-role": { imageKeys: ["image:outfit"] }, "different-role": { imageKeys: [] } });
    assert.equal(compileReferenceSubmission(project, segment).references[0]?.storageKey, "image:catalog-only");
    assert.equal(project.referenceCatalog![0].id, "scene-only");
    assert.deepEqual(project.connections, source.connections);
    assert.deepEqual(source.nodes[0].metadata?.sharedAssetReference, ref, "original and same-canvas live links remain untouched");
    const exported = rebaseCanvasArchiveMedia(portableCanvasArchiveProject(project), new Set(canvasArchiveMediaKeys(project)), key => `/media/${encodeURIComponent(key)}`);
    const reimported = await prepareCanvasArchive(await packageFixture(exported));
    assert.deepEqual(reimported.projects[0].referenceCatalog, exported.referenceCatalog);
    assert.deepEqual(reimported.projects[0].nodes[0].metadata, exported.nodes[0].metadata);
});

test("empty character galleries stay empty and missing source history stays passive", () => {
    const project = { ...source, nodes: [{ ...source.nodes[0], metadata: {
        sharedAssetReference: ref, sharedAssetMissing: true, characterImages: [], storageKey: "image:stale-cover",
    } }] };
    const node = portableCanvasArchiveProject(project).nodes[0];
    assert.deepEqual(node.metadata?.characterImages, []);
    assert.equal(node.metadata?.storageKey, undefined);
    assert.equal((node.metadata as Record<string, any>).sharedAssetArchiveOrigin.sharedAssetMissing, true);
});

test("a ZIP checks all file hashes first and refuses different bytes under the same media key", async () => {
    const zip = await packageFixture(source, (files, entries) => {
        const first = files[0];
        const blob = new Blob(["conflicting"], { type: "image/png" });
        entries.set("different.png", blob);
        files.push({ ...first, path: "different.png", bytes: blob.size, sha256: undefined });
    });
    await assert.rejects(prepareCanvasArchive(zip), /同一个媒体键记录不同内容/);
    const badSha = await packageFixture(source, files => { files[0].sha256 = "not-the-digest"; });
    await assert.rejects(prepareCanvasArchive(badSha), /媒体校验失败/);
    const duplicate = await packageFixture(source, files => { files.push({ ...files[0] }); });
    assert.equal((await prepareCanvasArchive(duplicate)).media.length, canvasArchiveMediaKeys(source).length);
});

test("portable ZIP refuses an incomplete Clip manifest; legacy ZIP remains readable with a warning", async () => {
    const omit = (files: Array<Record<string, unknown>>) => files.splice(files.findIndex(file => file.storageKey === "image:catalog-only"), 1);
    await assert.rejects(prepareCanvasArchive(await packageFixture(source, omit)), /缺少引用媒体：image:catalog-only/);
    const legacy = await prepareCanvasArchive(await packageFixture(source, omit, false));
    assert.equal(legacy.projects[0].referenceCatalog![0].storageKey, "image:catalog-only");
    assert.equal(legacy.historicalMissingMediaCount, 1);
});
