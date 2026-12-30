import { useEffect, useRef, useState } from "react";
import { nanoid } from "nanoid";
import { App, Button, Modal } from "antd";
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

export type DialogueAuditAssessment = {
    state: "not_checked" | "insufficient" | "asr_review" | "asr_matched" | "no_dialogue_detected" | "verified_no_audio";
    humanListening: boolean;
    source: "none" | "asr" | "ffprobe";
    listenedIssueCount?:number; allIssuesReviewed?:boolean;
};
export type DialogueAuditIssue = {
    id?:string; reviewed?: {decision:"confirmed"|"false_positive"|"uncertain";reviewedAt:string;source?:"human_listening_review"};
    kind: "missing_audio" | "omission" | "truncation" | "timing" | "gap" | "extra_speech" | "repeated_speech" | "action_readout" | "uncertain_speech";
    certainty: "confirmed" | "suspected" | "insufficient";
    start: number | null; end: number | null; lineId?: string; text?: string; expectedText?: string; message: string;
};
export type AuditReport = {
    status: "matched" | "review" | "inconclusive" | "no_dialogue";
    lines: AuditLine[];
    note: string;
    unmatchedSpeech?: (TimeWindow & { text: string })[];
    assessment?: DialogueAuditAssessment;
    issues?: DialogueAuditIssue[];
};

type AuditResponse = {
    ok: true;
    state: "pending" | "ready" | "unavailable";
    message: string;
    taskId?: string;
    storageKey?: string;
    generationLogId?: string;
    verifiedSha256?:string;
    sourceHash?: string;
    revision?: number;
    plan?: PlanLine[];
    report?: AuditReport;
    reason?: string;
};

type Clip = { targetId: string; storageKey: string; generationLogId?: string; label: string };

const lineLabels: Record<AuditLine["status"], string> = {
    matched: "转录相符", suspected_omission: "疑似漏台词", suspected_truncation: "疑似截断",
    timing_mismatch: "时窗偏差", inconclusive: "待复听",
};
const reportLabels: Record<AuditReport["status"], string> = {
    matched: "dialogueAudit.matched", review: "dialogueAudit.review", inconclusive: "dialogueAudit.inconclusive", no_dialogue: "dialogueAudit.noDialogue",
};
/** Return only a measured replay window. Never invent a timestamp for missing evidence. */
export function dialogueIssueWindow(issue: DialogueAuditIssue): TimeWindow | undefined {
    return issue.start != null && issue.end != null && Number.isFinite(issue.start) && Number.isFinite(issue.end) && issue.start >= 0 && issue.end > issue.start
        ? {start: issue.start, end: issue.end} : undefined;
}
export function DialogueIssueList({report, onListen, disabled, onReview}: {report?:AuditReport; onListen:(window:TimeWindow)=>void;disabled?:boolean;onReview?:(issue:DialogueAuditIssue,decision:NonNullable<DialogueAuditIssue["reviewed"]>["decision"])=>void}) {
    const {t}=useTranslation();
    if (!report) return null;
    if (report.issues == null) return <>{report.unmatchedSpeech?.map((cue,i)=><div key={i} className="flex items-center justify-between gap-2 rounded bg-muted/60 px-2 py-1 text-xs">
        <p className="min-w-0 break-words">{t("dialogueAudit.unmatchedSpeech",{start:cue.start.toFixed(2),end:cue.end.toFixed(2)})}：{cue.text}</p>
        <Button size="small" disabled={disabled} onClick={()=>onListen(cue)}>{t("dialogueAudit.listenGap")}</Button>
    </div>)}</>;
    return <div className="space-y-1" data-studio-dialogue-issues>
        {report.assessment&&<p className="text-xs text-muted-foreground">{t("qualityReview.audio."+report.assessment.state)} · {t(report.assessment.humanListening?"qualityReview.someHumanListening":"qualityReview.notHumanListening")}</p>}
        {report.issues.map((issue,i)=>{
            const window=dialogueIssueWindow(issue);
            return <div key={i} className="flex items-start justify-between gap-2 rounded bg-muted/60 px-2 py-1 text-xs">
                <div className="min-w-0 break-words"><p>{t("qualityReview.certainty."+issue.certainty)} · {t("qualityReview.issue."+issue.kind)}{window&&` · ${window.start.toFixed(2)}–${window.end.toFixed(2)}s`}</p>
                    <p className="text-muted-foreground">{issue.message}</p>
                    {issue.expectedText&&<p>{t("qualityReview.expected")}: {issue.expectedText}</p>}
                    {issue.text&&<p>{t("qualityReview.observed")}: {issue.text}</p>}
                    {issue.reviewed&&<p>{t("qualityReview.reviewRecorded")}: {t("qualityReview.reviewDecision."+issue.reviewed.decision)}</p>}
                    {onReview&&issue.id&&window&&<div className="mt-1 flex flex-wrap gap-1">
                        {(["confirmed","false_positive","uncertain"] as const).map(decision=><Button key={decision} size="small" disabled={disabled} onClick={()=>onReview(issue,decision)}
                            aria-pressed={issue.reviewed?.decision===decision}>{t("qualityReview.reviewDecision."+decision)}</Button>)}
                    </div>}

                </div>
                {window&&<Button size="small" disabled={disabled} onClick={()=>onListen(window)}>{t("dialogueAudit.listen")}</Button>}
            </div>;
        })}
    </div>;
}
const fmtTime = (time: number | null) => time == null ? "—" : `${time.toFixed(1)} 秒`;
// A source hash identifies the actual dialogue. Workflow-only edits can advance
// the production revision without invalidating playback evidence.
export const dialogueSourceMatches = (expectedHash: string | undefined, expectedRevision: number | undefined,
    receipt: { sourceHash?: string; revision?: number }) =>
    expectedHash ? receipt.sourceHash === expectedHash : expectedRevision == null || receipt.revision === expectedRevision;
