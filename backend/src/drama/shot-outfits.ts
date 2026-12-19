import { createHash } from "node:crypto";
import { canonicalProduction, isClothingPictureBinding, isSubjectPromptAssembly, resolveSubjectPictureBindingIds } from "@basketikun/canvas-agent/drama/production-contract";

type Row = Record<string, any>;
const rows = (value: unknown): Row[] => Array.isArray(value) ? value : [];
export type ShotOutfit = { shot: number; subjectId: string; pictureBindingId: string; storageKey: string };

/** The write accepts legacy source-node/entity IDs as well as the registered Subject ID. */
export function lookSubjectIds(subject: Row) {
    return new Set([subject.id, subject.entityRef?.id, subject.entityRef?.sharedAssetId || subject.entityRef?.assetId || subject.sharedAssetId || subject.assetId,
        ...rows(subject.pictureBindings).map(binding => binding.sourceNode?.nodeId)].filter(Boolean).map(String));
}

/** Prefer registered IDs. A legacy alias shared by multiple records must never select either one by insertion order. */
export function lookSubjectIndex(subjects: Row[]) {
    const canonical = new Map(subjects.map(s => [String(s.id), s]));
    const aliases = new Map<string, Row | undefined>();
    for (const subject of subjects) for (const id of lookSubjectIds(subject)) {
        if (canonical.has(id)) continue;
        if (!aliases.has(id)) aliases.set(id, subject);
        else if (aliases.get(id) !== subject) aliases.set(id, undefined);
    }
    const byId = (id: string) => canonical.get(id) ?? aliases.get(id);
    return { byId, requested(id: string) {
        if (canonical.has(id) || aliases.has(id)) return byId(id);
        // Older shared-asset references sometimes contain only the library suffix.
        const matches = subjects.filter(s => [...lookSubjectIds(s)].some(alias => alias.endsWith(`_${id}`) || alias.endsWith(`SHARED_${id}`)));
        return matches.length === 1 ? matches[0] : undefined;
    }};
}

/** One token per affected Shot/Subject. Ignore story text, other subjects and unused catalog entries.
 * Include actual selectors and effective targets (including inherited and explicit-empty states). */
export function segmentLookBaselines(source: Row, shotIds: string[], index = lookSubjectIndex(rows(source.subject_registry))): Record<string, Record<string, string>> {
    const members = new Set(shotIds);
    const bySubject = new Map<string, [string, string][]>();
    for (const shot of rows(source.shots)) {
        const shotId = String(shot.id);
        if (!members.has(shotId)) continue;
        const selections = new Map<string, unknown[]>();
        for (const u of rows(shot.subject_usages)) {
            const subject = index.byId(String(u.subjectId));
            if (!subject || subject.kind !== "character" && subject.entityRef?.kind !== "character") continue;
            const bindings = resolveSubjectPictureBindingIds(subject, u).bindingIds.map(id => {
                const b = rows(subject.pictureBindings).find(b => b.id === id);
                return [id, b?.sourceNode, b?.selection, b?.storageKey];
            });
            const id = String(subject.id), states = selections.get(id) || [];
            states.push([u.subjectId, u.presentation, u.pictureBindingMode, u.pictureBindingIds || [], bindings]);
            selections.set(id, states);
        }
        for (const [id, states] of selections) {
            const hashes = bySubject.get(id) || [];
            hashes.push([shotId, createHash("sha256").update(canonicalProduction(states)).digest("hex")]);
            bySubject.set(id, hashes);
        }
    }
    return Object.fromEntries([...bySubject].map(([id, hashes]) => [id, Object.fromEntries(hashes)]));
}

/** An edit owns the picture selectors on its Shot usage, never a second Clip-wide look list. */
export function shotOutfits(source: Row, shotIds: string[]) {
    const subjects = new Map(rows(source.subject_registry).map(row => [String(row.id), row]));
    const shots = new Map(rows(source.shots).map(row => [String(row.id), row]));
    const owners = new Set<string>();
    const schedule: ShotOutfit[] = [];
    if (!isSubjectPromptAssembly(source)) return { owners, schedule };
    shotIds.forEach((shotId, i) => {
        for (const usage of rows(shots.get(shotId)?.subject_usages)) {
            const subjectId = String(usage.subjectId), subject = subjects.get(subjectId);
            if (!subject || subject.kind !== "character" || usage.presentation !== "visible") continue;
            const pictures = rows(subject.pictureBindings);
            const ids = resolveSubjectPictureBindingIds(subject, usage).bindingIds;
            if (usage.pictureBindingMode === "explicit" && !ids.length) owners.add(subjectId);
            for (const id of ids) {
                const pic = pictures.find(row => row.id === id);
                if (!pic || !isClothingPictureBinding(pic) || pic.selection?.mode !== "selected_result") continue;
                const prefix = String(pic.sourceNode?.nodeId || "") + ":character-image:";
                const result = String(pic.selection.resultId || "");
                if (!result.startsWith(prefix) || !result.slice(prefix.length)) continue;
                owners.add(subjectId);
                schedule.push({ shot: i + 1, subjectId, pictureBindingId: id, storageKey: result.slice(prefix.length) });
            }
        }
    });
    return { owners, schedule };
}
