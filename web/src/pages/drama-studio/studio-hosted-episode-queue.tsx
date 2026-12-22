import { useEffect, useMemo, useRef, useState } from "react";
import { App, Modal } from "antd";
import { nanoid } from "nanoid";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { backendMediaUrl, BackendApiError, cancelProductionBatch, pauseProductionBatch, resumeProductionBatch, retryHostedProductionClip, retryHostedEpisodeRender, startProductionRun, type EpisodeHostedClip, type EpisodeHostedVideoSettings, type EpisodeProduction, type ProductionBatch } from "@/services/backend-api";
import { modelOptionLabel, selectableModelsByCapability, useConfigStore, VIDEO_CONCAT_MODEL } from "@/stores/use-config-store";
import { studioEpisodeKey, type StudioScope } from "./studio-queries";
import type { StudioEpisode } from "./use-studio-data";
import type { StudioSegmentAddress } from "./studio-inbox-failures";

const small = "rounded-md border border-border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50";
const field = "w-full min-w-0 rounded-lg border border-border bg-card p-2 text-foreground";
const terminal = new Set(["succeeded","failed","cancelled"]);
const needsHelp = (c: EpisodeHostedClip) => c.status === "blocked" || c.uncertain === true;
type HostedStart = Parameters<typeof startProductionRun>[1];
type Props = {
    scope: StudioScope; episode: StudioEpisode; production?: EpisodeProduction; batches: ProductionBatch[];
    batchesRead: "pending" | "ready" | "error"; expanded: boolean; openQueue: () => void; openClip: (item: StudioSegmentAddress) => void;
};

