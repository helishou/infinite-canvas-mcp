import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App, ConfigProvider } from "antd";
import { BrowserRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StudioDetailPanel } from "../src/pages/drama-studio/studio-detail-panel";
import type { StudioClipMedia, StudioEpisode } from "../src/pages/drama-studio/use-studio-data";
import type { EpisodeProduction } from "../src/services/backend-api";
import "../src/i18n";
import "../src/styles/globals.css";

const ids = ["A1", "A2", "A3"];
const source = {
    shots: ids.map(id => ({ id: "S-" + id, duration_frames: 48, visual: "镜头 " + id })),
    segments: ids.map(id => ({ id, shot_ids: ["S-" + id], title: "片段 " + id })),
};
const clips: StudioClipMedia[] = ids.map((id, i) => ({
    id: "same-local-id", nodeId: "node-" + id, targetId: id, title: "片段 " + id, duration: 2,
    prompt: "已确认提示词", storageKey: "", status: "loading",
    canvasTaskStatus: i < 2 ? "running" : undefined, canvasTaskId: i < 2 ? "child-" + id : undefined,
    canvasTaskLookupComplete: false,
}));
const episode = { id: "ep0", canvasId: "canvas0", no: 4, title: "第 4 集" } as StudioEpisode;
const production = { episodeId: "ep0", revision: 1, draft: { director: { source } } } as EpisodeProduction;
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const ignore = () => {};
createRoot(document.getElementById("root")!).render(<StrictMode><QueryClientProvider client={client}><ConfigProvider><App><BrowserRouter>
    <StudioDetailPanel tab="shots" episode={episode} production={production} clipMedia={clips} dramaId="fixture"
        onCompose={ignore} onExportJianying={ignore} onRescript={ignore} onOpenCanvas={ignore} onSwitchToScript={ignore} />
</BrowserRouter></App></ConfigProvider></QueryClientProvider></StrictMode>);
