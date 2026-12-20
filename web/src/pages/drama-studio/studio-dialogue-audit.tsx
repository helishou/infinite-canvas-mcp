import { useEffect, useRef, useState } from "react";
import { Button, Modal } from "antd";
import { AudioLines } from "lucide-react";
import { useTranslation } from "react-i18next";
import { backendMediaUrl, request } from "@/services/backend-api";

type AuditLine = {
    id: string;
    text: string;
    status: "matched" | "suspected_omission" | "suspected_truncation" | "timing_mismatch" | "inconclusive";
    expectedStart: number | null;
    expectedEnd: number | null;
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
};

type AuditResponse = {
    ok: true;
    state: "pending" | "ready" | "unavailable";
    message: string;
    taskId?: string;
    storageKey?: string;
    sourceHash?: string;
    revision?: number;
    report?: AuditReport;
};

type Clip = { targetId: string; storageKey: string; label: string };

const lineLabels: Record<AuditLine["status"], string> = {
    matched: "转录相符", suspected_omission: "疑似漏台词", suspected_truncation: "疑似截断",
    timing_mismatch: "时窗偏差", inconclusive: "待复听",
};
const reportLabels: Record<AuditReport["status"], string> = {
    matched: "dialogueAudit.matched", review: "dialogueAudit.review", inconclusive: "dialogueAudit.inconclusive", no_dialogue: "dialogueAudit.noDialogue",
};
const fmtTime = (time: number | null) => time == null ? "—" : `${time.toFixed(1)} 秒`;
const keyFor = (ep: string, clip: Clip | undefined, sourceHash?: string, revision?: number) =>
    clip ? JSON.stringify([ep, clip.targetId, clip.storageKey, sourceHash ? ["hash", sourceHash] : ["revision", revision ?? null]]) : "";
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
    const [opened, setOpened] = useState<Clip>();
    const [openedKey, setOpenedKey] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [status, setStatus] = useState("");
    const [report, setReport] = useState<AuditReport>();
    const [error, setError] = useState("");
    const clipKey = keyFor(episodeId, clip, sourceHash, revision);
    const changed = Boolean(opened && clipKey !== openedKey);
    useEffect(() => () => activeRun.current?.abort(), []);
    useEffect(() => {
        if (changed) {
            activeRun.current?.abort();
            setOpenedKey(null);
        }
    }, [changed]);

    function close() {
        activeRun.current?.abort();
        setOpened(undefined);
        setOpenedKey(null);
        setReport(undefined);
        setError("");
        setStatus("");
        setBusy(false);
    }

    async function start() {
        if (!clip || (activeRun.current && !activeRun.current.signal.aborted)) return;
        pausePreview?.();
        setOpened(clip);
        setOpenedKey(clipKey);
        setReport(undefined);
        setError("");
        setStatus("正在识别这版成片的对白…");
        setBusy(true);
        const run = new AbortController();
        activeRun.current = run;
        const opts = { signal: run.signal };
        const path = `/drama/episodes/${encodeURIComponent(episodeId)}/clips/${encodeURIComponent(clip.targetId)}/dialogue-audit`;
        try {
            let result = await request<AuditResponse>("POST", path, { storageKey: clip.storageKey }, opts);
            const deadline = Date.now() + 5 * 60_000;
            let interval = 900;
            while (result.state === "pending" && !run.signal.aborted) {
                if (!result.taskId) throw new Error("识别任务未返回编号");
                if (Date.now() > deadline) throw new Error("识别还未结束。关闭后可再次打开核对原任务。");
                setStatus(result.message || "正在识别对白…");
                await delay(interval, run.signal);
                const query = new URLSearchParams({ storageKey: clip.storageKey, taskId: result.taskId });
                result = await request<AuditResponse>("GET", `${path}?${query}`, undefined, opts);
                interval = Math.min(5_000, Math.round(interval * 1.5));
            }
            if (run.signal.aborted) return;
            if (result.state === "ready" && (result.storageKey !== clip.storageKey
                || (sourceHash ? result.sourceHash !== sourceHash : revision != null && result.revision !== revision))) {
                setStatus("");
                setError(t("dialogueAudit.receiptMismatch"));
                return;
            }
            setReport(result.report);
            setStatus(result.message || "");
        } catch (err) {
            if (!run.signal.aborted) setError(err instanceof Error ? err.message : "暂时无法核对这版成片");
        } finally {
            if (activeRun.current === run) {
                activeRun.current = null;
                if (!run.signal.aborted) setBusy(false);
            }
        }
    }

    function listen(time: number) {
        if (!video.current) return;
        video.current.currentTime = Math.max(0, time - 0.25);
        void video.current.play().catch(() => undefined);
    }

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
                            className="mx-auto max-h-52 w-full rounded-md bg-black" aria-label="当前段成片复听" />
                        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
                        {status ? <p role="status" className="text-sm text-muted-foreground">{status}</p> : null}
                        {busy ? null : report && (
                            <section aria-label="逐句核对" className="space-y-2">
                                <div className="text-sm font-semibold">{t(reportLabels[report.status])}</div>
                                <p className="text-xs text-muted-foreground">{report.note || "自动识别可能误判同音字，请结合听感复核。"}</p>
                                <ol className="max-h-72 space-y-1.5 overflow-y-auto">
                                    {report.lines.map((line, index) => (
                                        <li key={line.id || index} className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2 rounded-md border border-border px-2 py-1.5">
                                            <div className="min-w-0 space-y-0.5">
                                                <p className="break-words text-sm">{line.text}</p>
                                                <p className="text-xs text-muted-foreground">{lineLabels[line.status]} · 计划 {fmtTime(line.expectedStart)}–{fmtTime(line.expectedEnd)}{line.heardStart !== null ? ` · 转录 ${fmtTime(line.heardStart)}–${fmtTime(line.heardEnd)}` : ""}</p>
                                                {line.heardText && line.status !== "matched" ? <p className="break-words text-xs text-muted-foreground">识别：{line.heardText}</p> : null}
                                                {line.status !== "matched" && line.message ? <p className="text-xs text-muted-foreground">{line.message}</p> : null}
                                            </div>
                                            <Button size="small" onClick={() => listen(line.heardStart ?? line.expectedStart ?? 0)}>{t("dialogueAudit.listen")}</Button>
                                            {line.reviewCues?.map(cue => (
                                                <div key={`${cue.kind}:${cue.start}:${cue.end}`} className="col-span-2 flex items-center justify-between gap-2 rounded bg-muted/60 px-2 py-1 text-xs">
                                                    <p className="text-muted-foreground">{t("dialogueAudit.intraLineGap", { start: cue.start.toFixed(2), end: cue.end.toFixed(2) })}</p>
                                                    <Button size="small" onClick={() => listen(cue.start)}>{t("dialogueAudit.listenGap")}</Button>
                                                </div>
                                            ))}
                                        </li>
                                    ))}
                                </ol>
                            </section>
                        )}
                    </div>)}
            </Modal>
        </>
    );
}