export function StudioHostedEpisodeQueue({ scope, episode, production, batches, batchesRead, expanded, openQueue, openClip }: Props) {
    const { t } = useTranslation();
    const tx = (key: string, values?: Record<string, unknown>) => t("hostedEpisode." + key, values);
    const stateText = (status: string) => t("hostedEpisode.status." + status, { defaultValue: status || tx("unknown") });
    const { modal } = App.useApp();
    const client = useQueryClient();
    const config = useConfigStore(s => s.config);
    const models = useMemo(() => selectableModelsByCapability(config, "video").filter(v => v !== VIDEO_CONCAT_MODEL), [config]);
    const [form, setForm] = useState(false), [force, setForce] = useState(false), [auto, setAuto] = useState(true);
    const [opts, setOpts] = useState<EpisodeHostedVideoSettings>({});
    const [busy, setBusy] = useState(""), [error, setError] = useState(""), [viewId, setViewId] = useState("");
    const inFlight = useRef(false), mounted = useRef(true);
    useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
    const startIntent = useRef<HostedStart | null>(null), retryKeys = useRef(new Map<string,string>());
    const queryKey = studioEpisodeKey(scope, episode.id, "batches");
    const refresh = () => client.invalidateQueries({ queryKey, exact: true });
    // Find the durable run from this episode's existing newest-first history, never browser storage.
    const hostedRuns = batches.filter(b => b.episodeId === episode.id && b.hosted);
    const activeRun = hostedRuns.find(b => !terminal.has(b.status));
    const run = (expanded && viewId ? hostedRuns.find(b => b.runId === viewId) : undefined) || activeRun || hostedRuns[0];
    const plan = run?.hosted, clips = plan?.clips || [], comp = plan?.composition;
    const canModify = !!run && (!activeRun || activeRun.runId === run.runId) && !plan?.cancelled;
    const readyToStart = batchesRead === "ready" && production?.episodeId === episode.id;
    const active = !!run && !terminal.has(run.status);
    const paused = run?.status === "paused" || run?.pauseRequested === true;
    const index = new Map(clips.map((r, i) => [r.targetId, i + 1]));
    const warnings = new Map<string,string[]>();
    for (const w of run?.executionSnapshot?.warnings || []) {
        if (!w.message) continue;
        const group = warnings.get(w.targetId);
        if (group) group.push(w.message); else warnings.set(w.targetId,[w.message]);
    }
    useEffect(() => {
        // A lost response does not prove that the backend rejected this intent.
        const id = startIntent.current?.runId;
        if (form && id && batches.some(b => b.runId === id && b.episodeId === episode.id && b.hosted)) {
            setViewId(id); startIntent.current = null; setError(""); setForm(false); openQueue();
        }
    }, [form, batches, episode.id, openQueue]);
    const submit = async (action: string, expectedId: string, call: () => Promise<{run: ProductionBatch}>, success?: () => void) => {
        if (inFlight.current) return;
        inFlight.current = true; setBusy(action); setError("");
        try {
            const {run: receipt} = await call();
            if (!receipt?.hosted || receipt.runId !== expectedId || receipt.episodeId !== episode.id) throw new Error(tx("changed"));
            await client.cancelQueries({queryKey,exact:true});
            client.setQueryData<ProductionBatch[]>(queryKey, current => current?.some(b => b.runId === receipt.runId)
                ? current.map(b => b.runId === receipt.runId ? receipt : b) : [receipt,...(current || [])]);
            if (mounted.current) success?.();
        } catch (e) {
            if (mounted.current) setError(e instanceof Error ? e.message : String(e));
            if (action === "start" && e instanceof BackendApiError && e.status >= 400 && e.status < 500) startIntent.current = null;
        } finally {
            void refresh(); inFlight.current = false; if (mounted.current) setBusy("");
        }
    };
    const start = () => {
        if (!production || !readyToStart || activeRun || inFlight.current) return;
        const options = Object.fromEntries(Object.entries(opts).filter(([,v]) => !!v)) as EpisodeHostedVideoSettings;
        const id = startIntent.current?.runId || nanoid();
        const payload = startIntent.current || {runId:id,idempotencyKey:id,expectedRevision:production.revision,
            version:production.publishedVersion || 0,scope:"episode_clips",inputBasis:"canvas",targets:[],forceRegenerate:force,autoRender:auto,
            ...(Object.keys(options).length ? {videoSettings:options} : {})} satisfies HostedStart;
        startIntent.current = payload;
        void submit("start",id,() => startProductionRun(episode.id,payload),() => {setViewId(id);startIntent.current=null;setForm(false);openQueue();});
    };
    const control = (kind: "pause" | "resume" | "cancel") => {
        if (!run || !active || !canModify) return;
        const action = () => submit(kind,run.runId,() => ({pause:pauseProductionBatch,resume:resumeProductionBatch,cancel:cancelProductionBatch})[kind](episode.id,run.runId));
        if (kind === "cancel") modal.confirm({title:tx("cancelTitle"),content:tx("cancelNote"),okText:tx("cancel"),cancelText:tx("keep"),okButtonProps:{danger:true},onOk:action});
        else void action();
    };
    const retry = (row?: EpisodeHostedClip) => {
        if (!run || !canModify) return;
        if (row ? row.status !== "blocked" || !row.retryable || row.uncertain : comp?.status !== "failed") return;
        const key = JSON.stringify(row ? [run.runId,"clip",row.targetId] : [run.runId,"render",comp?.jobId]);
        const op = retryKeys.current.get(key) || nanoid(); retryKeys.current.set(key,op);
        void submit(key,run.runId,() => row ? retryHostedProductionClip(episode.id,run.runId,row.targetId,op)
            : retryHostedEpisodeRender(episode.id,run.runId,op), () => retryKeys.current.delete(key));
    };
    const meta = (model?: string, w?: number, h?: number, size?: string) => [model,w && h ? tx("dimensions",{w,h}) : size].filter(Boolean).join(" · ");
    const summary = tx("progress",{done:clips.filter(c => c.status === "succeeded").length,total:clips.length});
    return <section data-hosted-episode={episode.id} className="min-w-0 border-b border-border px-2 py-1.5 md:px-4">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <span className="font-medium">{tx("ep",{no:episode.no})}</span>
            {run && <button type="button" className="font-medium hover:underline" data-hosted-summary onClick={() => {if (!expanded) setViewId("");openQueue();}}>
                {tx("manage")} · {plan?.cancelled && active ? tx("draining") : stateText(run.status)} · {summary}</button>}
            {!activeRun && <button type="button" className={small} data-hosted-start disabled={!readyToStart || !!busy} title={!readyToStart ? tx("setup") : undefined}
                onClick={() => {setError("");setForm(true);}}>{tx("start")}</button>}
            {batchesRead === "error" && <><span role="status">{tx("unavailable")}</span><button className={small} onClick={() => void refresh()}>{tx("refresh")}</button></>}
        </div>
        {error && !form && <p role="alert" className="mt-1 break-words text-xs text-rose-600">{error}</p>}
        {expanded && run && plan && <div data-hosted-run={run.runId}>
            <div className="my-1.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                {hostedRuns.length > 1 && <select aria-label={tx("history")} className="max-w-full rounded border border-border bg-card px-1 py-0.5 text-foreground" value={run.runId}
                    onChange={e => {setError("");setViewId(e.target.value);}}>{hostedRuns.map(b => <option key={b.runId} value={b.runId}>{tx("runDate",{date:b.createdAt.slice(0,16).replace("T"," "),status:stateText(b.status)})}</option>)}</select>}
                <span>{tx("summary",{running:clips.filter(c => c.status === "running").length,waiting:clips.filter(c => ["queued","waiting"].includes(c.status)).length,issues:clips.filter(needsHelp).length})}</span>
                <span>{tx(plan.autoRender ? "autoOn" : "autoOff")}</span>
                {active && !plan.cancelled && <><button className={small} disabled={!canModify || !!busy} data-hosted-control={paused ? "resume" : "pause"} onClick={() => control(paused ? "resume" : "pause")}>{tx(paused ? "resume" : "pause")}</button>
                    <button className={small} disabled={!canModify || !!busy} data-hosted-control="cancel" onClick={() => control("cancel")}>{tx("cancel")}</button></>}
                <button className={small} onClick={() => void refresh()}>{tx("refresh")}</button>
                {run.error && !clips.some(needsHelp) && !comp?.error && <span className="break-words text-rose-600">{run.error}</span>}
            </div>
            <ol className="m-0 max-h-[min(26dvh,16rem)] list-none overflow-y-auto overflow-x-hidden p-0" data-hosted-clips>
                {clips.map((row,i) => {
                    const pred = row.predecessorTargetId, number = pred ? index.get(pred) : undefined;
                    const wait = pred && ["waiting","blocked"].includes(row.status) ? tx(row.status === "blocked" ? "blockedBy" : "waitingFor",{clip:number ? tx("clip",{n:number}) : pred}) + (row.dependency ? " · "+tx(row.dependency) : "") : "";
                    const m = row.targetMetadata, actual = meta(row.actualModel,row.actualWidth,row.actualHeight);
                    const planned = meta(m?.model,m?.width,m?.height,m?.size), sent = meta(undefined,row.actualRequestSize?.width,row.actualRequestSize?.height,row.actualRequestSize?.size);
                    const finalFormat = m?.finalWidth && m?.finalHeight && (m.width !== m.finalWidth || m.height !== m.finalHeight) ? meta(undefined,m.finalWidth,m.finalHeight) : "";
                    const retryable = row.status === "blocked" && row.retryable && !row.uncertain;
                    return <li key={row.targetId} data-hosted-target={row.targetId} className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2 border-t border-border/60 py-1.5 text-xs">
                        <span className="font-medium">{tx("clip",{n:i+1})}</span>
                        <div className="min-w-0 break-words"><span data-hosted-row-status>{stateText(row.uncertain ? "awaiting_review" : retryable ? "failed" : row.status)}</span>
                            {wait && <span> · {wait}</span>}{row.reason && <span> · {row.reason}</span>}
                            {warnings.get("segment:"+row.targetId)?.map((msg,i) => <div key={i} data-hosted-warning className="text-[11px] text-amber-700 dark:text-amber-300">{tx("warning")}：{msg}</div>)}
                            <div className="text-[11px] text-muted-foreground">{planned && <span>{tx("planned")}：{planned} · </span>}
                                {sent && <span>{tx("sent")}：{sent} · </span>}<span>{tx("actual")}：{actual || tx("unreported")}</span>{finalFormat && <span> · {tx("finalFormat")}：{finalFormat}</span>}</div>
                        </div>
                        {needsHelp(row) && <div className="flex flex-wrap justify-end gap-1">{!plan.cancelled && retryable && <button className={small} disabled={!canModify || !!busy} onClick={() => retry(row)}>{tx("retry")}</button>}
                            <button className={small} onClick={() => openClip({episodeId:episode.id,canvasId:episode.canvasId || undefined,nodeId:row.nodeId,segmentId:row.targetId,segmentStep:"video"})}>{tx("inspect")}</button></div>}
                    </li>;
                })}
            </ol>
            {!clips.length && <p className="text-xs">{tx("empty")}</p>}
            {comp && <div className="mt-1 flex flex-wrap gap-2 text-xs" data-hosted-composition>{tx("compose")}：{stateText(comp.status)}
                {comp.error && <span className="break-words text-rose-600">{comp.error}</span>}
                {!plan.cancelled && comp.status === "failed" && <button className={small} disabled={!canModify || !!busy} onClick={() => retry()}>{tx("retryRender")}</button>}
                {comp.status === "completed" && comp.storageKey && <a href={backendMediaUrl(comp.storageKey)} target="_blank" rel="noreferrer">{tx("result")}</a>}</div>}
        </div>}
        <Modal open={form} title={tx("title",{no:episode.no})} okText={tx("submit")} cancelText={tx("back")} onOk={start}
            confirmLoading={busy === "start"} okButtonProps={{disabled:!readyToStart || !!activeRun}} onCancel={() => !inFlight.current && setForm(false)}>
            <p className="mb-3 text-sm">{tx("intro")}</p>
            <fieldset disabled={!!busy || !!startIntent.current} className="grid min-w-0 grid-cols-2 gap-3 text-sm">
                <label className="col-span-2">{tx("strategy")}<select className={field} value={String(force)} onChange={e => setForce(e.target.value === "true")}><option value="false">{tx("reuse")}</option><option value="true">{tx("force")}</option></select></label>
                <label className="col-span-2">{tx("model")}<select className={field} value={opts.model || ""} onChange={e => setOpts(x => ({...x,model:e.target.value || undefined}))}>
                    <option value="">{tx("inherit")}</option>{models.map(v => <option key={v} value={v}>{modelOptionLabel(config,v)}</option>)}</select></label>
                <label>{tx("resolution")}<select className={field} value={opts.resolution || ""} onChange={e => setOpts(x => ({...x,resolution:e.target.value as EpisodeHostedVideoSettings["resolution"]}))}>
                    <option value="">{tx("inherit")}</option>{["480p","720p","900p","1080p"].map(v => <option key={v}>{v}</option>)}</select></label>
                <label>{tx("aspect")}<select className={field} value={opts.aspectRatio || ""} onChange={e => setOpts(x => ({...x,aspectRatio:e.target.value as EpisodeHostedVideoSettings["aspectRatio"]}))}>
                    <option value="">{tx("inherit")}</option><option>16:9</option><option>9:16</option></select></label>
                <label className="col-span-2 flex items-center gap-2"><input type="checkbox" checked={auto} onChange={e => setAuto(e.target.checked)}/>{tx("auto")}</label>
            </fieldset>
            {error && <p role="alert" className="mt-3 break-words text-sm text-rose-600">{error}</p>}
        </Modal>
    </section>;
}
