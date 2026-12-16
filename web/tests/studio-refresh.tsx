import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { getAntThemeConfig } from "../src/lib/app-theme";
import { App, ConfigProvider } from "antd";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import DramaStudioPage from "../src/pages/drama-studio";
import { useBackendStore } from "../src/stores/use-backend-store";
import "../src/i18n";
import "../src/styles/globals.css";

const dark = new URLSearchParams(location.search).get("theme") === "dark";
document.documentElement.classList.toggle("dark", dark);
document.documentElement.style.colorScheme = dark ? "dark" : "light";
const client = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000, retry: false, refetchOnWindowFocus: false } } });
useBackendStore.setState({ connected: true });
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
