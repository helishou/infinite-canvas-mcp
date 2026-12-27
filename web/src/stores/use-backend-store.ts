import { create } from "zustand";
import { backendHealth, discoverBackendToken, getBackendUrl, hasBackendWriteInFlight, probeBackendBusinessApi } from "@/services/backend-api";
import { runBackendConnectionMonitorCycle } from "@/lib/backend-connection-monitor";
import { startSingleFlightPoller } from "@/lib/single-flight-poll";
import { getBackendTokenShared, setBackendToken } from "@/lib/backend-token";
import { persistBackendConnection, shouldUseViteBackendProxy, viteBackendAgentEndpoint } from "@/lib/backend-connection";

type BackendStore = {
    url: string;
    token: string;
    connected: boolean;
    checking: boolean;
    error: string;
    /** 地址能应答 /health 与 /config、但业务接口不可用（连错后台/密钥失效）。此时不置 disconnected，
     *  以免误报"后台没启动"；横幅单独提示真实原因。 */
    businessError: string;
    /** 连续连接失败次数：横幅只在连续失败后出现，成功一次即归零并自动消失。 */
    failures: number;
    setConnection: (url: string, token?: string) => void;
    checkConnection: () => Promise<void>;
    reset: () => void;
};

let backendEvents: EventSource | null = null;
let backendEventsKey = "";
let structuredSettingsHydrated = false;
const seenBackendEventIds = new Set<string>();
let backendEventCursor = "";
let backendEventCursorUrl = "";
let activeCanvasProjectId = "";
let backendMonitorStarted = false;
/** Dev reload is a short transient state: probe at 1s instead of backing off into a real outage. */
let backendReloading = false;

// 本机 Backend（loopback，或本地 Vite 页面的同机地址）在浏览器直连时可能经过系统代理，
// 代理会截断长连接 SSE（net::ERR_INCOMPLETE_CHUNKED_ENCODING）。改走 Vite 同源代理，
// 由 Node 转发 /events；远程 Backend 仍使用绝对地址。
function stopBackendEvents() {
    backendEvents?.close();
    backendEvents = null;
    backendEventsKey = "";
}

function startBackendEvents(url: string, token: string) {
    if (typeof window === "undefined" || !token) return;
    const baseEventsUrl = shouldUseViteBackendProxy(url)
        ? `/events?token=${encodeURIComponent(token)}`
        : `${url.replace(/\/$/, "")}/events?token=${encodeURIComponent(token)}`;
    const eventsUrl = baseEventsUrl;
    if (backendEvents && backendEventsKey === eventsUrl) return;
    stopBackendEvents();
    if (backendEventCursorUrl !== baseEventsUrl) {
        backendEventCursor = "";
        seenBackendEventIds.clear();
        backendEventCursorUrl = baseEventsUrl;
    }
    const hadEventCursor = Boolean(backendEventCursor);
    const source = new EventSource(`${eventsUrl}${backendEventCursor ? `&cursor=${encodeURIComponent(backendEventCursor)}` : ""}`);
    backendEvents = source;
    backendEventsKey = eventsUrl;
    const handleMessage = (message: MessageEvent<string>) => {
        try {
            const event = JSON.parse(message.data) as { id?: string; type?: string; entityId?: string; payload?: unknown };
            if (!event.id || seenBackendEventIds.has(event.id)) return;
            backendEventCursor = event.id;
            seenBackendEventIds.add(event.id);
            if (seenBackendEventIds.size > 500) seenBackendEventIds.delete(seenBackendEventIds.values().next().value as string);
            // 当前画布由项目房间同步；SSE 仅保留列表和其他业务事件。
            if (event.type === "canvas.updated" && event.entityId === activeCanvasProjectId) return;
            window.dispatchEvent(new CustomEvent("backend-event", { detail: event }));
        } catch { /* SSE 单条消息损坏时交给下一次快照恢复 */ }
    };
    for (const eventType of ["task.created", "task.updated", "task.completed", "task.failed", "generation-log.updated", "plugin.updated", "canvas.updated", "canvas-folder.updated", "asset.updated", "settings.updated", "drama-production.updated", "production.run.completed", "production.run.blocked", "final-recomposed"]) {
        source.addEventListener(eventType, handleMessage);
    }
    source.addEventListener("events.sync", (message) => {
        const { cursor, reset } = JSON.parse((message as MessageEvent<string>).data) as { cursor: string; reset: boolean };
        backendEventCursor = cursor;
        if (reset) {
            seenBackendEventIds.clear();
            // Ordinary connection recovery is handled by checkConnection; only a lost cursor
            // means the event stream cannot replay the gap and consumers need scoped recovery.
            if (hadEventCursor) window.dispatchEvent(new Event("backend-events-reset"));
        }
    });
    // EventSource 会自行重连；短暂断流不应把 Backend 标记为离线并广播全局恢复事件。
    // 若恢复时游标失效，上面的 backend-events-reset 会让各数据域按需补对账。
}

