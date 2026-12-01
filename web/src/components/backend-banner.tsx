import { useEffect, useRef, useState } from "react";
import i18n from "@/i18n";
import { useBackendStore } from "@/stores/use-backend-store";
import { useConfigStore } from "@/stores/use-config-store";
import { AlertCircle, LoaderCircle, RotateCw } from "lucide-react";

/** 单次请求抖动不弹全局横幅：连续失败到阈值才提示，成功一次即归零。 */
const REQUEST_FAILURE_THRESHOLD = 2;

/** 总后台连接状态的全局悬浮提示。 */
export function BackendBanner() {
    const connected = useBackendStore((s) => s.connected);
    const checking = useBackendStore((s) => s.checking);
    const error = useBackendStore((s) => s.error);
    const businessError = useBackendStore((s) => s.businessError);
    const failures = useBackendStore((s) => s.failures);
    const [requestError, setRequestError] = useState("");
    const requestFailures = useRef(0);
    useEffect(() => {
        const unavailable = (event: Event) => {
            const detail = (event as CustomEvent<{ message?: string; code?: string }>).detail;
            // Dev reload is handled by the connection monitor as a 1s transient probe;
            // it must not paint a red "backend unavailable" banner for a seconds-long restart.
            if (detail?.code === "BACKEND_RELOADING") return;
            const message = detail?.message || "";
            requestFailures.current += 1;
            if (requestFailures.current >= REQUEST_FAILURE_THRESHOLD) setRequestError(message);
        };
        const clear = () => {
            requestFailures.current = 0;
            setRequestError("");
        };
        window.addEventListener("backend-unavailable", unavailable);
        window.addEventListener("backend-connected", clear);
        window.addEventListener("backend-retry", clear);
        window.addEventListener("backend-request-ok", clear);
        return () => {
            window.removeEventListener("backend-unavailable", unavailable);
            window.removeEventListener("backend-connected", clear);
            window.removeEventListener("backend-retry", clear);
            window.removeEventListener("backend-request-ok", clear);
        };
    }, []);

    // 一次健康检查抖动（后端某个同步写阻塞了事件循环）不弹横幅：
    // 连续失败 ≥2 次才认为真的连不上；恢复后 connected/failures 归零，横幅自动消失。
    if (connected && !businessError && !requestError) return null;
    if (!connected && !requestError && failures < 2) return null;
    const connecting = checking && !connected;
    const retry = async () => {
        const wasConnected = useBackendStore.getState().connected;
        await useBackendStore.getState().checkConnection();
        if (wasConnected && useBackendStore.getState().connected) window.dispatchEvent(new Event("backend-retry"));
    };
    // 连错后台/密钥失效是可操作的真实原因，优先于泛化的请求级提示。
    const message = connecting
        ? i18n.t("backend.connecting")
        : connected && businessError
            ? businessError
            : requestError
                ? i18n.t("backend.temporarilyUnavailable")
                : i18n.t("backend.disconnected");
    const detail = connecting || (connected && businessError) ? "" : requestError || (!connected ? error : "");

    return (
        <div className="pointer-events-none fixed inset-x-0 top-3 z-[1000] flex justify-center px-3">
            <div role={connecting ? "status" : "alert"} aria-live="polite" className="pointer-events-auto flex w-full max-w-3xl items-center gap-2 rounded-lg border border-amber-300 bg-amber-50/95 px-3 py-2 text-sm text-amber-900 shadow-lg shadow-black/10 backdrop-blur dark:border-amber-800 dark:bg-amber-950/95 dark:text-amber-100">
                {connecting ? <LoaderCircle aria-hidden="true" className="size-4 shrink-0 animate-spin" /> : <AlertCircle aria-hidden="true" className="size-4 shrink-0" />}
                <div className="min-w-0 flex-1">
                    <div>{message}</div>
                    {detail ? <div className="mt-0.5 break-all text-xs opacity-75">{detail}</div> : null}
                </div>
                {!connecting ? <div className="flex shrink-0 items-center gap-3">
                    <button type="button" className="inline-flex items-center gap-1 font-medium underline underline-offset-2" onClick={() => void retry()}><RotateCw aria-hidden="true" className="size-3.5" />{i18n.t("backend.retry")}</button>
                    <button type="button" className="font-medium underline underline-offset-2" onClick={() => useConfigStore.getState().openConfigDialog(false, "connection")}>{i18n.t("backend.settings")}</button>
                </div> : null}
            </div>
        </div>
    );
}
