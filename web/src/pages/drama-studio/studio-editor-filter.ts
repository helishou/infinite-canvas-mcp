/** A stale selection can still be played. The batch filter must never expose unrelated targets. */
export function studioEditorVisibleSegments<T extends {id: string; videoInputOutdated: boolean; videoUrl: string}>(cards: readonly T[], filter: "all"|"outdated"): readonly T[] {
    return filter === "outdated" ? cards.filter(card => card.videoInputOutdated && Boolean(card.videoUrl)) : cards;
}
