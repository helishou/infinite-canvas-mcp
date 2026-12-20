import { useEffect, useRef, useState } from "react";
import { Button, Modal } from "antd";
import { AudioLines } from "lucide-react";
import { useTranslation } from "react-i18next";
import { backendMediaUrl, request } from "@/services/backend-api";
import { dialoguePlaybackRange, dialogueLineWindow, type TimeWindow } from "./studio-dialogue-playback";

type PlanLine = {
    id: string;
    text: string;
    expectedStart: number | null;
    expectedEnd: number | null;
    shotStart?: number;
    shotEnd?: number;
    crossBoundary?: boolean;
};

type AuditLine = PlanLine & {
    status: "matched" | "suspected_omission" | "suspected_truncation" | "timing_mismatch" | "inconclusive";
    heardStart: number | null;
    heardEnd: number | null;
    heardText: string;
    reviewCues?: { kind: "intra_line_gap"; start: number; end: number }[];
    message: string;
};

type AuditReport = {
    status: "matched" | "review" | "inconclusive" | "no_dialogue";
    lines: AuditLine[];
    note: string;
    unmatchedSpeech?: (TimeWindow & { text: string })[];
};

type AuditResponse = {
    ok: true;
    state: "pending" | "ready" | "unavailable";
    message: string;
    taskId?: string;
    storageKey?: string;
    generationLogId?: string;
    sourceHash?: string;
    revision?: number;
    plan?: PlanLine[];
    report?: AuditReport;
};

type Clip = { targetId: string; storageKey: string; generationLogId?: string; label: string };

const lineLabels: Record<AuditLine["status"], string> = {
    matched: "转录相符", suspected_omission: "疑似漏台词", suspected_truncation: "疑似截断",
    timing_mismatch: "时窗偏差", inconclusive: "待复听",
};
const reportLabels: Record<AuditReport["status"], string> = {
    matched: "dialogueAudit.matched", review: "dialogueAudit.review", inconclusive: "dialogueAudit.inconclusive", no_dialogue: "dialogueAudit.noDialogue",
};
const fmtTime = (time: number | null) => time == null ? "—" : `${time.toFixed(1)} 秒`;
const keyFor = (ep: string, clip: Clip | undefined, sourceHash?: string, revision?: number) =>
    clip ? JSON.stringify([ep, clip.targetId, clip.storageKey, clip.generationLogId || "", sourceHash ? ["hash", sourceHash] : ["revision", revision ?? null]]) : "";
const delay = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(id); reject(signal.reason); };
    const id = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
});

