import { compileReferenceSubmission, type CompiledReference, type ReferenceIssue } from "./reference-contract.js";
import { mapH3PromptOutsideDialogue, noDialogue, resolveH3AuthoredReferences, type H3SubmissionSubject } from "./h3-subject-map.js";
import { hasStoryboardSlots, storyboardFrames, savedStoryboardCues, stripStoryboardCues, addStoryboardCues, type StoryboardCue } from "./storyboard-cues.js";
import { ensurePictureTagsForBindings, withoutGeneratedLegend } from "./picture-legend.js";

type Clip = Record<string, unknown>;
type Manifest = { references: CompiledReference[]; subjectMap: H3SubmissionSubject[]; legacyPromptPictureOrdinals?: Readonly<Record<string, number>> };
type Citation = { id: string; use: string; formal?: string; archiveKeys?: string[] };
/** Only used while a saved draft refers to a removed or reassigned identity. No copy of the editable prompt. */
export type ReferencePromptBaseline = { version: 1; citations: Record<string, Citation>; generatedLegend?: string };
type EditPatch = { storyboardPromptCues?: StoryboardCue[]; prompt?: string; productionClipProjection?: Clip; referencePromptBaseline?: ReferencePromptBaseline | null };
const object = (v: unknown): Clip => v && typeof v === "object" && !Array.isArray(v) ? v as Clip : {};
const tokens = /<(Picture|Subject|Video|Audio)\s+(\d+)>|\{\{(picture|subject):([^{}\r\n]+)\}\}/giu;
const canonical = (tag: string) => tag.replace(tokens, (_, kind, n, stableKind, id) => kind
    ? "<" + kind[0].toUpperCase() + kind.slice(1).toLowerCase() + " " + Number(n) + ">"
    : "{{" + stableKind.toLowerCase() + ":" + id.trim() + "}}");
const cited = (s: string) => [...noDialogue(s).matchAll(tokens)].map(m => canonical(m[0]));
const projection = (clip: Clip) => object(clip.productionClipProjection);
const saved = (clip: Clip) => (projection(clip).targetId ? projection(clip).referencePromptBaseline : clip.referencePromptBaseline) as ReferencePromptBaseline | null | undefined;
const patchBaseline = (clip: Clip, baseline: ReferencePromptBaseline | null): EditPatch => {
    const p = projection(clip);
    if (!p.targetId) return { referencePromptBaseline: baseline };
    const { referencePromptBaseline: _old, ...rest } = p;
    return { productionClipProjection: baseline ? { ...rest, referencePromptBaseline: baseline } : rest };
};
type Slot = Citation & { token: string; aliases: string[] };
function slots({ references, subjectMap, legacyPromptPictureOrdinals }: Manifest): Slot[] {
    // Local archive wrappers are not registered Subjects. Preparing the same authored
    // binding can rename its synthetic catalog asset when its archived version changes.
    const imageByOrdinal = new Map(references.filter(r => r.mediaType === "image").map(r => [r.ordinal, r]));
    const archiveSlot = (r?: CompiledReference) => r?.mediaBinding === "fixed_archive" && !r.subjectId && !r.groupId;
    const subjectKey = (row: H3SubmissionSubject) => {
        const only = row.pictures.length === 1 ? imageByOrdinal.get(row.pictures[0]) : undefined;
        return only && archiveSlot(only) ? "archive-slot:" + only.id : row.id;
    };
    const subjects = new Map(subjectMap.flatMap(row => row.pictures.map(n => [n, subjectKey(row)] as const)));
    return [...references.map(ref => {
        const owner = ref.mediaType === "image" ? subjects.get(ref.ordinal) || "" : ref.subjectId || "";
        const kind = [ref.mediaType, ref.role, ref.usage, owner, ref.pictureBindingId || "", [...ref.picturePurpose || []].sort()];
        // A new image version of the SAME bound object is a valid intentional replacement.
        // Another owner or asset behind the same physical id is not. A regenerated row
        // may transfer a citation only via unique formal binding, owner AND identical media.
        const logicalAsset = ref.groupId && ref.outfitId ? [ref.groupId, ref.outfitId] : archiveSlot(ref) ? ref.id : ref.assetId;
        const raw = legacyPromptPictureOrdinals?.[ref.id];
        return { token: raw ? "<Picture " + raw + ">" : ref.token, id: ref.id, use: JSON.stringify([...kind, logicalAsset, ref.sourceNodeId || ""]),
            ...(owner && ref.pictureBindingId && (ref.storageKey || ref.url) ? {
                formal: JSON.stringify([...kind, ref.storageKey || ref.url]),
            } : {}),
            aliases: ref.mediaType === "image" ? [ref.id, ref.pictureBindingId].filter(Boolean).map(id => "{{picture:" + id + "}}") : [] };
    }), ...subjectMap.map(row => ({ token: "<Subject " + row.ordinal + ">", id: subjectKey(row), use: "subject",
        aliases: [row.id, ...row.aliases].map(id => "{{subject:" + id + "}}") }))];
}
function atToken(live: Slot[], token: string) {
    const found = live.filter(slot => slot.token === token || slot.aliases.includes(token));
    return found.length === 1 ? found[0] : undefined;
}
function destination(live: Slot[], cue: Citation): Slot | undefined {
    const exact = live.filter(slot => slot.id === cue.id && slot.use === cue.use);
    if (exact.length) return exact.length === 1 ? exact[0] : undefined;
    if (live.some(slot => slot.id === cue.id && slot.use !== "subject")) return undefined;
    const aliases = cue.formal ? live.filter(slot => slot.formal === cue.formal) : [];
    return aliases.length === 1 ? aliases[0] : undefined;
}
function agrees(cue: Citation, token: string, live: Slot[]) {
    const found = destination(live, cue);
    return Boolean(found && atToken(live, token) === found);
}
function withoutLegend(prompt: string, refs: CompiledReference[], prior?: ReferencePromptBaseline | null) {
    if (prior?.generatedLegend && (prompt === prior.generatedLegend || prompt.startsWith(prior.generatedLegend + "\n")))
        return prompt.slice(prior.generatedLegend.length).replace(/^\n/u, "");
    return withoutGeneratedLegend(prompt, refs);
}
export const REFERENCE_PROMPT_IDENTITY_ISSUE = "prompt_reference_identity_changed";

