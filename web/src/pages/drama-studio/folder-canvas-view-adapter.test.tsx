import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router-dom";
import zhCN from "@/i18n/locales/zh-CN";
import { CanvasNodeViewportItem } from "@/components/canvas/canvas-node";
import { canvasThemes } from "@/lib/canvas-theme";
import { folderCanvasGraph, folderCanvasViewData } from "./folder-canvas-model";
import type { FolderSnapshot } from "@/services/folder-project-api";

const picture = { picture: 1, assetId: "room", lookId: "main", purpose: "environment", name: "Room", file: "assets/scenes/room/a.png", sha256: "a".repeat(64) };
const snapshot = {
    sessionId: "fixture-session", directory: "/fixture", revision: "fixture-revision",
    project: { id: "fixture-project", title: "Fixture", episodes: ["ep"] },
    assets: { room: { id: "room", kind: "scene", name: "Room", defaultLook: "main", looks: { main: { main: "a.png" } } } },
    episodes: { ep: { id: "ep", title: "Episode", scenes: ["scene"], script: "fixture", sceneRecords: { scene: { id: "scene", shots: [{ id: "shot", duration: 5 }], clips: [{ id: "clip", shotIds: ["shot"] }] } }, prompts: { clip: "A neutral classroom scene." }, selections: { clip: { file: "media/videos/clip.mp4", sha256: "b".repeat(64) } } } },
    references: [{ episodeId: "ep", sceneId: "scene", clipId: "clip", references: [picture], warnings: [], issues: [] }],
    files: [{ file: "episodes/ep/episode.json", text: JSON.stringify({ id: "ep", title: "Episode", scenes: ["scene"] }), sha256: "c".repeat(64) }],
    media: [{ file: picture.file, sha256: picture.sha256 }, { file: "media/videos/clip.mp4", sha256: "b".repeat(64) }],
} as unknown as FolderSnapshot;

test("file project renders through the shared canvas node with real preview and no unsupported edit handles", async () => {
    const graph = folderCanvasGraph(snapshot, "ep");
    const node = graph.nodes.find(item => item.kind === "clip")!;
    const data = folderCanvasViewData(snapshot, "ep", node, file => `/fixture-media/${file}`);
    const i18n = createInstance();
    await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: zhCN } }, initAsync: false });
    const noop = () => {};
    const markup = renderToStaticMarkup(createElement(I18nextProvider, { i18n }, createElement(MemoryRouter, null, createElement(CanvasNodeViewportItem, {
        projectId: "fixture-project", data, theme: canvasThemes.light, scale: 1,
        isSelected: false, isRelated: false, isFocusRelated: false, isConnectionTarget: false, isConnecting: false,
        showPanel: false, showImageInfo: false, hideResizeHandles: true, hideConnectionHandles: true, titleEditable: false,
        onMouseDown: noop, onSelectCapture: noop, onHoverStart: noop, onHoverEnd: noop, onConnectStart: noop,
        onResizeStart: noop, onResize: noop, onResizeEnd: noop, onTitleChange: noop, onContextMenu: noop,
    }))));

    assert.match(markup, /data-node-id=/);
    assert.match(markup, /<video[^>]+src="\/fixture-media\/media\/videos\/clip\.mp4"/);
    assert.doesNotMatch(markup, /data-resize-handle=/);
    assert.doesNotMatch(markup, /data-connection-handle=/);
    assert.doesNotMatch(markup, /fixture-session|fixture-revision/);
});
