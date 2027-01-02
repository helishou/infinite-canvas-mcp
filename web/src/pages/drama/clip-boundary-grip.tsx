import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { GripHorizontal, GripVertical } from "lucide-react";
import { useTranslation } from "react-i18next";
import { formatSeconds } from "./director-display";
import { boundaryCounts, clipBoundaryAutoScrollDelta, clipBoundaryPositions, clipDurationSeconds, createClipBoundaryPointerHandlers, nearestBoundaryCount, type ClipRow } from "./clip-boundary";

export function ClipBoundaryGrip({ pairIndex, leftIds, rightIds, chips, track, shots, fps, disabled, vertical = false, compact = false, onCommit }: {
    pairIndex: number; leftIds: string[]; rightIds: string[]; shots: ClipRow[]; fps: number;
    chips: { current: Map<string, HTMLElement> }; track: { current: HTMLDivElement | null };
    disabled: boolean; vertical?: boolean; compact?: boolean; onCommit: (count: number) => unknown;
}) {
    const { t } = useTranslation();
    // 拖动状态全部留在本组件：move 期间不触发父级重渲染（被移动镜头的高亮直接操作芯片 DOM）。
    type DragState = { count: number; edges: Array<{ count: number; viewport: number; content: number }>; guide: number };
    const [drag, setDrag] = useState<DragState | null>(null);
    const activeDrag = useRef<DragState | null>(null);
    const activePointerId = useRef<number | null>(null);
    const lastPosition = useRef<number | null>(null);
    const autoScrollFrame = useRef<number | null>(null);
    const leftCount = leftIds.length, rightCount = rightIds.length, allIds = [...leftIds, ...rightIds];
    const movingIds = (count: number) => count < leftCount ? leftIds.slice(count) : allIds.slice(leftCount, count);
    const leftNow = drag ? drag.count : leftCount;
    const secondsOf = (ids: string[]) => formatSeconds(clipDurationSeconds(ids, shots, fps));
    const highlight = (ids: string[]) => {
        for (const shotId of allIds) {
            const element = chips.current.get(shotId);
            if (!element) continue;
            const on = ids.includes(shotId);
            element.toggleAttribute("data-clip-moving", on);
        }
    };
    const updateDragAt = (position: number) => {
        const current = activeDrag.current;
        if (!current) return;
        const elements = allIds.map(id => chips.current.get(id));
        const trackElement = track.current;
        const edges = trackElement && elements.every(Boolean)
            ? clipBoundaryPositions(elements.map(item => item!.getBoundingClientRect()), boundaryCounts(leftCount, rightCount), trackElement.getBoundingClientRect(), vertical ? trackElement.scrollTop : trackElement.scrollLeft, vertical)
            : current.edges;
        const count = nearestBoundaryCount(position, edges.map(item => ({ count: item.count, edge: item.viewport }))) ?? current.count;
        const target = edges.find(item => item.count === count);
        if (!target) return;
        const next = { count, edges, guide: target.content };
        const edgesChanged = edges.length !== current.edges.length || edges.some((edge, index) => edge.viewport !== current.edges[index]?.viewport || edge.content !== current.edges[index]?.content);
        if (count !== current.count) highlight(movingIds(count));
        activeDrag.current = next;
        if (count !== current.count || next.guide !== current.guide || edgesChanged) setDrag(next);
    };
    const stopAutoScroll = () => {
        if (autoScrollFrame.current !== null) {
            window.cancelAnimationFrame(autoScrollFrame.current);
            autoScrollFrame.current = null;
        }
    };
    const scheduleAutoScroll = () => {
        if (autoScrollFrame.current !== null) return;
        autoScrollFrame.current = window.requestAnimationFrame(() => {
            autoScrollFrame.current = null;
            const trackElement = track.current;
            const position = lastPosition.current;
            if (!activeDrag.current || !trackElement || position === null) return;
            const rect = trackElement.getBoundingClientRect();
            const axis = vertical ? "scrollTop" : "scrollLeft";
            const before = trackElement[axis];
            const delta = vertical
                ? clipBoundaryAutoScrollDelta(position, rect, before, trackElement.scrollHeight, trackElement.clientHeight)
                : clipBoundaryAutoScrollDelta(position, { top: rect.left, bottom: rect.right }, before, trackElement.scrollWidth, trackElement.clientWidth);
            if (!delta) return;
            trackElement[axis] += delta;
            if (trackElement[axis] === before) return;
            updateDragAt(position);
            scheduleAutoScroll();
        });
    };

    const begin = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (disabled || !leftCount || !rightCount || allIds.length < 3) return false;
        const elements = allIds.map(id => chips.current.get(id));
        if (elements.some(element => !element)) return false; // 搜索过滤掉边界上的镜头时不做几何吸附，右键仍可用
        const trackElement = track?.current ?? event.currentTarget.closest("[data-clip-track]");
        if (!trackElement) return false;
        const rects = elements.map(element => element!.getBoundingClientRect());
        const trackRect = trackElement.getBoundingClientRect();
        // 引导线吸附到「未来边界」的真实位置：相邻两枚芯片间隙的中点（含跨组的那条缝）。
        const edges = clipBoundaryPositions(rects, boundaryCounts(leftCount, rightCount), trackRect, vertical ? trackElement.scrollTop : trackElement.scrollLeft, vertical);
        stopAutoScroll();
        event.currentTarget.focus({ preventScroll: true });
        highlight(movingIds(leftCount));
        const initial = { count: leftCount, edges, guide: edges.find(item => item.count === leftCount)!.content };
        activeDrag.current = initial;
        lastPosition.current = vertical ? event.clientY : event.clientX;
        setDrag(initial);
        return true;
    };
    const move = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (!activeDrag.current) return;
        const position = vertical ? event.clientY : event.clientX;
        lastPosition.current = position;
        updateDragAt(position);
        scheduleAutoScroll();
    };
    const finish = (event: ReactPointerEvent<HTMLDivElement>) => {
        stopAutoScroll();
        if (activeDrag.current) updateDragAt(vertical ? event.clientY : event.clientX);
        lastPosition.current = null;
        const current = activeDrag.current;
        activeDrag.current = null;
        setDrag(null); highlight([]);
        if (!disabled && current && current.count !== leftCount) void onCommit(current.count);
    };
    const cancel = () => {
        stopAutoScroll();
        lastPosition.current = null;
        activeDrag.current = null;
        setDrag(null); highlight([]);
    };
    const pointerHandlers = createClipBoundaryPointerHandlers<ReactPointerEvent<HTMLDivElement>>(activePointerId, { begin, move, finish, cancel });
    const signature = JSON.stringify([leftIds, rightIds]);
    useEffect(() => {
        if (activeDrag.current) cancel();
        activePointerId.current = null;
        return stopAutoScroll;
    }, [signature, disabled]);
    const keyboardMove = (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.key === "Escape" && activeDrag.current) {
            event.preventDefault(); event.stopPropagation();
            activePointerId.current = null;
            cancel();
            return;
        }
        const delta = event.key === (vertical ? "ArrowUp" : "ArrowLeft") ? -1 : event.key === (vertical ? "ArrowDown" : "ArrowRight") ? 1 : 0;
        if (!delta) return;
        event.preventDefault(); event.stopPropagation();
        const count = leftCount + delta;
        if (!event.repeat && !disabled && !activeDrag.current && count > 0 && count < allIds.length) void onCommit(count);
    };
    const guide = drag && track.current ? createPortal(
        <div className={`pointer-events-none absolute z-20 ${vertical ? "inset-x-0 border-t-2 border-primary" : "inset-y-0 w-0.5"}`} style={vertical ? { top: drag.guide } : { left: drag.guide }} data-clip-boundary-guide>
            <span className="absolute inset-y-0 -ml-px w-0.5 bg-primary/80" />
            <span data-clip-boundary-badge style={vertical ? undefined : { left: Math.max(0, Math.min(drag.guide - track.current.scrollLeft - 124, track.current.clientWidth - 248)) + track.current.scrollLeft - drag.guide }} className={`absolute top-0 ${vertical ? "left-2" : "left-0"} inline-flex items-center gap-2 whitespace-nowrap rounded bg-primary px-1.5 py-0.5 text-xs text-primary-foreground`}>
                {!vertical ? t("director.atomic.clipBoundaryBadge", { left: leftNow, leftSeconds: secondsOf(allIds.slice(0, leftNow)), right: allIds.length-leftNow, rightSeconds: secondsOf(allIds.slice(leftNow)) }) : <><span data-clip-owner="left">{t("director.atomic.clipHeading", { number: pairIndex + 1 })} · {t("director.atomic.clipSummary", { count: leftNow, seconds: secondsOf(allIds.slice(0, leftNow)) })}</span>
                <span aria-hidden="true">|</span>
                <span data-clip-owner="right">{t("director.atomic.clipHeading", { number: pairIndex + 2 })} · {t("director.atomic.clipSummary", { count: allIds.length - leftNow, seconds: secondsOf(allIds.slice(leftNow)) })}</span></>}
            </span>
        </div>, track.current) : null;
    const inactive = disabled || allIds.length < 3;
    return <>{guide}
        <div role="separator" tabIndex={inactive ? -1 : 0} aria-disabled={inactive} aria-orientation={vertical ? "horizontal" : "vertical"}
            aria-valuemin={1} aria-valuemax={allIds.length - 1} aria-valuenow={leftNow}
            aria-label={t("director.atomic.clipBoundary") + " " + (pairIndex + 1) + " / " + (pairIndex + 2)}
            title={t(inactive ? allIds.length < 3 ? "director.atomic.clipBoundaryMinOne" : "director.atomic.clipBoundaryBusy" : "director.atomic.boundaryDrag")}
            data-clip-boundary-grip {...pointerHandlers} onKeyDown={keyboardMove}
            className={vertical ? `storyboard-boundary-grip ${drag ? "is-dragging" : ""} ${inactive ? "is-disabled" : ""}`
                : `flex w-11 shrink-0 cursor-col-resize touch-none select-none items-center justify-center rounded text-muted-foreground hover:bg-accent focus-visible:outline-primary aria-disabled:cursor-default aria-disabled:opacity-40 ${compact ? "h-8" : "min-h-11"}`}>
            {vertical ? <span className="storyboard-boundary-grip-icon"><GripHorizontal className="size-4" /></span> : <GripVertical className="size-5" />}
        </div>
    </>;
}
