import { resolveVideoEngineTarget } from "./workflow-revision-pin.js";

/**
 * H3 批量任务协调持有客户端：
 * 串行执行多个 Clip 时，段与段之间引擎队列会短暂空闲（上一段终态回写 → 下一段提交）。
 * 网关默认把这种空闲视为「本批已结束」并停掉本地引擎归还资源。这里由知道批次边界的
 * H3 执行循环显式向本机网关登记一个持有标志，父任务结束时（finally）再释放。
 */

const HOLD_TTL_MS = 120_000;
const HOLD_REFRESH_MS = 45_000;
const REQUEST_TIMEOUT_MS = 2_000;

type HoldTarget = { baseUrl: string; token?: string };

function isLoopbackHttp(baseUrl: string): boolean {
    try {
        const url = new URL(baseUrl);
        return url.protocol === "http:" && ["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname);
    } catch {
        return false;
    }
}

/** 从模型配置解析本机回环引擎网关（只对本机网关发送内部持有接口，忽略远端渠道）。 */
export function localBatchHoldTargets(aiConfig: unknown, models: Iterable<string>): HoldTarget[] {
    const byBase = new Map<string, HoldTarget>();
    for (const model of models) {
        const name = String(model || "").trim();
        if (!name) continue;
        const target = resolveVideoEngineTarget(aiConfig, name);
        if (!target) continue;
        const baseUrl = target.baseUrl.trim().replace(/\/+$/, "");
        if (!isLoopbackHttp(baseUrl)) continue;
        const existing = byBase.get(baseUrl);
        if (!existing || (!existing.token && target.token)) byBase.set(baseUrl, { baseUrl, ...(target.token ? { token: target.token } : {}) });
    }
    return [...byBase.values()];
}

async function postJson(fetchImpl: typeof fetch, url: string, token: string | undefined, body: Record<string, unknown>): Promise<boolean> {
    const response = await fetchImpl(url, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "x-comfyui2api-local-engine": "1",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return response.ok;
}

/**
 * 为一批本地生成登记持有标志；返回幂等释放函数。
 * 网关在持有期间不触发协调停止 / after 归还。持有带 TTL 并由定时器续约，
 * 即使调用方进程崩溃，标志也会在 TTL 后自动失效，不会永久锁死引擎。
 * 对端不支持该接口（旧网关/非网关本地服务）时静默跳过，不影响生成主流程。
 */
export async function acquireLocalBatchHoldForTarget(
    target: HoldTarget,
    holdId: string,
    fetchImpl: typeof fetch = fetch,
    refreshMs = HOLD_REFRESH_MS,
): Promise<() => Promise<void>> {
    const id = String(holdId || "").trim();
    const baseUrl = String(target?.baseUrl || "").trim().replace(/\/+$/, "");
    if (!id || !isLoopbackHttp(baseUrl)) return async () => {};
    const resolved: HoldTarget = { baseUrl, ...(target.token ? { token: target.token } : {}) };
    let ok = false;
    try {
        ok = await postJson(fetchImpl, `${resolved.baseUrl}/api/local-engines/calls/batch-hold`, resolved.token, { id, ttlMs: HOLD_TTL_MS });
    } catch { ok = false; }
    if (!ok) return async () => {};
    const held = [resolved];

    let released = false;
    let releaseFlight: Promise<void> | undefined;
    let refreshFlight: Promise<unknown> | undefined;
    const timer = setInterval(() => {
        if (released || refreshFlight) return;
        // A release must be ordered after an already dispatched renewal. A single
        // renewal flight also avoids a burst of callbacks after a suspended event loop.
        refreshFlight = Promise.all(held.map(target =>
            postJson(fetchImpl, `${target.baseUrl}/api/local-engines/calls/batch-hold`, target.token, { id, ttlMs: HOLD_TTL_MS }).catch(() => {})))
            .finally(() => { refreshFlight = undefined; });
    }, refreshMs);
    timer.unref?.();

    return () => {
        if (releaseFlight) return releaseFlight;
        released = true;
        clearInterval(timer);
        releaseFlight = (async () => {
            await refreshFlight;
            await Promise.all(held.map(target =>
                postJson(fetchImpl, `${target.baseUrl}/api/local-engines/calls/batch-hold/release`, target.token, { id }).catch(() => {})));
        })();
        return releaseFlight;
    };
}

export async function acquireLocalBatchHolds(
    aiConfig: unknown,
    holdId: string,
    models: Iterable<string>,
    fetchImpl: typeof fetch = fetch,
    refreshMs = HOLD_REFRESH_MS,
): Promise<() => Promise<void>> {
    const id = String(holdId || "").trim();
    const targets = id ? localBatchHoldTargets(aiConfig, models) : [];
    if (!targets.length) return async () => {};
    const releases = await Promise.all(targets.map(target => acquireLocalBatchHoldForTarget(target, id, fetchImpl, refreshMs)));
    let releaseFlight: Promise<void> | undefined;
    return () => {
        if (releaseFlight) return releaseFlight;
        releaseFlight = Promise.all(releases.map(release => release())).then(() => {});
        return releaseFlight;
    };
}
