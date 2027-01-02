export type TimeWindow = { start: number; end: number };

type LineTiming = {
    heardStart?: number | null; heardEnd?: number | null;
    expectedStart?: number | null; expectedEnd?: number | null;
    shotStart?: number; shotEnd?: number;
};

const validTime = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const validWindow = (start: number | null | undefined, end: number | null | undefined): TimeWindow | undefined =>
    validTime(start) && validTime(end) && end > start ? { start, end } : undefined;

/** Use actual evidence first, authored anchors second, and the owning Shot as the fallback. */
export function dialogueLineWindow(line: LineTiming): TimeWindow | undefined {
    return validWindow(line.heardStart, line.heardEnd)
        ?? validWindow(line.expectedStart ?? line.shotStart, line.expectedEnd ?? line.shotEnd)
        ?? validWindow(line.shotStart, line.shotEnd);
}

export function dialoguePlaybackRange(window: TimeWindow, duration: number): TimeWindow | undefined {
    if (!validWindow(window.start, window.end) || !Number.isFinite(duration) || window.start >= duration) return;
    const padding = 0.25;
    return validWindow(Math.max(0, window.start - padding), Math.min(duration, window.end + padding));
}
