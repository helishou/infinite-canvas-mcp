import { stableH3Fingerprint } from "./h3-cache.js";
import { mediaStorageKey } from "./h3-run-input.js";
import type { projectH3Submission } from "./h3-child-submission.js";

type Projection = Pick<ReturnType<typeof projectH3Submission>, "selected" | "composite" | "editableReferences">;

/** Ordered effective archive locators. A sheet depends on every source panel,
 * not on its virtual URL or the representative Picture alone. */
export function h3ReferenceArchiveKeys(projection: Projection): string[] {
    const { selected, composite, editableReferences } = projection;
    const keyOf = (ref: { storageKey?: string; url?: string } | undefined) =>
        String(ref?.storageKey || mediaStorageKey(ref?.url || "") || "");
    return [...selected.imageRefs, ...selected.videoRefs, ...selected.audioRefs].flatMap(ref => {
        if (composite && String(ref.id || ref.bindingId || "") === composite.representativeBindingId) {
            return composite.sourceBindingIds.map(id => keyOf(editableReferences.find(row => row.id === id))).filter(Boolean);
        }
        const key = keyOf(ref);
        return key ? [key] : [];
    });
}

export function h3ReferenceArchiveIdentity(keys: string[], digest: (key: string) => string | null | undefined) {
    return keys.length ? stableH3Fingerprint(keys.map(key => [key, digest(key) || null])) : undefined;
}

export function h3ReferenceArchivesProven(keys: string[], current: (key: string) => string | null | undefined, historical: Record<string, string> = {}) {
    return keys.every(key => {
        const digest = current(key);
        return Boolean(digest && historical[key] === digest);
    });
}