function syncAgentEndpoint(url: string, token: string) {
    if (typeof window === "undefined") return;
    void import("@/stores/use-agent-store").then(({ useAgentStore }) => useAgentStore.getState().setAgentState({ url: viteBackendAgentEndpoint(url), token }));
}

/** 总后台连接状态 store。自动在启动时检测连通性。 */
export const useBackendStore = create<BackendStore>((set, get) => ({
    url: getBackendUrl(),
    token: getBackendTokenShared(),
    connected: false,
    checking: true,
    error: "",
    businessError: "",
    failures: 0,

    setConnection: (url, token) => {
        persistBackendConnection({ url: url.replace(/\/$/, ""), token: token || "" });
        // 不在正在编辑的文档中换端点；旧请求保持原后台，刷新后加载独立缓存。
        window.location.assign("/canvas");
    },

    checkConnection: async () => {
        if (get().connected && hasBackendWriteInFlight()) return;
        set({ checking: true });
        const wasConnected = get().connected;
        const health = await backendHealth();
        if (!health.ok && health.reloading) {
            // Dev watcher is restarting its child. The stable proxy now answers probes
            // immediately with BACKEND_RELOADING; keep the connection state intact and
            // let the 1s poll retry, so the canvas doesn't flash a false disconnect.
            backendReloading = true;
            stopBackendEvents();
            set({ checking: false });
            return;
        }
        backendReloading = false;
        if (!health.ok) {
            // A slow synchronous production edit can temporarily block the health
            // route on the same Backend event loop. Don't turn its own save into
            // a global disconnected banner; the write request owns its receipt.
            if (wasConnected && hasBackendWriteInFlight()) { set({ checking: false }); return; }
            stopBackendEvents();
            structuredSettingsHydrated = false;
            set({ connected: false, checking: false, businessError: "", error: `无法连接总后台 ${getBackendUrl()}`, failures: get().failures + 1 });
            return;
        }
        // 后端 /config 是 token 权威来源，连接时以后端为准刷新，避免缓存旧 token 导致 401。
        const discovered = await discoverBackendToken();
        if (!discovered.ok) {
            stopBackendEvents();
            structuredSettingsHydrated = false;
            set({ connected: false, checking: false, businessError: "", error: "后台可达，但连接未授权；请在连接与协作设置中检查密钥和允许的网页来源", failures: get().failures + 1 });
            return;
        }
        if (discovered.ok && discovered.token && discovered.token !== get().token) {
            structuredSettingsHydrated = false;
            setBackendToken(discovered.token);
            set({ token: discovered.token, checking: true });
            syncAgentEndpoint(getBackendUrl(), discovered.token);
            await get().checkConnection();
            return;
        }
        // /health + /config 都通过还不够：旧版 canvas-agent 兼容代理（17371）同样返回 200，
        // 却在 /canvas/* 全部 404，页面会安静地显示"素材库是空的"。业务接口探活失败时
        // 仍保持 connected（后台确实在跑），但把真实原因挂到 businessError 上横幅显示。
        const business = await probeBackendBusinessApi();
        if (wasConnected && !business.ok && hasBackendWriteInFlight()) { set({ checking: false }); return; }
        set({ connected: true, checking: true, error: "", businessError: business.detail, failures: 0 });
        startBackendEvents(getBackendUrl(), get().token);
        if (!structuredSettingsHydrated) {
            const [{ hydrateConfigFromBackend }, { hydratePromptSourcesFromBackend }] = await Promise.all([
                import("@/stores/use-config-store"),
                import("@/stores/use-prompt-source-store"),
            ]);
            const results = await Promise.all([hydrateConfigFromBackend(), hydratePromptSourcesFromBackend()]);
            structuredSettingsHydrated = results.every(Boolean);
        }
        set({ checking: false });
        if (!wasConnected) {
            window.dispatchEvent(new Event("backend-connected"));
        }
    },

    reset: () => { stopBackendEvents(); structuredSettingsHydrated = false; set({ connected: false, checking: false, error: "", businessError: "", failures: 0 }); },
}));

