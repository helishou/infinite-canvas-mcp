import { useEffect, useRef, useState } from "react";
import { Modal } from "antd";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { Scissors } from "lucide-react";
import { backendMediaUrl, backendVideoPosterUrl } from "@/services/backend-api";
import { readStudioCutReceipt } from "@/services/studio-cutpoint-api";
import { useBackendStore } from "@/stores/use-backend-store";
import { cutPlan, cutReceipt, selectedCutVideo, type CutVideo } from "./studio-cutpoint";
import { studioRows, type StudioSource } from "./studio-utterance";

const box = "relative grid aspect-video w-full place-items-center overflow-hidden rounded-md bg-black text-center text-xs text-white/80";
const media = "absolute inset-0 size-full object-contain";
const button = "rounded-md border border-border px-2.5 py-1.5 text-xs hover:bg-muted disabled:opacity-45";

function CutStill({ video, frame, last = false, label, empty }: {
    video?: string; frame?: string; last?: boolean; label: string; empty: string;
}) {
    const { t } = useTranslation();
    const [error, setError] = useState(false), [ready, setReady] = useState(false);
    return <figure className="min-w-0">
        <figcaption className="mb-1 text-xs font-medium">{label}</figcaption>
        <div className={box}>
            {error ? t("cutpoint.mediaError") : !frame && !video ? empty : <>
                {!ready && <span role="status">{t("cutpoint.loading")}</span>}
                {last && video ? <video className={media} src={backendMediaUrl(video)} muted playsInline preload="auto" aria-label={label}
                    style={{ opacity: ready ? 1 : 0 }} onLoadedMetadata={e => {
                        const el = e.currentTarget;
                        if (!(Number.isFinite(el.duration) && el.duration > 0)) { setError(true); return; }
                        // Seek to the end of the actual timeline, not "duration minus one assumed frame".
                        el.currentTime = el.duration;
                    }} onSeeked={() => setReady(true)} onError={() => setError(true)} />
                    : <img className={media} src={frame ? backendMediaUrl(frame) : backendVideoPosterUrl(video!)} alt={label}
                        onLoad={() => setReady(true)} onError={() => setError(true)} />}
            </>}
        </div>
    </figure>;
}

/** Two preloaded decoders present a single stage. Playback advances on decoded media time, not a fixed wall-clock timeout. */
function CutPreview({ left, right }: { left: string; right: string }) {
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
    }, [run, left, right]);
    const second = phase === "right" || phase === "done";
    return <div data-cut-preview-phase={phase}>
        <div className={box + " mx-auto max-w-[520px]"}>
            <video ref={aRef} muted playsInline preload="auto" className={media} style={{ opacity: !second && phase === "left" ? 1 : 0 }} src={backendMediaUrl(left)} aria-hidden />
            <video ref={bRef} muted playsInline preload="auto" className={media} style={{ opacity: second ? 1 : 0 }} src={backendMediaUrl(right)} aria-hidden />
            {phase === "loading" || phase === "error" ? <span role="status">{t(phase === "error" ? "cutpoint.mediaError" : "cutpoint.loading")}</span> : null}
        </div>
        {(phase === "done" || phase === "error") && <button className={button + " mt-2"} onClick={() => setRun(n => n + 1)}>{t("cutpoint.replay")}</button>}
    </div>;
}

type Props = { projectId: string | null; source: StudioSource; boundaries: unknown; slots: readonly ((CutVideo & { selectedStorageKey?: string }) | undefined)[]; revision?: number };

