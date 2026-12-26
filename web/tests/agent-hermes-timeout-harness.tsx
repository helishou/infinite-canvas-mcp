import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App, ConfigProvider } from "antd";
import { MemoryRouter } from "react-router-dom";
import { getAntThemeConfig } from "../src/lib/app-theme";
import "antd/dist/reset.css";
import "@fontsource-variable/noto-sans-sc";
import "../src/styles/globals.css";
import i18n from "../src/i18n";

// Use the real panel, event handlers and queue; only the Agent transport is simulated.
const threadId = "hermes-timeout";
const turnId = "first-turn";
const conversation = { revision: 4, conversationId: threadId, threadId, status: "ready", mcpStatuses: {} };
const runtime = { instanceId: "fixture", revision: 10, codex: { busy: false, threadId, turnId: "" }, conversation };
const history = { messages: [] as unknown[], settledTurnIds: [] as string[], historyReady: true };
const submissions: string[] = [];
let resolveInterrupt: ((response: Response) => void) | undefined;
let source: FixtureEvents;
class FixtureEvents extends EventTarget {
    constructor() {
        super();
        source = this;
        queueMicrotask(() => { if (source === this) this.hello(); });
    }
    emit(type: string, data: unknown) {
        this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
    }
    hello() { this.emit("hello", { protocolVersion: 6, conversation, runtime, codex: runtime.codex }); }
    close() {}
}
window.EventSource = FixtureEvents as unknown as typeof EventSource;
window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
    if (url.pathname.endsWith("/codex/turn")) {
        const { messageId, messageText } = JSON.parse(String(init?.body));
        submissions.push(messageText);
        if (submissions.length === 1) {
            const user = { threadId, turnId, role: "user", text: messageText, itemId: "synthetic:user", clientMessageId: messageId };
            history.messages.push(user);
            source.emit("chat_message", { threadId, turnId, message: user });
            Object.assign(runtime.codex, { busy: true, turnId });
            Object.assign(conversation, { status: "running", revision: 5 });
            runtime.revision++;
            source.emit("runtime_state", runtime);
            source.emit("agent_event", { type: "item.updated", agent: "hermes", threadId, turnId, item: { type: "agent_message", id: "partial", delta: "已读到第二场" } });
        }
        return Response.json({ ok: true, threadId });
    }
    if (url.pathname.endsWith("/codex/interrupt")) return new Promise<Response>(resolve => { resolveInterrupt = resolve; });
    if (url.pathname.endsWith("/codex/threads")) return Response.json({ ok: true, workspace: { activeThreadId: threadId }, conversation, data: [] });
    if (url.pathname.endsWith("/codex/state")) return Response.json({ ok: true, runtime });
    if (url.pathname.includes("/codex/threads/")) return Response.json({ ok: true, conversation, ...history });
    return Response.json({ ok: true, data: [], tasks: [], settings: {} });
};

const [{ AgentPanel }, { useAgentStore }, { useThemeStore }, { useProductionWorkspaceStore }] = await Promise.all([
    import("../src/components/agent/agent-panel"), import("../src/stores/use-agent-store"),
    import("../src/stores/use-theme-store"), import("../src/stores/use-production-workspace-store"),
]);
useProductionWorkspaceStore.setState({ panelTab: "director" });
useAgentStore.setState({ enabled: true, url: "http://127.0.0.1:17370/agent", token: "fixture", agentEngine: "hermes", panelMounted: true, panelOpen: true, activeTab: "chat" });
document.documentElement.classList.add("dark");
const fixture = {
    submissions,
    finishInterrupt(status: number) {
        if (!resolveInterrupt) throw new Error("No interrupt request");
        resolveInterrupt(Response.json({ ok: status === 200 }, { status }));
        resolveInterrupt = undefined;
    },
    timeout(missedEvent: boolean) {
        const message = "Hermes ACP 请求超时：session/prompt";
        // A server may not have persisted the in-progress stream in its settled history.
        history.messages.push({ threadId, turnId, role: "error", itemId: "synthetic:error", text: message });
        history.settledTurnIds.push(turnId);
        if (!missedEvent) source.emit("agent_error", { threadId, turnId, message });
        runtime.codex.busy = false;
        Object.assign(conversation, { revision: 6, status: "ready" });
        runtime.revision++;
        if (missedEvent) source.hello();
        else source.emit("runtime_state", runtime);
    },
    state: () => {
        const state = useAgentStore.getState();
        return { messages: state.messages, paused: state.pausedPromptQueueScopes.length, prompt: state.prompt, loading: state.loadingThreads,
            queue: state.queuedPrompts.map(item => item.status), busy: state.codexRuntime.busy, interruptPending: !!resolveInterrupt };
    },
    englishLight() {
        useThemeStore.getState().setTheme("light");
        document.documentElement.classList.remove("dark");
        return i18n.changeLanguage("en-US");
    },
};
Object.assign(window, { __hermesTest: fixture });
function FixturePanel() {
    const dark = useThemeStore(state => state.theme === "dark");
    return <ConfigProvider theme={getAntThemeConfig(dark)}><App><MemoryRouter initialEntries={["/canvas/test"]}>
        <AgentPanel />
    </MemoryRouter></App></ConfigProvider>;
}
createRoot(document.getElementById("root")!).render(<StrictMode><FixturePanel /></StrictMode>);
