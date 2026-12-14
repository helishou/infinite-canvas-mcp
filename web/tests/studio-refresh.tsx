import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { App } from "antd";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import DramaStudioPage from "../src/pages/drama-studio";
import { useBackendStore } from "../src/stores/use-backend-store";
import "../src/i18n";
import "../src/styles/globals.css";

const client = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000, retry: false, refetchOnWindowFocus: false } } });
useBackendStore.setState({ connected: true });
createRoot(document.getElementById("root")!).render(
    <StrictMode><QueryClientProvider client={client}><App><BrowserRouter><DramaStudioPage /></BrowserRouter></App></QueryClientProvider></StrictMode>,
);
