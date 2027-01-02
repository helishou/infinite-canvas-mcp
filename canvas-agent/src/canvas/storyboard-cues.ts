import type { CompiledReference } from "./reference-contract.js";
import { noDialogue } from "./h3-subject-map.js";

type Clip = Record<string, unknown>;
type Manifest = { references: CompiledReference[]; legacyPromptPictureOrdinals?: Readonly<Record<string, number>> };
type Frame = { shotId: string; bindingId: string; shot: number; picture: number; media: string };
/** Ownership of inserted lines, never a second copy of the editable prompt. */
export type StoryboardCue = Pick<Frame, "shotId" | "bindingId" | "shot" | "picture">;
const line = (cue: StoryboardCue) => `Use <Picture ${cue.picture}> as the composition reference for shot ${cue.shot}.`;
const object = (v: unknown): Clip => v && typeof v === "object" && !Array.isArray(v) ? v as Clip : {};
export function savedStoryboardCues(clip: Clip): StoryboardCue[] {
    return Array.isArray(clip.storyboardPromptCues) ? clip.storyboardPromptCues.filter((c): c is StoryboardCue =>
        !!c && typeof c.shotId === "string" && typeof c.bindingId === "string"
        && Number.isSafeInteger(c.shot) && c.shot > 0 && Number.isSafeInteger(c.picture) && c.picture > 0) : [];
}
export function hasStoryboardSlots(clip: Clip) {
    return Array.isArray(clip.storyboardShots) && clip.storyboardShots.some(s => object(s).referenceBindingId);
}
export function storyboardFrames(clip: Clip, manifest: Manifest): Frame[] {
    if (clip.storyboardModeEnabled === false || String(clip.taskMode || clip.mode || "").toLowerCase() === "t2v" || !Array.isArray(clip.storyboardShots)) return [];
    const images = new Map(manifest.references.filter(r => r.mediaType === "image" && ["storyboard", "keyframe"].includes(r.role)).map(r => [r.id, r]));
    return clip.storyboardShots.flatMap((raw, i) => {
        const slot = object(raw), bindingId = String(slot.referenceBindingId || ""), ref = images.get(bindingId);
        if (!ref || typeof slot.id !== "string" || !slot.id) return [];
        return [{ shotId: slot.id, bindingId, shot: i + 1, picture: manifest.legacyPromptPictureOrdinals?.[bindingId] ?? ref.ordinal,
            media: JSON.stringify([ref.assetId, ref.storageKey || ref.url]) }];
    });
}

/** Only remove exact, unambiguous lines previously inserted here. Edited, quoted or
 * duplicated prose belongs to the author. Preserve all surrounding whitespace. */
export function stripStoryboardCues(prompt: string, saved: StoryboardCue[]) {
    const removed = new Set<string>();
    for (const cue of saved) {
        const text = line(cue), visible = noDialogue(prompt), index = visible.indexOf(text), end = index + text.length;
        if (index < 0 || visible.indexOf(text, index + 1) >= 0 || index && prompt[index - 1] !== "\n"
            || end < prompt.length && !/[\r\n]/u.test(prompt[end])) continue;
        const start = index && prompt[index - 1] === "\n" ? index - (prompt[index - 2] === "\r" ? 2 : 1) : index;
        prompt = prompt.slice(0, start) + prompt.slice(end);
        removed.add(cue.shotId);
    }
    return { prompt, removed };
}

// Use the end of the corresponding authored shot, AFTER its timing, dialogue and
// action. Unstructured prompts get a shot-numbered line; don't invent shot headers.
function insertionPoint(prompt: string, shot: number) {
    const masked = noDialogue(prompt);
    const detail = /^[ \t]*(?:detailed_description|integrated_multimodal_description)[ \t]*[:：]/im.exec(masked);
    const start = detail ? detail.index + detail[0].length : 0;
    const later = masked.slice(start);
    const next = detail ? /^[ \t]*(?:summary|retention_analysis|subject_definitions|overall_soundscape|non_diegetic_music|storyboard_timeline)[ \t]*[:：]/im.exec(later) : undefined;
    const body = later.slice(0, next?.index ?? later.length);
    const labels = [...body.matchAll(/^[ \t]*(?:\[Shot[ \t]+(\d+)\]|Shot[ \t]+(\d+)(?:[ \t]*[:：–—]|(?=[ \t]*[（(]|[ \t]+\d)))/gim)];
    const i = labels.findIndex(m => Number(m[1] || m[2]) === shot);
    const limit = start + (i < 0 ? body.length : labels[i + 1]?.index ?? body.length);
    return prompt.slice(0, limit).trimEnd().length;
}

export function addStoryboardCues(prompt: string, frames: Frame[]) {
    const cues: StoryboardCue[] = [];
    for (const { media: _media, ...cue } of frames) {
        const sentence = line(cue);
        if (noDialogue(prompt).includes(sentence)) continue; // do not claim an author's identical line
        const i = insertionPoint(prompt, cue.shot);
        prompt = prompt.slice(0, i) + (i ? (prompt.includes("\r\n") ? "\r\n" : "\n") : "") + sentence + prompt.slice(i);
        cues.push(cue);
    }
    return { prompt, cues };
}