// A formal definition with a unique, explicit entity name AND its live Picture
// witnesses the Subject ordinal even when an older write left a stale baseline.
// Never infer this from a generic "the woman", or transfer a Picture citation:
// two outfits belonging to the same woman are still different references.
function namedSubjectCitations(clip: Clip, body: string, manifest: Manifest) {
    if (!projection(clip).targetId) return new Set<string>();
    const result = resolveH3AuthoredReferences(body, manifest.references, new Map(), manifest.subjectMap, true, true);
    return new Set(result.issues.length ? [] : [...(result.namedSubjectOrdinals ?? [])].map(n => `<Subject ${n}>`));
}

/** Always compare BEFORE scene coalescing, composite sheets or injected wardrobe cues. */
export function savedReferencePromptIssues(clip: Clip, manifest: Manifest): ReferenceIssue[] {
    const baseline = saved(clip);
    if (!baseline) return [];
    const live = slots(manifest);
    const body = withoutLegend(String(clip.prompt || ""), manifest.references, baseline);
    const used = new Set(cited(body));
    const conflicts = Object.entries(baseline.citations).filter(([token, cue]) => used.has(token) && !agrees(cue, token, live));
    const witnessed = conflicts.some(([token]) => token.startsWith("<Subject ")) ? namedSubjectCitations(clip, body, manifest) : new Set<string>();
    return conflicts.flatMap(([token, cue]) => !witnessed.has(token) ? [{ severity: "error", code: REFERENCE_PROMPT_IDENTITY_ISSUE,
            message: `正文中的 ${token} 已不再对应原绑定（${cue.id}）。请修改这处引用，或恢复原参考后再生成。` }] : []);
}

export type ReferenceCitationRepair = {
    status:"unchanged"|"repairable"|"author_review";
    conflicts:Array<{token:string;originalId:string;clauses:string[];reason:string}>;
    moves:Array<{from:string;to:string;id:string}>;
    patch?:EditPatch;
};

/** Exact recorded archive references, never a remote URL or a path. Older
 * baselines may lack this evidence; do not look up a newer cover to invent it. */
