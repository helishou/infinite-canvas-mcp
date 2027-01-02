import { useEffect, useRef, useState } from "react";
import { Modal } from "antd";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Scissors } from "lucide-react";
import { backendMediaUrl, backendVideoPosterUrl, fetchDirectorPromptAudit } from "@/services/backend-api";
import { readStudioCutReceipt } from "@/services/studio-cutpoint-api";
import { useBackendStore } from "@/stores/use-backend-store";
import { CUTPOINT_DECISIONS, cutPlan, cutReceipt, cutpointTakeIdentity, recordedCutpointDecision, selectedCutVideo, type CutpointDecision, type CutpointReview, type CutVideo } from "./studio-cutpoint";
import { studioRows, type StudioSource } from "./studio-utterance";

const box = "relative grid aspect-video w-full place-items-center overflow-hidden rounded-md bg-black text-center text-xs text-white/80";
const media = "absolute inset-0 size-full object-contain";
const mediaUrl=(key:string,sha256?:string)=>backendMediaUrl(key)+(sha256?`&reviewSha256=${sha256}`:"");
const posterUrl=(key:string,sha256?:string)=>backendVideoPosterUrl(key)+(sha256?`&reviewSha256=${sha256}`:"");
const button = "rounded-md border border-border px-2.5 py-1.5 text-xs hover:bg-muted disabled:opacity-45";

function CutStill({ video, frame, last = false, label, empty, sha256 }: {
    video?: string; frame?: string; last?: boolean; label: string; empty: string; sha256?:string;
}) {
    const { t } = useTranslation();
    const [error, setError] = useState(false), [ready, setReady] = useState(false);
    return <figure className="min-w-0">
        <figcaption className="mb-1 text-xs font-medium">{label}</figcaption>
        <div className={box}>
            {error ? t("cutpoint.mediaError") : !frame && !video ? empty : <>
                {!ready && <span role="status">{t("cutpoint.loading")}</span>}
                {last && video ? <video className={media} src={mediaUrl(video,sha256)} muted playsInline preload="auto" aria-label={label}
                    style={{ opacity: ready ? 1 : 0 }} onLoadedMetadata={e => {
                        const el = e.currentTarget;
                        if (!(Number.isFinite(el.duration) && el.duration > 0)) { setError(true); return; }
                        // Seek to the end of the actual timeline, not "duration minus one assumed frame".
                        el.currentTime = el.duration;
                    }} onSeeked={() => setReady(true)} onError={() => setError(true)} />
                    : <img className={media} src={frame ? backendMediaUrl(frame) : posterUrl(video!,sha256)} alt={label}
                        onLoad={() => setReady(true)} onError={() => setError(true)} />}
            </>}
        </div>
    </figure>;
}

/** Two preloaded decoders present a single stage. Playback advances on decoded media time, not a fixed wall-clock timeout. */
function CutPreview({ left, right, leftSha,rightSha }: { left: string; right: string;leftSha?:string;rightSha?:string }) {
    const { t } = useTranslation();
    const aRef = useRef<HTMLVideoElement>(null), bRef = useRef<HTMLVideoElement>(null);
    const [run, setRun] = useState(1);
    const [phase, setPhase] = useState<"loading" | "left" | "right" | "done" | "error">("loading");
    useEffect(() => {
        const a = aRef.current!, b = bRef.current!;
        const controller = new AbortController(), { signal } = controller;
        let timer: number | undefined;
        function until(el: HTMLVideoElement, check: () => boolean) {
            return new Promise<void>((resolve, reject) => {
                const events = ["loadedmetadata", "loadeddata", "canplay", "seeked", "ended"];
                const clean = () => { events.forEach(name => el.removeEventListener(name, update)); el.removeEventListener("error", fail); signal.removeEventListener("abort", fail); };
                const fail = () => { clean(); reject(new Error("Media unavailable")); };
                const update = () => { if (check()) { clean(); resolve(); } };
                events.forEach(name => el.addEventListener(name, update));
                el.addEventListener("error", fail); signal.addEventListener("abort", fail, { once: true });
                if (el.error || signal.aborted) fail(); else update();
            });
        }
        setPhase("loading");
        void (async () => {
            await Promise.all([a, b].map(el => until(el, () => el.readyState >= 1)));
            if (signal.aborted) return;
            if (![a.duration, b.duration].every(d => Number.isFinite(d) && d > 0)) throw Error("Unknown duration");
            a.currentTime = Math.max(0, a.duration - 0.5); b.currentTime = 0;
            await Promise.all([a, b].map(el => until(el, () => el.readyState >= 2 && !el.seeking)));
            if (signal.aborted) return;
            setPhase("left"); await a.play();
            await until(a, () => a.ended);
            if (signal.aborted) return;
            setPhase("right"); await b.play();
            const stop = Math.min(0.5, b.duration);
            const tick = () => {
                if (signal.aborted) return;
                if (b.error) { setPhase("error"); return; }
                if (b.ended || b.currentTime >= stop) { b.pause(); setPhase("done"); return; }
                timer = window.requestAnimationFrame(tick);
            };
            tick();
        })().catch(() => { if (!signal.aborted) { a.pause(); b.pause(); setPhase("error"); } });
        return () => { controller.abort(); if (timer !== undefined) cancelAnimationFrame(timer); a.pause(); b.pause(); };
    }, [run, left, right,leftSha,rightSha]);
    const second = phase === "right" || phase === "done";
    return <div data-cut-preview-phase={phase}>
        <div className={box + " mx-auto max-w-[520px]"}>
            <video ref={aRef} muted playsInline preload="auto" className={media} style={{ opacity: !second && phase === "left" ? 1 : 0 }} src={mediaUrl(left,leftSha)} aria-hidden />
            <video ref={bRef} muted playsInline preload="auto" className={media} style={{ opacity: second ? 1 : 0 }} src={mediaUrl(right,rightSha)} aria-hidden />
            {phase === "loading" || phase === "error" ? <span role="status">{t(phase === "error" ? "cutpoint.mediaError" : "cutpoint.loading")}</span> : null}
        </div>
        {(phase === "done" || phase === "error") && <button className={button + " mt-2"} onClick={() => setRun(n => n + 1)}>{t("cutpoint.replay")}</button>}
    </div>;
}

