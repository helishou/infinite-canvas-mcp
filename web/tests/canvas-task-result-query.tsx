import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App, ConfigProvider } from "antd";
import { CanvasTaskCenterButton } from "../src/components/canvas/canvas-task-center";
import { useCanvasTaskTiming } from "../src/hooks/use-running-task-count";
import { useBackendStore } from "../src/stores/use-backend-store";
import "../src/i18n";
import "../src/styles/globals.css";

function TimingObserver() {
    const { active } = useCanvasTaskTiming("canvas0");
    return <output aria-label="活动计时任务">{active.size}</output>;
}

useBackendStore.setState({ connected: true });
const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
createRoot(document.getElementById("root")!).render(<StrictMode><QueryClientProvider client={client}><ConfigProvider><App>
    <TimingObserver />
    <CanvasTaskCenterButton projectId="canvas0" dramaId="demo" />
</App></ConfigProvider></QueryClientProvider></StrictMode>);
