import { memo } from "react";
import { useTranslation } from "react-i18next";
import { formatPreviewTimecode, type FinalPreviewSegment } from "./studio-final-preview";

export const StudioFinalSegmentTimeline = memo(function StudioFinalSegmentTimeline({
    spans, activeIndex, localProgress, archivedOnly, finalPlayer, onSeek, onLocate,
}: {
    spans: readonly FinalPreviewSegment[];
    activeIndex: number;
    localProgress: number;
    archivedOnly: boolean;
    finalPlayer: boolean;
    onSeek: (index: number) => void;
    onLocate?: (index: number) => void;
}) {
    const { t } = useTranslation();
    return <div className="shrink-0 border-b border-border px-2.5 py-1.5" data-studio-segment-timeline>
        <div className="mb-1 flex flex-wrap items-center justify-between gap-1 text-[10px] text-muted-foreground">
            <span>{t("studioLayout.finalTimelineLabel")}{archivedOnly ? " · " + t("studioLayout.finalTimelineHistorical") : ""}</span>
            <div className="flex items-center gap-2">
                {onLocate && activeIndex >= 0 && !archivedOnly && <button type="button" onClick={() => onLocate(activeIndex)} className="text-primary hover:underline" data-studio-timeline-locate>
                    {t("studioLayout.finalTimelineLocate", {segment:activeIndex+1})}
                </button>}
                <span>{t("studioLayout.finalTimelineEstimated")}</span>
            </div>
        </div>
        <div className="flex min-h-8 items-stretch gap-0.5 overflow-x-auto" data-studio-timeline-strip>
            {spans.map(span => {
                const active = span.segmentIndex === activeIndex && !archivedOnly;
                const label = t("studioLayout.finalSegmentNumber",{segment:span.segmentIndex+1});
                const duration = span.duration > 0 ? `${span.duration.toFixed(2)}s` : "—";
                const estimate = span.durationSource !== "media";
                const hint = `${label} · ~${formatPreviewTimecode(span.start)}–${formatPreviewTimecode(span.end)} · ${estimate ? t("studioLayout.finalTimelineEstimateDuration") : t("studioLayout.finalTimelineMediaDuration")} ${duration}`;
                return <button key={span.segmentIndex} type="button"
                    disabled={(!finalPlayer && !span.playable) || span.firstShot === undefined}
                    aria-current={active ? "true" : undefined} title={hint}
                    aria-label={hint}
                    data-studio-timeline-segment={span.segmentIndex+1}
                    onClick={() => onSeek(span.segmentIndex)}
                    style={{ flexGrow: Math.max(.1,span.end-span.start), flexBasis: 0 }}
                    className={`relative min-w-[64px] overflow-hidden rounded border px-1.5 py-1 text-left text-[10px] leading-tight disabled:cursor-not-allowed ${active ? "border-primary bg-primary/15 text-foreground" : (finalPlayer || span.playable) ? "border-border bg-muted/40 hover:bg-muted text-foreground" : "border-dashed border-border text-muted-foreground"}`}>
                    {active && <span aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 origin-left bg-primary" style={{transform:`scaleX(${Math.min(1,Math.max(0,localProgress))})`}} />}
                    <span className="block truncate font-medium">{label}</span>
                    <span className="block truncate tabular-nums text-muted-foreground">{(finalPlayer || span.playable) ? (estimate && span.duration>0 ? "~" : "") + duration : t("studioLayout.finalMissingVideo")}</span>
                </button>;
            })}
        </div>
    </div>;
});