function archiveKey(value: unknown): string | undefined {
    if (typeof value !== "string" || value.length > 512 || /[\\/\x00-\x1f]/u.test(value)) return undefined;
    return /^(?:image|video|audio|file):[^:]+$/u.test(value) ? value : undefined;
}
function tuple(value: unknown): unknown[] {
    if (typeof value !== "string") return [];
    try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
}
const stringOrNull = (value: unknown) => typeof value === "string" && value ? value : null;
function refsForSlot(manifest: Manifest, slot: Slot) {
    if (slot.use !== "subject") return manifest.references.filter(ref => ref.id === slot.id);
    const subject = manifest.subjectMap.find(row => row.ordinal === Number(slot.token.match(/^<Subject (\d+)>$/u)?.[1]));
    return subject ? manifest.references.filter(ref => ref.mediaType === "image" && subject.pictures.includes(ref.ordinal)) : [];
}
function originalReviewEvidence(cue: Citation, prior: ReferencePromptBaseline) {
    const kind = tuple(cue.use), formal = tuple(cue.formal), isSubject = cue.use === "subject";
    // A historical Subject citation is not an image proof. Only link old
    // Picture citations whose recorded owner is exactly the old Subject.
    const related = isSubject ? Object.values(prior.citations).filter(row => tuple(row.use)[3] === cue.id) : [cue];
    const archiveKeys = [...new Set([...(Array.isArray(cue.archiveKeys) ? cue.archiveKeys : []), archiveKey(formal[6]),
        ...related.flatMap(row => [...(Array.isArray(row.archiveKeys) ? row.archiveKeys : []), archiveKey(tuple(row.formal)[6])])]
        .map(archiveKey).filter((key): key is string => !!key))].sort();
    return {id:cue.id,slotKind:isSubject?"subject" as const:kind.length===8?"media" as const:"unknown" as const,
        subjectId:isSubject?cue.id:stringOrNull(kind[3]),pictureBindingId:stringOrNull(kind[4]),assetId:stringOrNull(kind[6]),
        sourceNodeId:stringOrNull(kind[7]),role:stringOrNull(kind[1]),usage:stringOrNull(kind[2]),
        picturePurpose:Array.isArray(kind[5])?kind[5].filter((item):item is string=>typeof item==="string"):[],
        groupOutfit:Array.isArray(kind[6])&&kind[6].length===2&&kind[6].every(item=>typeof item==="string")?kind[6] as string[]:null,archiveKeys,
        archiveEvidence:archiveKeys.length?"recorded" as const:"unavailable" as const};
}

/** A semantic reviewer sees the recorded historical binding, the actual
 * current token mapping, and any uniquely proven old destination separately.
 * Neither an occupied ordinal nor a repeated picture is an identity match. */
export function referenceCitationReviewEvidence(project:Clip,clip:Clip) {
    const manifest=compileReferenceSubmission(project,clip),live=slots(manifest),prior=saved(clip);
    const check=previewReferenceCitationRepair(project,clip);
    const citations=check.conflicts.map(({token,reason})=>{
        const cue=token&&prior?.citations[token],slot=token?atToken(live,token):undefined;
        const refs=slot?refsForSlot(manifest,slot):[];
        const uniqueDestination=cue?destination(live,cue):undefined;
        return {token,reason,original:cue&&prior?originalReviewEvidence(cue,prior):null,
            current:slot?{slotId:slot.id,subjectId:slot.use==="subject"?slot.id:stringOrNull(tuple(slot.use)[3]),
                referenceIds:refs.map(ref=>ref.id)}:null,
            originalDestinations:uniqueDestination?[uniqueDestination.token]:[]};
    });
    return {citations,subjects:manifest.subjectMap,
        references:manifest.references.map(({id,assetId,ordinal,token,role,usage,mediaType,subjectId,pictureBindingId,picturePurpose,sourceNodeId,groupId,outfitId,storageKey,label})=>
            ({id,assetId,ordinal,token,role,usage,mediaType,subjectId,pictureBindingId,picturePurpose,sourceNodeId,groupId,outfitId,storageKey:archiveKey(storageKey)??null,label}))};
}
/** Recover a saved citation only when the original identity has a unique live
 * destination. Do not infer a new scene/character from an equal ordinal,
 * image bytes, or a user-facing name. Preserve authored text and dialogue. */
