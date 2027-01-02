import { referenceEditContentKey, referencePolicyMediaKey } from "@basketikun/canvas-agent/reference-contract";

type Row = Record<string, any>;
type PolicyListEdit = { disabled: string[]; additionsMode?: "replace"; additions?: Row[]; excluded?: Row[] };
const rows = (value: unknown): Row[] => Array.isArray(value) ? value : [];
const frameReference = (r: Row) => r.role === "storyboard" || r.role === "keyframe";

/** The SDK supplies the edited ordinary list; the production source owns only explicit
 * additions and exclusions. Never freeze all displayed/derived bindings into that policy. */
export function sourceReferenceListEdit(clip: Row, sourcePolicy: Row, editableRows: Row[], removed: Row[] = []): PolicyListEdit {
    const desired = editableRows.filter(r => !frameReference(r) && !r.groupId);
    const before = new Map(rows(clip.referenceBindings).map(r => [String(r.id), r]));
    const explicit = new Map(rows(sourcePolicy.additions).map(r => [String(r.id), r]));
    const desiredIds = new Set(desired.map(r => String(r.id)));
    const changes = desired.filter(r => !before.has(String(r.id)) || referenceEditContentKey(before.get(String(r.id))!) !== referenceEditContentKey(r));
    // Removed uses and same-ID replacement are explicit; merely omitting a different
    // projected row is not permission to erase it (e.g. placeholder/Shot/group slots).
    const excluded = new Map<string, Row>();
    const replacedUses = changes.flatMap(r => {
        const prior = before.get(String(r.id));
        return prior && referencePolicyMediaKey(prior) !== referencePolicyMediaKey(r) ? [prior] : [];
    });
    for (const r of [...removed, ...replacedUses]) {
        if (!r.storageKey || frameReference(r) || r.groupId) continue;
        excluded.set(String(r.id), r);
        if (!desiredIds.has(String(r.id))) explicit.delete(String(r.id));
    }
    for (const r of changes) explicit.set(String(r.id), r);
    const addressed = new Set([...desiredIds, ...excluded.keys()]);
    const disabled = [...new Set([
        ...(Array.isArray(sourcePolicy.disabled) ? sourcePolicy.disabled.filter(id => !addressed.has(String(id))) : []),
        ...[...before.values()].filter(r => !addressed.has(String(r.id)) && r.enabled === false).map(r => String(r.id)),
        ...desired.filter(r => r.enabled === false).map(r => String(r.id)),
    ])];
    if (!changes.length && !excluded.size) return { disabled };
    return { disabled, additionsMode: "replace" as const, additions: [...explicit.values()], ...(excluded.size ? { excluded: [...excluded.values()] } : {}) };
}