export function StudioDialogueAudit({ episodeId, clip, pausePreview, sourceHash, revision }: {
    episodeId: string; clip?: Clip; pausePreview?: () => void; sourceHash?: string; revision?: number;
}) {
    const { t } = useTranslation();
    const activeRun = useRef<AbortController | null>(null);
    const video = useRef<HTMLVideoElement>(null);
    const playback = useRef<{ range: TimeWindow; frame?: number } | null>(null);
    const [opened, setOpened] = useState<Clip>();
    const [openedKey, setOpenedKey] = useState<string | null>(null);
    const [status, setStatus] = useState("");
    const [plan, setPlan] = useState<PlanLine[]>();
    const [report, setReport] = useState<AuditReport>();
    const [playbackError, setPlaybackError] = useState("");
    const [error, setError] = useState("");
    const clipKey = keyFor(episodeId, clip, sourceHash, revision);
    const changed = Boolean(opened && clipKey !== openedKey);
    useEffect(() => () => {
        activeRun.current?.abort();
        clearPlayback();
    }, []);
    useEffect(() => {
        if (changed) {
            activeRun.current?.abort();
            video.current?.pause();
            clearPlayback();
            setOpenedKey(null);
        }
    }, [changed]);

    function close() {
        activeRun.current?.abort();
        video.current?.pause();
        setOpened(undefined);
        setOpenedKey(null);
        clearPlayback();
        setPlaybackError("");
        setPlan(undefined);
        setReport(undefined);
        setError("");
        setStatus("");
    }

    async function start() {
        if (!clip || (activeRun.current && !activeRun.current.signal.aborted)) return;
        pausePreview?.();
        setOpened(clip);
        setOpenedKey(clipKey);
        clearPlayback();
        setPlaybackError("");
        setPlan(undefined);
        setReport(undefined);
        setError("");
        setStatus("正在识别这版成片的对白…");
        const run = new AbortController();
        activeRun.current = run;
        const opts = { signal: run.signal };
        const path = `/drama/episodes/${encodeURIComponent(episodeId)}/clips/${encodeURIComponent(clip.targetId)}/dialogue-audit`;
        try {
            const accept = (result: AuditResponse) => {
                if (run.signal.aborted) return false;
                if (result.storageKey !== clip.storageKey || (result.generationLogId || "") !== (clip.generationLogId || "")
                    || (sourceHash ? result.sourceHash !== sourceHash : revision != null && result.revision !== revision)) {
                    setPlan(undefined);
                    setReport(undefined);
                    setStatus("");
                    setError(t("dialogueAudit.receiptMismatch"));
                    return false;
                }
                if (result.plan !== undefined) setPlan(result.plan);
                setStatus(result.message || "");
                return true;
            };
            let result = await request<AuditResponse>("POST", path, { storageKey: clip.storageKey, generationLogId: clip.generationLogId || "" }, opts);
            if (!accept(result)) return;
            const deadline = Date.now() + 5 * 60_000;
            let interval = 900;
            while (result.state === "pending" && !run.signal.aborted) {
                if (!result.taskId) throw new Error("识别任务未返回编号");
                if (Date.now() > deadline) throw new Error("识别还未结束。关闭后可再次打开核对原任务。");
                await delay(interval, run.signal);
                const query = new URLSearchParams({ storageKey: clip.storageKey, generationLogId: clip.generationLogId || "", taskId: result.taskId });
                result = await request<AuditResponse>("GET", `${path}?${query}`, undefined, opts);
                if (!accept(result)) return;
                interval = Math.min(5_000, Math.round(interval * 1.5));
            }
            if (!run.signal.aborted) setReport(result.report);
        } catch (err) {
            if (!run.signal.aborted) {
                setStatus("");
                setError(err instanceof Error ? err.message : "暂时无法核对这版成片");
            }
        } finally {
            if (activeRun.current === run) {
                activeRun.current = null;
            }
        }
    }

    function clearPlayback() {
        if (playback.current?.frame !== undefined) cancelAnimationFrame(playback.current.frame);
        playback.current = null;
    }

    function enforcePlaybackEnd(media: HTMLVideoElement) {
        const current = playback.current;
        if (!current || media.seeking || media.currentTime < current.range.end) return;
        clearPlayback();
        media.pause();
        if (!media.ended && media.currentTime > current.range.end) media.currentTime = current.range.end;
    }

    function watchPlayback(media: HTMLVideoElement) {
        const current = playback.current;
        if (!current || current.frame !== undefined) return;
        current.frame = requestAnimationFrame(() => {
            current.frame = undefined;
            if (playback.current !== current) return;
            enforcePlaybackEnd(media);
            if (!media.paused) watchPlayback(media);
        });
    }

    function listen(window: TimeWindow) {
        const media = video.current;
        const range = media && dialoguePlaybackRange(window, media.duration);
        clearPlayback();
        if (!media || !range) {
            setPlaybackError(t("dialogueAudit.playbackUnavailable"));
            return;
        }
        const current = { range };
        playback.current = current;
        setPlaybackError("");
        try {
            media.currentTime = range.start;
            void media.play().then(() => {
                if (playback.current === current) watchPlayback(media);
            }, () => {
                if (playback.current !== current) return;
                clearPlayback();
                setPlaybackError(t("dialogueAudit.playbackUnavailable"));
            });
        } catch {
            clearPlayback();
            setPlaybackError(t("dialogueAudit.playbackUnavailable"));
        }
    }

    const displayLines = report?.lines ?? plan?.map(line => ({ ...line, status: undefined, heardStart: null, heardEnd: null,
        heardText: "", reviewCues: undefined, message: "" }));

    return (
        <>
            <button type="button" disabled={!clip} onClick={() => void start()}
                className="flex h-8 w-full items-center justify-center gap-1 rounded-md border border-border text-[11px] text-muted-foreground transition hover:bg-muted disabled:opacity-40"
                data-studio-dialogue-audit title={t(clip ? "dialogueAudit.description" : "dialogueAudit.selectClip")}>
                <AudioLines className="size-3.5 shrink-0" aria-hidden /> {t("dialogueAudit.title")}
            </button>
            <Modal open={Boolean(opened)} onCancel={close} title={`${t("dialogueAudit.title")} · ${opened?.label || ""}`} footer={null} width={670} destroyOnHidden>
                <p className="mb-3 text-xs leading-relaxed text-muted-foreground">{t("dialogueAudit.scope")}</p>
                {opened && (changed
                    ? <div className="space-y-2">
                        <p role="status" className="text-sm text-muted-foreground">{t("dialogueAudit.staleVersion")}</p>
                        <Button size="small" disabled={!clip} onClick={() => void start()}>{t("dialogueAudit.recheckCurrent")}</Button>
                    </div>
                    : <div className="space-y-3">
                        <video ref={video} src={backendMediaUrl(opened.storageKey)} controls playsInline preload="metadata"
                            className="mx-auto max-h-52 w-full rounded-md bg-black" aria-label={t("dialogueAudit.player")}
                             onPlay={event => watchPlayback(event.currentTarget)}
                             onTimeUpdate={event => enforcePlaybackEnd(event.currentTarget)}
                             onSeeked={event => {
                                 const range = playback.current?.range;
                                 const time = event.currentTarget.currentTime;
                                 if (range && (time + 0.1 < range.start || time > range.end)) clearPlayback();
                             }}
                             onEnded={clearPlayback} onError={() => {
                                 clearPlayback();
                                 setPlaybackError(t("dialogueAudit.playbackUnavailable"));
                             }} />
                        {playbackError ? <p role="alert" className="text-sm text-destructive">{playbackError}</p> : null}
                        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
                        {status ? <p role="status" className="text-sm text-muted-foreground">{status}</p> : null}
                        {displayLines && (
                            <section aria-label="逐句核对" className="space-y-2">
                                <div className="text-sm font-semibold">{t(report ? reportLabels[report.status] : displayLines.length ? "dialogueAudit.planned" : "dialogueAudit.noDialogue")}</div>
                                {report?.note ? <p className="text-xs text-muted-foreground">{report.note}</p> : null}
                                {report?.status === "no_dialogue" ? <p className="text-xs text-muted-foreground">{t("dialogueAudit.noDialogueCaveat")}</p> : null}
                                {report?.unmatchedSpeech?.map((cue, index) => (
                                    <div key={index} className="flex items-center justify-between gap-2 rounded bg-muted/60 px-2 py-1 text-xs">
                                        <p className="min-w-0 break-words">{t("dialogueAudit.unmatchedSpeech", { start: cue.start.toFixed(2), end: cue.end.toFixed(2) })}：{cue.text}</p>
                                        <Button size="small" onClick={() => listen(cue)}>{t("dialogueAudit.listenGap")}</Button>
                                    </div>
                                ))}
                                <ol className="max-h-72 space-y-1.5 overflow-y-auto">
                                    {displayLines.map((line, index) => {
                                        const window = dialogueLineWindow(line);
                                        return (
                                            <li key={line.id || index} className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2 rounded-md border border-border px-2 py-1.5">
                                                <div className="min-w-0 space-y-0.5">
                                                    <p className="break-words text-sm">{line.text}</p>
                                                    <p className="text-xs text-muted-foreground">
                                                        {line.status ? <>{lineLabels[line.status]} · </> : null}
                                                        {line.expectedStart != null || line.expectedEnd != null
                                                            ? [t("dialogueAudit.plannedWindow"), fmtTime(line.expectedStart) + "–" + fmtTime(line.expectedEnd)].join(" ")
                                                            : line.shotStart != null && line.shotEnd != null
                                                                ? [t("dialogueAudit.shotWindow"), fmtTime(line.shotStart) + "–" + fmtTime(line.shotEnd)].join(" ") : t("dialogueAudit.noTimeAnchor")}
                                                        {line.heardStart != null ? <> · {t("dialogueAudit.transcriptWindow")} {fmtTime(line.heardStart)}–{fmtTime(line.heardEnd)}</> : null}
                                                    </p>
                                                    {!line.status && line.crossBoundary ? <p className="text-xs text-muted-foreground">{t("dialogueAudit.crossBoundary")}</p> : null}
                                                    {line.heardText && line.status !== "matched" ? <p className="break-words text-xs text-muted-foreground">识别：{line.heardText}</p> : null}
                                                    {line.status !== "matched" && line.message ? <p className="text-xs text-muted-foreground">{line.message}</p> : null}
                                                </div>
                                                <Button size="small" autoInsertSpace={false} aria-label={t("dialogueAudit.listen")}
                                                    disabled={!window} onClick={() => window && listen(window)}>{t("dialogueAudit.listen")}</Button>
                                                {line.reviewCues?.map(cue => (
                                                    <div key={`${cue.kind}:${cue.start}:${cue.end}`} className="col-span-2 flex items-center justify-between gap-2 rounded bg-muted/60 px-2 py-1 text-xs">
                                                        <p className="text-muted-foreground">{t("dialogueAudit.intraLineGap", { start: cue.start.toFixed(2), end: cue.end.toFixed(2) })}</p>
                                                        <Button size="small" onClick={() => listen(cue)}>{t("dialogueAudit.listenGap")}</Button>
                                                    </div>
                                                ))}
                                            </li>
                                        );
                                    })}
                                </ol>
                            </section>
                        )}
                    </div>)}
            </Modal>
        </>
    );
}
