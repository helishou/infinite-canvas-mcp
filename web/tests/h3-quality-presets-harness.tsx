import React, { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { CanvasNodeContext, CanvasVideoModelSchema } from "@infinite-canvas/plugin-sdk";
import { H3ClipSettingsPanel } from "../../plugins/canvas/minimax-h3/src/components/H3ClipSettingsPanel";
import { H3_DEFAULT_SELECTED_VIDEO_MODEL, segmentsFor } from "../../plugins/canvas/minimax-h3/src/hooks/useH3Segments";
import { patchAllH3Clips } from "../../plugins/canvas/minimax-h3/src/services/h3-global-settings";
import { patchSelectedSegment } from "../../plugins/canvas/minimax-h3/src/services/h3-segment-utils";
import { setDefaultParamsCache } from "../../plugins/canvas/minimax-h3/src/services/h3-defaults";
import type { H3Segment } from "../../plugins/canvas/minimax-h3/src/types";
import { canvasThemes } from "../src/lib/canvas-theme";
import "../src/i18n";
import "../../plugins/canvas/minimax-h3/src/styles/h3.css";

Object.assign(window, { InfiniteCanvasRuntime: { React } });
setDefaultParamsCache({ megapixels: 0.4 });
const scenario = new URLSearchParams(location.search).get("scenario") || "dynamic";
const model = scenario === "remote" ? "test-cloud::bounded" : H3_DEFAULT_SELECTED_VIDEO_MODEL;
const modelKey = model + "::synthetic.json";
const base = { selectedVideoModel: model, selectedVideoModelEnabled: true, duration: 6, taskMode: "t2v" };
const initial = {
    selectedSegmentId: "a",
    segments: [
        { ...base, id: "a", aspectRatio: "16:9", megapixels: 0.9, selectedVideoModelFieldValues: { [modelKey]: { width: 1944, height: 1080, seed: 1 } } },
        { ...base, id: "b", aspectRatio: "9:16", megapixels: 0.9, selectedVideoModelFieldValues: { [modelKey]: { width: 720, height: 1280, seed: 99 }, archivedModel: { seed: 66 } } },
    ],
};

function schema(): CanvasVideoModelSchema {
    if (scenario === "enum") return { model, workflow: "different.json", kind: "workflow", supported: true, fields: [{ id: "resolution", name: "模型分辨率", type: "dropdown", options: ["480p", "720p"] }] };
    if (scenario === "fallback") return { model, workflow: "legacy.json", kind: "workflow", supported: true, fields: [] };
    return { model, workflow: "synthetic.json", kind: "workflow", supported: true, fields: [
        { id: "width", name: "Width", type: "number", min: 240, max: scenario === "remote" ? 1280 : 2048, step: 2, default: 1280 },
        { id: "height", name: "Height", type: "number", min: 240, max: scenario === "remote" ? 1280 : 2048, step: 2, default: 720 },
        { id: "seed", name: "Seed", type: "number", default: 42 },
    ], presetFieldIds: { width: "width", height: "height" } };
}

function Harness() {
    const [, render] = useState(0);
    const metadata = useRef<Record<string, unknown>>(JSON.parse(sessionStorage.getItem(scenario) || JSON.stringify(initial)));
    const node = { id: "node", type: "minimax-h3:video", width: 1200, height: 900, metadata: metadata.current };
    const ctx = useRef({
        node, projectId: "quality-test", theme: canvasThemes.light, scale: 1,
        getNode: () => ({ ...node, metadata: metadata.current }),
        updateMetadata: (patch: Record<string, unknown>) => {
            metadata.current = { ...metadata.current, ...patch };
            sessionStorage.setItem(scenario, JSON.stringify(metadata.current));
            render(n => n + 1);
        },
        ai: { listModels: () => [], describeVideoModel: async () => schema() },
    } as unknown as CanvasNodeContext).current;
    const selected = segmentsFor(metadata.current).find(clip => clip.id === metadata.current.selectedSegmentId);
    return <>
        <button onClick={() => ctx.updateMetadata({ selectedSegmentId: "a" })}>Select A</button>
        <button onClick={() => ctx.updateMetadata({ selectedSegmentId: "b" })}>Select B</button>
        <div className="minimax-h3-node"><H3ClipSettingsPanel
            ctx={ctx} metadata={metadata.current} selected={selected}
            patchSelected={patch => patchSelectedSegment(ctx, metadata.current, patch)}
            patchAllSettings={(patch, _boundaries, mergeSizeFields) => ctx.updateMetadata(patchAllH3Clips(metadata.current, metadata.current.segments as H3Segment[], patch, mergeSizeFields))}
        /></div>
        <output data-testid="state-evidence">{JSON.stringify(metadata.current)}</output>
    </>;
}
createRoot(document.getElementById("root")!).render(<Harness />);
