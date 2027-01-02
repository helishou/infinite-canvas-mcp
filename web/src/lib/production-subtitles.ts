// Shared source projection. Studio and Backend use the same authored line identity,
// reference windows and Unicode text slices. Actual media offsets remain a delivery concern.
export {
    DEFAULT_SUBTITLE_FPS, productionSourceFps, srtTimestamp, cuesToSrt,
    productionSubtitleTracks, resolveProductionSubtitles,
    type SubtitleCue, type SubtitleTrack,
} from "@basketikun/canvas-agent/drama/production-subtitles";
