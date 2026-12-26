import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { getAntThemeConfig } from "../src/lib/app-theme";
import { App, ConfigProvider } from "antd";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import DramaStudioPage from "../src/pages/drama-studio";
import { useCanvasStore } from "../src/stores/canvas/use-canvas-store";
import { useBackendStore } from "../src/stores/use-backend-store";
import "../src/i18n";
import "../src/styles/globals.css";

const dark = new URLSearchParams(location.search).get("theme") === "dark";
document.documentElement.classList.toggle("dark", dark);
document.documentElement.style.colorScheme = dark ? "dark" : "light";
const client = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000, retry: false, refetchOnWindowFocus: false } } });
useBackendStore.setState({ connected: true });
// A directly mounted Studio has no desktop shell to hydrate its project switcher.
if (location.pathname.endsWith("/studio-version-ownership.html")) useCanvasStore.setState({
    hydrated: true, folders: [{ id: "demo", name: "Studio Demo", isDrama: true, createdAt: "2026-01-01" }],
});
if (new URLSearchParams(location.search).has("testViewSwitcher")) useCanvasStore.setState({
    hydrated: true,
    projects: ["canvasA", "canvasB"].map(id => ({ id, title: id, revision: 1, createdAt: "", updatedAt: "",
        nodes: [], connections: [], chatSessions: [], activeChatId: null, backgroundMode: "lines", showImageInfo: false,
        globalPrompt: "", viewport: { x: 0, y: 0, k: 1 } })),
});
createRoot(document.getElementById("root")!).render(
    <StrictMode>
        <QueryClientProvider client={client}>
            <ConfigProvider theme={getAntThemeConfig(dark)}>
                <App style={{ height: "100dvh" }}>
                    <BrowserRouter><DramaStudioPage /></BrowserRouter>
                </App>
            </ConfigProvider>
        </QueryClientProvider>
    </StrictMode>,
);
