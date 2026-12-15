import React, { useReducer } from "react";
import { createRoot } from "react-dom/client";
import { App, ConfigProvider } from "antd";
import type { CanvasNodeContext, CanvasVideoModelSchema } from "@infinite-canvas/plugin-sdk";
import { H3ContentExact } from "../../plugins/canvas/minimax-h3/src/components/H3Workbench";
import { H3_DEFAULT_SELECTED_VIDEO_MODEL } from "../../plugins/canvas/minimax-h3/src/hooks/useH3Segments";
import { canvasThemes } from "../src/lib/canvas-theme";
import { getAntThemeConfig } from "../src/lib/app-theme";
import { initializeCanvasDraftSession } from "../src/lib/canvas/canvas-draft-session";
import type { CanvasProject } from "../src/stores/canvas/use-canvas-store";
import "../src/i18n";
import "../src/styles/globals.css";
import "../../plugins/canvas/minimax-h3/src/styles/h3.css";

Object.assign(window, { InfiniteCanvasRuntime: { React } });
await initializeCanvasDraftSession();
const { diffCanvasProject, applyBackendCanvasDelta } = await import("../src/stores/canvas/use-canvas-store");
const id = new URLSearchParams(location.search).get("case") || "standard";
const zoom = id === "controls" ? 0.5 : 1;
const endpoint = `/synthetic-h3-quality/${id}`;
const omni = "engine-local::全能视频模型V";
const cloud = "engine-remote::Cloud";
let saved: CanvasProject = await fetch(endpoint).then(result => result.json());
let project = saved;
let local: Record<string, unknown> = {};
let pending = Promise.resolve();
let version = 0;
const listeners = new Set<() => void>();
const empty = { items: [], pending: 0, error: "" };
const prompt = { ready: true, pending: 0, blocked: false, error: "", text: "Synthetic prompt" };

const describe = async (model: string): Promise<CanvasVideoModelSchema> => {
    if (model === H3_DEFAULT_SELECTED_VIDEO_MODEL) return { model, kind: "workflow", workflow: "fallback", supported: true, fields: [] };
    const width = model === omni ? "width" : "w";
    const height = model === omni ? "height" : "h";
    return { model, kind: "workflow", workflow: model === omni ? "全能视频模型V" : "Cloud", supported: true,
        presetFieldIds: { width, height }, fields: [
            { id: width, name: "Width", type: "number", min: 32, max: id === "limited" || id === "mixed-limited" && model === cloud ? 1280 : 1920, step: id.startsWith("mixed") && model === omni ? 32 : 1, default: 864 },
            { id: height, name: "Height", type: "number", min: 32, max: 1088, step: id.startsWith("mixed") && model === omni ? 32 : 1, default: 480 },
        ] };
};
const ai = { listModels: () => [omni, cloud].map(value => ({ value, label: value })), defaultModel: () => omni, describeVideoModel: describe };
const view = {
    subscribe: (callback: () => void) => { listeners.add(callback); return () => { listeners.delete(callback); }; },
    getSnapshot: () => local,
    update: (patch: Record<string, unknown>) => { local = { ...local, ...patch }; listeners.forEach(fn => fn()); },
};
function Harness() {
    const [, render] = useReducer(x => x + 1, 0);
    const updateMetadata = (patch: Record<string, unknown>) => {
        const before = project;
        const optimistic = { ...before, nodes: before.nodes.map(node => ({ ...node, metadata: { ...node.metadata, ...patch } })) };
        const ops = diffCanvasProject(before, optimistic);
        if (!ops.length) return;
        const issued = ++version;
        project = optimistic;
        render();
        pending = pending.catch(() => undefined).then(async () => {
            const response = await fetch(endpoint + "/ops", { method: "POST", headers: { "content-type": "application/json" },
                body: JSON.stringify({ revision: saved.revision, ops }) });
            const receipt = await response.json();
            if (!response.ok) throw new Error(receipt.error);
            saved = applyBackendCanvasDelta(saved, receipt.operations, receipt.revision);
            if (issued === version) { project = saved; render(); }
        });
    };
    const ctx = {
        node: project.nodes[0], projectId: project.id, theme: canvasThemes.light, scale: zoom, ai, view,
        getNode: () => project.nodes[0], getNodes: () => project.nodes, getConnections: () => [], getUpstream: () => [], getDownstream: () => [],
        updateMetadata, flush: () => pending, emit: () => {}, on: () => () => {},
        mediaUrl: () => "", references: { list: async () => [] }, h3Defaults: { get: async () => ({}) }, generationLogs: { list: async () => [] },
        storage: { get: async () => undefined, set: async () => {} },
        textDocument: () => ({ getSnapshot: () => prompt, subscribe: () => () => {}, getDocumentId: () => "synthetic" }),
        textSuggestions: () => ({ getSnapshot: () => empty, subscribe: () => () => {} }),
        TextEditor: () => <textarea aria-label="Fixture Clip prompt" defaultValue="Synthetic prompt" />,
    } as unknown as CanvasNodeContext;
    return <ConfigProvider theme={getAntThemeConfig(false)}><App>
        <button onClick={() => view.update({ selectedSegmentId: "b" })}>Fixture select B</button>
        <div className="minimax-h3-node" style={{ width: project.nodes[0].width, height: 1100, transform: `scale(${zoom})`, transformOrigin: "top left" }}><H3ContentExact ctx={ctx} /></div>
    </App></ConfigProvider>;
}
createRoot(document.getElementById("root")!).render(<Harness />);