export function previewReferenceCitationRepair(project:Clip,clip:Clip):ReferenceCitationRepair {
    const prompt=String(clip.prompt||""),prior=saved(clip);
    const unchanged:ReferenceCitationRepair={status:"unchanged",conflicts:[],moves:[]};
    if(!prior)return unchanged;
    const manifest=compileReferenceSubmission(project,clip),live=slots(manifest),body=withoutLegend(prompt,manifest.references,prior);
    const used=new Set(cited(body)),witnessed=namedSubjectCitations(clip,body,manifest);
    const unresolved:ReferenceCitationRepair["conflicts"]=[],moves:ReferenceCitationRepair["moves"]=[];
    const targets=new Map<string,string>();
    const seenDestinations=new Map<string,string>();
    const clauses=(token:string)=>noDialogue(body).split(/(?<=[。！？；!?;])|\r?\n/u)
        .filter(line=>cited(line).includes(token)).map(line=>line.trim()).filter(Boolean);
    // Every cited tag must have a consistent destination, including tags
    // that were not in the stale baseline. Never alias two different uses.
    for(const token of used){
        const cue=prior.citations[token],current=atToken(live,token);
        const found=cue&&!witnessed.has(token)?destination(live,cue):current;
        if(!found||token.startsWith("{{")&&current!==found){
            unresolved.push({token,originalId:cue?.id??"",clauses:clauses(token),reason:"No unique original identity in current manifest"});continue;
        }
        const final=token.startsWith("{{")?token:found.token;
        const competing=targets.get(final),sourceIdentity=cue&&!witnessed.has(token)?cue.id+"|"+cue.use:found.id+"|"+found.use;
        const destinationIdentity=found.id+"|"+found.use;
        const otherSource=seenDestinations.get(destinationIdentity);
        if((competing&&competing!==destinationIdentity)||(otherSource&&otherSource!==sourceIdentity)){
            unresolved.push({token,originalId:cue?.id??found.id,clauses:clauses(token),reason:"Two authored uses collide at one current token"});continue;
        }
        targets.set(final,destinationIdentity);seenDestinations.set(destinationIdentity,sourceIdentity);
        if(token!==final)moves.push({from:token,to:final,id:found.id});
    }
    if(unresolved.length)return {status:"author_review",conflicts:unresolved,moves:[]};
    const map=new Map(moves.map(m=>[m.from,m.to]));
    const remapped=mapH3PromptOutsideDialogue(body,part=>part.replace(tokens,tag=>{
        const to=map.get(canonical(tag)),n=to?.match(/\d+/u)?.[0];
        return n?tag.replace(/\d+/u,n):tag;
    }));
    const repaired=body===prompt?remapped:ensurePictureTagsForBindings(remapped,manifest.references);
    const patch:EditPatch={...patchBaseline(clip,null),...(repaired!==prompt?{prompt:repaired}:{})};
    const check=compileReferenceSubmission(project,{...clip,...patch},{strictAuthoredReferences:true});
    const errors=check.issues.filter(issue=>issue.severity==="error");
    if(errors.length)return {status:"author_review",conflicts:errors.map(error=>({token:"",originalId:"",clauses:[],reason:error.message})),moves:[]};
    // Repair only the baseline and numeric tags. A generated storyboard cue is
    // another authored input; don't relabel it without its own proven update.
    if(moves.length&&savedStoryboardCues(clip).length)return {status:"author_review",conflicts:[{token:"",originalId:"",clauses:[],reason:"Storyboard cue ownership requires explicit review"}],moves:[]};
    return {status:"repairable",conflicts:[],moves,patch};
}

/** Persists references immediately. The prompt is rewritten only if ALL used references
 * still have unique destinations. A subsequent edit always starts with the saved intent. */
export function referencePromptEditPatch(project: Clip, previous: Clip, next: Clip): EditPatch {
    const before = String(previous.prompt || ""), owned = savedStoryboardCues(previous);
    if (!owned.length && !hasStoryboardSlots(previous) && !hasStoryboardSlots(next))
        return rebaseAuthorCitations(project, previous, next);
    const stripped = stripStoryboardCues(before, owned);
    const oldFrames = storyboardFrames(previous, compileReferenceSubmission(project, previous));
    const patch = rebaseAuthorCitations(project, { ...previous, prompt: stripped.prompt }, next);
    const body = patch.prompt ?? stripped.prompt;
    const frames = storyboardFrames(next, compileReferenceSubmission(project, { ...next, ...patch, prompt: body }));
    const oldByShot = new Map(oldFrames.map(frame => [frame.shotId, frame]));
    // No bulk backfill on unrelated saves. A changed binding establishes the
    // cue; unchanged hand-edited legacy text remains the author's decision.
    const wanted = frames.filter(frame => stripped.removed.has(frame.shotId)
        || JSON.stringify(frame) !== JSON.stringify(oldByShot.get(frame.shotId)));
    const merged = addStoryboardCues(body, wanted);
    if (merged.prompt !== before) patch.prompt = merged.prompt;
    else delete patch.prompt;
    if (JSON.stringify(merged.cues) !== JSON.stringify(owned)) patch.storyboardPromptCues = merged.cues;
    return patch;
}

