/** A stale selection can still be played. The batch filter must never expose unrelated targets. */
export function studioEditorVisibleSegments<T extends {id: string; videoInputOutdated: boolean; videoUrl: string}>(cards: readonly T[], filter: "all"|"outdated"): readonly T[] {
    return filter === "outdated" ? cards.filter(card => card.videoInputOutdated && Boolean(card.videoUrl)) : cards;
}


/** Use the actual card list, including its archive filter. If the current
 * segment leaves the filter after a refresh, keep its editor open and offer
 * the closest remaining visible neighbors by formal segment order. */
export function studioEditorNeighbors<T extends {id: string; index: number}>(visible: readonly T[], current: T | undefined) {
    if (!current) return { previous: undefined, next: undefined };
    const position = visible.findIndex(card => card.id === current.id);
    if (position >= 0) return { previous: visible[position - 1], next: visible[position + 1] };
    return {
        previous: visible.findLast(card => card.index < current.index),
        next: visible.find(card => card.index > current.index),
    };
}