/** 启动时自动检测总后台连接。 */
export function initBackendConnection() {
    if (typeof window === "undefined" || backendMonitorStarted) return;
    backendMonitorStarted = true;
    let forceFullCheck = false;
    let poller: ReturnType<typeof startSingleFlightPoller> | undefined;
    window.addEventListener("backend-unavailable", (event) => {
        const code = (event as CustomEvent<{ code?: string }>).detail?.code;
        if (code !== "BACKEND_RELOADING") return;
        // A dev reload is not an outage: keep the connection state so the canvas
        // doesn't show a false disconnect. Stop SSE (it will die with the child)
        // and probe at the short reload interval until the new child is ready.
        backendReloading = true;
        stopBackendEvents();
        useBackendStore.setState({ checking: false, error: "", businessError: "" });
        forceFullCheck = true;
        poller?.refreshNow();
    });
    void useBackendStore.getState().checkConnection();

    poller = startSingleFlightPoller({
        // 连不上时指数退避：第 1 次失败 2.5s 内复核（分辨抖动），之后 10s → 20s → 40s → 80s 封顶；
        // 一旦恢复（failures 归零）立即回到 10s 的常规探测节奏。
        intervalMs: () => {
            const { connected, failures } = useBackendStore.getState();
            if (backendReloading) return 1_000;
            if (connected || failures <= 0) return 10_000;
            if (failures === 1) return 2_500;
            return Math.min(10_000 * 2 ** Math.min(failures - 2, 3), 80_000);
        },
        initiallyPaused: document.hidden,
        poll: async () => {
            if (hasBackendWriteInFlight()) return;
            const result = await runBackendConnectionMonitorCycle(useBackendStore.getState(), forceFullCheck, {
                healthCheck: backendHealth,
                fullCheck: () => useBackendStore.getState().checkConnection(),
            });
            if (result === "full") forceFullCheck = false;
            if (result === "healthy") {
                backendReloading = false;
                forceFullCheck = false;
                // A healthy probe also clears a stale request-level banner even
                // when no user action happens to issue another successful API call.
                window.dispatchEvent(new Event("backend-request-ok"));
            }
        },
    });
    const onAuthFailure = () => {
        if (useBackendStore.getState().checking) return;
        forceFullCheck = true;
        poller.refreshNow();
    };
    const onVisibilityChange = () => document.hidden ? poller.pause() : poller.resume();
    window.addEventListener("backend-auth-failed", onAuthFailure);
    document.addEventListener("visibilitychange", onVisibilityChange);
}

/** 当前项目交给 WebSocket 房间，避免 SSE 再次应用同一份画布增量。 */
export function setBackendCanvasPresence(projectId: string) {
    const next = projectId.trim();
    if (next === activeCanvasProjectId) return;
    activeCanvasProjectId = next;
}
