import { useCallback, useLayoutEffect, useState } from "react";

/** Playback handoff shared by file and database Studio review. Never mute to
 * bypass autoplay policy. A rejected continuation is an explicit user action. */
export type PreviewPlayback = { muted: boolean; volume: number; rate: number };
export function readPreviewPlayback(video: Pick<HTMLVideoElement, "muted" | "volume" | "playbackRate">): PreviewPlayback {
    return { muted: video.muted, volume: video.volume, rate: video.playbackRate };
}
export function restorePreviewPlayback(video: Pick<HTMLVideoElement, "muted" | "volume" | "playbackRate" | "defaultPlaybackRate">, playback: PreviewPlayback) {
    video.muted = playback.muted;
    video.volume = playback.volume;
    // The media load algorithm resets playbackRate to defaultPlaybackRate.
    // A deck reused while a new resource is loading must retain the chosen speed.
    video.defaultPlaybackRate = playback.rate;
    video.playbackRate = playback.rate;
}
/** Metadata may still describe the previous resource on a reused deck. */
export function previewSourceReady(video: Pick<HTMLVideoElement, "src" | "currentSrc" | "readyState">) {
    return video.readyState >= 1 && !!video.currentSrc && video.currentSrc === video.src;
}
export async function resumePreviewPlayback(video: Pick<HTMLVideoElement, "play">, onBlocked: () => void) {
    try { await video.play(); }
    catch { onBlocked(); }
}
/** Keep original indexes: missing media is never a replacement source. */
export function nextPlayablePreviewIndex<T>(slots: readonly T[], index: number, playable: (slot: T) => boolean) {
    return slots.findIndex((slot, i) => i > index && playable(slot));
}

export type PreviewDeckId = "a" | "b";
export type PreviewVideoDeck = { active: PreviewDeckId; a: string; b: string };

/** Two persistent video elements let a prewarmed next clip become visible
 * without rebuilding its decoder or issuing the same range request again. */
export function usePreviewVideoDeck(source: string) {
    const [deck, setDeck] = useState<PreviewVideoDeck>(() => ({ active: "a", a: source, b: "" }));
    useLayoutEffect(() => {
        if (!source) return;
        setDeck(current => {
            const matching: PreviewDeckId = current.a === source ? "a" : current.b === source ? "b" : current.active === "a" ? "b" : "a";
            if (current.active === matching && current[matching] === source) return current;
            return { ...current, [matching]: source, active: matching };
        });
    }, [source]);
    const activate = useCallback((nextSource: string) => {
        if (!nextSource) return;
        setDeck(current => {
            const matching: PreviewDeckId = current.a === nextSource ? "a" : current.b === nextSource ? "b" : current.active === "a" ? "b" : "a";
            if (current.active === matching && current[matching] === nextSource) return current;
            return { ...current, [matching]: nextSource, active: matching };
        });
    }, []);
    const prewarm = useCallback((nextSource: string) => {
        setDeck(current => {
            const inactive: PreviewDeckId = current.active === "a" ? "b" : "a";
            if (!nextSource || nextSource === current[current.active] || current[inactive] === nextSource) return current;
            return { ...current, [inactive]: nextSource };
        });
    }, []);
    return { deck, activate, prewarm };
}
