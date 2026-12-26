import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { packReferenceIndex, packReferenceKey } from "./director-pack-retry";

const scope = { dramaId: "剧目:a", episodeId: "b", segmentId: "seg", group: 1, slot: 0, role: "scene" } as const;
const bytes = Uint8Array.of(137, 80, 78, 71, 0, 255);
const key = packReferenceKey(scope, bytes);
const owner = { dramaId: scope.dramaId, assetId: "PACKREF_x" };
const asset = {
    id: owner.assetId, kind: "image", dramaId: scope.dramaId, title: "用户已改名",
    data: { storageKey: key.storageKey }, metadata: { directorPackRef: key.operationId, sharedAssetSource: owner },
};

test("同一目标同一图位同一字节才复用，不能混集、混剧目、混段或折叠重复图", () => {
    assert.equal(key.sha256, createHash("sha256").update(bytes).digest("hex"));
    assert.deepEqual(packReferenceKey({ ...scope }, bytes.slice()), key);
    const other = [
        ...[{ dramaId: "另剧" }, { episodeId: "另集" }, { dramaId: "剧目", episodeId: "a:b" },
            { segmentId: "seg2" }, { group: 2 }, { slot: 1 }, { role: "prop" as const }]
            .map(change => packReferenceKey({ ...scope, ...change }, bytes)),
        packReferenceKey(scope, Uint8Array.of(...bytes, 0)),
    ];
    for (const item of other) {
        assert.notEqual(item.operationId, key.operationId);
        assert.notEqual(item.storageKey, key.storageKey);
        assert.equal(packReferenceIndex([asset])(item), undefined);
    }
});

test("只复用库中来源吻合的记录，不靠同名或标签复用；已换图、跨归属和重复回执不得覆盖", () => {
    const index = packReferenceIndex([asset]);
    assert.equal(index(key), asset.id);
    assert.equal(packReferenceIndex([{ ...asset, metadata: undefined }])(key), undefined);
    for (const altered of [
        { ...asset, dramaId: "其他剧" },
        { ...asset, kind: "video" },
        { ...asset, data: { storageKey: "image:changed" } },
        { ...asset, metadata: { ...asset.metadata, sharedAssetMissing: true } },
        ...[{ ...owner, dramaId: "其他剧" }, { ...owner, assetId: "另一个素材" }, undefined]
            .map(sharedAssetSource => ({ ...asset, metadata: { ...asset.metadata, sharedAssetSource } })),
    ]) assert.throws(() => packReferenceIndex([altered])(key), /未覆盖/);
    assert.throws(() => packReferenceIndex([asset, asset])(key), /未覆盖/);
});