export type CutpointSelection = readonly [string, string];

type Slot = CutVideo & { selectedStorageKey?: string; title?: string; generatedAt?: string };
type BoundaryShots = { first: number; last: number };
type Props = {
    projectId: string | null; episodeId?:string; source: StudioSource; boundaries: unknown; slots: readonly (Slot | undefined)[];
    shots: readonly (BoundaryShots | undefined)[]; revision?: number;
    reviews: unknown; onSaveReview: (review: CutpointReview) => Promise<void>;
};

function CutTakeLabel({ clip, segment, shot }: { clip?: Slot; segment: number; shot?: number }) {
    const { t, i18n } = useTranslation();
    const versionKey = clip?.generationLogId || clip?.storageKey;
    const at = clip?.generatedAt ? Date.parse(clip.generatedAt) : NaN;
    const generated = Number.isFinite(at) ? new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: "short", timeStyle: "short" }).format(at) : "";
    return <div className="min-w-0 rounded-md border border-border px-2.5 py-2">
        <div className="truncate text-xs font-medium" title={clip?.title}>{t("cutpoint.clipNumber", { value: segment + 1 })}{shot ? " · " + t("cutpoint.shotNumber", { value: shot }) : ""}{clip?.title ? " · " + clip.title : ""}</div>
        {versionKey
            ? <div className="text-xs text-muted-foreground" title={versionKey} data-cut-version>{t("cutpoint.adoptedVersion", { value: versionKey.replace(/^video:/, "").slice(-12) })}{generated ? " · " + generated : ""}</div>
            : <div className="text-xs text-muted-foreground">{t("cutpoint.noVideo")}</div>}
    </div>;
}

