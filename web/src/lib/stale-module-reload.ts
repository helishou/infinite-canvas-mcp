const DEFAULT_FLAG = "canvas-stale-module-reload-at";
const DEFAULT_WINDOW_MS = 15_000;
const PROBE_TIMEOUT_MS = 4_000;

/** 仅识别陈旧动态 import / 懒加载 chunk 加载失败：HMR 失效、dev 服务重启、依赖重新预构建等，刷新常可恢复。 */
export function isStaleModuleLoadError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return /dynamically imported module|Importing a module script failed|Loading(?: CSS)? chunk [^\s]+ failed|error loading chunk/i.test(message);
}

function readTimestamp(flag: string): number {
    try {
        return Number(sessionStorage.getItem(flag) ?? "0") || 0;
    } catch {
        return 0;
    }
}

function writeTimestamp(flag: string, value: number): void {
    try {
        sessionStorage.setItem(flag, String(value));
    } catch {
        /* 无 storage 时忽略 */
    }
}

function clearTimestamp(flag: string): void {
    try {
        sessionStorage.removeItem(flag);
    } catch {
        /* 无 storage 时忽略 */
    }
}

/** 探测 dev server 是否仍在监听：只要收到 HTTP 响应（含 404/500）就算在；仅网络层失败/超时视为未监听。 */
async function isDevServerReachable(): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    try {
        const res = await fetch("/", { method: "GET", cache: "no-store", signal: controller.signal });
        return res.status > 0;
    } catch {
        return false;
    } finally {
        clearTimeout(timer);
    }
}

export type StaleModuleReloadAction =
    | "not-stale"
    | "recently-reloaded"
    | "unreachable"
    | "reloading";

/**
 * 陈旧动态 import / 懒加载 chunk 失败时，尝试一次性自动整页刷新恢复。
 * - 非模块加载错误（草稿认领冲突、真实渲染异常等）：返回 "not-stale"，调用方保留原错误 UI，不自动刷新。
 * - 短时间内已自动刷新过仍失败：返回 "recently-reloaded"，交回手动入口，避免刷新死循环。
 * - dev server 未监听（重启/按需拉起窗口）：探测不可达时不盲目刷新，否则整页会变成浏览器连不上站点；
 *   撤掉占位并返回 "unreachable"，保留手动“重新加载页面”，服务恢复后由用户点击或下次整页加载恢复。
 * 触发刷新时返回 "reloading"。
 */
export async function maybeReloadForStaleModule(
    error: unknown,
    options: { flag?: string; withinMs?: number } = {},
): Promise<StaleModuleReloadAction> {
    const { flag = DEFAULT_FLAG, withinMs = DEFAULT_WINDOW_MS } = options;
    if (!isStaleModuleLoadError(error)) return "not-stale";

    const now = Date.now();
    const last = readTimestamp(flag);
    if (last && now - last < withinMs) return "recently-reloaded";

    // 同步占位，挡下 StrictMode 双 effect / 并发调用的重复探测与重复 reload。
    writeTimestamp(flag, now);

    if (!(await isDevServerReachable())) {
        // 服务未监听：撤掉时间戳占位以重新武装，不做整页导航（会落到浏览器连接错误页）。
        clearTimestamp(flag);
        return "unreachable";
    }

    window.location.reload();
    return "reloading";
}
