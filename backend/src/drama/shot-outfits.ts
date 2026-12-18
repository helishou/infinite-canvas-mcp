import { isClothingPictureBinding, isSubjectPromptAssembly, resolveSubjectPictureBindingIds } from "@basketikun/canvas-agent/drama/production-contract";

type Row = Record<string, any>;
const rows = (value: unknown): Row[] => Array.isArray(value) ? value : [];
export type ShotOutfit = { shot: number; subjectId: string; pictureBindingId: string; storageKey: string };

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