const keyFor = (ep: string, clip: Clip | undefined, sourceHash?: string, revision?: number) =>
    clip ? JSON.stringify([ep, clip.targetId, clip.storageKey, clip.generationLogId || "", sourceHash ? ["hash", sourceHash] : ["revision", revision ?? null]]) : "";
const delay = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(id); reject(signal.reason); };
    const id = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
});

export type StudioAuditClip = { targetId: string; storageKey: string; generationLogId?: string; label: string };

export function StudioDialogueAudit({ episodeId, clip, pausePreview, sourceHash, revision, clips, finalKey, onLocateSegment, formalTargetIds, dramaId, onRepairQueued }: {
    episodeId: string; clip?: Clip; pausePreview?: () => void; sourceHash?: string; revision?: number;
    clips?: StudioAuditClip[]; finalKey?: string; onLocateSegment?: (targetId: string) => void; formalTargetIds?: readonly string[]; dramaId?: string | null; onRepairQueued?: () => void;
}) {
    if (clips !== undefined) return <StudioEpisodeDialogueAudit episodeId={episodeId} clips={clips} finalKey={finalKey}
        pausePreview={pausePreview} sourceHash={sourceHash} revision={revision} onLocateSegment={onLocateSegment} formalTargetIds={formalTargetIds} dramaId={dramaId} onRepairQueued={onRepairQueued} />;
    return <StudioSingleDialogueAudit {...{ episodeId, clip, pausePreview, sourceHash, revision }} />;
}