function CutPair({ projectId, episodeId,source, boundaries, slots, shots, revision, index, reviews, onSaveReview }: Props & { index: number }) {
    const { t } = useTranslation();
    const left = selectedCutVideo(slots[index]), right = selectedCutVideo(slots[index + 1]);
    const plan = cutPlan(source, boundaries, index);
    const segments = studioRows(source.segments);
    const targetId = String(segments[index + 1]?.id || "");
    const leftTake = cutpointTakeIdentity(String(segments[index]?.id || ""), left);
    const rightTake = cutpointTakeIdentity(targetId, right);
    const historical=recordedCutpointDecision(reviews,leftTake,rightTake);
    const audit=useQuery({queryKey:["studio-cutpoint-boundary-proof",episodeId,leftTake,rightTake,revision],enabled:!!episodeId&&!!leftTake&&!!rightTake,
        queryFn:({signal})=>fetchDirectorPromptAudit(episodeId!,undefined,signal),retry:false,refetchOnWindowFocus:false});
    const matches=audit.data?.episodeId===episodeId&&audit.data?.productionRevision===revision
        ?audit.data?.continuity?.filter(row=>row.leftTargetId===leftTake?.targetId&&row.rightTargetId===rightTake?.targetId):undefined;
    const edge=matches?.length===1&&matches[0].left?.storageKey===leftTake?.storageKey&&matches[0].right?.storageKey===rightTake?.storageKey?matches[0]:undefined;
    const leftSha=edge?.left?.sha256,rightSha=edge?.right?.sha256;
    const saved=!audit.isFetching&&!audit.isError&&edge?.status?.startsWith("reviewed_")&&leftSha&&rightSha
        ?edge.status==="reviewed_usable"?"usable":edge.status==="reviewed_revise"?"revise":"undecided":undefined;
    const [save, setSave] = useState<{ pending?: boolean; decision?: CutpointDecision; revision?: number; error?: boolean }>({});
    const decision = saved;
    async function saveDecision(value: CutpointDecision) {
        if (!leftTake || !rightTake || !edge?.basis || save.pending || value === decision) return;
        setSave(previous => ({ ...previous, pending: true, error: false }));
        try {
            await onSaveReview({ left: leftTake, right: rightTake, decision: value, expectedEvidenceBasis: edge.basis });
            setSave({ decision: value, revision });
            await audit.refetch();
        } catch {
            setSave(previous => ({ ...previous, pending: false, error: true }));
        }
    }
    const [preview, setPreview] = useState(false);
    const [evidenceOpen, setEvidenceOpen] = useState(false);
    const url = useBackendStore(state => state.url);
    const receipt = useQuery({
        queryKey: ["studio-cut-receipt", url, projectId, right?.nodeId, right?.id, right?.storageKey, right?.generationLogId, left?.nodeId, left?.id, left?.storageKey, left?.generationLogId, revision],
        enabled: Boolean(evidenceOpen && projectId && right?.nodeId && right.id && right.storageKey),
        queryFn: ({ signal }) => readStudioCutReceipt(projectId!, right!.nodeId!, right!.id, signal),
        retry: false,
    });
    const { state, frames } = cutReceipt(receipt.data, left, right, targetId);
    const empty = !right ? t("cutpoint.noVideo") : receipt.isFetching && !receipt.data ? t("cutpoint.loading")
        : t(state === "not_submitted" ? "cutpoint.noRef" : "cutpoint.noReceipt");
    return <div className="space-y-3" data-cut-pair>
        <div className="grid grid-cols-2 gap-2" data-cut-takes>
            <CutTakeLabel clip={left} segment={index} shot={shots[index]?.last} />
            <CutTakeLabel clip={right} segment={index + 1} shot={shots[index + 1]?.first} />
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="rounded bg-muted px-2 py-1">{t(`cutpoint.${plan.mode}`)}</span>
            {plan.crossScene && <span className="rounded bg-muted px-2 py-1">{t("cutpoint.cross")}</span>}
            {plan.transition && <span className="rounded bg-muted px-2 py-1">{plan.transition === "cut" ? t("cutpoint.hard") : t("cutpoint.transition", { value: plan.transition })}</span>}
        </div>
        <button type="button" className={button + " border-primary/40 text-primary"} disabled={!left || !right} aria-expanded={preview}
            onClick={() => setPreview(value => !value)}>{t(preview ? "cutpoint.stop" : "cutpoint.play")}</button>
        {(!left || !right) && <p className="text-xs text-muted-foreground">{t("cutpoint.needTwoVideos")}</p>}
        {preview && left && right && <CutPreview left={left.storageKey} right={right.storageKey} leftSha={leftSha} rightSha={rightSha} />}
        {leftTake && rightTake && <div className="flex flex-wrap items-center gap-1.5 text-xs" aria-label={t("cutpoint.humanDecision")} role="group">
            <span className="mr-1 font-medium">{t("cutpoint.humanDecision")}</span>
            {CUTPOINT_DECISIONS.map(value => <button key={value} type="button" className={button + (decision === value ? " border-primary/60 bg-primary/10 text-primary" : "")}
                disabled={save.pending||audit.isFetching||!leftSha||!rightSha||!edge?.basis} aria-pressed={decision === value} onClick={() => void saveDecision(value)}>
                {t("cutpoint.decision." + value)}
            </button>)}
            <span className="text-xs text-muted-foreground" role="status">{t(save.pending ? "cutpoint.savingDecision" : save.error ? "cutpoint.saveDecisionFailed" : decision ? "cutpoint.savedDecision" : "cutpoint.noDecision")}</span>
            {historical&&!decision&&<span className="text-muted-foreground">{t("qualityReview.legacyCut")}: {t("cutpoint.decision."+historical)}</span>}
            {!leftSha||!rightSha?<span className="text-muted-foreground">{t("qualityReview.state.insufficient")}</span>:null}
        </div>}
        <details className="rounded-md border border-border px-2.5 py-2" onToggle={e => setEvidenceOpen(e.currentTarget.open)}>
            <summary className="cursor-pointer text-xs font-medium">{t("cutpoint.evidence")}</summary>
            {evidenceOpen && <div className="mt-2 space-y-2">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <CutStill video={left?.storageKey} sha256={leftSha} last label={t("cutpoint.last")} empty={t("cutpoint.noVideo")} />
                    <div>{frames.length ? frames.map((frame, i) => <CutStill key={frame} frame={frame} label={t("cutpoint.reference") + (frames.length > 1 ? " (" + (i + 1) + ")" : "")} empty={empty} />)
                        : <CutStill label={t("cutpoint.reference")} empty={empty} />}</div>
                    <CutStill video={right?.storageKey} sha256={rightSha} label={t("cutpoint.first")} empty={t("cutpoint.noVideo")} />
                </div>
                <p className="text-xs text-muted-foreground" aria-live="polite">
                    {receipt.isError ? <>{t("cutpoint.readError")} <button type="button" className="underline" onClick={() => void receipt.refetch()}>{t("cutpoint.retry")}</button></>
                        : receipt.isFetching && !receipt.data ? t("cutpoint.loading") : t("cutpoint." + state)}
                    {plan.mode === "soft" && <> {t("cutpoint.softHint")}</>}
                </p>
            </div>}
        </details>
    </div>;
}

