import { z } from "zod";

export const episodeStoryBeatsSchema = z.object({ hook: z.string().max(500), cliffhanger: z.string().max(500) });
export type EpisodeStoryBeats = z.infer<typeof episodeStoryBeatsSchema>;

/** Planning is available before storyboarding. Empty native values are explicit clears.
 * Historical source is read-only here: modifying it would change the hash on existing H3 receipts. */
export function readEpisodeStoryBeats(draft?: { storyBeats?: unknown; director?: unknown } | null): EpisodeStoryBeats {
    const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
    if (draft?.storyBeats && typeof draft.storyBeats === "object") {
        const beats = draft.storyBeats as Record<string, unknown>;
        return { hook: text(beats.hook), cliffhanger: text(beats.cliffhanger) };
    }
    const source = (draft?.director as { source?: Record<string, unknown> } | undefined)?.source;
    return { hook: text(source?.hook) || text(source?.opening_hook) || text(source?.lead_hook),
        cliffhanger: text(source?.cliffhanger) || text(source?.ending_hook) || text(source?.suspense) };
}
