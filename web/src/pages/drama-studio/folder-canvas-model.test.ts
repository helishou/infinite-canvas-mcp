import test from "node:test";
import assert from "node:assert/strict";
import type { FolderSnapshot } from "@/services/folder-project-api";
import { folderCanvasGraph, folderCanvasInitialTarget, folderCanvasMoveDraft, folderCanvasSceneRequest, folderCanvasViewData, folderCanvasViewportForNode } from "./folder-canvas-model";

const manifest = { id: "ep", title: "Episode", scenes: ["a", "b"], unrelated: { keep: true } };
const pic = { picture: 1, assetId: "room", lookId: "main", purpose: "environment", name: "Room", file: "assets/scenes/room/a.png", sha256: "a".repeat(64) };
const snapshot = {
    sessionId: "session", directory: "/show", revision: "rev",
    project: { id: "show", title: "Show", episodes: ["ep"] },
    assets: {
        room: { id: "room", kind: "scene", name: "Room", looks: { main: { main: "a.png" }, night: { main: "n.png" } }, defaultLook: "main" },
        other: { id: "other", kind: "scene", name: "Other", looks: { main: { main: "b.png" } }, defaultLook: "main" },
    },
    episodes: { ep: { id: "ep", title: "Episode", scenes: ["b", "a"], script: "story",
        sceneRecords: {
            a: { id: "a", shots: [{ id: "s1", duration: 4 }], clips: [{ id: "c1", shotIds: ["s1"] }] },
            b: { id: "b", shots: [{ id: "s2", duration: 6 }], clips: [{ id: "c2", shotIds: ["s2"] }] },
        }, prompts: { c1: "One", c2: "Two" }, selections: { c1: { file: "media/videos/old.mp4" } } } },
    references: [{ episodeId: "ep", sceneId: "a", clipId: "c1", references: [pic] }, { episodeId: "ep", sceneId: "b", clipId: "c2", references: [pic, { ...pic, picture: 2, lookId: "night", file: "assets/scenes/room/n.png" }] }],
    files: [{ file: "episodes/ep/episode.json", text: JSON.stringify(manifest), sha256: "b".repeat(64) }],
    media: ["assets/scenes/room/a.png", "assets/scenes/room/n.png", "assets/scenes/other/b.png"].map(file => ({file, sha256: "a".repeat(64)})),
} as unknown as FolderSnapshot;

test("graph follows manifest order, shares identical picture sources, retains distinct looks and never invents candidate connections", () => {
    const g = folderCanvasGraph(snapshot, "ep");
    const clips = g.nodes.filter(n => n.kind === "clip");
    assert.deepEqual(clips.map(n => [n.clip.id, n.number, n.duration]), [["c2", 1, 6], ["c1", 2, 4]]);
    const assets = g.nodes.filter(n => n.kind === "asset");
    assert.equal(assets.length, 3);
    assert.equal(g.connections.length, 3);
    assert.equal(g.connections[0].fromNodeId, g.connections[2].fromNodeId);
    assert.notEqual(g.connections[0].fromNodeId, g.connections[1].fromNodeId);
    assert.equal(g.connections[1].order, 2);
    assert.equal(g.connections.some(c => c.fromNodeId === assets.find(a => a.assetId === "other")!.id), false);
    assert.equal(folderCanvasGraph(snapshot, "missing").nodes.length, 0);
});
test("layout writes only the exact manifest, round trips and leaves prompts/selections untouched", () => {
    const original = structuredClone(snapshot);
    const g = folderCanvasGraph(snapshot, "ep");
    const id = g.nodes[0].id, position = { x: -120, y: 456 };
    const draft = folderCanvasMoveDraft(snapshot, "ep", id, position);
    assert.equal(draft.file, "episodes/ep/episode.json");
    assert.equal(draft.baseline, snapshot.files[0].text);
    assert.deepEqual(JSON.parse(draft.text), { ...manifest, canvasLayout: {version: 1, positions: {[id]: position}} });
    const reopened = { ...snapshot, files: [{ ...snapshot.files[0], text: draft.text }] };
    assert.deepEqual(folderCanvasGraph(reopened,"ep").nodes.find(n => n.id === id)?.position, position);
    assert.deepEqual(snapshot, original);
    assert.throws(() => folderCanvasMoveDraft(snapshot, "ep", "missing", position), /Unknown/);
    assert.throws(() => folderCanvasMoveDraft(snapshot, "ep", id, {x: Infinity, y: 0}), /Invalid/);
});
test("reference drops target only one stable Clip and cannot connect unsupported source classes", () => {
    const g = folderCanvasGraph(snapshot, "ep");
    const source = g.nodes.find(n => n.kind === "asset" && n.assetId === "other")!;
    const target = g.nodes.find(n => n.kind === "clip" && n.clip.id === "c2")!;
    assert.deepEqual(folderCanvasSceneRequest("ep",source,target), {kind:"scene",episodeId:"ep",sceneId:"b",targetIds:["c2"],assetId:"other",lookId:"main"});
    assert.equal(folderCanvasSceneRequest("ep",target,source),null);
    assert.equal(folderCanvasSceneRequest("ep", {...source, kind:"asset", assetKind:"character"} as typeof source,target),null);
});

test("renderer adapter carries folder media and prompt into the shared canvas node contract without changing source", () => {
    const before = structuredClone(snapshot);
    const graph = folderCanvasGraph(snapshot, "ep");
    const url = (file: string) => `/fixture/${file}`;
    const scene = graph.nodes.find(node => node.kind === "asset" && node.assetKind === "scene")!;
    const clip = graph.nodes.find(node => node.kind === "clip" && node.clip.id === "c1")!;
    if (scene.kind !== "asset") throw new Error("scene fixture node missing");
    const sceneView = folderCanvasViewData(snapshot, "ep", scene, url);
    const clipView = folderCanvasViewData(snapshot, "ep", clip, url);
    assert.equal(sceneView.type, "scene");
    assert.equal(sceneView.metadata?.sceneImage?.url, url(scene.file));
    assert.equal(clipView.type, "video");
    assert.equal(clipView.metadata?.content, url("media/videos/old.mp4"));
    assert.equal(clipView.metadata?.prompt, "One");
    assert.equal(clipView.metadata?.segments?.[0]?.id, "c1");
    assert.deepEqual(snapshot, before);
});

test("first-open focus fits the first formal clip with its incoming references at readable scale", () => {
    const graph = folderCanvasGraph(snapshot, "ep");
    const targetId = folderCanvasInitialTarget(graph.nodes)!;
    assert.equal(graph.nodes.find(node => node.id === targetId)?.kind, "clip");
    const viewport = folderCanvasViewportForNode(graph.nodes, graph.connections, targetId, { width: 1200, height: 800 });
    assert.ok(viewport);
    assert.ok(viewport.k > 0.3, `expected useful first-open scale, got ${viewport.k}`);
    const focused = graph.nodes.filter(node => node.id === targetId || graph.connections.some(connection => connection.toNodeId === targetId && connection.fromNodeId === node.id));
    assert.ok(focused.length > 1);
});