export function StudioCutpointReview({ selected, currentSegment, onSelect, onClose, ...props }: Props & {
    selected: CutpointSelection | null; currentSegment: number; onSelect: (index: number) => void; onClose: () => void;
}) {
    const { t } = useTranslation();
    const segments = studioRows(props.source.segments), count = segments.length - 1;
    if (count < 1) return null;
    const index = selected ? segments.findIndex((segment, i) => segment.id === selected[0] && segments[i + 1]?.id === selected[1]) : -1;
    const left = selectedCutVideo(props.slots[index]), right = selectedCutVideo(props.slots[index + 1]);
    return <>
        <button className={button + " flex items-center justify-center gap-1"} type="button" onClick={() => onSelect(Math.min(Math.max(0, currentSegment), count - 1))} data-studio-cut-review>
            <Scissors className="size-3.5" aria-hidden /> {t("cutpoint.title")}
        </button>
        <Modal open={selected !== null} title={t("cutpoint.title")} footer={null} width={850} onCancel={onClose}>
            {selected && <>
                <div className="mb-3 flex flex-wrap items-end gap-2">
                    <label className="grid min-w-0 flex-1 gap-1 text-xs">{t("cutpoint.pair")}
                        <select className="min-w-0 rounded border border-border bg-background px-2 py-1.5" value={index} onChange={e => onSelect(Number(e.target.value))}>
                            {index < 0 && <option value={-1} disabled>{t("cutpoint.boundaryChanged")}</option>}
                            {segments.slice(1).map((seg, i) => <option key={seg.id} value={i}>{t("cutpoint.pairLabel", { left: i + 1, right: i + 2 })}
                                {props.shots[i] && props.shots[i + 1] ? " · " + t("cutpoint.shotPairLabel", { left: props.shots[i]!.last, right: props.shots[i + 1]!.first }) : ""}
                            </option>)}
                        </select>
                    </label>
                    <button type="button" className={button} disabled={index <= 0} onClick={() => onSelect(index - 1)} aria-label={t("cutpoint.previous")} title={t("cutpoint.previous")}><ChevronLeft className="size-4" aria-hidden /></button>
                    <button type="button" className={button} disabled={index < 0 || index >= count - 1} onClick={() => onSelect(index + 1)} aria-label={t("cutpoint.next")} title={t("cutpoint.next")}><ChevronRight className="size-4" aria-hidden /></button>
                </div>
                <p className="mb-3 text-xs leading-relaxed text-muted-foreground">{t("cutpoint.scope")}</p>
                {index >= 0 && <CutPair key={JSON.stringify([selected, left?.nodeId, left?.id, left?.storageKey, left?.generationLogId, right?.nodeId, right?.id, right?.storageKey, right?.generationLogId])} {...props} index={index} />}
            </>}
        </Modal>
    </>;
}