function StudioSingleDialogueAudit({ episodeId, clip, pausePreview, sourceHash, revision }: {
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
    const [archiveBlocked, setArchiveBlocked] = useState(false);
    const [verifiedSha,setVerifiedSha]=useState<string>();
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
        setArchiveBlocked(false);
        setVerifiedSha(undefined);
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
        setArchiveBlocked(false);
        setVerifiedSha(undefined);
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
                    || !dialogueSourceMatches(sourceHash, revision, result)) {
                    setPlan(undefined);
                    setReport(undefined);
                    setStatus("");
                    setError(t("dialogueAudit.receiptMismatch"));
                    return false;
                }
                const blocked = ["archive_missing", "archive_changed"].includes(result.reason || "");
                setArchiveBlocked(blocked);
                setVerifiedSha(!blocked&&result.state==="ready"?result.verifiedSha256:undefined);
                if (blocked) {
                    video.current?.pause();
                    clearPlayback();
                    setReport(undefined);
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
            if (!run.signal.aborted) setReport(["archive_missing", "archive_changed"].includes(result.reason || "") ? undefined : result.report);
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
        if (archiveBlocked) return;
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
                        {!archiveBlocked && <video key={verifiedSha||opened.storageKey} ref={video} src={backendMediaUrl(opened.storageKey)+(verifiedSha?`&reviewSha256=${verifiedSha}`:"")} controls playsInline preload="metadata"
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
                             }} />}
                        {playbackError ? <p role="alert" className="text-sm text-destructive">{playbackError}</p> : null}
                        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
                        {status ? <p role="status" className="text-sm text-muted-foreground">{status}</p> : null}
                        {displayLines && (
                            <section aria-label="逐句核对" className="space-y-2">
                                <div className="text-sm font-semibold">{t(report ? reportLabels[report.status] : displayLines.length ? "dialogueAudit.planned" : "dialogueAudit.noDialogue")}</div>
                                {report?.note ? <p className="text-xs text-muted-foreground">{report.note}</p> : null}
                                {report?.status === "no_dialogue" ? <p className="text-xs text-muted-foreground">{t("dialogueAudit.noDialogueCaveat")}</p> : null}
                                <DialogueIssueList report={report} onListen={listen} disabled={archiveBlocked} />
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
                                                    disabled={!window || archiveBlocked} onClick={() => window && listen(window)}>{t("dialogueAudit.listen")}</Button>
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

export type EpisodeSegmentAudit = {
    targetId: string; storageKey: string; generationLogId?: string; verifiedSha256?:string;reviewBasis?:string;
    plan: PlanLine[]; report?: AuditReport; segmentNumber?: number; reason?: string; affectedTargetIds?: string[]; repairEvidence?: {taskId:string;evidenceToken:string};
};
export type EpisodeAuditResponse = {
    canStart?: boolean;
    ok: true;
    state: "pending" | "ready" | "unavailable";
    message: string;
    taskId?: string;
    progress?: number;
    total?: number;
    completed?: number;
    sourceHash?: string;
    revision?: number;
    segments: EpisodeSegmentAudit[];
    technical?: {state:"recorded"|"legacy"|"inconsistent"|"verified";width?:number;height?:number;durationMs?:number;hasAudio?:boolean};
};

/** Both final review and the dedicated dialogue audit record exactly the
 * existing listened-issue receipt, never request another transcription. */
export function recordDialogueListeningReview(episodeId:string,targetId:string,taskId:string,reviewBasis:string,issueId:string,decision:NonNullable<DialogueAuditIssue["reviewed"]>["decision"]) {
    return request("POST",`/drama/episodes/${encodeURIComponent(episodeId)}/clips/${encodeURIComponent(targetId)}/dialogue-audit/review`,
        {taskId,reviewBasis,issueId,decision,operationId:nanoid()});
}

/** Distinguish actual dialogue issues from unverified or intentionally silent rows. */
export function dialogueAuditRowState(segment: EpisodeSegmentAudit) {
    if (segment.reason || !segment.report) return "unverified";
    if (segment.report.status === "no_dialogue") return "no_dialogue";
    return segment.report.status === "matched" ? "matched" : "review";
}

export function dialogueAuditRepairTarget(segment: EpisodeSegmentAudit, formalTargetIds: readonly string[], mode: "segments" | "final"): string | undefined {
    const state = dialogueAuditRowState(segment);
    return mode === "segments" && (state === "review" || state === "unverified")
        && segment.targetId && formalTargetIds.filter(id => id === segment.targetId).length === 1
        ? segment.targetId : undefined;
}

/** One batch transcription for the whole episode; results are grouped by take with jump-to-listen cues. */
export function StudioEpisodeDialogueAudit({ episodeId, clips, pausePreview, sourceHash, revision, finalKey, onLocateSegment, formalTargetIds, dramaId, onRepairQueued }: {
    episodeId: string; clips: StudioAuditClip[]; pausePreview?: () => void; sourceHash?: string; revision?: number; finalKey?: string; onLocateSegment?: (targetId: string) => void; formalTargetIds?: readonly string[]; dramaId?: string | null; onRepairQueued?: () => void;
}) {
    const { t } = useTranslation();
    const { modal, message: toast } = App.useApp();
    const [technical,setTechnical]=useState<EpisodeAuditResponse["technical"]>();
    const repairing = useRef(new Set<string>());
    const runRef = useRef<AbortController | null>(null);
    const video = useRef<HTMLVideoElement>(null);
    const playback = useRef<{ range: TimeWindow; frame?: number } | null>(null);
    const pendingListen = useRef<TimeWindow | null>(null);
    const [opened, setOpened] = useState(false);
    const [receiptRevision, setReceiptRevision] = useState<number>();
    const [receiptTask,setReceiptTask]=useState<string>();
    const [reviewing,setReviewing]=useState(false);
    const reviewingRef=useRef(false);
    const liveRevision = useRef(revision); liveRevision.current = revision;
    const repairCurrent = revision != null && receiptRevision === revision;
    const [mode, setMode] = useState<"segments" | "final">("segments");
    const [openedKey, setOpenedKey] = useState<string | null>(null);
    const scopeKey = (m: "segments" | "final") => JSON.stringify([episodeId, sourceHash ? ["hash", sourceHash] : ["revision", revision ?? null], clips.map(c => [c.targetId, c.storageKey, c.generationLogId || ""]), m, m === "final" ? finalKey : null]);
    const changed = opened && openedKey !== scopeKey(mode);
    const liveScope = useRef(""); liveScope.current = scopeKey(mode);
    useEffect(() => {
        if (!changed) return;
        runRef.current?.abort();
        video.current?.pause();
        clearPlayback();
        pendingListen.current = null;
        setOpenedKey(null);
        setActiveKey("");
        setState(undefined);
        setSegments([]);
        setTechnical(undefined);
        setMessage("");
        setError(t("dialogueAudit.receiptMismatch"));
    }, [changed]);
    const [state, setState] = useState<EpisodeAuditResponse["state"]>();
    const [message, setMessage] = useState("");
    const [progress, setProgress] = useState(0);
    const [completed, setCompleted] = useState(0);
    const [total, setTotal] = useState(clips.length);
    const [segments, setSegments] = useState<EpisodeSegmentAudit[]>([]);
    const [error, setError] = useState("");
    const [onlyIssues, setOnlyIssues] = useState(false);
    const [activeKey, setActiveKey] = useState("");
    const [playbackError, setPlaybackError] = useState("");

    useEffect(() => () => {
        runRef.current?.abort();
        clearPlayback();
    }, []);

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

    function seekAndPlay(window: TimeWindow) {
        const media = video.current;
        const range = media && dialoguePlaybackRange(window, media.duration);
        clearPlayback();
        if (!media || !range) {
            setPlaybackError(t("dialogueAudit.playbackUnavailable"));
            return;
        }
        playback.current = { range };
        setPlaybackError("");
        media.currentTime = range.start;
        void media.play().then(() => {
            if (playback.current?.range === range) watchPlayback(media);
        }, () => {
            clearPlayback();
            setPlaybackError(t("dialogueAudit.playbackUnavailable"));
        });
    }

    function listen(window: TimeWindow, storageKey: string) {
        if (changed || !storageKey || segments.some(seg => seg.storageKey === storageKey && ["archive_missing", "archive_changed"].includes(seg.reason || ""))) return;
        if (activeKey !== storageKey || !video.current?.readyState) {
            pendingListen.current = window;
            clearPlayback();
            setActiveKey(storageKey);
            return;
        }
        seekAndPlay(window);
    }

    function close() {
        runRef.current?.abort();
        video.current?.pause();
        setOpened(false);
        setOpenedKey(null);
        clearPlayback();
        pendingListen.current = null;
        setActiveKey("");
        setPlaybackError("");
        setError("");
        setMessage("");
        setSegments([]);
        setState(undefined);
        setTechnical(undefined);
        setOnlyIssues(false);
    }

    async function start(nextMode: "segments" | "final" = "segments", selectedClips: StudioAuditClip[] = clips) {
        if ((nextMode === "segments" ? !selectedClips.length : !finalKey) || (runRef.current && !runRef.current.signal.aborted)) return;
        pausePreview?.();
        setOpened(true);
        setMode(nextMode);
        setTechnical(undefined);
        setOpenedKey(scopeKey(nextMode));
        setReceiptRevision(undefined);
        setReceiptTask(undefined);
        setSegments([]);
        video.current?.pause();
        clearPlayback();
        pendingListen.current = null;
        setActiveKey("");
        setError("");
        setOnlyIssues(false);
        setMessage(nextMode === "final" ? "正在核对整集 MP4 原声…" : "正在核对采用的分段成片…");
        setState("pending");
        const run = new AbortController();
        runRef.current = run;
        const path = `/drama/episodes/${encodeURIComponent(episodeId)}/${nextMode === "final" ? "final-dialogue-audit" : "dialogue-audit"}`;
        try {
            const accept = (result: EpisodeAuditResponse) => {
                if (run.signal.aborted) return false;
                if (!dialogueSourceMatches(sourceHash, revision, result)
                    || (nextMode === "final" ? result.segments.some(seg => seg.storageKey !== finalKey)
                        : result.segments.some(seg => seg.report && !selectedClips.some(clip => clip.targetId === seg.targetId && clip.storageKey === seg.storageKey && (clip.generationLogId || "") === (seg.generationLogId || ""))))) {
                    setSegments([]);
                    setOpenedKey(null);
                    setActiveKey("");
                    setError(t("dialogueAudit.receiptMismatch"));
                    setState(undefined);
                    return false;
                }
                setReceiptRevision(result.revision);
                setReceiptTask(result.taskId);
                setState(result.state);
                setMessage(result.message || "");
                setTotal(result.total ?? clips.length);
                setCompleted(result.completed ?? 0);
                setProgress(result.progress ?? 0);
                setSegments(result.segments || []);
                setTechnical(result.technical);
                const invalidKeys = new Set(result.segments.filter(seg => ["archive_missing", "archive_changed"].includes(seg.reason || "")).map(seg => seg.storageKey));
                if (activeKey && invalidKeys.has(activeKey)) {
                    video.current?.pause();
                    clearPlayback();
                    pendingListen.current = null;
                }
                setActiveKey(current => {
                    if (current && !invalidKeys.has(current)) return current;
                    return result.segments.find(seg => seg.storageKey && !invalidKeys.has(seg.storageKey) && seg.reason !== "not_requested")?.storageKey || "";
                });
                return true;
            };
            const entries = selectedClips.map(clip => ({ targetId: clip.targetId, storageKey: clip.storageKey, generationLogId: clip.generationLogId || "" }));
            // A completed or in-flight auto audit is already a durable receipt.
            // Opening the final review reads that receipt before offering a manual start.
            let result = nextMode === "final"
                ? await request<EpisodeAuditResponse>("GET", `${path}?${new URLSearchParams({ storageKey: finalKey || "" })}`, undefined, { signal: run.signal })
                : await request<EpisodeAuditResponse>("POST", path, { entries }, { signal: run.signal });
            if (nextMode === "final" && result.canStart) {
                result = await request<EpisodeAuditResponse>("POST", path, { storageKey: finalKey }, { signal: run.signal });
            }
            if (!accept(result)) return;
            const deadline = Date.now() + 10 * 60_000;
            let interval = 1200;
            while (result.state === "pending" && !run.signal.aborted) {
                if (Date.now() > deadline) throw new Error("整集识别还未结束。关闭后可再次打开继续读取同一任务。");
                await delay(interval, run.signal);
                const query = new URLSearchParams(result.taskId ? { taskId: result.taskId } : {});
                result = await request<EpisodeAuditResponse>("GET", `${path}?${query}`, undefined, { signal: run.signal });
                if (!accept(result)) return;
                interval = Math.min(3000, Math.round(interval * 1.3));
            }
        } catch (err) {
            if (!run.signal.aborted) {
                setState(undefined);
                setError(err instanceof Error ? err.message : "暂时无法核对这版整集");
            }
        } finally {
            if (runRef.current === run) runRef.current = null;
        }
    }

    async function reviewIssue(segment:EpisodeSegmentAudit,issue:DialogueAuditIssue,decision:NonNullable<DialogueAuditIssue["reviewed"]>["decision"]){
        if(changed||!repairCurrent||mode!=="segments"||state!=="ready"||!receiptTask||!segment.reviewBasis||!issue.id||reviewingRef.current)return;
        const scope=liveScope.current,rev=liveRevision.current;
        const taskId=receiptTask;
        const path=`/drama/episodes/${encodeURIComponent(episodeId)}`;
        reviewingRef.current=true;setReviewing(true);
        try {
            await recordDialogueListeningReview(episodeId,segment.targetId,taskId,segment.reviewBasis,issue.id,decision);
            // Read the original audit receipt. A listening mark must never create a generation or transcription task.
            const updated=await request<EpisodeAuditResponse>("GET",`${path}/dialogue-audit?${new URLSearchParams({taskId})}`);
            if(liveScope.current!==scope||liveRevision.current!==rev||updated.taskId!==taskId||!dialogueSourceMatches(sourceHash,revision,updated))return;
            if(updated.segments.some(seg=>seg.report&&!clips.some(clip=>clip.targetId===seg.targetId&&clip.storageKey===seg.storageKey&&(clip.generationLogId||"")===(seg.generationLogId||""))))return;
            setSegments(updated.segments);setReceiptRevision(updated.revision);
            toast.success(t("qualityReview.reviewRecorded"));
            window.dispatchEvent(new CustomEvent("studio-quality-review-marked",{detail:episodeId}));
        } catch(error) {
            toast.error(error instanceof Error?error.message:t("qualityReview.reviewFailed"));
        } finally {reviewingRef.current=false;setReviewing(false);}
    }

    function confirmRepair(segment: EpisodeSegmentAudit) {
        const evidence=segment.repairEvidence;
        if (!dramaId || changed || !repairCurrent || state!=="ready" || mode!=="segments" || !evidence || repairing.current.has(segment.targetId)) return;
        const target=segment.targetId;
        if (!dialogueAuditRepairTarget(segment,formalTargetIds ?? clips.map(item=>item.targetId),mode)) return;
        repairing.current.add(target);
        const authorizedScope=liveScope.current, authorizedRevision=liveRevision.current;
        modal.confirm({
            title: "仅重新生成这一段？",
            content: `已定位 ${labelOf(target)} 的对白疑点。请先复听；重新生成按当前已保存的提示词与参考图执行，可能产生新费用。原选定成片仍保留，其他段不重跑，整剧人工暂停不解除。`,
            okText: "确认返修本段", cancelText: "取消",
            onCancel:()=>{repairing.current.delete(target);},
            onOk: async()=>{
                try {
                    if (liveScope.current!==authorizedScope || liveRevision.current!==authorizedRevision) throw new Error("核对范围已经变化，请重新核对");
                    await request("POST",`/drama/${encodeURIComponent(dramaId)}/pipeline/segments/generate`,{episodeId,segmentIds:[target],dialogueRepair:evidence});
                    toast.success("本段返修请求已提交，可在队列查看");
                    close(); onRepairQueued?.(); onLocateSegment?.(target);
                } catch(err) {toast.error(err instanceof Error ? err.message : "本段返修未提交");}
                finally {repairing.current.delete(target);}
            },
        });
    }

    const labelOf = (targetId: string) => clips.find(item => item.targetId === targetId)?.label || "剧情段";
    const matchedCount = segments.filter(item => dialogueAuditRowState(item) === "matched").length;
    const issueCount = segments.filter(item => dialogueAuditRowState(item) === "review").length;
    const noDialogueCount = segments.filter(item => dialogueAuditRowState(item) === "no_dialogue").length;
    const unverifiedCount = Math.max(0, total - matchedCount - issueCount - noDialogueCount);
    const shown = changed ? [] : onlyIssues ? segments.filter(item => ["review", "unverified"].includes(dialogueAuditRowState(item))) : segments;
    const activeDigest=segments.find(seg=>seg.storageKey===activeKey)?.verifiedSha256;
    const blockedKeys = new Set(segments.filter(seg => ["archive_changed", "archive_missing"].includes(seg.reason || "")).map(seg=>seg.storageKey));
    const healthyClips = clips.filter(clip => !blockedKeys.has(clip.storageKey));
    const canCheckHealthy = !changed && mode === "segments" && state === "unavailable" && healthyClips.length > 0 && healthyClips.length < clips.length;
    const reasons: Record<string, string> = { not_requested: "未选入本次核对", missing_selection: "无采用成片", archive_missing: "归档不可读取", archive_changed: "归档字节已变化，旧核对失效", no_plan: "缺少正式镜头", no_dialogue: "无正式对白，未转录", cross_boundary: "对白跨段，单段无法核实", missing_transcript: "缺少词级转录证据" };

    return (
        <>
            <button type="button" onClick={() => void start()} disabled={!clips.length}
                className="flex h-8 w-full items-center justify-center gap-1 rounded-md border border-border text-[11px] text-muted-foreground transition hover:bg-muted disabled:opacity-40"
                data-studio-dialogue-audit title={t("dialogueAudit.title") + "：分段成片核对，汇总疑点并复听"}>
                <AudioLines className="size-3.5 shrink-0" aria-hidden /> {t("dialogueAudit.title")}
            </button>
            <button type="button" disabled={!finalKey} onClick={() => void start("final")}
                className="flex h-8 w-full items-center justify-center gap-1 rounded-md border border-border text-[11px] text-muted-foreground transition hover:bg-muted disabled:opacity-40"
                data-studio-final-dialogue-audit>核对整集 MP4 原声</button>
            <Modal open={opened} onCancel={close} title={`${t("dialogueAudit.title")} · ${mode === "final" ? "整集 MP4" : "分段"}`} footer={null} width={760} destroyOnHidden>
                <p className="mb-3 text-xs leading-relaxed text-muted-foreground">{mode === "final" ? "独立核对实际合成 MP4 原声；正式时窗按合成清单偏移，段内镜头时长仍来自分镜计划，不代表剪接点已核验。" : "仅核对采用的分段视频，不代表整集合成 MP4 已核对。"} {t("dialogueAudit.scope")}</p>
                {mode==="final" && technical && !changed ? <p className="mb-2 rounded border border-border p-2 text-xs" data-final-technical-proof>
                    {technical.state==="verified" ? `音画技术核验：归档摘要与实测记录一致 · ${technical.width}×${technical.height} · ${((technical.durationMs||0)/1000).toFixed(2)} 秒 · 有音轨`
                        : technical.state==="recorded" ? "已有音画实测记录，待本次归档摘要核对"
                        : technical.state==="legacy" ? "历史成片缺少音画实测回执，技术验收未核实" : "音画实测回执与归档不一致，技术验收未通过"}。此结果不证明画面内容、口型、说话人或对白语义正确。
                </p> : null}
                {changed || (!repairCurrent && state === "ready" && segments.some(segment => segment.repairEvidence)) ? <Button size="small" disabled={mode === "final" ? !finalKey : !clips.length} onClick={() => void start(mode)}>{t("dialogueAudit.recheckCurrent")}</Button> : null}
                {error ? <p role="alert" className="mb-2 text-sm text-destructive">{error}</p> : null}
                {message ? <p role="status" className="mb-2 text-sm text-muted-foreground">{message}</p> : null}
                {canCheckHealthy ? <Button size="small" className="mb-2" onClick={() => void start("segments", healthyClips)}>仅核对其余 {healthyClips.length} 段</Button> : null}
                {state === "pending" ? (
                    <div className="mb-3 space-y-1" data-studio-dialogue-audit-progress>
                        <div className="text-xs text-muted-foreground">已比对 {completed}/{total} {mode === "final" ? "成片" : "段"} · 转录执行进度 {Math.round(progress * 100)}%</div>
                        <div className="h-1.5 overflow-hidden rounded-full bg-muted"><div className="h-full bg-primary transition-all" style={{ width: `${Math.max(2, Math.round(progress * 100))}%` }} /></div>
                    </div>
                ) : null}
                {!changed && state !== "pending" && segments.length ? (
                    <div className="mb-3 flex flex-wrap items-center gap-2 text-xs" data-studio-dialogue-audit-summary>
                        <span>共 {total} {mode === "final" ? "成片" : "段"} · 已比对 {completed} · 未核实 {unverifiedCount} · 相符 {matchedCount} · 疑点 {issueCount} · 无对白 {noDialogueCount}</span>
                        <label className="inline-flex cursor-pointer items-center gap-1 rounded border border-border px-2 py-0.5">
                            <input type="checkbox" checked={onlyIssues} onChange={e => setOnlyIssues(e.target.checked)} /> 仅看疑点和未核实
                        </label>
                    </div>
                ) : null}
                {!changed && activeKey ? (
                    <div className="mb-3">
                        <video key={activeKey+":"+(activeDigest||"")} ref={video} src={backendMediaUrl(activeKey)+(activeDigest?`&reviewSha256=${activeDigest}`:"")} controls playsInline preload="metadata"
                            className="mx-auto max-h-52 w-full rounded-md bg-black" aria-label={t("dialogueAudit.player")}
                            onLoadedMetadata={() => {
                                const pending = pendingListen.current;
                                pendingListen.current = null;
                                if (pending) seekAndPlay(pending);
                            }}
                            onPlay={event => watchPlayback(event.currentTarget)}
                            onTimeUpdate={event => enforcePlaybackEnd(event.currentTarget)}
                            onSeeked={event => {
                                const range = playback.current?.range;
                                const time = event.currentTarget.currentTime;
                                if (range && (time + 0.1 < range.start || time > range.end)) clearPlayback();
                            }}
                            onEnded={clearPlayback} onError={() => { clearPlayback(); setPlaybackError(t("dialogueAudit.playbackUnavailable")); }} />
                        {playbackError ? <p role="alert" className="mt-1 text-sm text-destructive">{playbackError}</p> : null}
                    </div>
                ) : null}
                {shown.length ? (
                    <ol className="max-h-[52vh] space-y-2 overflow-y-auto" data-studio-dialogue-audit-list>
                        {shown.map((segment, index) => {
                            const report = segment.report;
                            const repairTarget = dialogueAuditRepairTarget(segment, formalTargetIds ?? clips.map(clip => clip.targetId), mode);
                            return (
                                <li key={segment.targetId + ":" + segment.storageKey} className="rounded-md border border-border px-2.5 py-2">
                                    <div className="mb-1 flex items-center justify-between gap-2">
                                        <span className="text-xs font-semibold">{mode === "final" ? "整集成片" : segment.segmentNumber ? `第 ${segment.segmentNumber} 段` : labelOf(segment.targetId)}{segment.reason ? ` · ${reasons[segment.reason] || segment.reason}` : ""}{report ? ` · ${t(reportLabels[report.status])}` : ""}</span>
                                        <div className="flex min-w-0 items-center gap-2">
                                            {report?.note ? <span className="truncate text-[10px] text-muted-foreground" title={report.note}>{report.note}</span> : null}
                                            {!changed && repairCurrent && state==="ready" && repairTarget && segment.repairEvidence && dramaId ? <Button size="small" danger onClick={()=>confirmRepair(segment)}>返修本段…</Button> : null}
                                            {!changed && state !== "pending" && repairTarget && onLocateSegment ? <Button size="small" className="shrink-0" onClick={() => { close(); onLocateSegment(repairTarget); }}>定位本段</Button> : null}
                                            {!changed && state !== "pending" && mode === "final" && onLocateSegment
                                                ? (segment.affectedTargetIds || []).filter(id => (formalTargetIds ?? clips.map(clip=>clip.targetId)).filter(target=>target===id).length === 1).map(id =>
                                                    <Button key={id} size="small" className="shrink-0" onClick={() => {close();onLocateSegment(id);}}>定位{labelOf(id)}</Button>) : null}
                                        </div>
                                    </div>
                                    <DialogueIssueList report={report} onListen={window=>listen(window,segment.storageKey)}
                                        disabled={reviewing||!segment.storageKey||["archive_missing","archive_changed","not_requested"].includes(segment.reason||"")}
                                        onReview={!changed&&repairCurrent&&mode==="segments"&&state==="ready"&&receiptTask&&segment.reviewBasis
                                            ?(issue,decision)=>modal.confirm({title:t("qualityReview.reviewDecision."+decision),content:t("qualityReview.reviewAfterListening"),okText:t("qualityReview.reviewRecorded"),onOk:()=>reviewIssue(segment,issue,decision)}):undefined} />
                                    <ul className="space-y-1">
                                        {(report?.lines ?? segment.plan.map(line => ({ ...line, status: undefined, heardStart: null, heardEnd: null,
                                            heardText: "", reviewCues: undefined, message: "" }))).map((line, lineIndex) => {
                                            const window = dialogueLineWindow(line);
                                            return (
                                                <li key={line.id || lineIndex} className="flex items-start justify-between gap-2 rounded bg-muted/30 px-2 py-1">
                                                    <div className="min-w-0 space-y-0.5">
                                                        <p className="break-words text-xs">{line.text}</p>
                                                        <p className="text-[11px] text-muted-foreground">
                                                            {line.status ? <>{lineLabels[line.status]} · </> : null}
                                                            {line.expectedStart != null || line.expectedEnd != null
                                                                ? [t("dialogueAudit.plannedWindow"), fmtTime(line.expectedStart) + "–" + fmtTime(line.expectedEnd)].join(" ")
                                                                : line.shotStart != null && line.shotEnd != null
                                                                    ? [t("dialogueAudit.shotWindow"), fmtTime(line.shotStart) + "–" + fmtTime(line.shotEnd)].join(" ") : t("dialogueAudit.noTimeAnchor")}
                                                            {line.heardStart != null ? <> · {t("dialogueAudit.transcriptWindow")} {fmtTime(line.heardStart)}–{fmtTime(line.heardEnd)}</> : null}
                                                            {line.heardText && line.status !== "matched" ? <> · 识别：{line.heardText}</> : null}
                                                        </p>
                                                        {line.status !== "matched" && line.message ? <p className="text-[11px] text-muted-foreground">{line.message}</p> : null}
                                                        {line.reviewCues?.map((cue, i) => <div key={i} className="flex flex-wrap items-center gap-2 text-xs">
                                                            <span>{t("dialogueAudit.intraLineGap", { start: cue.start.toFixed(2), end: cue.end.toFixed(2) })}</span>
                                                            <Button size="small" onClick={() => listen(cue, segment.storageKey)}>{t("dialogueAudit.listenGap")}</Button>
                                                        </div>)}
                                                    </div>
                                                    <Button size="small" autoInsertSpace={false} aria-label={t("dialogueAudit.listen")}
                                                        disabled={!window || !segment.storageKey || ["archive_missing", "archive_changed", "not_requested"].includes(segment.reason || "")} onClick={() => window && listen(window, segment.storageKey)}>{t("dialogueAudit.listen")}</Button>
                                                </li>
                                            );
                                        })}
                                    </ul>
                                </li>
                            );
                        })}
                    </ol>
                ) : null}
            </Modal>
        </>
    );
}
