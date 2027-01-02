import assert from "node:assert/strict";
import test from "node:test";
import type { CanvasDeltaProject } from "@/lib/canvas/canvas-delta";
import { projectStudioReferenceMediaEvent } from "./studio-reference-media-event";

const geo = { position: { x: 0, y: 0 }, width: 200, height: 160, title: "Fixture" };
const image = (storageKey: string) => ({ storageKey, content: "/media/" + encodeURIComponent(storageKey) });
const ref = (id: string, extra: Record<string, unknown> = {}) => ({
    id, assetId: id, label: id, storageKey: "image:" + id + "-old", mediaType: "image", role: "blocking",
    enabled: true, usage: "reference", ...extra,
});
const clip = { id: "clip", taskMode: "ref2va", productionClipProjection: { targetId: "target" },
    referenceBindings: [
        ref("linked", { sourceNodeId: "source" }),
        ref("pinned", { sourceNodeId: "pin-source", mediaBinding: "fixed_archive" }),
        ref("disabled", { sourceNodeId: "off", enabled: false }),
        ref("catalog-only"),
    ],
};
const base = { id: "canvas", connections: [], revision: 10, nodes: [
    { ...geo, id: "h3", type: "minimax-h3:video", metadata: { segments: [clip] } },
    { ...geo, id: "source", type: "image", metadata: image("image:linked-old") },
    { ...geo, id: "pin-source", type: "image", metadata: image("image:pinned-old") },
    { ...geo, id: "off", type: "image", metadata: image("image:disabled-old") },
    { ...geo, id: "elsewhere", type: "image", metadata: image("image:unrelated") },
], referenceCatalog: [{ id: "catalog-only", label: "Catalog", mediaType: "image", storageKey: "image:catalog-only-old" }] } as unknown as CanvasDeltaProject & { id: string };
const draft = { director: { source: { segments: [{ id: "target" }] } } };
const nodeEdit = (id: string, metadata: Record<string, unknown>) => ({ type: "update_node", id, metadata });
const committed = (op: unknown, revision = 11, entityId = "canvas") => ({ type: "canvas.updated", revision, entityId, payload: { operations: [op] } });
const changed = (event: unknown) => Boolean(projectStudioReferenceMediaEvent(base, "canvas", "ep", draft, event));

test("Studio refreshes a committed source-node replacement, not layout, inactive or already applied edits", () => {
    const before = structuredClone(base);
    assert.equal(changed(committed(nodeEdit("source", image("image:new")))), true);
    assert.equal(changed(committed(nodeEdit("source", { description: "edited caption" }))), false);
    assert.equal(changed(committed(nodeEdit("source", { content: "/media/image%3Alinked-old?v=2" }))), false);
    assert.equal(changed(committed({ type: "update_node", id: "source", patch: { position: { x: 20, y: 10 } } })), false);
    for (const id of ["elsewhere", "off", "pin-source"]) assert.equal(changed(committed(nodeEdit(id, image("image:ignored")))), false);
    assert.equal(changed(committed(nodeEdit("source", image("image:new")), 10)), false);
    assert.equal(changed(committed(nodeEdit("source", image("image:new")), 11, "other-episode")), false);
    assert.deepEqual(base, before);
});

test("Studio uses the actual Clip image when catalog or source snapshots are replaced", () => {
    assert.equal(changed(committed({ type: "upsert_reference_asset",
        asset: { id: "catalog-only", label: "Catalog", mediaType: "image", ...image("image:catalog-new") } })), true);
    assert.equal(changed(committed({ type: "upsert_reference_asset",
        asset: { id: "catalog-only", label: "Renamed" } })), false);
    const nodes = base.nodes.map(node => node.id === "source" ? { ...node, metadata: image("image:published") } : node);
    assert.equal(changed({ type: "canvas.updated", entityId: "canvas", revision: 12, payload: { ...base, nodes, revision: 12 } }), true);
});

test("a quick change back to the old image invalidates an in-flight read for the interim version", () => {
    const toNew = committed(nodeEdit("source", image("image:new")), 11);
    const backToOld = committed(nodeEdit("source", image("image:linked-old")), 12);
    assert.equal(changed(backToOld), false, "the old HTTP cache alone would miss the reversal");
    const pending = projectStudioReferenceMediaEvent(base, "canvas", "ep", draft, toNew)!;
    const back = projectStudioReferenceMediaEvent(pending, "canvas", "ep", draft, backToOld);
    assert.equal(back?.revision, 12);
    assert.equal(back?.nodes.find(node => node.id === "source")?.metadata?.storageKey, "image:linked-old");
});
