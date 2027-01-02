import { characterGroupBindings, referenceEditContentKey } from "../../../../../canvas-agent/src/canvas/reference-contract";
import { canonicalProduction } from "../../../../../canvas-agent/src/drama/production-canonical";

type Row = Record<string, any>;
const rows = (value: unknown): Row[] => Array.isArray(value) ? value : [];
const frameReference = (ref: Row) => ref.role === "storyboard" || ref.role === "keyframe";

/** Edits to ordinary slots and their ordering relative to live group slots go to production.
 * The actual group membership/voice/look has its own editing path. */
export function ordinaryReferenceEditChanged(before: Row, after: Row) {
    const groupIds = (s: Row) => new Set(Object.values(s.h3CharacterGroups || {}).flatMap(g =>
        characterGroupBindings(g as Row).map(r => r.id)));
    const oldGroups = groupIds(before), newGroups = groupIds(after);
    const commonGroups = [...oldGroups].filter(id => newGroups.has(id));
    const fingerprint = (s: Row) => {
        const ordinary = rows(s.referenceBindings).filter(r => !r.groupId && !frameReference(r));
        const map = new Map(ordinary.map(r => [r.id, r]));
        const known = new Set([...map.keys(), ...commonGroups]);
        const order = [...new Set([...(s.referenceOrder || []), ...known])].filter(id => known.has(id));
        return canonicalProduction(order.map(id => map.has(id) ? [id, referenceEditContentKey(map.get(id)!), map.get(id)!.enabled !== false] : [id]));
    };
    return fingerprint(before) !== fingerprint(after);
}
