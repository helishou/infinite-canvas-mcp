import type { CompiledReference, ReferenceIssue } from "./reference-contract.js";

export type H3SubmissionSubject = { id: string; name: string; ordinal: number; pictures: number[]; aliases: string[] };
export const subjectDefinitionsPattern = /(^[ \t]*subject_definitions[ \t]*[:：][ \t]*\r?\n)([\s\S]*?)(?=^[ \t]*(?:summary|retention_analysis|detailed_description|integrated_multimodal_description|overall_soundscape|non_diegetic_music|storyboard_timeline)[ \t]*[:：]|$(?![\s\S]))/im;
const pictureTag = /<Picture\s+(\d+)>/giu;
const subjectTag = /<Subject\s+(\d+)>/giu;
const stableTag = /\{\{(subject|picture):([^{}\r\n]{1,200})\}\}/gu;
// Dialogue is literal. Even an intentional mention of “Picture 1” inside
// speech must not be rewritten when reference slots are reordered.
export const mapH3PromptOutsideDialogue = (prompt: string, map: (part: string) => string) =>
    prompt.split(/(<d(?:\s[^>]*)?>[\s\S]*?<\/d>)/giu).map((part, i) => i % 2 ? part : map(part)).join("");
export const noDialogue = (prompt: string) => prompt.replace(/<d(?:\s[^>]*)?>[\s\S]*?<\/d>/giu, text => text.replace(/[^\r\n]/g, " "));
const stripPicture = (value: string) => value.replace(pictureTag, "").replace(/^[\s:：·-]+/u, "").trim();
const normalize = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const subjectRef = (ref: CompiledReference) => ref.mediaType === "image" && ref.usage === "reference"
    && !["storyboard", "keyframe"].includes(ref.role);
const owner = (ref: CompiledReference) => ref.subjectId || ref.groupId || ref.sourceNodeId || ref.assetId || ref.id;

export function createH3SubjectMap(references: CompiledReference[], names: ReadonlyMap<string, string> = new Map()): H3SubmissionSubject[] {
    const included = references.filter(ref => subjectRef(ref)
        && (ref.subjectId || ref.groupId || ["scene", "prop", "character_identity", "character_turnaround"].includes(ref.role)));
    // Picture order sets ordinal numbers, never a character's name. A
    // wardrobe image may be labelled after its donor and precede the face.
    const identityNames = new Map(names);
    const displayName = (ref: CompiledReference) => {
        // Formal slot labels may be pure ordinals. Prefer the actual slot name,
        // which describes the wearer (not the source/donor asset). A purpose
        // suffix explains a reference's limits but is not part of owner name.
        const name = String(ref.name || "").trim();
        const ownerName = ref.subjectId && ref.pictureBindingId && ref.picturePurpose?.length
            ? name.replace(/的[^（]+参考（仅取[^）]+）$/u, "").replace(/的(?:身份\/面容|体型|服装|环境|动作|构图|道具|表情)(?:、[^、]+)*参考$/u, "")
            : name;
        return ownerName || stripPicture(ref.label).split(" · ")[0];
    };
    for (const ref of included) {
        if (identityNames.has(owner(ref)) || !(ref.picturePurpose?.includes("identity") || ref.role === "character_identity")) continue;
        const name = displayName(ref);
        if (name) identityNames.set(owner(ref), name);
    }
    const byId = new Map<string, H3SubmissionSubject>();
    for (const ref of included) {
        const id = owner(ref);
        const row = byId.get(id) || { id, name: identityNames.get(id) || displayName(ref) || id, ordinal: byId.size + 1, pictures: [], aliases: [] };
        row.pictures.push(ref.ordinal);
        // A borrowed outfit's asset/node IDs identify the donor, not the wearer.
        for (const value of [ref.subjectId, ref.groupId, ref.id, ref.pictureBindingId]) {
            if (value && value !== id && !row.aliases.includes(value)) row.aliases.push(value);
        }
        byId.set(id, row);
    }
    return [...byId.values()];
}

const numbers = (text: string, pattern: RegExp) => [...new Set([...text.matchAll(pattern)].map(match => Number(match[1])))];
const mentions = (text: string, word: string) => Boolean(word) && (/\p{Script=Han}/u.test(word)
    ? word.length >= 2 && text.includes(word)
    : (` ${text} `).includes(` ${word} `));
