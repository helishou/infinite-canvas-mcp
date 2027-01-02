import {resolveExactSharedIdentity} from "../drama/shared-identity.js";
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BackendDatabase, type Asset } from "../db.js";
import { rawProject, reconcileSharedAssetConsumers, sourceOf } from "./drama-asset-library.js";
import { ensureProductionCanvas } from "../drama/production-canvas.js";
import { EpisodeProductionService } from "../drama/production.js";
import { startServer } from "../server.js";
import { registerBackendMcpHttpRoutes } from "../mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

function fixture() {
    const db = new BackendDatabase(":memory:");
    db.upsertCanvasFolder({ id: "drama", name: "剧目", isDrama: true, createdAt: new Date().toISOString() });
    for (const id of ["a", "b"]) {
        db.createCanvasProject({ id, nodes: [{ id: "character", type: "character", title: "角色", position: { x: 70, y: 80 }, width: 240, height: 320, metadata: { characterName: "角色", characterDescription: "原始", characterImages: [{ url: "/media/a", storageKey: "a" }], characterPrimaryIndex: 0 } }], connections: [{ id: "edge", fromNodeId: "character", toNodeId: "target" }] });
        db.upsertDramaEpisode({ id: `episode-${id}`, dramaId: "drama", episodeNumber: id === "a" ? 1 : 2, title: id, synopsis: "", fullPlot: "", canvasId: id, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    }
    const asset: Asset = { id: "asset", kind: "character", dramaId: "drama", title: "角色", coverUrl: "", tags: [], folderId: null, note: null, source: "Canvas", metadata: {}, data: { images: [{ url: "/media/a", storageKey: "a" }], description: "原始" }, createdAt: "now", updatedAt: "now" };
    return { db, asset };
}
test("promotion is atomic, idempotent and stores a single source with live references", () => {
    const { db, asset } = fixture();
    try {
        const command = { operationId: "promote", canvasSource: { projectId: "a", nodeId: "character" } };
        const saved = db.upsertAsset(asset, command);
        const source = sourceOf(saved)!;
        assert.ok(source);
        const revision = db.getCanvasProject("a")!.revision;
        db.upsertAsset(asset, command);
        assert.equal(db.getCanvasProject("a")!.revision, revision);
        assert.equal((db.getCanvasProject(source.sourceProjectId)!.nodes as any[]).length, 1);
        const ref = (db.getCanvasProject("a")!.nodes as any[])[0];
        assert.equal(ref.metadata.characterDescription, "原始");
        assert.deepEqual(ref.position, { x: 70, y: 80 });
        assert.equal((db.getCanvasProject("a")!.connections as any[])[0].id, "edge");
        assert.equal((rawProject(db, "a")!.nodes as any[])[0].metadata.characterDescription, undefined);
        assert.deepEqual(db.getAssetRecord(asset.id)!.data, {});
        db.applyCanvasProjectOperations("b", undefined, [{ type: "add_node", id: "reference", nodeType: "character", position: { x: 1, y: 1 }, metadata: { sharedAssetReference: source } }]);
        db.applyCanvasProjectOperations("a", undefined, [{ type: "update_node", id: "character", metadata: { characterDescription: "本地" } }]);
        assert.equal((db.getCanvasProject("a")!.nodes as any[])[0].metadata.characterDescription, "本地");
        assert.equal(db.getAsset(asset.id)!.data.description, "原始");
        db.upsertAsset(db.getAsset(asset.id)!, { operationId: "update", canvasSource: command.canvasSource });
        assert.equal(db.getAsset(asset.id)!.data.description, "本地");
        assert.equal((db.getCanvasProject("b")!.nodes as any[]).find(n => n.id === "reference").metadata.characterDescription, "本地");
        assert.equal((rawProject(db, "a")!.nodes as any[])[0].metadata.sharedAssetReference.edits, undefined);
        assert.throws(() => db.deleteAsset(asset.id), /仍被画布引用/);
        assert.throws(() => db.applyCanvasProjectOperations(source.sourceProjectId, undefined, [{ type: "delete_node", ids: ["missing", source.sourceNodeId] }]), /仍被画布引用/);
        assert.throws(() => db.applyCanvasProjectOperations(source.sourceProjectId, undefined, [{ type: "delete_node", id: source.sourceNodeId }]), /仍被画布引用/);
    } finally { db.close(); }
});
test("production-selected write-through refs update the shared source and sibling episode references", () => {
    const { db, asset } = fixture();
    try {
        const shared = ensureProductionCanvas(db, "shared-assets", "drama");
        db.applyCanvasProjectOperations(shared.project.id, undefined, [{ type: "add_node", id: "shared-character", nodeType: "character", title: "共享角色", position: { x: 20, y: 30 }, width: 240, height: 320, metadata: { characterName: "共享角色", characterDescription: "初始说明", characterImages: [] } }], { runtimeWrite: true });
        const source = { dramaId: "drama", assetId: "shared-character-asset", sourceProjectId: shared.project.id, sourceNodeId: "shared-character" };
        db.upsertAssetRecord({ ...asset, id: source.assetId, kind: "character", data: {}, metadata: { sharedAssetSource: source } });
        for (const [projectId, episodeId] of [["a", "episode-a"], ["b", "episode-b"]]) db.applyCanvasProjectOperations(projectId, undefined, [{
            type: "add_node", id: `shared-ref-${projectId}`, nodeType: "character", title: "共享角色", position: { x: 400, y: 30 }, width: 240, height: 320,
            metadata: { productionEntity: { ownerKind: "episode", ownerId: episodeId, kind: "character", entityId: `CHAR_${projectId}` }, characterName: "共享角色", characterDescription: "初始说明", sharedAssetReference: { ...source, writeThrough: true } },
        }], { runtimeWrite: true });

        db.applyCanvasProjectOperations("a", undefined, [{ type: "update_node", id: "shared-ref-a", patch: { title: "新角色名" }, metadata: { characterDescription: "更新说明" } }]);

        const canonical = (db.getCanvasProject(shared.project.id)!.nodes as any[]).find(node => node.id === source.sourceNodeId);
        const sibling = (db.getCanvasProject("b")!.nodes as any[]).find(node => node.id === "shared-ref-b");
        assert.equal(canonical.title, "新角色名");
        assert.equal(canonical.metadata.characterDescription, "更新说明");
        assert.equal((db.getCanvasProject("a")!.nodes as any[]).find(node => node.id === "shared-ref-a").title, "新角色名");
        assert.equal(sibling.title, "新角色名");
        assert.equal(sibling.metadata.characterDescription, "更新说明");
        assert.equal(sibling.metadata.sharedAssetReference.writeThrough, true);
        assert.equal((rawProject(db, "b")!.nodes as any[]).find(node => node.id === "shared-ref-b").metadata.characterDescription, undefined);

        const successfulTask = db.createTask("shared-ref-generation", "canvas-image", { projectId: "a", nodeId: "shared-ref-a" }, {});
        db.updateTask(successfulTask.id, { status: "succeeded", progress: 1, result: { media: [{ storageKey: "shared-result", content: "/media/shared-result", mimeType: "image/png", width: 80, height: 120 }] } });
        db.applyCanvasProjectOperations("a", undefined, [{ type: "update_node", id: "shared-ref-a", metadata: { content: "/media/shared-result", storageKey: "shared-result", naturalWidth: 80, naturalHeight: 120 } }], { runtimeWrite: true, source: { kind: "task", clientId: `task:${successfulTask.id}` } });
        assert.equal((db.getCanvasProject(shared.project.id)!.nodes as any[]).find(node => node.id === source.sourceNodeId).metadata.storageKey, "shared-result");
        assert.equal((db.getCanvasProject("b")!.nodes as any[]).find(node => node.id === "shared-ref-b").metadata.storageKey, "shared-result");

        const staleTask = db.createTask("stale-shared-ref-generation", "canvas-image", { projectId: "a", nodeId: "shared-ref-a" }, {});
        db.updateTask(staleTask.id, { status: "succeeded", progress: 1, result: { media: [{ storageKey: "stale-result", content: "/media/stale-result", mimeType: "image/png" }] } });
        db.applyCanvasProjectOperations("a", undefined, [{ type: "update_node", id: "shared-ref-a", metadata: { content: "/media/stale-result", storageKey: "stale-result", inputOutdated: true, generatedImageHistory: [{ taskId: staleTask.id, storageKey: "stale-result" }] } }], { runtimeWrite: true, source: { kind: "task", clientId: `task:${staleTask.id}` } });
        assert.equal((db.getCanvasProject(shared.project.id)!.nodes as any[]).find(node => node.id === source.sourceNodeId).metadata.storageKey, "shared-result");
        assert.equal((rawProject(db, "a")!.nodes as any[]).find(node => node.id === "shared-ref-a").metadata.generatedImageHistory.at(-1).taskId, staleTask.id);
        const failedTask = db.createTask("failed-shared-ref-generation", "canvas-image", { projectId: "a", nodeId: "shared-ref-a" }, {});
        db.updateTask(failedTask.id, { status: "failed", error: "fixture failure", result: { media: [{ storageKey: "failed-result" }] } });
        db.applyCanvasProjectOperations("a", undefined, [{ type: "update_node", id: "shared-ref-a", metadata: { content: "/media/failed-result", storageKey: "failed-result" } }], { runtimeWrite: true, source: { kind: "task", clientId: `task:${failedTask.id}` } });
        assert.equal((db.getCanvasProject(shared.project.id)!.nodes as any[]).find(node => node.id === source.sourceNodeId).metadata.storageKey, "shared-result");
    } finally { db.close(); }
});

test("shared consumer reconciliation force-clears old local projections and is idempotent", () => {
    const { db, asset } = fixture();
    try {
        const saved = db.upsertAsset(asset, { canvasSource: { projectId: "a", nodeId: "character" } });
        const source = sourceOf(saved)!;
        db.applyCanvasProjectOperations("b", undefined, [{ type: "add_node", id: "episode-reference", nodeType: "character", title: "旧投影", metadata: {
            sharedAssetReference: { ...source, writeThrough: true, edits: { "metadata.characterDescription": { base: "原始", value: "旧本地差异" } } },
        } }, { type: "add_node", id: "versioned-reference", nodeType: "character", title: "旧版本引用", metadata: {
            sharedAssetOrigin: { dramaId: "drama", assetId: source.assetId, approvedId: "approved-old", sourceProjectId: source.sourceProjectId, sourceNodeId: source.sourceNodeId },
            characterImages: [{ storageKey: "image:old", url: "/media/old.png" }],
        } }], { runtimeWrite: true });

        const first = reconcileSharedAssetConsumers(db, source.sourceProjectId);
        const synced = (db.getCanvasProject("b")!.nodes as any[]).find(node => node.id === "episode-reference");
        assert.equal(synced.metadata.characterDescription, "原始");
        assert.equal(synced.metadata.sharedAssetReference.edits, undefined);
        const versioned = (db.getCanvasProject("b")!.nodes as any[]).find(node => node.id === "versioned-reference");
        assert.equal(versioned.metadata.sharedAssetReference.sourceNodeId, source.sourceNodeId);
        assert.equal(versioned.metadata.sharedAssetOrigin, undefined);
        assert.equal(versioned.metadata.characterImages[0].storageKey, "a");
        const revision = Number(db.getCanvasProject("b")!.revision);
        const second = reconcileSharedAssetConsumers(db, source.sourceProjectId);
        assert.equal(Number(db.getCanvasProject("b")!.revision), revision);
        assert.ok(first.synchronizedCanvasRevisions.length > 0);
        assert.equal(second.synchronizedCanvasRevisions.length, 0);
    } finally { db.close(); }
});
test("saving a prop node to the library stores its propImage as a reusable image asset", () => {
    const { db, asset } = fixture();
    try {
        db.applyCanvasProjectOperations("a", undefined, [{ type: "add_node", id: "lantern-prop", nodeType: "prop", title: "檐下防风灯笼", metadata: {
            propName: "檐下防风灯笼", propDescription: "古铜六角笼罩与克制暖光。", propImage: { url: "/media/lantern.png", storageKey: "lantern-image", name: "檐下防风灯笼", width: 640, height: 960, bytes: 1234, mimeType: "image/png" },
        } }]);
        const saved = db.upsertAsset({ ...asset, id: "lantern-image-asset", kind: "image", title: "檐下防风灯笼", coverUrl: "/media/lantern.png", data: {
            dataUrl: "", storageKey: "lantern-image", width: 640, height: 960, bytes: 1234, mimeType: "image/png",
        }, note: "古铜六角笼罩与克制暖光。", metadata: { source: "canvas", projectId: "a", nodeId: "lantern-prop", propDescription: "古铜六角笼罩与克制暖光。" } }, {
            canvasSource: { projectId: "a", nodeId: "lantern-prop" }, operationId: "save-lantern-prop-image",
        });
        assert.equal(saved.kind, "image");
        assert.equal(saved.data.storageKey, "lantern-image");
        assert.ok(sourceOf(saved), "the image is registered in the drama shared asset canvas");
        assert.deepEqual((db.getCanvasProject("a")!.nodes as any[]).find(node => node.id === "lantern-prop").metadata.propImage.storageKey, "lantern-image", "saving does not replace or remove the original prop node");
    } finally { db.close(); }
});
test("shared prop references project and refresh their canonical prop image", () => {
    const { db, asset } = fixture();
    try {
        const shared = ensureProductionCanvas(db, "shared-assets", "drama");
        db.applyCanvasProjectOperations(shared.project.id, undefined, [{ type: "add_node", id: "shared-umbrella", nodeType: "prop", title: "青竹纸伞", metadata: {
            propName: "青竹纸伞", propDescription: "旧青竹骨油纸伞", propImage: { storageKey: "umbrella-v1", url: "/media/umbrella-v1.png", name: "青竹纸伞身份图", width: 512, height: 768, bytes: 123, mimeType: "image/png" },
        } }], { runtimeWrite: true });
        const source = { dramaId: "drama", assetId: "shared-umbrella-asset", sourceProjectId: shared.project.id, sourceNodeId: "shared-umbrella" };
        db.upsertAssetRecord({ ...asset, id: source.assetId, kind: "prop", title: "青竹纸伞", data: {}, metadata: { sharedAssetSource: source } });
        db.applyCanvasProjectOperations("a", undefined, [{ type: "add_node", id: "episode-umbrella", nodeType: "prop", title: "青竹纸伞", metadata: { sharedAssetReference: source } }]);
        const ref = (db.getCanvasProject("a")!.nodes as any[]).find(node => node.id === "episode-umbrella");
        assert.equal(ref.metadata.propImage.storageKey, "umbrella-v1");
        assert.equal((rawProject(db, "a")!.nodes as any[]).find(node => node.id === "episode-umbrella").metadata.propImage, undefined, "shared media remains a live projection, not a local copy");
        db.applyCanvasProjectOperations(shared.project.id, undefined, [{ type: "update_node", id: "shared-umbrella", metadata: { propImage: { storageKey: "umbrella-v2", url: "/media/umbrella-v2.png", name: "青竹纸伞身份图新版" } } }], { runtimeWrite: true });
        assert.equal((db.getCanvasProject("a")!.nodes as any[]).find(node => node.id === "episode-umbrella").metadata.propImage.storageKey, "umbrella-v2");
    } finally { db.close(); }
});
test("episode canvas can reference a canonical shared asset from another drama", () => {
    const { db, asset } = fixture();
    try {
        db.upsertCanvasFolder({ id: "other-drama", name: "另一部剧", isDrama: true, createdAt: new Date().toISOString() });
        const shared = ensureProductionCanvas(db, "shared-assets", "other-drama");
        db.applyCanvasProjectOperations(shared.project.id, undefined, [{ type: "add_node", id: "other-character", nodeType: "character", title: "跨剧目角色", metadata: {
            characterName: "跨剧目角色", characterDescription: "来自另一部剧的共享角色", characterImages: [{ url: "/media/other.png", storageKey: "other-image" }], characterPrimaryIndex: 0,
        } }], { runtimeWrite: true });
        const source = { dramaId: "other-drama", assetId: "other-character-asset", sourceProjectId: shared.project.id, sourceNodeId: "other-character" };
        db.upsertAssetRecord({ ...asset, id: source.assetId, dramaId: "other-drama", title: "跨剧目角色", data: {}, metadata: { sharedAssetSource: source } });

        db.applyCanvasProjectOperations("a", undefined, [{ type: "add_node", id: "cross-drama-ref", nodeType: "character", title: "跨剧目角色", metadata: { sharedAssetReference: source } }]);

        const referenced = (db.getCanvasProject("a")!.nodes as any[]).find(node => node.id === "cross-drama-ref");
        assert.equal(referenced.metadata.characterDescription, "来自另一部剧的共享角色");
        assert.equal(referenced.metadata.characterImages[0].storageKey, "other-image");
        assert.deepEqual(referenced.metadata.sharedAssetReference, source);
    } finally { db.close(); }
});
test("listing never deletes orphaned shared records, including after the last consumer is unbound", () => {
    const { db, asset } = fixture();
    try {
        db.upsertAssetRecord(asset);
        const orphan = (id: string, sourceProjectId: string, sourceNodeId: string): Asset => ({
            ...asset, id, data: {}, metadata: { sharedAssetSource: { dramaId: "drama", assetId: id, sourceProjectId, sourceNodeId } },
        });
        // Missing source canvas; even an apparently unused pointer can have archived consumers.
        db.upsertAssetRecord(orphan("missing-project", "deleted-project", "deleted-node"));
        // missing-node: built the real way — valid source first, live reference added, then the
        // whole source canvas disappears (the path that leaves dangling consumers behind).
        const shared = ensureProductionCanvas(db, "shared-assets", "drama");
        db.applyCanvasProjectOperations(shared.project.id, undefined, [{ type: "add_node", id: "shared-character", nodeType: "character", title: "共享角色", position: { x: 20, y: 30 }, width: 240, height: 320, metadata: { characterName: "共享角色" } }], { runtimeWrite: true });
        db.upsertAssetRecord(orphan("missing-node", shared.project.id, "shared-character"));
        db.applyCanvasProjectOperations("b", undefined, [{ type: "add_node", id: "live-ref", nodeType: "character", title: "共享角色", position: { x: 400, y: 30 }, width: 240, height: 320, metadata: { sharedAssetReference: sourceOf(db.getAssetRecord("missing-node"))! } }]);
        // Simulate the production accident that leaves dangling consumers behind: a hard project
        // deletion with no cascade cleanup, which is exactly how records go orphaned.
        db.db.exec("PRAGMA foreign_keys=OFF");
        try { db.db.prepare("DELETE FROM canvas_projects WHERE id = ?").run(shared.project.id); } finally { db.db.exec("PRAGMA foreign_keys=ON"); }

        const listed = db.listAssets();
        assert.equal(listed.some(item => item.id === "missing-project"), true, "unreferenced orphan remains available for explicit reconciliation");
        assert.ok(db.getAssetRecord("missing-project"));
        const kept = listed.find(item => item.id === "missing-node")!;
        assert.ok(kept, "referenced orphan survives the sweep");
        assert.equal(kept.metadata.sharedAssetMissing, true);
        assert.equal(kept.metadata.sharedAssetMissingReason, "source_project_missing");
        assert.ok(listed.some(item => item.id === "asset"), "unrelated assets remain readable");
        assert.equal(db.getAssetRecord("missing-node")!.metadata.sharedAssetMissing, undefined, "projection does not rewrite the stored record");

        db.applyCanvasProjectOperations("b", undefined, [{ type: "delete_node", id: "live-ref" }]);
        assert.equal(db.listAssets().some(item => item.id === "missing-node"), true, "removing the last current consumer does not erase historical records");
        assert.ok(db.getAssetRecord("asset"), "surviving records are untouched");
    } finally { db.close(); }
});
test("independent source fields merge, same fields conflict and discard restores current source", () => {
    const { db, asset } = fixture();
    try {
        const saved = db.upsertAsset(asset, { canvasSource: { projectId: "a", nodeId: "character" } });
        const source = sourceOf(saved)!;
        db.applyCanvasProjectOperations("a", undefined, [{ type: "update_node", id: "character", metadata: { characterDescription: "本地" } }]);
        db.applyCanvasProjectOperations(source.sourceProjectId, undefined, [{ type: "update_node", id: source.sourceNodeId, patch: { title: "新名" }, metadata: { characterDescription: "远端" } }]);
        assert.equal((db.getCanvasProject("a")!.nodes as any[])[0].title, "新名");
        assert.equal((db.getCanvasProject("a")!.nodes as any[])[0].metadata.characterDescription, "本地");
        assert.throws(() => db.upsertAsset(db.getAsset(asset.id)!, { canvasSource: { projectId: "a", nodeId: "character" } }), /相同字段已变化/);
        db.upsertAsset(db.getAsset(asset.id)!, { canvasSource: { projectId: "a", nodeId: "character" }, discardLocal: true });
        assert.equal((db.getCanvasProject("a")!.nodes as any[])[0].metadata.characterDescription, "远端");
    } finally { db.close(); }
});

test("all six kinds share selected content, preserve source geometry and support final deletion", () => {
    for (const kind of ["text", "image", "video", "audio", "scene", "character"]) {
        const { db, asset } = fixture();
        try {
            const data: Record<string, unknown> = kind === "text" ? { content: "文本" } : kind === "scene" ? { name: "场景", description: "环境", image: { url: "/media/a", storageKey: "a" } } : kind === "character" ? asset.data : { dataUrl: "/media/a", url: "/media/a", storageKey: "a", width: 200, height: 100, bytes: 300, mimeType: `${kind}/test` };
            db.applyCanvasProjectOperations("a", undefined, [{ type: "update_node", id: "character", patch: { type: kind } }]);
            const saved = db.upsertAsset({ ...asset, kind, data }, { canvasSource: { projectId: "a", nodeId: "character" } });
            const source = sourceOf(saved)!;
            const stored = (rawProject(db, "a")!.nodes as any[])[0];
            assert.equal(stored.metadata.content, undefined);
            assert.equal(stored.metadata.sharedAssetReference.assetId, asset.id);
            assert.equal(db.getCanvasProjectNodeSnapshot("a", ["character"])!.nodes instanceof Array, true);
            assert.equal((db.getCanvasProjectIndex("a")!.nodes as any[])[0].title, "角色");
            assert.throws(() => db.upsertAsset({ ...saved, dramaId: null }), /仍被画布引用/);
            db.applyCanvasProjectOperations("a", undefined, [{ type: "delete_node", id: "character" }]);
            assert.ok(db.getAsset(asset.id));
            assert.equal(db.deleteAsset(asset.id), 1);
            assert.equal(db.getAsset(asset.id), null);
            assert.equal((db.getCanvasProject(source.sourceProjectId)!.nodes as any[]).length, 0);
        } finally { db.close(); }
    }
});

test("smart generators keep parameters and task history; same-name assets remain independent", () => {
    const { db, asset } = fixture();
    try {
        db.applyCanvasProjectOperations("a", undefined, [{ type: "update_node", id: "character", patch: { type: "config" }, metadata: { smart: true, generationMode: "image", prompt: "输入", loopOutputHistory: [{ taskId: "old", storageKey: "old" }] } }]);
        const before = (db.getCanvasProject("a")!.nodes as any[])[0];
        const saved = db.upsertAsset({ ...asset, kind: "image", data: { storageKey: "selected", dataUrl: "/media/selected" } }, { canvasSource: { projectId: "a", nodeId: "character" } });
        assert.deepEqual((db.getCanvasProject("a")!.nodes as any[])[0], before);
        assert.equal(db.getAsset(saved.id)!.data.storageKey, "selected");
        db.upsertAsset({ ...asset, id: "other" });
        assert.equal(db.listAssets({ dramaId: "drama" }).length, 2);
        assert.notEqual(sourceOf(db.getAsset("other"))!.sourceNodeId, sourceOf(saved)!.sourceNodeId);
    } finally { db.close(); }
});

test("invalid source rolls back first shared canvas creation and publishes no commits", () => {
    const { db, asset } = fixture();
    const commits: unknown[] = [];
    db.onCanvasCommit(commit => commits.push(commit));
    try {
        assert.throws(() => db.upsertAsset(asset, { canvasSource: { projectId: "a", nodeId: "missing" } }), /来源节点不存在/);
        assert.equal(db.listCanvasFolders().find(f => f.id === "drama")!.sharedAssetCanvasId, null);
        assert.equal(db.listCanvasProjects().length, 2);
        assert.equal(db.getAsset(asset.id), null);
        assert.equal(commits.length, 0);
    } finally { db.close(); }
});

test("converted production character and scene media can join the library without approving or rewriting production ownership", () => {
    for (const kind of ["character", "scene"]) {
        const { db, asset } = fixture();
        try {
            db.applyCanvasProjectOperations("a", undefined, [{ type: "update_node", id: "character", patch: { type: kind }, metadata: { productionAssetId: "ASSET_EXISTING", productionShotId: "shot-purpose", generatedImageHistory: [{ taskId: "original-task", storageKey: "a" }], ...(kind === "scene" ? { sceneImage: { url: "/media/a", storageKey: "a" }, sceneName: "场景", sceneDescription: "环境" } : {}) } }], { runtimeWrite: true });
            const input = { ...asset, kind, data: kind === "scene" ? { name: "场景", description: "环境", image: { url: "/media/a", storageKey: "a" } } : asset.data };
            const saved = db.upsertAsset(input, { operationId: `join-${kind}`, canvasSource: { projectId: "a", nodeId: "character" } });
            const source = sourceOf(saved)!;
            const reference = (db.getCanvasProject("a")!.nodes as any[])[0];
            assert.equal(reference.metadata.productionAssetId, "ASSET_EXISTING");
            assert.equal(reference.metadata.generatedImageHistory[0].taskId, "original-task");
            assert.equal(reference.metadata.sharedAssetReference.assetId, saved.id);
            const canonical = (db.getCanvasProject(source.sourceProjectId)!.nodes as any[]).find(n => n.id === source.sourceNodeId);
            assert.equal(canonical.type, kind);
            assert.equal(canonical.metadata.productionAssetId, undefined);
            assert.equal(db.db.prepare("SELECT COUNT(*) AS count FROM drama_asset_versions").get()!.count, 0);
        } finally { db.close(); }
    }
});

test("formal scripts and pinned approved references remain protected from generic asset promotion", () => {
    const { db, asset } = fixture();
    try {
        for (const metadata of [{ productionScriptId: "script-owner" }, { sharedAssetOrigin: { approvedId: "approved-version" } }]) {
            db.applyCanvasProjectOperations("a", undefined, [{ type: "update_node", id: "character", metadata, metadataDelete: ["productionScriptId", "sharedAssetOrigin"].filter(key => !(key in metadata)) }], { runtimeWrite: true });
            assert.throws(() => db.upsertAsset(asset, { canvasSource: { projectId: "a", nodeId: "character" } }), /正式剧本|共享引用请在本集主体图片选择器中切换来源节点/);
            assert.equal(db.getAsset(asset.id), null);
            assert.equal(db.listCanvasProjects().length, 2);
        }
    } finally { db.close(); }
});

test("source changes refresh character selections and ordinary H3 consumers without modifying snapshots", () => {
    const { db, asset } = fixture();
    try {
        const saved = db.upsertAsset(asset, { canvasSource: { projectId: "a", nodeId: "character" } });
        db.applyCanvasProjectOperations("a", undefined, [{ type: "add_node", id: "generator", nodeType: "config", metadata: { smart: true, characterReferences: { character: { imageKeys: ["a"] } } } }]);
        db.applyCanvasProjectOperations("a", undefined, [{ type: "add_node", id: "h3", nodeType: "minimax-h3:video", metadata: { segments: [{ id: "clip", taskMode: "ref2va", h3CharacterGroups: { char: { id: "char", characterName: "角色", characterNodeId: "character", characterAssetId: "asset", subjectId: "character", outfitEnabled: true, voiceEnabled: false, outfits: [{ id: "outfit", url: "/media/a", storageKey: "a", name: "形象", enabled: true }] } } }] } }]);
        const frozen = structuredClone(db.getCanvasProject("a"));
        const source = sourceOf(saved)!;
        db.applyCanvasProjectOperations(source.sourceProjectId, undefined, [{ type: "update_node", id: source.sourceNodeId, metadata: { characterImages: [{ url: "/media/new", storageKey: "new" }], characterPrimaryIndex: 0, content: "/media/new", storageKey: "new" } }]);
        const current = (db.getCanvasProject("a")!.nodes as any[]).find(n => n.id === "generator");
        assert.deepEqual(current.metadata.characterReferences.character.imageKeys, ["new"]);
        const clip = (db.getCanvasProject("a")!.nodes as any[]).find(n => n.id === "h3").metadata.segments[0];
        assert.equal(clip.h3CharacterGroups.char.outfits[0].storageKey, "new");
        assert.equal(clip.h3CharacterGroups.char.outfits[0].enabled, true);
        assert.equal((frozen!.nodes as any[])[0].metadata.storageKey, "a");
    } finally { db.close(); }
});

test("task results on a referenced media node stay local until explicitly updating the library", () => {
    const { db, asset } = fixture();
    try {
        db.applyCanvasProjectOperations("a", undefined, [{ type: "update_node", id: "character", patch: { type: "image" }, metadata: { content: "/media/old", storageKey: "old" } }]);
        const saved = db.upsertAsset({ ...asset, kind: "image", data: { dataUrl: "/media/old", storageKey: "old" } }, { canvasSource: { projectId: "a", nodeId: "character" } });
        db.applyCanvasProjectOperations("a", undefined, [{ type: "update_node", id: "character", metadata: { content: "/media/generated", storageKey: "generated", generatedImageHistory: [{ taskId: "original-task", storageKey: "generated" }] } }], { runtimeWrite: true, source: { kind: "task", clientId: "task:original-task" } });
        assert.equal(db.getAsset(asset.id)!.data.storageKey, "old");
        assert.equal((db.getCanvasProject("a")!.nodes as any[])[0].metadata.storageKey, "generated");
        assert.equal((rawProject(db, "a")!.nodes as any[])[0].metadata.storageKey, undefined);
        const input = { ...saved, data: { ...saved.data, storageKey: "generated", dataUrl: "" } };
        db.upsertAsset(input, { canvasSource: { projectId: "a", nodeId: "character" }, request: input });
        assert.equal(db.getAsset(asset.id)!.data.storageKey, "generated");
        assert.equal((db.getCanvasProject("a")!.nodes as any[])[0].metadata.generatedImageHistory[0].taskId, "original-task");
    } finally { db.close(); }
});

test("a formal smart source remains one node while library and live references resolve its selected archived result", () => {
    const { db, asset } = fixture();
    try {
        const shared = ensureProductionCanvas(db, "shared-assets", "drama");
        db.applyCanvasProjectOperations(shared.project.id, undefined, [{ type: "add_node", id: "formal-smart", nodeType: "config", title: "正式图片", metadata: { smart: true, generationMode: "image", images: [{ id: "old", status: "success", storageKey: "old", content: "/media/old", naturalWidth: 8, naturalHeight: 8 }] } }]);
        const source = { dramaId: "drama", assetId: "formal-image", sourceProjectId: shared.project.id, sourceNodeId: "formal-smart" };
        db.upsertAssetRecord({ ...asset, id: source.assetId, kind: "image", data: {}, metadata: { sharedAssetSource: source } });
        assert.equal(db.getAsset(source.assetId)!.data.storageKey, "old");
        db.applyCanvasProjectOperations("a", undefined, [{ type: "add_node", id: "formal-live-ref", nodeType: "image", metadata: { sharedAssetReference: source } }]);
        assert.equal((db.getCanvasProject("a")!.nodes as any[]).find(n => n.id === "formal-live-ref").metadata.storageKey, "old");
        db.applyCanvasProjectOperations(shared.project.id, undefined, [{ type: "update_node", id: "formal-smart", metadata: { images: [{ id: "next", status: "success", storageKey: "next", content: "/media/next", naturalWidth: 16, naturalHeight: 8 }] } }], { runtimeWrite: true, source: { kind: "task", clientId: "task:formal" } });
        assert.equal((db.getCanvasProject("a")!.nodes as any[]).find(n => n.id === "formal-live-ref").metadata.storageKey, "next");
        const current = db.getAsset(source.assetId)!;
        db.upsertAsset({ ...current, note: "只修改目录备注" });
        assert.equal(db.getAsset(source.assetId)!.note, "只修改目录备注");
        assert.equal((db.getCanvasProject(shared.project.id)!.nodes as any[]).length, 1);
        assert.throws(() => db.upsertAsset({ ...current, data: { ...current.data, storageKey: "unowned" } }), /源画布/);
    } finally { db.close(); }
});

test("direct library edits merge only changed fields and reject real content conflicts", () => {
    const { db, asset } = fixture();
    try {
        const saved = db.upsertAsset(asset);
        const base = { title: saved.title, data: saved.data };
        const source = sourceOf(saved)!;
        db.applyCanvasProjectOperations(source.sourceProjectId, undefined, [{ type: "update_node", id: source.sourceNodeId, patch: { title: "远端名字" } }]);
        const next = db.upsertAsset({ ...saved, data: { ...saved.data, description: "改描述" } }, { assetBase: base });
        assert.equal(next.title, "远端名字");
        assert.equal(next.data.description, "改描述");
        assert.throws(() => db.upsertAsset({ ...saved, title: "本地名字" }, { assetBase: base }), /相同字段已变化/);
        assert.equal(db.listAssetsPage({ keyword: "改描述" }).total, 1);
    } finally { db.close(); }
});

test("HTTP and MCP share identity, compact replay receipts, reference reads and deletion protection", async t => {
    const priorToken = process.env.INFINITE_CANVAS_BACKEND_TOKEN;
    process.env.INFINITE_CANVAS_BACKEND_TOKEN = "shared-library-test";
    t.after(() => { if (priorToken === undefined) delete process.env.INFINITE_CANVAS_BACKEND_TOKEN; else process.env.INFINITE_CANVAS_BACKEND_TOKEN = priorToken; });
    const { db, asset } = fixture();
    const config = { url: "http://127.0.0.1", token: "shared-library-test", port: 0, origins: [] as string[] };
    const { app, events } = startServer(db, config);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    config.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const mcp = registerBackendMcpHttpRoutes(app, config);
    const client = new Client({ name: "shared-library-fixture", version: "1" });
    t.after(async () => { await client.close(); await mcp.closeAll(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); db.close(); });
    const http = (method: string, url: string, body?: unknown) => fetch(config.url + url, { method, headers: { Authorization: "Bearer shared-library-test", "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const request = { ...asset, operationId: "http-add", canvasSource: { projectId: "a", nodeId: "character" } };
    const first = await http("POST", "/canvas/assets", request);
    assert.equal(first.status, 201);
    const promoted = await first.json() as any;
    assert.equal(promoted.replayed, false);
    const revision = db.getCanvasProject("a")!.revision;
    const replay = await (await http("POST", "/canvas/assets", request)).json() as any;
    assert.equal(replay.replayed, true);
    assert.equal(db.getCanvasProject("a")!.revision, revision);
    const refused = await http("DELETE", `/canvas/assets/${asset.id}`);
    assert.equal(refused.status, 409);
    assert.equal((await refused.json() as any).code, "ASSET_IN_USE");
    const denied = await http("POST", "/canvas/projects/b/ops", { operationId: "forged-ref", operations: [{ type: "add_node", id: "forged", nodeType: "character", metadata: { sharedAssetReference: { ...promoted.source, sourceNodeId: "wrong" } } }] });
    assert.equal(denied.status, 400);
    const patch = { operationId: "http-update", data: { ...promoted.asset.data, description: "接口更新" }, assetBase: { title: promoted.asset.title, data: promoted.asset.data } };
    assert.equal((await http("PATCH", `/canvas/assets/${asset.id}`, patch)).status, 200);
    assert.equal((await (await http("PATCH", `/canvas/assets/${asset.id}`, patch)).json() as any).replayed, true);
    const writeEvents = events.since().filter(e=>e.type==="asset.updated").length;
    const later = { operationId: "http-update-later", tags: ["new-tag"] };
    assert.equal((await http("PATCH", `/canvas/assets/${asset.id}`, later)).status, 200);
    const originalReplay = await (await http("PATCH", `/canvas/assets/${asset.id}`, patch)).json() as any;
    assert.equal(originalReplay.replayed, true);
    assert.deepEqual(originalReplay.asset.tags,["new-tag"]);
    assert.equal(events.since().filter(e=>e.type==="asset.updated").length,writeEvents+1,"replay must not publish a second write");
    const snapshot = await (await http("GET", "/canvas/projects/a?view=nodes&nodeIds=%5B%22character%22%5D")).json() as any;
    assert.equal(snapshot.project.nodes[0].metadata.characterDescription, "接口更新");
    assert.ok(events.since().some(e => e.type === "canvas.updated" && e.entityId === "a"));
    await client.connect(new StreamableHTTPClientTransport(new URL(config.url + "/mcp"), { requestInit: { headers: { Authorization: "Bearer shared-library-test" } } }));
    const tools = await client.listTools();
    const plain = {...asset,id:"plain",dramaId:null,kind:"text",data:{content:"original"},operationId:"plain-create"};
    const created=await http("POST","/canvas/assets",plain); assert.equal(created.status,201);
    const mcpPatch={id:"plain",operationId:"plain-patch",patch:{title:"MCP title"}};
    const patched:any=await client.callTool({name:"assets_patch",arguments:mcpPatch});
    assert.equal(patched.isError,undefined,JSON.stringify(patched));
    assert.equal(db.getAsset("plain")!.title,"MCP title");
    assert.equal((await http("POST","/canvas/assets/folders",{id:"root-folder",name:"A",parentId:null,createdAt:"2026-01-01"})).status,201);
    const concurrent = {operationId:"plain-concurrent",title:"stale browser title",expectedFields:{title:plain.title}};
    const conflict=await http("PATCH","/canvas/assets/plain",concurrent);
    assert.equal(conflict.status,409);assert.equal((await conflict.json() as any).code,"FIELD_CONFLICT");
    assert.equal((await http("PATCH","/canvas/assets/plain",{operationId:"plain-folder",folderId:"root-folder",expectedFields:{folderId:null}})).status,200);
    assert.equal(db.getAsset("plain")!.title,"MCP title");
    assert.equal((await http("POST","/canvas/assets",{...plain,operationId:"duplicate-create",createOnly:true})).status,409);
    assert.equal((await http("POST","/canvas/assets/folders",{id:"root-folder",name:"B",parentId:null,createdAt:"2026-01-01",expectedName:"A"})).status,201);
    assert.equal((await http("POST","/canvas/assets/folders",{id:"root-folder",name:"C",parentId:null,createdAt:"2026-01-01",expectedName:"A"})).status,409);
    assert.equal((await http("POST","/canvas/assets/folders",{id:"child-folder",name:"child",parentId:"root-folder",createdAt:"2026-01-01"})).status,201);
    assert.equal((await http("POST","/canvas/assets/folders",{id:"grandchild-folder",name:"grandchild",parentId:"child-folder",createdAt:"2026-01-01"})).status,201);
    assert.equal((await http("DELETE","/canvas/assets/folders/root-folder")).status,200);
    assert.equal(db.listAssetFolders().find(folder=>folder.id==="grandchild-folder")?.parentId,null);
    assert.equal(db.listAssetFolders().some(folder=>folder.id==="child-folder"),false);
    assert.equal(db.getAsset("plain")!.folderId,null);
    assert.equal(db.getAsset("plain")!.title,"MCP title");
    const replayedPatch=await (await http("PATCH","/canvas/assets/plain",{operationId:mcpPatch.operationId,...mcpPatch.patch})).json() as any;
    assert.equal(replayedPatch.replayed,true);
    assert.equal((await http("PATCH","/canvas/assets/plain",{operationId:mcpPatch.operationId,title:"other"})).status,409);
    assert.equal((await http("POST","/canvas/assets",plain)).status,201);
    assert.equal(db.getAsset("plain")!.title,"MCP title","original replay does not overwrite a newer edit");
    assert.equal((await http("DELETE","/canvas/assets/plain")).status,200);
    const deletedReplay=await http("POST","/canvas/assets",plain);assert.equal(deletedReplay.status,410);
    assert.equal(db.getAsset("plain"),null);
    const receiptResult:any=await client.callTool({name:"assets_get_write_receipt",arguments:{operationId:"plain-create"}});
    const writeReceipt=JSON.parse(receiptResult.content[0].text);assert.equal(writeReceipt.committed,true);assert.equal(writeReceipt.currentTargetExists,false);
    assert.equal(writeReceipt.assetId,"plain");
    const schema: any = tools.tools.find(tool => tool.name === "assets_upsert_batch")!.inputSchema;
    assert.ok(schema.properties.items.items.properties.canvasSource);
    const args = { operationId: "mcp-library", items: [{ id: "mcp-text", kind: "text", dramaId: "drama", title: "MCP共享文本", data: { content: "大正文".repeat(5000) } }] };
    const result: any = await client.callTool({ name: "assets_upsert_batch", arguments: args });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    const receipt = JSON.parse(result.content[0].text);
    assert.deepEqual(receipt.assetIds, ["mcp-text"]);
    assert.ok(Buffer.byteLength(result.content[0].text) < 2000);
    assert.ok(sourceOf(db.getAsset("mcp-text")));
    const repeated: any = await client.callTool({ name: "assets_upsert_batch", arguments: args });
    assert.equal(JSON.parse(repeated.content[0].text).replayed, true);
    const source = sourceOf(db.getAsset("mcp-text"))!;
    assert.equal((db.getCanvasProject(source.sourceProjectId)!.nodes as any[]).filter(n => n.id === source.sourceNodeId).length, 1);
});

test("新增设定走共享资产入口：首集归档不阻断、资产进共享画布且首集归档不变", async () => {
    const { db } = fixture();
    const events = { publish: () => {} } as any;
    const episodeService = new EpisodeProductionService(db, events, ":memory:", false, () => {});
    try {
        // episode-a 是第1集：归档后其 production 只读；episode-b 是第4集示意（当前查看集）。
        const before = episodeService.get("episode-a");
        const archived = await episodeService.edit("episode-a", { operationId: "archive-ep1-for-shared-add", expectedRevision: before.revision, ops: [{ type: "set_archived", archived: true }] as any });
        assert.ok(archived.archivedAt, "前置：第1集已归档");
        const archivedAt = archived.archivedAt;
        // 新保存链第一步：POST /canvas/assets 等价的 writeDramaAsset（无 canvasSource、带 dramaId）
        // 在共享画布建 canonical 节点 library-{id}，与任一分集归档状态无关。
        const newAsset: Asset = {
            id: "MANUAL_CHARACTER_fenglingxiao", kind: "character", dramaId: "drama", title: "凤凌霄",
            coverUrl: "", tags: [], folderId: null, note: null, source: "studio", metadata: { source: "studio" },
            data: { name: "凤凌霄", englishName: "", description: "玄衣长发", voice: "", voiceName: "", voiceDescription: "少年音", voiceAssetId: "", images: [], primaryIndex: 0, aliases: [], role: "" },
            createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        };
        const saved = db.upsertAsset(newAsset, { operationId: "shared-add-fenglingxiao", request: newAsset });
        const source = sourceOf(saved)!;
        assert.ok(source, "共享资产必须带 sharedAssetSource 指向共享画布 canonical 节点");
        assert.equal(source.sourceNodeId, "library-MANUAL_CHARACTER_fenglingxiao");
        const sharedNodes = (db.getCanvasProject(source.sourceProjectId)!.nodes as any[]);
        const canonical = sharedNodes.find(n => n.id === source.sourceNodeId);
        assert.equal(canonical?.type, "character");
        assert.equal(canonical?.metadata?.characterName, "凤凌霄");
        assert.equal(canonical?.metadata?.characterVoiceDescription, "少年音");
        // 全剧只有一份 canonical：同 operationId + 同一请求重放不新增节点。
        db.upsertAsset(newAsset, { operationId: "shared-add-fenglingxiao", request: newAsset });
        assert.equal((db.getCanvasProject(source.sourceProjectId)!.nodes as any[]).filter(n => n.id === source.sourceNodeId).length, 1);
        // 第1集归档状态与 revision 未被共享新增触碰。
        const after = episodeService.get("episode-a");
        assert.equal(after.archivedAt, archivedAt);
        assert.equal(after.revision, archived.revision);
    } finally { db.close(); }
});

test("共享画布 production 为空时登记正式实体自动初始化且重复登记幂等", async () => {
    const { db } = fixture();
    const events = { publish: () => {} } as any;
    const episodeService = new EpisodeProductionService(db, events, ":memory:", false, () => {});
    const canvasService = new EpisodeProductionService(db, events, ":memory:", true, () => {});
    try {
        const before = episodeService.get("episode-a");
        const archived = await episodeService.edit("episode-a", { operationId: "archive-ep1-for-register", expectedRevision: before.revision, ops: [{ type: "set_archived", archived: true }] as any });
        const newAsset: Asset = {
            id: "MANUAL_CHARACTER_fenglingxiao2", kind: "character", dramaId: "drama", title: "凤凌霄",
            coverUrl: "", tags: [], folderId: null, note: null, source: "studio", metadata: { source: "studio" },
            data: { name: "凤凌霄", englishName: "", description: "玄衣长发", voice: "", voiceName: "", voiceDescription: "少年音", voiceAssetId: "", images: [], primaryIndex: 0, aliases: [], role: "" },
            createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        };
        const saved = db.upsertAsset(newAsset, { operationId: "shared-register-fenglingxiao", request: newAsset });
        const source = sourceOf(saved)!;
        assert.ok(source);
        const sharedId = source.sourceProjectId;
        // 前置复现：共享画布 production 尚不存在（revision 0、无 director.source）。
        const emptyProd = canvasService.get(sharedId);
        assert.equal(emptyProd.revision, 0);
        assert.equal(emptyProd.draft.director, undefined);
        const operation = {
            type: "create_manual_director_asset",
            assetPlan: { id: newAsset.id, kind: "character", asset_name: "凤凌霄", entity_id: "CHAR_MANUAL_FENG2", version: "v1", description: "玄衣长发", purpose: "手工新增设定", depends_on: [], status: "planned", canvas_scope: "shared" },
            assetCard: { id: newAsset.id, asset_id: newAsset.id, asset_kind: "character", asset_version: "v1", prompt: "玄衣长发", references: [], reference_policy: "none" },
            registryKind: "character",
            registryEntity: { id: "CHAR_MANUAL_FENG2", name: "凤凌霄", description: "玄衣长发", appearance: "玄衣长发", voice_description: "少年音" },
        } as any;
        const registered = await canvasService.edit(sharedId, { operationId: "register-fenglingxiao-shared", expectedRevision: emptyProd.revision, ops: [operation] });
        const director = registered.draft.director!;
        assert.ok(director?.source, "共享 production 应自动初始化 director.source");
        assert.equal((director.source.asset_plan as any[]).filter((p: any) => p.id === newAsset.id).length, 1);
        assert.equal((director.source.character_registry as any[]).filter((e: any) => e.id === "CHAR_MANUAL_FENG2").length, 1);
        assert.ok(director.assets[newAsset.id], "正式实体资产映射应落 director.assets");
        // 重复保存同名：同一 operationId 重放 + 新 operationId 再登记同一 canonical，均不建第二份正式实体。
        const replayed = await canvasService.edit(sharedId, { operationId: "register-fenglingxiao-shared", expectedRevision: emptyProd.revision, ops: [operation] });
        assert.equal(replayed.replayed, true);
        const current = canvasService.get(sharedId);
        const repeated = await canvasService.edit(sharedId, { operationId: "register-fenglingxiao-shared-2", expectedRevision: current.revision, ops: [operation] });
        assert.equal((repeated.draft.director!.source.asset_plan as any[]).filter((p: any) => p.id === newAsset.id).length, 1, "重复登记不建第二份 asset_plan");
        assert.equal((db.getCanvasProject(sharedId)!.nodes as any[]).filter((n: any) => n.id === source.sourceNodeId).length, 1, "canonical 仍只有一份");
        const physical=(db.getCanvasProject(sharedId)!.nodes as any[]).filter(n=>n.type==="character");
        assert.deepEqual(physical.map(n=>n.id),[source.sourceNodeId],"formal layout keeps original card as the only physical source");
        assert.deepEqual(db.listSharedAssetRecordsForProject(sharedId).map(a=>a.id),[newAsset.id],"no hash shadow directory");
        assert.equal(physical[0].metadata.productionEntity.entityId,"CHAR_MANUAL_FENG2");
        const byEntity=resolveExactSharedIdentity(db,{consumerOwner:{kind:"canvas",id:sharedId},kind:"character",entityRef:{kind:"character",id:"CHAR_MANUAL_FENG2"},assetId:newAsset.id});
        assert.equal(byEntity.status,"resolved"); if(byEntity.status==="resolved")assert.deepEqual(byEntity.canonical,source);
        assert.equal(episodeService.get("episode-a").archivedAt, archived.archivedAt, "第1集归档不变");
    } finally { db.close(); }
});

for (const kind of ["prop", "scene", "character"]) {
    test(`${kind} image removal: delete-only browser delta clears the cover, including after replay and unrelated edits`, () => {
        const { db, asset } = fixture();
        try {
            const image = { url: "/media/old", storageKey: "image:old", width: 32, height: 48, bytes: 128, mimeType: "image/png" };
            const data = kind === "character" ? { images: [image], voiceStorageKey: "audio:voice" } : { image };
            const source = sourceOf(db.upsertAsset({ ...asset, kind, data }))!;
            db.applyCanvasProjectOperations("b", undefined, [{ type: "add_node", id: "linked", nodeType: kind, metadata: { sharedAssetReference: source } }]);
            const { sourceProjectId: id, sourceNodeId } = source;
            const original = db.getCanvasProject(id)!;
            const field = kind === "character" ? "characterImages" : kind + "Image";
            const operations = [{ type: "update_node", id: sourceNodeId, patch: {}, metadataDelete: [field] }];
            const submit = () => db.applyCanvasProjectOperations(id, Number(original.revision), operations, {
                operationId: "clear-image", source: { clientId: "editor", kind: "browser" },
            });
            const cleared = submit();
            const replay = submit();
            assert.equal(replay.duplicated, true);
            const projection = ["content", "storageKey", "naturalWidth", "naturalHeight", "bytes", "mimeType"];
            for (const key of projection) assert.ok((cleared.operations[0].metadataDelete as string[]).includes(key), `stale ${key} in live delta`);
            db.applyCanvasProjectOperations(id, cleared.revision, [{ type: "update_node", id: sourceNodeId, metadata: { [kind + "Description"]: "改说明" } }]);
            for (const [project, nodeId] of [[cleared.project, sourceNodeId], [replay.project, sourceNodeId], [db.getCanvasProject(id)!, sourceNodeId], [db.getCanvasProject("b")!, "linked"]] as const) {
                const m = (project.nodes as any[]).find(n => n.id === nodeId).metadata;
                for (const key of projection) assert.equal(m[key], undefined, key);
                assert.deepEqual(m[field], kind === "character" ? [] : undefined);
                if (kind === "character") assert.equal(m.characterVoiceStorageKey, "audio:voice");
            }
            assert.equal(db.getAsset(asset.id)!.coverUrl, "");
            assert.equal((original.nodes as any[])[0].metadata.storageKey, "image:old");
        } finally { db.close(); }
    });
}

test("legacy scene image survives a read and a description change but cannot reappear after explicit clear", () => {
    const { db, asset } = fixture();
    try {
        const image = { url: "/media/scene", storageKey: "image:scene" };
        const source = { dramaId: "drama", assetId: asset.id, sourceProjectId: "imported", sourceNodeId: "room" };
        db.createCanvasProject({ id: "imported", nodes: [
            { id: "room", type: "scene", metadata: { sceneImages: [image] } },
            { id: "lantern", type: "prop", metadata: { storageKey: "image:prop", content: "/media/prop" } },
        ], connections: [] });
        db.upsertAssetRecord({ ...asset, kind: "scene", data: {}, metadata: { sharedAssetSource: source } });
        const original = rawProject(db, "imported");
        const metadata = (id: string, nodeId: string) => (db.getCanvasProject(id)!.nodes as any[]).find(node => node.id === nodeId).metadata;
        assert.equal(metadata("imported", "lantern").propImage.storageKey, "image:prop");
        assert.equal(metadata("imported", "room").sceneImage.storageKey, image.storageKey);
        assert.equal(db.getAsset(asset.id)!.coverUrl, image.url);
        db.applyCanvasProjectOperations("b", undefined, [{ type: "add_node", nodeType: "scene", id: "linked", metadata: { sharedAssetReference: source } }]);
        assert.equal(metadata("b", "linked").storageKey, image.storageKey);
        assert.deepEqual(rawProject(db, "imported"), original, "read-only projection");
        db.applyCanvasProjectOperations("imported", undefined, [{ type: "update_node", id: "room", metadata: { sceneDescription: "描述" } }]);
        assert.equal(metadata("imported", "room").storageKey, image.storageKey);
        db.applyCanvasProjectOperations("imported", undefined, [{ type: "update_node", id: "room", metadataDelete: ["sceneImage"] }]);
        db.applyCanvasProjectOperations("imported", undefined, [{ type: "update_node", id: "room", metadata: { sceneDescription: "再改描述" } }]);
        assert.equal(metadata("imported", "room").sceneImage, undefined);
        assert.equal(metadata("b", "linked").storageKey, undefined);
        assert.equal(db.getAsset(asset.id)!.coverUrl, "");
    } finally { db.close(); }
});

test("clearing a local prop stays local until a write-through consumer clears the shared source", () => {
    const { db, asset } = fixture();
    try {
        const image = { url: "/media/a", storageKey: "image:a" };
        const source = sourceOf(db.upsertAsset({ ...asset, kind: "prop", data: { image } }))!;
        for (const id of ["a", "b"]) db.applyCanvasProjectOperations(id, undefined, [{
            type: "add_node", id: "lantern", nodeType: "prop", metadata: { sharedAssetReference: { ...source, writeThrough: id === "b" } },
        }], { runtimeWrite: true });
        const read = (id: string) => (db.getCanvasProject(id)!.nodes as any[]).find(n => n.id === "lantern").metadata;
        const remove = (id: string) => db.applyCanvasProjectOperations(id, undefined, [{ type: "update_node", id: "lantern", metadataDelete: ["propImage"] }]);
        remove("a");
        db.applyCanvasProjectOperations("a", undefined, [{ type: "update_node", id: "lantern", metadata: { propDescription: "local" } }]);
        assert.equal(read("a").storageKey, undefined);
        assert.equal(read("a").sharedAssetReference.edits["metadata.propImage"].deleted, true);
        assert.equal(read("b").storageKey, image.storageKey);
        assert.equal(db.getAsset(asset.id)!.coverUrl, image.url);
        remove("b");
        assert.equal(read("b").storageKey, undefined);
        assert.equal(db.getAsset(asset.id)!.coverUrl, "");
        assert.equal(read("a").propDescription, "local");
        assert.equal((rawProject(db, "b")!.nodes as any[]).find(n => n.id === "lantern").metadata.propImage, undefined);
    } finally { db.close(); }
});

test("partial cover edits replace only the selected outfit file and cannot mix identities or resurrect its previous URL", () => {
    const { db, asset } = fixture();
    try {
        const first = { id: "day", outfit: "常服", storageKey: "image:day", url: "/day" };
        const slot = { id: "night", outfit: "夜行衣", history: [{ storageKey: "image:past" }] };
        const next = { ...slot, storageKey: "image:night", url: "/night", width: 720, height: 480, sha256: "old", generationTaskId: "old" };
        const source = sourceOf(db.upsertAsset({ ...asset, data: { images: [first, next], primaryIndex: 1, voiceStorageKey: "voice" } }))!;
        const id = source.sourceProjectId;
        const update = (patch: Record<string, unknown>) => db.applyCanvasProjectOperations(id, undefined,
            [{ type: "update_node", id: source.sourceNodeId, ...patch }]);
        const read = () => (db.getCanvasProject(id)!.nodes as any[])[0].metadata;
        update({ metadata: { storageKey: "image:new" } });
        assert.deepEqual(read().characterImages, [first, { ...slot, storageKey: "image:new" }]);
        assert.equal(read().storageKey, "image:new");
        assert.equal(db.getAsset(asset.id)!.coverUrl, "");
        update({ metadata: { content: "/new", naturalWidth: 600 } });
        assert.equal(read().characterImages[1].storageKey, "image:new");
        assert.equal(db.getAsset(asset.id)!.coverUrl, "/new");
        update({ metadataDelete: ["storageKey", "content"] });
        const result = update({ metadata: { characterDescription: "不改图" } });
        assert.deepEqual(result.operations[0].metadata, { characterDescription: "不改图" });
        assert.deepEqual(read().characterImages, [first, slot]);
        assert.equal(read().characterPrimaryIndex, 1);
        assert.equal(read().characterVoiceStorageKey, "voice");
        assert.equal(read().content, undefined);
        assert.equal(read().storageKey, undefined);
        assert.equal(db.getAsset(asset.id)!.coverUrl, "");
    } finally { db.close(); }
});

test("adding an empty gallery ignores stale previews; legacy and promoted image-only nodes remain readable", () => {
    const { db } = fixture();
    try {
        const preview = { content: "/old", storageKey: "image:old" };
        const metadata = [preview, { ...preview, characterImages: [] },
            { ...preview, characterImages: [], sharedPromotionOrigin: { sourceStorageKey: preview.storageKey } }];
        db.applyCanvasProjectOperations("a", undefined, metadata.map((m, i) => ({
            type: "add_node", id: "c" + i, nodeType: "character", metadata: m,
        })), { runtimeWrite: true });
        const [legacy, cleared, promoted] = (db.getCanvasProject("a")!.nodes as any[]).slice(-3).map(n => n.metadata);
        assert.equal(legacy.characterImages[0].storageKey, preview.storageKey);
        assert.deepEqual(cleared.characterImages, []);
        assert.equal(cleared.storageKey, undefined);
        assert.equal(promoted.characterImages[0].storageKey, preview.storageKey);
    } finally { db.close(); }
});

test("ordinary writes are atomic and replay never moves an asset back into its former shared owner", () => {
    const {db,asset}=fixture();
    try {
        const ordinary={...asset,id:"ordinary",dramaId:null,kind:"text",data:{content:"A"}};
        db.db.exec("CREATE TEMP TRIGGER refuse_library_receipt BEFORE INSERT ON shared_library_receipts BEGIN SELECT RAISE(ABORT,'receipt fail'); END");
        assert.throws(()=>db.upsertAsset(ordinary,{operationId:"original"}),/receipt fail/);
        assert.equal(db.getAsset(ordinary.id),null);
        db.db.exec("DROP TRIGGER refuse_library_receipt");
        db.upsertAsset(ordinary,{operationId:"original"});
        const shared={...ordinary,dramaId:"drama",data:{content:"B"}};
        const promoted=db.upsertAsset(shared,{operationId:"promote"});
        assert.ok(sourceOf(promoted));
        assert.equal(db.upsertAsset(ordinary,{operationId:"original"}).dramaId,"drama");
        const move={...promoted,dramaId:null};
        const relocated=db.upsertAsset(move,{operationId:"relocate"});
        assert.equal(relocated.dramaId,null);
        assert.equal(db.upsertAsset(shared,{operationId:"promote"}).dramaId,null);
        assert.equal(db.upsertAsset(move,{operationId:"relocate"}).dramaId,null);
        assert.equal(db.db.prepare("SELECT count(*) n FROM shared_library_receipts WHERE operation_id IN ('original','promote','relocate')").get()!.n,3);
        db.deleteAsset(ordinary.id);
        assert.throws(()=>db.upsertAsset(ordinary,{operationId:"original"}),/原素材写入已提交/);
        assert.equal(db.getAsset(ordinary.id),null);
    }finally{db.close();}
});

test("asset deletion checks the target's current task, not an unrelated task or stale card status", () => {
    const {db} = fixture();
    try {
        for (const kind of ["scene", "prop"]) db.applyCanvasProjectOperations("a", undefined, [
            {type:"add_node",id:"target-"+kind,nodeType:kind,title:kind,metadata:{status:"loading"}},
        ]);
        const task = db.createTask("active-asset", "canvas-image", {projectId:"a",nodeId:"target-scene"}, {});
        assert.throws(()=>db.applyCanvasProjectOperations("a",undefined,[{type:"delete_node",id:"target-scene"}]), /仍有生成任务/);
        db.applyCanvasProjectOperations("a",undefined,[{type:"delete_node",id:"target-prop"}]);
        assert.equal((db.getCanvasProject("a")!.nodes as any[]).some(n=>n.id==="target-prop"),false);
        db.updateTask(task.id,{status:"cancelled"});
        db.applyCanvasProjectOperations("a",undefined,[{type:"delete_node",id:"target-scene"}]);
        assert.equal((db.getCanvasProject("a")!.nodes as any[]).some(n=>n.id==="target-scene"),false);
    } finally {db.close();}
});
