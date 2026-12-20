import type { CompiledReference, ReferenceIssue } from "./reference-contract.js";

import { noDialogue, subjectDefinitionsPattern } from "./h3-subject-map.js";

/** Only character evidence can identify a wearer. A scene may have a formal
 * subjectId of its own, and a generic image may legitimately be a wardrobe binding. */
export function isOutfitCharacterReference(ref: CompiledReference): ref is CompiledReference & { subjectId: string } {
    if (ref.mediaType !== "image" || ref.usage !== "reference" || !ref.subjectId) return false;
    if (ref.role === "character_identity" || ref.role === "character_turnaround") return true;
    return ref.role === "other" && (Boolean(ref.groupId && ref.outfitId) ||
        (ref.picturePurpose ?? []).some(purpose => ["clothing", "wardrobe"].includes(purpose)));
}

// A reference can be cited by a scene/prop to describe its surroundings. A
// bare citation is not proof the defined Subject is the person in the image.
// Named/structured entities are resolved independently by the formal registry.
const explicitCharacter = /^[ \t]*(?:(?:is|refers to|represents)\s+)?(?:(?:the|a|an)\s+)?(?:man|woman|boy|girl|person|actor|actress|dancer|character)\s+(?:in|from|shown in|depicted in|represented by|pictured in)\s+<Picture\s+\d+>|^[ \t]*(?:是|为|指的是)?\s*<Picture\s+\d+>\s*(?:中|里)(?:的)?(?:男人|女人|男子|女子|人物|角色|舞者)(?=$|[，。；;，、\s])/iu;


/** Read the author's declarations *after* Picture projection and *before*
 * filling legacy unanchored lines. Binding order is not a Subject label map. */
export function outfitSubjectOrdinals(authoredPrompt: string, references: CompiledReference[]) {
    const images = references.filter(ref => ref.mediaType === "image");
    const byPicture = new Map(images.map(ref => [ref.ordinal, ref]));
    const ordinals = new Map<string, Set<number>>();
    const declared = new Set<number>();
    const ambiguous = new Set<number>();
    const prose = noDialogue(authoredPrompt);
    const definitions = subjectDefinitionsPattern.exec(prose)?.[2] || "";
    for (const line of definitions.split(/\r?\n/u)) {
        const declaration = /^[ \t]*<Subject\s+(\d+)>/iu.exec(line);
        if (!declaration) continue;
        const ordinal = Number(declaration[1]);
        if (!Number.isSafeInteger(ordinal) || ordinal < 1) continue;
        if (declared.has(ordinal)) ambiguous.add(ordinal);
        declared.add(ordinal);
        // Don't assign a citation of someone else's reference to this definition.
        const citations = [...line.matchAll(/<Picture\s+(\d+)>/giu)].map(m => byPicture.get(Number(m[1])));
        const owners = new Set(citations.flatMap(ref => ref && isOutfitCharacterReference(ref) ? [ref.subjectId] : []));
        const body = line.slice(declaration[0].length);
        if (owners.size !== 1 || !explicitCharacter.test(body) || citations.some(ref => !ref || !isOutfitCharacterReference(ref))
            || /<Subject\s+\d+>/iu.test(body)) ambiguous.add(ordinal);
        for (const owner of owners) {
            const labels = ordinals.get(owner) ?? new Set<number>();
            labels.add(ordinal);
            ordinals.set(owner, labels);
        }
    }
    const result = new Map<string, number>();
    for (const [owner, labels] of ordinals) {
        const [label] = labels;
        if (labels.size === 1 && !ambiguous.has(label)) result.set(owner, label);
    }
    // Plain single-character shots sometimes have no authored labels at all.
    // Only when every image belongs to that one character can we introduce a
    // fresh Subject 1 without claiming an existing character, prop or scene.
    if (!/<Subject\s+\d+>/iu.test(prose) && images.length && images.every(isOutfitCharacterReference)) {
        const owners = new Set(images.map(ref => ref.subjectId));
        if (owners.size === 1) result.set(images[0].subjectId, 1);
    }
    return result;
}

/** Validate only the whole-line directive emitted by the projector. Never try to
 * classify free prose, a quotation, a negation or the outfit description. */
export function authoredShotOutfitDirectives(prompt: string, references: CompiledReference[], wearerOrdinals: ReadonlyMap<string, number>,
    schedule: Record<string, unknown>[], issues: ReferenceIssue[]) {
    const present = new Set<string>();
    let conflict = false;
    const byPicture = new Map(references.filter(ref => ref.mediaType === "image").map(ref => [ref.ordinal, ref]));
    const directive = /^[ \t]*Shot[ \t]+(\d+)[ \t]*[:：][ \t]*<Subject[ \t]+(\d+)>[ \t]+wears[ \t]+the[ \t]+outfit[ \t]+from[ \t]+<Picture[ \t]+(\d+)>(?:[ \t]+\([^\r\n]*\))?[ \t]*[.。]?[ \t]*\r?$/gimu;
    const key = (shot: unknown, subject: number, picture: number) => `${shot}:${subject}:${picture}`;
    for (const match of noDialogue(prompt).matchAll(directive)) {
        const [shot, subject, picture] = match.slice(1).map(Number);
        const ref = byPicture.get(picture);
        const id = key(shot, subject, picture);
        if (present.has(id)) continue;
        present.add(id);
        const choices = schedule.filter(choice => choice.shot === shot && choice.subjectId === ref?.subjectId);
        if (ref && isOutfitCharacterReference(ref) && wearerOrdinals.get(ref.subjectId) === subject
            && (!choices.length || choices.some(choice => ref.pictureBindingId && choice.pictureBindingId === ref.pictureBindingId
                && ref.storageKey && choice.storageKey === ref.storageKey))) continue;
        conflict = true;
        issues.push({ severity: "error", code: "shot_outfit_directive_conflict", bindingId: ref?.id,
            message: `镜头 ${shot} 的服装指令 <Subject ${subject}> / <Picture ${picture}> 与当前角色或本镜选定的造型不符，或无法唯一确认；请修正该行。` });
    }
    return { conflict, has: (shot: unknown, subject: number, picture: number) => present.has(key(shot, subject, picture)) };
}
