import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { App, Button, ConfigProvider, Input } from "antd";
import { createBrowserRouter, Link, MemoryRouter, RouterProvider } from "react-router-dom";
import { WorkbenchCanvas } from "../src/pages/drama/workbench-canvas";
import { useWorkbenchCanvas } from "../src/lib/canvas/canvas-host";
import { SubjectShotEditor } from "../src/pages/drama/subject-shot-editor";
import { ReferenceNodeLink } from "../src/pages/drama/reference-node-link";
import { getAntThemeConfig } from "../src/lib/app-theme";
import { useThemeStore } from "../src/stores/use-theme-store";
import { useCanvasStore } from "../src/stores/canvas/use-canvas-store";
import { initBackendConnection } from "../src/stores/use-backend-store";
import { productionCanvasNodes } from "../src/pages/drama/production-canvas-nodes";
import "../src/i18n";
import "../src/styles/globals.css";

function Editor({ changeOwner }: { changeOwner: () => void }) {
    const canvas = useWorkbenchCanvas()!;
    const [draft, setDraft] = useState("");
    const [shotDraft, setShotDraft] = useState<string>();
    const liveCanvas = useCanvasStore(state => state.projects.find(project => project.id === "overlay-test-main"));
    const canvasNodes = productionCanvasNodes("overlay-test-main", liveCanvas);
    return <main className="space-y-4 p-8">
        <Input aria-label="制作草稿" value={draft} onChange={event => setDraft(event.target.value)} />
        <Button onClick={() => canvas.hasCanvas ? canvas.restoreCanvas() : canvas.openCanvas({ projectId: "overlay-test-main" })}>{canvas.hasCanvas ? "展开画布" : "打开画布"}</Button>
        {params.has("browserHistory") && <>
            <Button onClick={() => canvas.switchProductionCanvas({ dramaId: "series", episodeId: "second", projectId: "overlay-test-main", keepCanvasOpen: true })}>切换到下一集画布</Button>
            <Link to="/projects">项目列表</Link>
        </>}
        <ReferenceNodeLink sourceNode={{ projectId: "overlay-test-shared", nodeId: "overlay-test-shared-node" }} />
        <Button onClick={changeOwner}>切换制作对象</Button>
        <SubjectShotEditor shot={{ id: "shot-fixture", title: "分镜图入口测试", duration_frames: 24, visual: "保留镜头草稿。", camera: { framing: "CU" }, subject_usages: [], keyframes: [] }} source={{ prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1, subject_registry: [], shots: [], ledger: {} }} canvasNodes={canvasNodes} canvasId="overlay-test-main" busy={false} draftValue={shotDraft} onDraftChange={setShotDraft} onSave={async () => false} />
    </main>;
}
const AgentPanel = React.lazy(() => import("../src/components/agent/agent-panel").then(module => ({ default: module.AgentPanel })));
const params = new URLSearchParams(location.search);
if (params.has("productionBackend")) initBackendConnection();
function Workbench() {
    const [owner, setOwner] = useState(0);
    return <>
        {params.has("director") && <React.Suspense fallback={null}><AgentPanel /></React.Suspense>}
        <WorkbenchCanvas key={owner}><Editor changeOwner={() => setOwner(value => value + 1)} /></WorkbenchCanvas>
    </>;
}
const CanvasPage = React.lazy(() => import("../src/pages/canvas/project"));
const router = params.has("browserHistory") ? createBrowserRouter([
    { path: "/tests/workbench-canvas-fixture.html", element: <Link to="/drama-studio?dramaId=series&episodeId=fixture">打开制作台</Link> },
    { path: "/drama-studio", element: <Workbench /> },
    { path: "/projects", element: <><div>所有项目</div><Link to="/canvas/overlay-test-main">独立画布</Link></> },
    { path: "/canvas/:id", element: <React.Suspense fallback={null}><div className="h-dvh"><CanvasPage /></div></React.Suspense> },
]) : null;

function Fixture() {
    const theme = useThemeStore(state => state.theme);
    React.useLayoutEffect(() => {
        document.documentElement.classList.toggle("dark", theme === "dark");
        document.documentElement.style.colorScheme = theme;
    }, [theme]);
    return <ConfigProvider theme={getAntThemeConfig(theme === "dark")}><App>{router ? <RouterProvider router={router} /> :
        <MemoryRouter initialEntries={["/production?episodeId=fixture"]}><Workbench /></MemoryRouter>}
    </App></ConfigProvider>;
}
const queryClient = new QueryClient();
createRoot(document.getElementById("root")!).render(<React.StrictMode><QueryClientProvider client={queryClient}><Fixture /></QueryClientProvider></React.StrictMode>);
