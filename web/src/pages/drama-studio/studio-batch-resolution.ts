import { dramaVideoResolutionShortSide } from "@basketikun/canvas-agent/drama/video-resolution";

/** Convert the toolbar tier to the standard execution request value. */
export function batchResolutionParam(tier: string): { resolution: string } | null {
    const shortSide = dramaVideoResolutionShortSide(tier);
    if (shortSide === null) return null;
    return { resolution: `${shortSide}p` };
}
