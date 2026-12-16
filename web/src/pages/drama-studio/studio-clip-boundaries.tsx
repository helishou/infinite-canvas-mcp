import { Fragment, useRef, useState } from "react";
import { App } from "antd";
import { useTranslation } from "react-i18next";
import { editEpisodeProduction } from "@/services/backend-api";
import { ClipBoundaryGrip } from "../drama/clip-boundary-grip";
import { clipDurationSeconds, clipShotIds, outsideClipWindow, partitionAt, shiftedClipGroups, type ClipRow } from "../drama/clip-boundary";
import { formatSeconds } from "../drama/director-display";

export function StudioClipBoundaries({ episodeId, revision, shots, segments, fps, disabledIds, onRefresh }: {
    episodeId: string; revision: number; shots: ClipRow[]; segments: ClipRow[]; fps: number;
    disabledIds: Set<string>; onRefresh: () => Promise<unknown>;
}) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const chips = useRef(new Map<string, HTMLElement>());
    const track = useRef<HTMLDivElement>(null);
    const [busy, setBusy] = useState(false);
    const numbers = new Map(shots.map((shot, index) => [String(shot.id), index + 1]));
    const blocked = (segment: ClipRow) => segment.locked === true || disabledIds.has(String(segment.id));
    const commit = async (index: number, count: number) => {
        const left = segments[index], right = segments[index + 1];
        if (busy || blocked(left) || blocked(right)) return;
        const leftIds = clipShotIds(left), rightIds = clipShotIds(right);
        const groups = shiftedClipGroups(left, right, partitionAt(leftIds, rightIds, count));
        for (const [offset, group] of groups.entries()) {
            const duration = clipDurationSeconds(group.shot_ids, shots, fps);
            if (outsideClipWindow(duration)) {
                message.error(t("director.atomic.clipBoundaryWindow", { clip: index + offset + 1, duration: formatSeconds(duration) }));
                return;
            }
        }
        setBusy(true);
        try {
            await editEpisodeProduction(episodeId, revision, [{
                type: "repartition_director_clips", shotIds: [...leftIds, ...rightIds], segments: groups,
            }]);
            await onRefresh();
            message.success(t("director.atomic.clipBoundarySaved"));
        } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
            await onRefresh();
        } finally {
            setBusy(false);
        }
    };

    return <div ref={track} data-studio-boundaries data-clip-track aria-busy={busy} aria-label={t("director.atomic.adjustBoundary")}
        className="relative flex min-w-0 shrink-0 select-none items-stretch overflow-x-auto overscroll-x-contain border-b border-border px-3 py-2">
        {segments.map((left, index) => {
            const ids = clipShotIds(left), right = segments[index + 1];
            return <Fragment key={index}>
                <div data-studio-clip={left.id} className="shrink-0 rounded-md bg-muted/60 px-1.5 py-1 text-xs tabular-nums">
                    <div className="mb-1 px-1 text-muted-foreground">{t("director.atomic.clipHeading", { number: index + 1 })} · {formatSeconds(clipDurationSeconds(ids, shots, fps))} s</div>
                    <div className="flex gap-1">
                        {ids.map(id => <span key={id} data-track-shot={id}
                            ref={element => { if (element) chips.current.set(id, element); else chips.current.delete(id); }}
                            className="flex w-[80px] items-center justify-between rounded border border-border bg-background px-1.5 py-1 data-[clip-moving]:ring-2 data-[clip-moving]:ring-primary">
                            <b>#{numbers.get(id)}</b>
                            <span className="text-muted-foreground">{formatSeconds(clipDurationSeconds([id], shots, fps))} s</span>
                        </span>)}
                    </div>
                </div>
                {right && <ClipBoundaryGrip pairIndex={index} leftIds={ids} rightIds={clipShotIds(right)}
                    shots={shots} fps={fps} chips={chips} track={track} disabled={busy || blocked(left) || blocked(right)}
                    onCommit={count => commit(index, count)} />}
            </Fragment>;
        })}
    </div>;
}
