/** Playback handoff shared by file and database Studio review. Never mute to
 * bypass autoplay policy. A rejected continuation is an explicit user action. */
export type PreviewPlayback = { muted: boolean; volume: number; rate: number };
export function readPreviewPlayback(video: Pick<HTMLVideoElement, "muted" | "volume" | "playbackRate">): PreviewPlayback {
    return { muted: video.muted, volume: video.volume, rate: video.playbackRate };
}
export function restorePreviewPlayback(video: Pick<HTMLVideoElement, "muted" | "volume" | "playbackRate">, playback: PreviewPlayback) {
    video.muted = playback.muted;
    video.volume = playback.volume;
    video.playbackRate = playback.rate;
}
export async function resumePreviewPlayback(video: Pick<HTMLVideoElement, "play">, onBlocked: () => void) {
    try { await video.play(); }
    catch { onBlocked(); }
}
/** Keep original indexes: missing media is never a replacement source. */
export function nextPlayablePreviewIndex<T>(slots: readonly T[], index: number, playable: (slot: T) => boolean) {
    return slots.findIndex((slot, i) => i > index && playable(slot));
}
