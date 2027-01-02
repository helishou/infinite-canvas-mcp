import { useEffect, useMemo, useState } from "react";
import { App } from "antd";
import { useConfigStore } from "@/stores/use-config-store";

/**
 * 失败卡片上的文字模型快换：引擎报「没有可用的文字模型：X」时，存量引用（随渠道弃用失效的
 * channel::model）与引擎默认可能同时为空，整条视频链在解析模型处硬死。去设置页接渠道之前，
 * 先在这里把引擎默认文字模型换成列表里活着的模型，再点既有重试入口重排即可。
 * 只改引擎全局默认（PUT /api/llm defaultModel）；工作流级旧引用由引擎 chatJson 的三级
 * 收敛（请求引用→全局默认→首个可用）自然兜底，不在前端复制一份模型表。
 */

export function matchesTextModelMissing(text: string | undefined | null): boolean {
    return /没有可用的文字模型|文字模型渠道已被删除/.test(String(text || ""));
}

type EngineTextModel = { id: string; qualifiedId: string; channel: string };

/** 当前默认仍在列表里就预选它，否则选首个可用模型；空列表返回空串。 */
export function defaultPickFor(models: Array<{ qualifiedId: string }>, current: string): string {
    return models.some((m) => m.qualifiedId === current) ? current : models[0]?.qualifiedId ?? "";
}

export function TextModelQuickSwap({ text }: { text?: string | null }) {
    const { message } = App.useApp();
    const config = useConfigStore((s) => s.config);
    const engineBase = useMemo(() => {
        const channels = config?.channels || [];
        const local = channels.find((c) => c.kind === "local" && /:8300/.test(String(c.baseUrl || "")))
            || channels.find((c) => c.kind === "local");
        return String(local?.baseUrl || "http://127.0.0.1:8300").replace(/\/$/, "");
    }, [config]);
    const matched = matchesTextModelMissing(text);
    const [models, setModels] = useState<EngineTextModel[]>([]);
    const [current, setCurrent] = useState("");
    const [pick, setPick] = useState("");
    const [state, setState] = useState<"loading" | "ready" | "failed" | "applying">("loading");

    useEffect(() => {
        if (!matched) return;
        let alive = true;
        fetch(`${engineBase}/api/llm`)
            .then((r) => r.json())
            .then((d) => {
                if (!alive) return;
                const list: EngineTextModel[] = Array.isArray(d?.models) ? d.models : [];
                const def = String(d?.settings?.defaultModel || "");
                setModels(list);
                setCurrent(def);
                setPick(defaultPickFor(list, def));
                setState(list.length ? "ready" : "failed");
            })
            .catch(() => { if (alive) setState("failed"); });
        return () => { alive = false; };
    }, [engineBase, matched]);

    if (!matched) return null;
    const apply = async () => {
        if (!pick) return;
        setState("applying");
        try {
            const r = await fetch(`${engineBase}/api/llm`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ defaultModel: pick }),
            });
            if (!r.ok) throw new Error(String(r.status));
            message.success(`默认文字模型已切到 ${pick}；重试上方失败项即重跑`);
            setState("ready");
        } catch (error) {
            message.error(`切换失败：${String((error as Error)?.message || error)}`);
            setState("ready");
        }
    };
    return (
        <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-amber-400/50 bg-amber-500/5 p-2" data-studio-text-model-swap>
            <span className="text-[11px] text-muted-foreground">文字模型缺失，就地换：</span>
            {state === "loading" ? <span className="text-[11px] text-muted-foreground">读取引擎模型列表…</span> : null}
            {state === "failed" ? (
                <span className="text-[11px] text-muted-foreground">
                    读不到引擎文字模型列表（执行引擎在线？），先去文字模型页接入渠道，再回这里重试。
                </span>
            ) : null}
            {state === "ready" || state === "applying" ? (
                <>
                    <select value={pick} onChange={(e) => setPick(e.target.value)}
                        className="h-[26px] max-w-[280px] rounded-md border border-border bg-card px-2 text-[11px] text-foreground outline-none focus:border-primary"
                        data-studio-text-model-pick>
                        {models.map((m) => (
                            <option key={m.qualifiedId} value={m.qualifiedId}>
                                {m.channel} · {m.id}{m.qualifiedId === current ? "（当前默认）" : ""}
                            </option>
                        ))}
                    </select>
                    <button type="button" disabled={state !== "ready" || !pick} onClick={apply}
                        className="h-[26px] rounded-md border border-border px-2 text-[11px] text-foreground hover:bg-muted disabled:opacity-50">
                        {state === "applying" ? "切换中…" : "设为默认"}
                    </button>
                    <span className="text-[10px] text-muted-foreground">切完用上方「重试此项」或「全部重试」重跑。</span>
                </>
            ) : null}
        </div>
    );
}