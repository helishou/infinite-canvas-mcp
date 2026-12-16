import { isDeepStrictEqual } from "node:util";
import type { Op } from "./contract.js";

type Change = Op<"edit_director_continuity">["changes"][number];
type Row = Record<string, any>;
const plain = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);

export const ledgerRowKey = (row: Row) => String(row.id || `${row.timeline_id}:${row.fact_id}`);

// Edits carry complete rows. Reconcile unchanged fields with the current record,
// treating arrays (e.g. coverage event_ids) as atomic, just like the Web editor.
function mergeFields(base: unknown, local: unknown, current: unknown, conflict: () => never): unknown {
    if (isDeepStrictEqual(base, current) || isDeepStrictEqual(local, current)) return local;
    if (isDeepStrictEqual(base, local)) return current;
    if (!plain(base) || !plain(local) || !plain(current)) return conflict();
    const keys = new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(current)]);
    return Object.fromEntries([...keys].flatMap(key => {
        const value = mergeFields(base[key], local[key], current[key], conflict);
        return value === undefined ? [] : [[key, value]];
    }));
}

/** Only compare rows addressed by this delayed operation. Neither a revision
 * bump nor a different row of the same collection is itself a conflict. */
export function rebaseContinuityChanges(changes: Change[], base: Row, current: Row, conflict: () => never): Change[] {
    const lookup = (ledger: Row, change: Change) =>
        ledger[change.collection]?.find((row: Row) => ledgerRowKey(row) === change.id);
    return changes.map(change => {
        const old = lookup(base, change), live = lookup(current, change);
        if (isDeepStrictEqual(old, live) || (change.action === "upsert" && isDeepStrictEqual(change.value, live))) return change;
        if (change.action === "delete" || !old || !live || !change.value) return conflict();
        return { ...change, value: mergeFields(old, change.value, live, conflict) as Row };
    });
}

/** Event IDs are independently minted by each editor. Two new IDs can target
 * the same frame even after a successful merge by row ID. Check the final
 * positions so a move and delete in one edit remain valid. */
export function occupiedContinuityFrame(changes: Change[], events: Row[]) {
    const edits = changes.filter(change => change.collection === "events");
    if (!edits.length) return false;
    const positions = new Map(events.map(row => [row.id, row]));
    const key = (row: Row) => JSON.stringify(row.local_frame === undefined
        ? [row.timeline_id, row.fact_id, row.frame]
        : [row.timeline_id, row.fact_id, row.shot_id, row.local_frame]);
    const moved = new Set<string>();
    for (const change of edits) {
        const prior = positions.get(change.id);
        if (change.action === "delete") positions.delete(change.id);
        else if (change.value) {
            if (!prior || key(prior) !== key(change.value)) moved.add(key(change.value));
            positions.set(change.id, change.value);
        }
    }
    const seen = new Set<string>();
    for (const row of positions.values()) {
        const frame = key(row);
        if (!moved.has(frame)) continue;
        if (seen.has(frame)) return true;
        seen.add(frame);
    }
    return false;
}