/** A complete author-supplied body in the same bind operation already uses
 * the new reference order. Never rebase its hand-written citations a second time. */
export function storyboardCuesForAuthoredEdit(project: Clip, previous: Clip, next: Clip, authored: string): EditPatch {
    const owned = savedStoryboardCues(previous);
    if (!owned.length && !hasStoryboardSlots(previous) && !hasStoryboardSlots(next)) return {};
    const stripped = stripStoryboardCues(authored, owned);
    const before = storyboardFrames(previous, compileReferenceSubmission(project, previous));
    const oldByShot = new Map(before.map(frame => [frame.shotId, frame]));
    const frames = storyboardFrames(next, compileReferenceSubmission(project, { ...next, prompt: stripped.prompt }));
    const merged = addStoryboardCues(stripped.prompt, frames.filter(frame => stripped.removed.has(frame.shotId)
        || JSON.stringify(frame) !== JSON.stringify(oldByShot.get(frame.shotId))));
    return { ...(merged.prompt !== authored ? { prompt: merged.prompt } : {}),
        ...(JSON.stringify(merged.cues) === JSON.stringify(owned) ? {} : { storyboardPromptCues: merged.cues }) };
}

export function promptWithoutOwnedStoryboardCues(clip: Clip) {
    return stripStoryboardCues(String(clip.prompt || ""), savedStoryboardCues(clip)).prompt;
}

function rebaseAuthorCitations(project: Clip, previous: Clip, next: Clip): EditPatch {
    const prompt = String(previous.prompt || "");
    const prior = saved(previous);
    if (!cited(prompt).length && !prior) return {};
    const before = compileReferenceSubmission(project, previous);
    const after = compileReferenceSubmission(project, { ...next, prompt });
    const oldSlots = slots(before), live = slots(after);
    if (!prior && JSON.stringify(oldSlots) === JSON.stringify(live)) return {};
    const body = withoutLegend(prompt, before.references, prior);
    const originalTokens = cited(body);
    // Numeric labels may have been normalized by the established Subject resolver, e.g.
    // a legacy authored Subject. Correspond by occurrence, not by names or image bytes.
    const canonicalBody = withoutLegend(before.authoredReferencePrompt ?? prompt, before.references, prior);
    const canonicalTokens = cited(canonicalBody);
    const currentWitnesses = prior && Object.keys(prior.citations).some(token => token.startsWith("<Subject "))
        ? namedSubjectCitations(previous, body, before) : new Set<string>();
    const citations: Record<string, Citation> = {};
    originalTokens.forEach((token, i) => {
        const old = atToken(oldSlots, token.startsWith("{{") || originalTokens.length !== canonicalTokens.length ? token : canonicalTokens[i]);
        const witness = currentWitnesses.has(token) ? undefined : prior?.citations[token];
        if (witness) citations[token] = witness;
        else if (old) {
            const { id, use, formal } = old;
            const archiveKeys=[...new Set(refsForSlot(before,old).map(ref=>archiveKey(ref.storageKey)).filter((key):key is string=>!!key))].sort();
            // Only an originally unique formal identity can witness a physical row remint.
            citations[token] = { id, use, ...(formal && oldSlots.filter(s => s.formal === formal).length === 1 ? { formal } : {}),
                ...(archiveKeys.length?{archiveKeys}:{}) };
        }
    });
    const moves = new Map<string, string>();
    for (const [token, cue] of Object.entries(citations)) {
        const found = destination(live, cue);
        if (!found || (token.startsWith("{{") && atToken(live, token) !== found)) {
            const baseline: ReferencePromptBaseline = { version: 1, citations,
                ...(body === prompt ? {} : { generatedLegend: prompt.split("\n", 1)[0] }) };
            return patchBaseline(next, baseline);
        }
        if (!token.startsWith("{{") && token !== found.token) moves.set(token, found.token);
    }
    const remapped = moves.size ? mapH3PromptOutsideDialogue(body, part => part.replace(tokens, tag => {
        const n = moves.get(canonical(tag))?.match(/\d+/u)?.[0];
        return n ? tag.replace(/\d+/u, n) : tag;
    })) : body;
    const result = body === prompt ? remapped : ensurePictureTagsForBindings(remapped, after.references);
    return { ...(prior ? patchBaseline(next, null) : {}), ...(result === prompt ? {} : { prompt: result }) };
}