function CutPair({ projectId, source, boundaries, slots, revision, index }: Props & { index: number }) {
    const { t } = useTranslation();
    const left = selectedCutVideo(slots[index]), right = selectedCutVideo(slots[index + 1]);
    const plan = cutPlan(source, boundaries, index);
    const targetId = String(studioRows(source.segments)[index + 1]?.id || "");
    const [preview, setPreview] = useState(false);
    const url = useBackendStore(state => state.url);
    const receipt = useQuery({
        queryKey: ["studio-cut-receipt", url, projectId, right?.nodeId, right?.id, right?.storageKey, right?.generationLogId, left?.storageKey, revision],
        enabled: Boolean(projectId && right?.nodeId && right.id && right.storageKey),
        queryFn: ({ signal }) => readStudioCutReceipt(projectId!, right!.nodeId!, right!.id, signal),
        retry: false,
    });
    const { state, frames } = cutReceipt(receipt.data, left, right, targetId);
    const empty = !right ? t("cutpoint.noVideo") : receipt.isFetching && !receipt.data ? t("cutpoint.loading")
        : t(state === "not_submitted" ? "cutpoint.noRef" : "cutpoint.noReceipt");
    return <div className="space-y-3" data-cut-pair>
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="rounded bg-muted px-2 py-1">{t(`cutpoint.${plan.mode}`)}</span>
            {plan.crossScene && <span className="rounded bg-muted px-2 py-1">{t("cutpoint.cross")}</span>}
            {plan.transition && <span className="rounded bg-muted px-2 py-1">{plan.transition === "cut" ? t("cutpoint.hard") : t("cutpoint.transition", { value: plan.transition })}</span>}
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <CutStill video={left?.storageKey} last label={t("cutpoint.last")} empty={t("cutpoint.noVideo")} />
            <div>{frames.length ? frames.map((frame, i) => <CutStill key={frame} frame={frame} label={t("cutpoint.reference") + (frames.length > 1 ? ` (${i + 1})` : "")} empty={empty} />)
                : <CutStill label={t("cutpoint.reference")} empty={empty} />}</div>
            <CutStill video={right?.storageKey} label={t("cutpoint.first")} empty={t("cutpoint.noVideo")} />
        </div>
        <p className="text-xs text-muted-foreground" aria-live="polite">
            {receipt.isError ? <>{t("cutpoint.readError")} <button className="underline" onClick={() => void receipt.refetch()}>{t("cutpoint.retry")}</button></>
                : receipt.isFetching && !receipt.data ? t("cutpoint.loading") : t(`cutpoint.${state}`)}
            {plan.mode === "soft" && <> {t("cutpoint.softHint")}</>}
        </p>
        <button className={button} disabled={!left?.storageKey || !right?.storageKey} aria-expanded={preview}
            onClick={() => setPreview(value => !value)}>{t(preview ? "cutpoint.stop" : "cutpoint.play")}</button>
        {preview && left && right && <CutPreview left={left.storageKey} right={right.storageKey} />}
    </div>;
}

export function StudioCutpointReview(props: Props) {
    const { t } = useTranslation();
    const [open, setOpen] = useState(false), [pick, setPick] = useState(0);
    const segments = studioRows(props.source.segments), count = segments.length - 1;
    if (count < 1) return null;
    const index = Math.min(pick, count - 1), left = selectedCutVideo(props.slots[index]), right = selectedCutVideo(props.slots[index + 1]);
    return <>
        <button className={button + " flex items-center justify-center gap-1"} type="button" onClick={() => setOpen(true)} data-studio-cut-review>
            <Scissors className="size-3.5" aria-hidden /> {t("cutpoint.title")}
        </button>
        <Modal open={open} title={t("cutpoint.title")} footer={null} width={850} onCancel={() => setOpen(false)}>
            {open && <>
                <p className="mb-3 text-xs leading-relaxed text-muted-foreground">{t("cutpoint.scope")}</p>
                <label className="mb-3 flex items-center gap-2 text-xs">{t("cutpoint.pair")}
                    <select className="rounded border border-border bg-background px-2 py-1" value={index} onChange={e => setPick(Number(e.target.value))}>
                        {segments.slice(1).map((seg, i) => <option key={seg.id} value={i}>Clip {i + 1} → Clip {i + 2}</option>)}
                    </select>
                </label>
                <CutPair key={JSON.stringify([segments[index]?.id, segments[index + 1]?.id, left?.nodeId, left?.id, left?.storageKey, left?.generationLogId, right?.nodeId, right?.id, right?.storageKey, right?.generationLogId])} {...props} index={index} />
            </>}
        </Modal>
    </>;
}
