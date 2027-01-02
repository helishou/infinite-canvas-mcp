import { useState } from "react";
import { App, Modal } from "antd";
import { AlertCircle, ChevronRight, Copy } from "lucide-react";
import { useTranslation } from "react-i18next";

export type EpisodeIssue = { reason: string; segment?: number };

/** Keep the episode separate from the project-wide job queue: a failure on several clips
 * may be one engine error, while an episode-level job may not belong to any clip. */
export function StudioEpisodeIssues({ issues }: { issues: readonly EpisodeIssue[] }) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const [open, setOpen] = useState(false);
    if (!issues.length) return null;
    const groups = new Map<string, Set<number>>();
    for (const issue of issues) {
        const reason = issue.reason.trim() || t("studioLayout.noFailureDetail");
        const segments = groups.get(reason) ?? new Set<number>();
        if (issue.segment !== undefined) segments.add(issue.segment);
        groups.set(reason, segments);
    }
    const affected = new Set(issues.flatMap(item => item.segment === undefined ? [] : [item.segment])).size;
    const summary = affected ? t("studioLayout.failedSegments", { count: affected }) : t("studioLayout.episodeIssues");
    const entries = [...groups].map(([reason, segments]) => ({reason, location: segments.size
        ? t("studioLayout.issueSegments", { list: [...segments].sort((a,b) => a-b).join("、") }) : ""}));
    const copy = async () => {
        try {
            await navigator.clipboard.writeText(entries.map(e => [e.location, e.reason].filter(Boolean).join("\n")).join("\n\n"));
            message.success(t("studioLayout.issueCopied"));
        } catch { message.info(t("studioLayout.selectToCopy")); }
    };
    return <>
        <button type="button" data-studio-episode-issues aria-haspopup="dialog" aria-expanded={open}
            aria-label={t("studioLayout.openIssueDetails", { summary })} title={t("studioLayout.openIssueDetails", { summary })}
            className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs font-medium text-rose-700 hover:bg-rose-500/10 dark:text-rose-300"
            onClick={() => setOpen(true)}>
            <AlertCircle aria-hidden className="size-3.5" />{summary}<ChevronRight aria-hidden className="size-3" />
        </button>
        <Modal open={open} title={t("studioLayout.episodeIssues")} onCancel={() => setOpen(false)} destroyOnHidden
            footer={<button type="button" className="inline-flex items-center gap-1 rounded border border-border px-3 py-1.5" onClick={copy}>
                <Copy aria-hidden className="size-3.5" />{t("studioLayout.copyIssueDetails")}</button>}>
            <ul data-studio-issue-list className="max-h-[55dvh] space-y-2 overflow-y-auto">
                {entries.map(({reason, location}) => <li key={reason} className="rounded border border-border p-2.5">
                    {location && <p className="mb-1 text-xs font-semibold">{location}</p>}
                    <pre className="m-0 select-text whitespace-pre-wrap break-words font-sans text-sm [overflow-wrap:anywhere]">{reason}</pre>
                </li>)}
            </ul>
        </Modal>
    </>;
}
