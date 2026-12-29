import type { CanvasProject } from "../db.js";
import type { ProductionRecord } from "./production.js";
import { segmentExecutionIndex } from "./segment-execution.js";

import { clipPromptBasis } from "./episode-checkout.js";
import type { BackendDatabase } from "../db.js";
type Row = Record<string, any>;
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter(item => item && typeof item === "object" && !Array.isArray(item)) as Row[] : [];
const text = (value: unknown) => typeof value === "string" ? value : "";

export type ProductionContextClip = {
    clipId: string; nodeId: string; segmentId: string; shotId: string; prompt: string;
    duration: number; shots: Row[]; references: Row[]; selectedResult: unknown;
    selectedVideoModel?: string; h3ParameterOverrides?: unknown; promptBasis?:string;
};

/** Read a compact, stable batch-editing context from the current production and canvas snapshots. */
export function readProductionContext(input: {
    episodeId: string; projectId: string; production: ProductionRecord; project: CanvasProject | null;
    clipIds?: string[]; media?:Pick<BackendDatabase,"getMediaFile">;
}) {
    const source = input.production.draft.director?.source || {};
    const formalSegments = rows(source.segments);
    const known = new Map(formalSegments.map(segment => [String(segment.id || ""), segment]));
    const selectedIds = input.clipIds ?? formalSegments.map(segment => String(segment.id || ""));
    const requested = new Set(selectedIds);
    if (requested.size !== selectedIds.length) throw new Error("clipIds must be unique");
    const unknown = selectedIds.filter(id => !known.has(id));
    if (unknown.length) throw Object.assign(new Error(`Unknown formal clip IDs: ${unknown.join(", ")}`), { code: "UNKNOWN_CLIP_IDS", details: { clipIds: unknown } });
    const execution = segmentExecutionIndex(input.project?.nodes, { kind: "episode", id: input.episodeId }, { targetIds: requested });
    const shotsById = new Map(rows(source.shots).map(shot => [String(shot.id || ""), shot]));
    const clips: ProductionContextClip[] = formalSegments.filter(segment => requested.has(String(segment.id || ""))).map(segment => {
        const clipId = String(segment.id), match = execution.byTarget.get(clipId);
        if (!match) throw Object.assign(new Error(`Formal clip has no unique active Canvas binding: ${clipId}`), { code: "CLIP_BINDING_UNAVAILABLE", details: { clipId } });
        const shotIds = Array.isArray(segment.shot_ids) ? segment.shot_ids.map(String) : [];
        const shots = shotIds.map(id => shotsById.get(id)).filter((shot): shot is Row => !!shot);
        const clip = match.clip;
        const fps=Number(source.fps_num)/Number(source.fps_den);
        const duration = typeof clip.duration === "number" ? clip.duration : shots.reduce((sum, shot) => sum + (fps>0&&Number(shot.duration_frames)>0?Number(shot.duration_frames)/fps:Number(shot.duration ?? shot.seconds)||0), 0);
        // Compatibility projection, using the same scoped authoring baseline as checkout.
        const promptBasis=input.media&&input.project&&input.production.draft.director
            ?clipPromptBasis(input.production.draft.director.source,clipId,input.project,match.nodeId,clip,input.media).basis:undefined;
        const compactReferences = rows(clip.referenceBindings ?? segment.referenceBindings).map(ref => Object.fromEntries(
            ["id", "bindingId", "assetId", "label", "role", "storageKey", "sourceNodeId", "sourceProjectId", "subjectId", "enabled", "ordinal", "order","picturePurpose","pictureBindingId","usage","mediaType"]
                .filter(key => ref[key] !== undefined).map(key => [key, ref[key]]),
        ));
        return {
            clipId, nodeId: match.nodeId, segmentId: match.segmentId, shotId: shotIds[0] || "", ...(promptBasis?{promptBasis}:{}),
            prompt: typeof clip.prompt === "string" ? clip.prompt : text(segment.prompt), duration,
            shots: shots.map(shot => Object.fromEntries(
                ["id", "title", "visual", "camera", "description", "action", "shot_type", "characters", "scene_id", "prop_ids", "dialogues", "duration_frames", "duration_seconds", "subject_usages", "utterance_refs", "source_refs"]
                    .filter(key => shot[key] !== undefined).map(key => [key, shot[key]]),
            )),
            references: compactReferences,
            selectedResult: clip.resultStorageKey ? { storageKey: clip.resultStorageKey } : null,
            ...(typeof clip.selectedVideoModel === "string" ? { selectedVideoModel: clip.selectedVideoModel } : {}),
            ...(clip.h3ParameterOverrides !== undefined ? { h3ParameterOverrides: clip.h3ParameterOverrides } : {}),
        };
    });
    const scriptScenes = rows(source.script_scenes);
    const dialogue = scriptScenes.flatMap(scene => rows(scene.blocks).filter(block => block.kind === "dialogue").map(block => ({ sceneId: scene.scene_id || scene.id,
        ...Object.fromEntries(["id", "kind", "speaker", "text"].filter(key => block[key] !== undefined).map(key => [key, block[key]])) })));
    return {
        episodeId: input.episodeId, projectId: input.projectId,
        productionRevision: input.production.revision, canvasRevision: Number(input.project?.revision || 0),
        script: source.script_scenes ?? input.production.draft.scenes,
        characters: source.character_registry ?? source.characters ?? [], scenes: source.scene_registry ?? source.scenes ?? [],
        dialogue: [...dialogue, ...rows(source.shots).flatMap(shot => rows(shot.dialogues).map(line => ({ shotId: shot.id,
            ...Object.fromEntries(["speaker", "text", "utterance", "voiceover"].filter(key => line[key] !== undefined).map(key => [key, line[key]])) })))],
        settings: input.production.draft.settings,
        problems: [
            ...(Array.isArray(input.production.draft.director?.unresolved) ? input.production.draft.director.unresolved : []),
            ...(Array.isArray(source.problems) ? source.problems : []),
        ],
        clips,
    };
}
