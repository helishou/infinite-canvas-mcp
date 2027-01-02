import { App, Modal } from "antd";
import { Eye, LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { fetchDramaScriptProposalReview, resolveDramaScriptProposalReview, type DramaScriptProposalReview, type DramaScriptProposalDecision } from "@/services/backend-api";
import { matchesScriptReview, type ScriptReviewTarget } from "./studio-script-review";

export function StudioScriptReviewPanel({ target, onChanged }: { target: ScriptReviewTarget; onChanged: () => void | Promise<void> }) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const [open, setOpen] = useState(false);
    const [review, setReview] = useState<DramaScriptProposalReview | null>(null);
    const [readVersion, setReadVersion] = useState(0);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState("");
    const [submitting, setSubmitting] = useState<DramaScriptProposalDecision | null>(null);
    const [settled, setSettled] = useState(false);
    const locked = useRef(false);
    const inspected = useRef<DramaScriptProposalReview | null>(null);
    const alive = useRef(true);
    useEffect(() => {
        alive.current = true;
        return () => { alive.current = false; };
    }, []);
    useEffect(() => {
        if (!open || settled) return;
        const controller = new AbortController();
        // Never retain an approval token from a previous inspection or from another episode.
        inspected.current = null;
        setReview(null);
        setLoading(true);
        setError("");
        void fetchDramaScriptProposalReview(target.episodeId, target.jobId, controller.signal).then(value => {
            if (controller.signal.aborted) return;
            if (!value.ok || !value.reviewToken || !matchesScriptReview(target, value)) throw new Error(t("studioScriptReview.changed"));
            inspected.current = value;
            setReview(value);
        }).catch(err => {
            if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
        }).finally(() => {
            if (!controller.signal.aborted) setLoading(false);
        });
        return () => controller.abort();
    }, [open, readVersion, settled, target.episodeId, target.jobId, target.operationId, t]);

    const decide = async (decision: DramaScriptProposalDecision) => {
        if (!review || inspected.current !== review || locked.current || settled || !matchesScriptReview(target, review)) return;
        // Consume this inspected token synchronously, even before React disables the buttons.
        inspected.current = null;
        locked.current = true;
        setSubmitting(decision);
        try {
            const result = await resolveDramaScriptProposalReview(review, decision);
            if (!result.ok || !matchesScriptReview(target, result) || result.decision !== decision) {
                throw new Error(t("studioScriptReview.changed"));
            }
            if (alive.current) {
                setSettled(true);
                setOpen(false);
                message.success(t(decision === "apply" ? "studioScriptReview.applied" : "studioScriptReview.declined"));
            }
        } catch (err) {
            if (alive.current) {
                // A response may have been lost or the draft may have changed. Re-read current
                // state and require a new inspection before another explicit decision.
                setReview(null);
                setError(t("studioScriptReview.decisionUnknown", { detail: err instanceof Error ? err.message : String(err) }));
            }
        } finally {
            if (alive.current) setSubmitting(null);
            locked.current = false;
            void onChanged();
        }
    };

    if (settled) return null;
    const textBlock = (title: string, value: string) => <div>
        <h4 className="mb-1 text-xs font-semibold text-muted-foreground">{title}</h4>
        <div className="whitespace-pre-wrap break-words text-sm leading-6">{value || "—"}</div>
    </div>;

    return <section data-studio-script-review className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3">
        <div className="min-w-0 flex-1">
            <div className="text-sm font-semibold">{t("studioScriptReview.pending")}</div>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">{t("studioScriptReview.explanation")}</p>
        </div>
        <button type="button" data-studio-script-review-open onClick={() => setOpen(true)} className="flex min-h-9 items-center gap-1.5 rounded-md bg-foreground px-3 text-xs font-medium text-background hover:opacity-90">
            <Eye className="size-3.5" />{t("studioScriptReview.inspect")}
        </button>
        <Modal open={open} width={920} title={t("studioScriptReview.inspect")} maskClosable={!submitting} keyboard={!submitting}
            closable={!submitting} onCancel={() => { if (!locked.current) { inspected.current = null; setOpen(false); setReview(null); } }}
            footer={[
                <button key="close" type="button" disabled={Boolean(submitting)} onClick={() => { if (!locked.current) { inspected.current = null; setOpen(false); setReview(null); } }} className="mr-2 min-h-9 rounded-md border border-border px-3 text-xs disabled:opacity-50">{t("studioScriptReview.later")}</button>,
                <button key="decline" type="button" data-studio-script-review-decline disabled={!review || Boolean(submitting) || loading} onClick={() => void decide("decline")} className="mr-2 min-h-9 rounded-md border border-border px-3 text-xs font-medium disabled:opacity-50">{t("studioScriptReview.keep")}</button>,
                <button key="apply" type="button" data-studio-script-review-apply disabled={!review || Boolean(submitting) || loading} onClick={() => void decide("apply")} className="min-h-9 rounded-md bg-foreground px-3 text-xs font-medium text-background disabled:opacity-50">{t("studioScriptReview.apply")}</button>,
            ]}>
            <div data-studio-script-review-dialog aria-busy={loading || Boolean(submitting)} className="space-y-3">
                <p className="text-xs leading-5 text-muted-foreground">{t("studioScriptReview.scope")}</p>
                {loading || submitting ? <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground"><LoaderCircle className="size-4 animate-spin" />{t(submitting ? "studioScriptReview.saving" : "studioScriptReview.loading")}</div> : null}
                {error ? <div role="alert" className="rounded-md border border-amber-500/40 p-3 text-sm">
                    <p>{error}</p>
                    <button type="button" onClick={() => { setReview(null); setReadVersion(v => v + 1); }} disabled={loading || Boolean(submitting)} className="mt-2 rounded-md border border-border px-3 py-1.5 text-xs">{t("studioScriptReview.reload")}</button>
                </div> : null}
                {review ? <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                    <article className="min-w-0 rounded-lg border border-border p-3">
                        <h3 className="mb-3 font-semibold">{t("studioScriptReview.current")}</h3>
                        <div className="max-h-[50dvh] space-y-3 overflow-y-auto pr-1">
                            {textBlock(t("studioScriptReview.synopsis"), review.current.synopsis)}
                            {textBlock(t("studioScriptReview.script"), review.current.fullPlot)}
                        </div>
                    </article>
                    <article className="min-w-0 rounded-lg border border-primary/30 p-3">
                        <h3 className="mb-3 font-semibold">{t("studioScriptReview.candidate")}</h3>
                        <div className="max-h-[50dvh] space-y-3 overflow-y-auto pr-1">
                            {textBlock(t("studioScriptReview.synopsis"), review.candidate.synopsis)}
                            {textBlock(t("studioScriptReview.script"), review.candidate.text)}
                            {(review.candidate.hook || review.candidate.cliffhanger) ? <div className="rounded-md bg-muted p-2 space-y-2">
                                <h4 className="text-xs font-semibold">{t("studioScriptReview.beats")}</h4>
                                {textBlock(t("studioScriptReview.hook"), review.candidate.hook || "")}
                                {textBlock(t("studioScriptReview.cliffhanger"), review.candidate.cliffhanger || "")}
                            </div> : null}
                        </div>
                    </article>
                </div> : null}
            </div>
        </Modal>
    </section>;
}
