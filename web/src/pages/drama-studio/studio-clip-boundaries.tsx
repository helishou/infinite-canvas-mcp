import { Fragment, useRef, useState } from "react";
import { App, Modal, Radio } from "antd";
import { Minus, Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { editEpisodeProduction } from "@/services/backend-api";
import { ClipBoundaryGrip } from "../drama/clip-boundary-grip";
import { clipPartitionProfileMix, clipShotIds, outsideClipWindow, partitionAt, shiftedClipGroups, studioClipPartitions, studioClipSeconds, type ClipRow } from "../drama/clip-boundary";
import { formatSeconds } from "../drama/director-display";

export function StudioClipBoundaries({ episodeId, revision, shots, segments, fps, disabledIds, readOnly = false, onRefresh }: {
    episodeId: string; revision: number; shots: ClipRow[]; segments: ClipRow[]; fps: number;
    disabledIds: Set<string>; readOnly?: boolean; onRefresh: () => Promise<unknown>;
}) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const chips = useRef(new Map<string, HTMLElement>());
    const track = useRef<HTMLDivElement>(null);
    const [busy, setBusy] = useState(false);
    const saving = useRef(false);
    const [merge, setMerge] = useState<{ leftId: string; rightId: string; profile?: string }>();
    const numbers = new Map(shots.map((shot, index) => [String(shot.id), index + 1]));
    const shotMap = new Map(shots.map(shot => [String(shot.id), shot]));
    const seconds = (ids: string[]) => studioClipSeconds(ids, shotMap, fps);
    const blocked = (segment: ClipRow) => readOnly || segment.locked === true || disabledIds.has(String(segment.id));
    const windowIssue = (index: number, duration: number) =>
        t("director.atomic.clipBoundaryWindow", { clip: index + 1, duration: formatSeconds(duration) });
    const commit = async (index: number, sources: ClipRow[], groups: Array<{ shot_ids: string[]; executionProfileSourceId?: string }>) => {
        if (saving.current || sources.some(blocked)) return false;
        for (const [offset, group] of groups.entries()) {
            const duration = seconds(group.shot_ids);
            if (outsideClipWindow(duration)) {
                message.error(windowIssue(index + offset, duration));
                return false;
            }
        }
        saving.current = true;
        setBusy(true);
        try {
            await editEpisodeProduction(episodeId, revision, [{
                type: "repartition_director_clips", shotIds: sources.flatMap(clipShotIds), segments: groups,
            }]);
            setMerge(undefined);
            try {
                await onRefresh();
                message.success(t("director.atomic.clipBoundarySaved"));
            } catch {
                message.warning(t("director.atomic.clipBoundarySavedRefresh"));
            }
            return true;
        } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
            await onRefresh().catch(() => undefined);
            return false;
        } finally {
            saving.current = false;
            setBusy(false);
        }
    };
    const mergeIndex = merge ? segments.findIndex(clip => String(clip.id) === merge.leftId) : -1;
    const mergeLeft = mergeIndex >= 0 ? segments[mergeIndex] : undefined;
    const mergeRight = mergeLeft && String(segments[mergeIndex + 1]?.id) === merge?.rightId ? segments[mergeIndex + 1] : undefined;
    const mergeSources = mergeLeft && mergeRight ? [mergeLeft, mergeRight] : [];
    const mergeIds = mergeSources.flatMap(clipShotIds);
    const mixed = mergeSources.length === 2 && clipPartitionProfileMix(mergeSources, [{ ids: mergeIds }])[0].mixed;
    const mergedDuration = seconds(mergeIds);
    const mergeValid = mergeSources.length === 2 && !mergeSources.some(blocked)
        && !outsideClipWindow(mergedDuration) && (!mixed || mergeSources.some(source => String(source.id) === merge?.profile));
    const handleClass = "flex shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-40";
    return <>
    <div ref={track} data-studio-boundaries data-clip-track aria-busy={busy} aria-label={t("director.atomic.adjustBoundary")}
        className="relative flex min-w-0 shrink-0 select-none items-stretch overflow-x-auto overscroll-x-contain border-b border-border px-3 py-2">
        {segments.map((left, index) => {
            const ids = clipShotIds(left), right = segments[index + 1];
            return <Fragment key={String(left.id)}>
                <div data-studio-clip={left.id} className="shrink-0 rounded-md bg-muted/60 px-1.5 py-1 text-xs tabular-nums">
                    <div className="mb-1 px-1 text-muted-foreground">{t("director.atomic.clipHeading", { number: index + 1 })} · {formatSeconds(seconds(ids))} s</div>
                    <div className="flex gap-1">
                        {ids.map((id, shotIndex) => {
                            const groups = studioClipPartitions.split(left, shotIndex + 1);
                            const invalid = groups?.findIndex(group => outsideClipWindow(seconds(group.shot_ids))) ?? -1;
                            const splitLabel = t("director.atomic.clipBoundarySplitAfter", { shot: numbers.get(id) });
                            return <Fragment key={id}>
                                <span data-track-shot={id}
                                    ref={element => { if (element) chips.current.set(id, element); else chips.current.delete(id); }}
                                    className="flex w-[80px] items-center justify-between rounded border border-border bg-background px-1.5 py-1 data-[clip-moving]:ring-2 data-[clip-moving]:ring-primary">
                                    <b>#{numbers.get(id)}</b>
                                    <span className="text-muted-foreground">{formatSeconds(seconds([id]))} s</span>
                                </span>
                                {groups && <span className="inline-flex" title={blocked(left) ? undefined : invalid >= 0 ? windowIssue(index + invalid, seconds(groups[invalid].shot_ids)) : splitLabel}>
                                    <button type="button" data-studio-clip-split disabled={busy || blocked(left) || invalid >= 0}
                                        aria-label={splitLabel} className={handleClass + " w-6"}
                                        onClick={() => void commit(index, [left], groups)}>
                                        <Plus className="size-3.5" aria-hidden="true" />
                                    </button>
                                </span>}
                            </Fragment>;
                        })}
                    </div>
                </div>
                {right && (() => {
                    const rightIds = clipShotIds(right);
                    const duration = seconds([...ids, ...rightIds]);
                    const label = t("director.atomic.clipBoundaryRemoveBetween", { left: index + 1, right: index + 2 });
                    const inactive = busy || blocked(left) || blocked(right) || !ids.length || !rightIds.length;
                    return <div className="flex shrink-0 flex-col items-center justify-center px-1">
                        <ClipBoundaryGrip pairIndex={index} leftIds={ids} rightIds={rightIds}
                            shots={shots} fps={fps} chips={chips} track={track} disabled={inactive}
                            compact onCommit={count => commit(index, [left, right], shiftedClipGroups(left, right, partitionAt(ids, rightIds, count)))} />
                        <span className="inline-flex" title={outsideClipWindow(duration) ? windowIssue(index, duration) : label}>
                            <button type="button" data-studio-clip-merge disabled={inactive || outsideClipWindow(duration)}
                                aria-label={label} className={handleClass + " h-6 w-7"}
                                onClick={() => setMerge({ leftId: String(left.id), rightId: String(right.id) })}>
                                <Minus className="size-3.5" aria-hidden="true" />
                            </button>
                        </span>
                    </div>;
                })()}
            </Fragment>;
        })}
    </div>
    {mergeSources.length === 2 && <Modal open title={t("director.atomic.clipBoundaryMergeTitle", { left: mergeIndex + 1, right: mergeIndex + 2 })}
        okText={t("director.atomic.clipBoundaryMergeOk")} cancelText={t("common.cancel")}
        confirmLoading={busy} okButtonProps={{ disabled: !mergeValid }} cancelButtonProps={{ autoFocus: true }}
        onCancel={() => { if (!saving.current) setMerge(undefined); }}
        onOk={() => { if (mergeValid) void commit(mergeIndex, mergeSources, studioClipPartitions.merge(mergeSources[0], mergeSources[1], mixed ? merge?.profile : undefined)); }}>
        <p>{t("director.atomic.clipBoundaryMergeBody", { shots: mergeIds.length, duration: formatSeconds(mergedDuration) })}</p>
        {mixed && <div className="mt-3 space-y-2">
            <p className="text-sm">{t("director.atomic.clipBoundaryProfile")}</p>
            <Radio.Group value={merge?.profile} onChange={event => setMerge(current => current && { ...current, profile: String(event.target.value) })}>
                {mergeSources.map((clip, offset) => <Radio key={String(clip.id)} value={String(clip.id)}>{t("director.atomic.clipHeading", { number: mergeIndex + offset + 1 })}</Radio>)}
            </Radio.Group>
        </div>}
    </Modal>}
    </>;
}