/** Match prose without letting formatting act like a new cue. Keep whole citation
 * tags intact: punctuation and case inside a stable binding ID are significant. */
function cueClauseKeys(prompt: string) {
    const text = noDialogue(prompt);
    const keys = [""];
    const appendProse = (value: string) => {
        const chunks = value.normalize("NFKC").toLowerCase().split(/[,;!?。…\n]|\.(?=\s|$)/u);
        const words = chunks.map(chunk => chunk.replace(/[\p{P}\s]+/gu, ""));
        keys[keys.length - 1] += words[0];
        keys.push(...words.slice(1));
    };
    let start = 0;
    for (const match of text.matchAll(tokens)) {
        appendProse(text.slice(start, match.index));
        keys[keys.length - 1] += canonical(match[0]);
        start = match.index + match[0].length;
    }
    appendProse(text.slice(start));
    return keys;
}

/** Only a real prompt edit can re-author a citation. Changing a title, another sentence,
 * whitespace or quoted dialogue can't silently accept the drift. Reference-only saves
 * never use this path. Ordinary strict authored checks still run on the updated body. */
export function referencePromptCorrectionPatch(project: Clip, previous: Clip, correctedPrompt: string, explicitlyReviewed: readonly {token:string;slotId:string}[] = []): EditPatch {
    const prior = saved(previous);
    const owned = savedStoryboardCues(previous);
    // As soon as the author changes or removes a generated line, release its
    // ownership. Re-typing those words later creates author text, not our cue.
    const retainedShots = owned.length ? stripStoryboardCues(correctedPrompt, owned).removed : undefined;
    const ownership = retainedShots && retainedShots.size !== owned.length
        ? { storyboardPromptCues: owned.filter(cue => retainedShots.has(cue.shotId)) } : {};
    if (!prior) {
        if (explicitlyReviewed.length) throw Error("No saved citation conflict to review");
        return ownership;
    }
    const manifest = compileReferenceSubmission(project, { ...previous, prompt: correctedPrompt });
    const previousPrompt = String(previous.prompt || "");
    const before = cueClauseKeys(withoutLegend(previousPrompt, manifest.references, prior));
    const after = cueClauseKeys(withoutLegend(correctedPrompt, manifest.references, prior));
    const old = new Set(before);
    // An edit can move or remove a separator without re-authoring any reference.
    // If the words are unchanged, retain every existing citation regardless of line breaks.
    const retained = new Set((before.join("") === after.join("") ? after : after.filter(key => old.has(key))).flatMap(cited));
    const live = slots(manifest);
    const witnessed = Object.keys(prior.citations).some(token => token.startsWith("<Subject "))
        ? namedSubjectCitations(previous, withoutLegend(correctedPrompt, manifest.references, prior), manifest) : new Set<string>();
    // Explicit semantic review can retain a valid numeric tag and some unchanged
    // clauses. Require the exact current slot and a changed citation clause.
    const reviewed = new Set<string>();
    for (const { token, slotId } of explicitlyReviewed) {
        const cue = prior.citations[token], slot = atToken(live, token);
        const changed = after.some(key => cited(key).includes(token) && !old.has(key));
        if (reviewed.has(token) || !cue || !slot || slot.id !== slotId || agrees(cue, token, live)
            || !changed || before.join("") === after.join(""))
            throw Error("Explicit citation review does not match a changed clause and current slot: " + token);
        reviewed.add(token);
    }
    const citations = Object.fromEntries(Object.entries(prior.citations).filter(([token, cue]) =>
        retained.has(token) && !reviewed.has(token) && !witnessed.has(token) && !agrees(cue, token, live)));
    return { ...ownership, ...patchBaseline(previous, Object.keys(citations).length ? { ...prior, citations } : null) };
}