const kind = (text: string) => {
    // Role nouns are a guard against an image of the wrong category, not a
    // substitute for entity identity among several matching images.
    if (/^(?:is\s+)?(?:the\s+)?(?:complete\s+|submerged\s+)?(?:environment|riverbed|scene|setting|background)\b|^(?:是|为)?(?:[\p{Script=Han}]{0,16})?(?:场景|河底|走廊)(?:\s|[，。(<]|$)/iu.test(text.trim())) return "scene";
    if (/^(?:is\s+)?(?:the\s+)?(?:man|woman|boy|girl)\b/iu.test(text.trim())) return "character";
    return undefined;
};
const category = (ref: CompiledReference | undefined) => !ref || !subjectRef(ref) ? undefined :
    ref.role === "scene" ? "scene" : ref.role === "prop" ? "prop" :
    ref.groupId || ref.role === "character_identity" || ref.role === "character_turnaround" ? "character" : undefined;

export function resolveH3AuthoredReferences(prompt: string, references: CompiledReference[],
    prior: ReadonlyMap<number, CompiledReference>, subjectMap: H3SubmissionSubject[], strict: boolean, canonicalSubjects: boolean) {
    const sourcePrompt = prompt;
    const pictures = new Map<number, number>();
    const subjects = new Map<number, H3SubmissionSubject>();
    const authored = new Map<string, number>();
    const issues: ReferenceIssue[] = [];
    const fail = (message: string) => issues.push({ code: "prompt_subject_reference_conflict", severity: "error", message });
    prompt = mapH3PromptOutsideDialogue(prompt, part => part.replace(stableTag, (tag, type: string, rawId: string) => {
        const id = rawId.trim();
        const candidates = type === "subject"
            ? subjectMap.filter(row => row.id === id || row.aliases.includes(id)).map(row => `<Subject ${row.ordinal}>`)
            : references.filter(ref => ref.mediaType === "image" && (ref.id === id || ref.pictureBindingId === id)).map(ref => ref.token);
        if (candidates.length === 1) return candidates[0];
        fail(`${tag} 不是本段唯一有效的稳定${type === "subject" ? "主体" : "图片绑定"}，请先读取本段参考映射`);
        return tag;
    }));
    const section = subjectDefinitionsPattern.exec(prompt);
    const definitions = section ? [...section[2].matchAll(/^[ \t]*(?:[-*][ \t]+)?<Subject\s+(\d+)>([^\r\n]*)/gimu)] : [];
    const byPicture = new Map(references.filter(ref => ref.mediaType === "image").map(ref => [ref.ordinal, ref]));
    const namedSubjectOrdinals = new Set<number>();
    const known = new Set<number>();
    const effectiveSet = new Map<number, number>();
    for (const definition of definitions) {
        const n = Number(definition[1]);
        if (known.has(n)) { fail(`<Subject ${n}> 在主体定义中重复出现，请合并或改用不同主体编号`); continue; }
        known.add(n);
        const body = definition[2].split(/<Picture\s+\d+>/iu, 1)[0];
        const wanted = kind(body);
        const normalized = normalize(body);
        const nameField = normalized.replace(/^(?:is\b|represents\b|refers to\b|是|为)\s*/u, "")
            .replace(/^the\s+/u, "").trim();
        // A longer exact name supersedes an embedded short name (小慕璃 vs 慕璃).
        const named = subjectMap.flatMap(row => [row.name, row.id].map(normalize)
            .filter(value => mentions(nameField, value) && (canonicalSubjects
                ? nameField === value || nameField.startsWith(`${value} `) : true))
            .map(value => ({ row, value })));
        const hits = [...new Set(named.filter(hit => !named.some(other => other.row !== hit.row
            && other.value !== hit.value && mentions(other.value, hit.value))).map(hit => hit.row))];
        const tags = numbers(definition[2], pictureTag);
        let match: H3SubmissionSubject | undefined = hits.length === 1 ? hits[0] : undefined;
        if (hits.length > 1) { fail(`<Subject ${n}> 同时匹配 ${hits.map(row => row.name).join("、")}，请明确主体`); continue; }
        if (!match && wanted === "scene" && canonicalSubjects) {
            const possible = subjectMap.filter(row => row.pictures.some(slot => category(byPicture.get(slot)) === "scene"));
            if (possible.length === 1) match = possible[0];
        }
        if (!match && canonicalSubjects && tags.length) {
            // Explicit image citations may establish unnamed ("the woman")
            // definitions only if every cited image independently agrees.
            const rows = subjectMap.filter(row => tags.every(slot => row.pictures.includes(slot)));
            if (rows.length === 1 && (!wanted || tags.every(slot => category(byPicture.get(slot)) === wanted))) match = rows[0];
        }
        if (!match) {
            if (strict && canonicalSubjects && wanted && tags.some(slot => {
                const role = category(byPicture.get(slot));
                return role && role !== wanted;
            })) fail(`<Subject ${n}> 的参考图不符合正文声明的用途：${tags.map(slot => `<Picture ${slot}>`).join("、")}`);
            continue;
        }
        if (wanted && match.pictures.some(slot => category(byPicture.get(slot)) && category(byPicture.get(slot)) !== wanted)) {
            fail(`<Subject ${n}> 的正文描述与 ${match.name} 的参考用途冲突（正确槽位：${match.pictures.join("、")}）`); continue;
        }
        subjects.set(n, match);
        if (hits.length === 1 && tags.length && tags.every(slot => match.pictures.includes(slot))) namedSubjectOrdinals.add(n);
        for (const source of tags) {
            const current = byPicture.get(source);
            const old = prior.get(source);
            const existing = current && match.pictures.includes(current.ordinal) ? current.ordinal : undefined;
            const oldSlot = old && match.pictures.includes(old.ordinal) ? old.ordinal : undefined;
            const target = existing ?? (strict ? undefined : oldSlot ?? (old ? (match.pictures.find(slot => !effectiveSet.has(slot)) ?? (match.pictures.length ? match.pictures[0] : undefined)) : undefined));
            const targetRef = target && byPicture.get(target);
            if (!target || !targetRef) {
                fail(`<Subject ${n}>（${match.name}）引用 <Picture ${source}> 与主体不符；允许的图片：${match.pictures.map(slot => `<Picture ${slot}>`).join("、")}`);
                continue;
            }
            if (pictures.has(source) && pictures.get(source) !== target) {
                fail(`<Picture ${source}> 在主体定义中指向不同素材，无法安全重排`); continue;
            }
            if (effectiveSet.has(target) && effectiveSet.get(target) !== source) {
                fail(`多个旧图片编号同时指向 <Picture ${target}>，请核对引用`); continue;
            }
            pictures.set(source, target);
            effectiveSet.set(target, source);
        }
    }
    const mentionedSubjects = new Set(numbers(noDialogue(prompt), subjectTag));
    if (strict && canonicalSubjects && definitions.length) {
        for (const n of mentionedSubjects) {
            if (!known.has(n)) fail(`正文引用了未在 subject_definitions 声明的 <Subject ${n}>`);
        }
    }
    const occupied = new Map<number, number>();
    for (const [n, row] of subjects) {
        if (canonicalSubjects && (occupied.has(row.ordinal) || (mentionedSubjects.has(row.ordinal) && !subjects.has(row.ordinal)))) {
            fail(`<Subject ${n}>（${row.name}）的编号与另一主体冲突，无法安全重排`);
        }
        occupied.set(row.ordinal, n);
        authored.set(row.id, canonicalSubjects ? row.ordinal : n);
    }
    if (strict && canonicalSubjects && subjects.size) for (const [n, row] of subjects) {
        if (n !== row.ordinal) fail(`<Subject ${n}> 正文为 ${row.name}，当前编号应为 <Subject ${row.ordinal}>`);
    }
    // Other media tokens (e.g. a storyboard/first-frame anchor) retain their own slots,
    // unless a known permutation would make such an unresolved use ambiguous.
    const used = numbers(noDialogue(prompt), pictureTag);
    for (const source of used) {
        if (pictures.has(source) || !effectiveSet.has(source)) continue;
        const priorSlot = strict ? undefined : prior.get(source)?.ordinal;
        if (priorSlot && !effectiveSet.has(priorSlot)) pictures.set(source, priorSlot);
        else fail(`<Picture ${source}> 的原归属无法确认；请按实际参考图槽位更新正文`);
    }
    if (issues.length) return { prompt: sourcePrompt, issues, authored: new Map<string, number>(), recognized: subjects.size > 0 || issues.length > 0 };
    const rewritten = mapH3PromptOutsideDialogue(prompt, part => part
        .replace(pictureTag, (tag, n) => pictures.has(Number(n)) ? `<Picture ${pictures.get(Number(n))}>` : tag)
        .replace(subjectTag, (tag, n) => canonicalSubjects && subjects.has(Number(n)) ? `<Subject ${subjects.get(Number(n))!.ordinal}>` : tag));
    return { prompt: rewritten, issues, authored, namedSubjectOrdinals, recognized: subjects.size > 0 || prompt !== sourcePrompt };
}
