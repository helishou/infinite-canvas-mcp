import crypto from "node:crypto";
import { resizeShotAnchors } from "./subject-assembly.js";
import { isH3StyleTemplateId } from "../plugins/minimax-h3/style-templates.js";
import { currentCompilationArtifact } from "./compilation-scope.js";
import { normalizeAssetCard } from "./asset-card-contract.js";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { z } from "zod";
import { directorPatchFields, productionContractVersion, activeProductionOperationSchema, activeProductionEditSchema, productionPublishSchema, directorRunStartSchema, canonicalProduction, isSubjectPromptAssembly, scriptBlockSchema, shotAudioBindingSchema, type DirectorProduction, type ProductionDiagnostic } from "./production-contract.js";

const scene = { id: "scene-1", heading: "Interior", location: "Room", timeOfDay: "Day", blocks: [] };
const block = { id: "block-1", kind: "action", text: "The door opens." };
const sceneStoryboard = { sceneId: "SC1", shots: [{ id: "SH1", source_scene_id: "SC1", duration_frames: 120, timeline_id: "main", story_order: 0 }], segments: [{ id: "SEG1", shot_ids: ["SH1"] }], shotInputs: { SH1: { keyframePolicy: "none", assetIds: [] } } };
// A missing example breaks discovery of *all* operations. Require one per
// discriminant at build time; parse the actual examples with the public schema below.
const sampleSource = { dramaId: "drama1", assetId: "asset1", sourceProjectId: "shared1", sourceNodeId: "node1" };
const sampleBaseline = { subjectId: "SUBJECT1", assetPlanId: "localPlan1", pictureBindings: [], entityRef: { ownerKind: "episode", ownerId: "episode1", kind: "character", id: "CHAR1" }, source: sampleSource };
const sampleSelection = { identityRevision: 1, sourceRevision: 1 };
const examples: Record<z.infer<typeof activeProductionOperationSchema>["type"], object> = {
    initialize_director_from_demand: {},
    repair_director_subject_bindings: {},
    apply_director_identity_picture_suggestions: { suggestions: [
        { segmentId: "CLIP1", shotId: "SHOT1", subjectId: "SUBJECT1", pictureBindingId: "IDENTITY", expectedPictureBindingIds: ["COSTUME"] },
    ] },
    merge_director_scenes: { sceneIds: ["SCENE1", "SCENE2"], targetSceneId: "SCENE1" },
    reorder_director_scenes: { ids: ["SCENE2", "SCENE1"] },
    reorder_director_segments: { ids: ["CLIP2", "CLIP1"], shotIds: ["SHOT1", "SHOT2"] },
    patch_shot_inputs: { patch: { SHOT1: { keyframePolicy: "none" } } },
    update_shot_dialogue: { shotId: "SHOT1", dialogueIndex: 0, text: "Welcome home." },
    set_segment_reference_policy: { segmentId: "CLIP1", mode: "auto" },
    set_segment_subject_look: { segmentId: "CLIP1", subjectId: "SUBJECT1", storageKey: "image-1" },
    set_segment_subject_replacement: { segmentId: "CLIP1", subjectId: "SUBJECT1", replacementSubjectId: "SUBJECT2" },
    set_director_clip_prompt: { shotId: "SHOT1", confirmed: true, prompt: [
        "subject_definitions:\nA traveller in a wet coat.", "summary:\n[T2VA] A traveller arrives home.",
        "retention_analysis:\nN/A", "detailed_description:\n[Shot 1] 0–5s: The traveller turns the handle and opens the door.",
        "overall_soundscape:\nFootsteps, then a latch clicking.", "non_diegetic_music:\nN/A",
    ].join("\n\n") },
    set_director_production: { director: { schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "example", runtimeId: "a".repeat(40) + "-" + "b".repeat(16), version: "example" }, source: { version: 2, prompt_assembly: { version: 2 }, subject_registry: [], shots: [], segments: [], utterances: [], asset_plan: [], character_registry: [], scene_registry: [], ledger: { contract_version: 2, facts: [], timelines: [], initial: [], events: [], requirements: [], coverage: [] } }, sourceHash: "0".repeat(64), modules: {}, artifacts: [], assets: {}, shotInputs: {}, boundaries: [], unresolved: [] } },
    delete_director_subject: { id: "SUBJECT1" },
    create_manual_director_asset: { assetPlan: { id: "PROP1", kind: "prop", asset_name: "Prop", version: "v1", description: "", purpose: "", depends_on: [], status: "planned" }, assetCard: { id: "PROP1", asset_id: "PROP1", asset_kind: "prop", asset_version: "v1", prompt: "", references: [] } },
    remove_shared_director_asset: { id: "SHARED_ASSET1" },
    set_director_scene_environment: { sceneId: "SCENE1", environmentId: "ENV1" },
    set_segment_scene_reference: { segmentId: "CLIP1", shotIds: ["SHOT1"], assetId: "SCENE_ASSET" },
    split_director_scene: { sourceSceneId: "SCENE1", sourceScenePatch: { text: "The remaining scene text.", beat_ids: ["BEAT1"] }, newScene: { id: "SCENE2", scene_id: "ENV2", scene_name: "Second location", location: "Dining table", time_of_day: "Morning", text: "The relocated scene text.", beat_ids: ["BEAT2"] }, shotIds: ["SHOT2"], environmentSubjectId: "SUBJECT_ENV2", environmentPictureBindingId: "BIND_ENV2" },
    upsert_director_subject: { subject: { id: "SUBJECT1", kind: "character", entityRef: { ownerKind: "episode", ownerId: "episode1", kind: "character", id: "CHARACTER1" }, pictureBindings: [
        { id: "BINDING1", assetId: "ASSET1", sourceNode: { projectId: "canvas1", nodeId: "image1" }, selection: { mode: "latest_success" }, provides: ["identity"], retain: ["face and hair"], exclude: ["pose and background"], applicableState: {}, defaultFor: ["identity"] },
    ] } },
    repair_subject_source_alias_v2: { baseline: sampleBaseline, target: { ...sampleSource, assetId: "canonical1" }, sourceSelection: sampleSelection },
    change_subject_shared_source_v2: { baseline: sampleBaseline, target: { ...sampleSource, assetId: "canonical2", sourceNodeId: "node2" }, sourceSelection: sampleSelection, confirmed: true },
    swap_subject_entities_v2: { left: sampleBaseline, right: { ...sampleBaseline, subjectId: "SUBJECT2", assetPlanId: "localPlan2", entityRef: { ...sampleBaseline.entityRef, id: "CHAR2" }, source: { ...sampleSource, assetId: "asset2", sourceNodeId: "node2" } }, leftSelection: sampleSelection, rightSelection: sampleSelection, picturePairs: [], confirmed: true },
    rebind_director_subject: { subjectId: "SUBJECT1", sourceProjectId: "shared-canvas1", sourceNodeId: "character-node1" },
    set_director_shot_keyframes: { shotId: "SHOT1", keyframes: [] },
    set_director_shot_utterances: { shotId: "SHOT1", utterances: [] },
    edit_director_shot: { action: "split", shotId: "SHOT1", newShotId: "SHOT2", splitFrame: 48, textOffsets: {} },
    repartition_director_clips: { shotIds: ["SHOT1", "SHOT2"], segments: [{ shot_ids: ["SHOT1"] }, { shot_ids: ["SHOT2"] }] },
    reverse_sync_director_prompt: { segmentId: "CLIP1", artifactId: "ARTIFACT1", sourceHash: "0".repeat(64), basePromptHash: "1".repeat(64), prompt: "Edited source-backed Prompt text", canvasRevision: 1 },
    edit_director_continuity: { changes: [{ collection: "facts", action: "upsert", id: "FACT1", value: { id: "FACT1", object_kind: "character", object_id: "CHARACTER1", allowed_values: ["outside"], value_descriptions: { outside: "The character stays outside." } } }] },
    replace_director_clip_storyboard: { segmentId: "CLIP1", segment: { id: "CLIP1", shot_ids: ["SHOT1"] }, shots: [{ id: "SHOT1", start_frame: 0, end_frame: 48 }], shotInputs: { SHOT1: { keyframePolicy: "none", assetIds: [] } } },
    set_director_brief: { brief: "A traveller returns home." },
    set_episode_story_beats: { hook: "一封无人投递的信。", cliffhanger: "落款竟是明天。" },
    set_director_story_beats: { hook: "劈头黑斧压来，青锋一横，红莲在笑！", cliffhanger: "刀锋停在咽喉，门却自己开了。" },
    patch_director_source: { entity: "asset", id: "character-1", patch: { description: "Authored character appearance." } },
    replace_director_scene_storyboard: sceneStoryboard,
    rebuild_director_scene_storyboard: sceneStoryboard,
    archive_director_scene: { sceneId: "SC1", expectedCanvasRevision: 1, confirmed: true },
    delete_director_asset: { id: "PROP1", confirmed: true },
    restore_director_scene: { archiveId: "archive-1", expectedCanvasRevision: 1 },
    delete_director_clip: { segmentId: "SEG1", expectedCanvasRevision: 1, confirmed: true },
    adopt_director_fields: { targetId: "SEG001", nodeId: "h3-1", segmentId: "clip-1", canvasRevision: 1, fields: ["prompt"] },
    adopt_director_clip_style: { targetId: "segment-1", nodeId: "h3-node", segmentId: "clip-1", canvasRevision: 1, styleTemplateId: "soft-light" },
    set_final_cutpoint_review: { left: { targetId: "first", nodeId: "h3", segmentId: "c1", storageKey: "video:a", generationLogId: "log-a" }, right: { targetId: "second", nodeId: "h3", segmentId: "c2", storageKey: "video:b", generationLogId: "log-b" }, decision: "usable" },
    set_director_workflow: { patch: { mediaProductionMode: "per_item" } },
    bind_director_asset: { assetId: "character-1", nodeId: "image-1" },
    bind_director_segment: { targetId: "SEG001", nodeId: "h3-1", segmentId: "clip-1" },
    set_director_boundary: { boundary: { from: "SEG001", to: "SEG002", tailFrame: true, motionContext: false, reason: "Continue the held state." } },
    set_director_segment_group: { segmentId: "SEG001", shotIds: ["shot-1"] },
    review_director_asset: { assetId: "character-1", version: 1, sourceHash: "0".repeat(64), nodeId: "image-1", storageKey: "media-1", sha256: "0".repeat(64), verdict: "approved", evidence: "Compared appearance against the reference." },
    select_director_result: { targetKind: "asset", targetId: "character-1", nodeId: "image-1", taskId: "canvas-task-1", storageKey: "media-1", canvasRevision: 0 },
    restore_archived_scene_results: { sourceNodeId: "archived-h3-1", expectedCanvasRevision: 0 },
    upsert_scene: { scene }, delete_scene: { id: scene.id }, reorder_scenes: { ids: [scene.id] },
    upsert_script_block: { sceneId: scene.id, block }, delete_script_block: { sceneId: scene.id, id: block.id }, reorder_script_blocks: { sceneId: scene.id, ids: [block.id] },
    upsert_shot: { shot: { id: "shot-1", sceneId: scene.id, title: "Arrival", duration: 5, visual: "The traveller enters.", camera: "Static", openingState: "Door closed", endingState: "Door open", sound: "Door creaks", assetNodeIds: [], keyframePolicy: "none" } },
    delete_shot: { id: "shot-1" }, insert_shot: { id: "shot-1", position: "after" }, reorder_shots: { sceneId: scene.id, ids: ["shot-1"] }, set_keyframe: { shotId: "shot-1", nodeId: "image-1" },
    set_clip_group: { group: { id: "SEG001", shotIds: ["shot-1"], nodeId: null, segmentId: null, sourceVersion: 0 } }, delete_clip_group: { id: "SEG001" },
    set_settings: { patch: { mode: "manual" } },
    set_archived: { archived: true },
    review_keyframe: { shotId: "shot-1", verdict: "needs-redo", evidence: "The authored costume is missing." },
};

export function productionOperationContract(operationType?: string, includeDetails: { requests?: boolean; patchFields?: boolean } = {}) {
    // Keep legacy validation at the write boundary for a useful rejection, but
    // never advertise unavailable operations to the director.
    const options = activeProductionOperationSchema.options.filter(option => !operationType || option.shape.type.value === operationType);
    if (!options.length) throw new Error(`Unknown production operation: ${operationType}`);
    const full = !operationType;
    return {
        contractVersion: productionContractVersion,
        jsonSchema: toJsonSchemaCompat(operationType ? options[0] : activeProductionOperationSchema),
        ...(full || includeDetails.requests ? { requests: { edit: toJsonSchemaCompat(activeProductionEditSchema), publish: toJsonSchemaCompat(productionPublishSchema), generate: toJsonSchemaCompat(directorRunStartSchema) } } : {}),
        ...(full || includeDetails.patchFields ? { patchFields: directorPatchFields } : {}),
        operations: options.map(option => {
            const type = option.shape.type.value;
            return { type, example: option.parse({ type, ...examples[type as keyof typeof examples] }), preconditions: type === "patch_director_source"
                ? ["Director exists; scene edits script_scenes, environment edits scene_registry, asset edits asset_plan, and asset_card edits asset_cards. Each object requires an existing stable ID and allowed fields; brief/style accept no ID; brief accepts only string value."]
                : type === "archive_director_scene" ? ["Requires explicit user confirmation and the current canvas revision. The scene, its Shots/Clips, and bound H3 canvas nodes are archived and restorable for 30 days; ordinary node deletion cannot bypass this operation."]
                : type === "create_manual_director_asset" ? ["Creates one manually authored character, scene or prop with its matching asset card and optional registry/Subject records in one revision-checked Backend operation. Shared-source records are accepted only for a node on the current drama's shared asset canvas. The Backend stamps created_by=manual; callers cannot confer manual origin through a source patch. IDs must be unique and all linked rows must refer to the same asset/entity."]
                : type === "remove_shared_director_asset" ? ["Removes only the current episode's registration and reference node for a shared source. Shot/dialogue users must be detached first; the shared canvas node and asset record are retained."]
                : type === "delete_director_asset" ? ["Requires explicit user confirmation. Removes the asset definition and its structured links from the current draft. Archived canvas media and production artifacts remain in history; affected compilation artifacts are marked stale. Canvas nodes/media are not deleted, and published versions remain immutable."]
                : type === "restore_director_scene" ? ["Archive must belong to this production, remain within its 30-day retention window, and have no ID conflicts; both production and canvas revisions must match."]
                : type === "set_segment_scene_reference" ? ["Revision-checked scene asset/Picture change for the specified Shots in one Clip. Preserves script occurrence, dialogue and old video. Updates source and bound H3 references; review old Prompt citations before generation. No job is started."]
                : type === "split_director_scene" ? ["Requires an existing one-row script occurrence, a unique new occurrence ID, an existing scene registry environment and its registered environment picture binding. Selected Shots must form one contiguous run within the source occurrence and cannot split a Segment/Clip. Updates the original scene text/beat IDs, appends the new occurrence at the same narrative position, moves those Shots and their scene Subject usage atomically, invalidates compiled artifacts, and creates no media task."]
                : type === "replace_director_scene_storyboard" ? ["Prompt v2 only. Registers or replaces one script scene's formal Shots and Clips in one revision-checked edit; a scene with no Shots uses the same operation to bootstrap its first storyboard. New Shots use positive integer duration_frames, one timeline and contiguous story_order, and must map to this scene through source_scene_id or a unique environment/beat. Clips reference only this scene's Shots, in story order, exactly once, and carry no frame or duration fields; shotInputs must cover exactly this scene's Shots. story_order shifts automatically for later same-timeline Shots, missing adjacent boundaries get authored defaults, and replacing an existing scene preserves its Clip ID set; change Clip partitions with repartition_director_clips."]
                : type === "repartition_director_clips" ? ["Prompt v2 only. Rebuild the Clip partition over the selected contiguous Shot range. Keep a Clip ID only when its shot_ids exactly match the existing Clip; changed coverage receives a new ID automatically, even if the caller repeats an old ID. Execution settings are inherited from the overlapping old Clip when compatible; use executionProfileSourceId only when combining conflicting profiles."]
                : type === "delete_director_clip" ? ["Requires explicit confirmation; deletes the Clip and its owned Shots as one source transaction. A single Shot cannot be deleted while leaving an empty Clip."]
                : type === "set_archived" ? ["Episode only. Archived episodes are read-only: every other edit, publish, restore, generation run and shared-asset adoption is rejected, and shared-canvas updates stop syncing into the episode. The archive flag is record-level state, not part of the draft; send only this operation, without adoptions, and pass archived=false to unarchive."]
                : type === "select_director_result" ? ["Successful archived output must belong to the original formal task and exact node/Clip; pass generationLogId or its exact taskId; both revisions must match; active generation and shared reference replacement are rejected. Images require review after selection. No media generation or prompt/timeline replacement occurs."]
                : type === "restore_archived_scene_results" ? ["Episode draft only. Verifies the archive node, exact Clip identity, succeeded task, generation log and media bytes before restoring outputs to matching scene H3 nodes. Preserves the original archive and provenance; creates no task and does not modify the published version."]
                : type === "edit_director_shot" ? ["Prompt v2 only. For action=insert, set shotId to add the new Shot after an existing Shot inside that Clip. Omit shotId to create a standalone Clip: pass `shot` for one Shot, or `shots` for the whole authored Shot list (the Clip duration is validated on the total). Use anchorShotId to place it after an existing Shot, or omit it to append; segment.id is optional and Backend generates it when absent. `shotInputs` may override the default {assetIds: [], keyframePolicy: 'none'} per new Shot. Execution settings inherit from the anchor Clip (or the last Clip when appending) and can be overridden in segment. Inserting a standalone Clip after a Shot inside a multi-Shot Clip automatically splits that Clip into continuous groups; every resulting Clip must pass the 4–15 second and dialogue/continuity checks atomically. Insert/duplicate/delete/move maintain stable Shot and Clip identities. Split/merge rebase local ledger events, timed performance, keyframes and utterance coverage without changing dialogue text or duration. Crossing dialogue text is allocated from the existing audio window by default; textOffsets is an optional override. Merge automatically combines complementary camera fields and unions/deduplicates attention_subject_ids; when the same camera field conflicts, cameraShotId selects which Shot's value takes precedence. Camera and performance fields in firstShotPatch are nested patches: omitted fields are preserved, while arrays, nulls and scalars replace only their field. Delete removes the Shot and its exclusive dialogue/events, retaining other Shots and remaining cross-Shot dialogue slices; dependent ledger references are cleaned atomically. Shot duration edits synchronize inherited appearances, keyframe anchors, timed actions/sounds and ledger anchors while leaving dialogue speed unchanged. Deleting the last Shot removes its Clip atomically; no separate command is required. Move stays within a Clip; Clip partition changes use repartition_director_clips."]
                : type === "rebind_director_subject" ? ["Retired. Replaying an existing identical operationId returns its historical receipt; new operations must use an explicit versioned intent."]
                : type === "repair_subject_source_alias_v2" ? ["Use only when the old and target exact tuples resolve to the same canonical source. Read the current owner, plan, entity, pictureBindings and candidate revisions; archived images and selections are not moved."]
                : type === "change_subject_shared_source_v2" ? ["Explicitly confirm changing one subject to an unoccupied different canonical source. Use the current baseline and target revisions. Preflight returns subjectSourceImpact, with affected Shot and Clip IDs."]
                : type === "swap_subject_entities_v2" ? ["Confirm both current subjects, their exact sources (null for independent local entities), pictureBindings and complete one-to-one picturePairs. Check preflight impacts before sending one edit; no model job is launched."]
                : type === "upsert_director_subject" || type === "set_director_shot_keyframes" ? ["Use selection.mode=node_selection to follow the smart node's independent reference choice. For a required keyframe (requiredForSubmission defaults to true), provide sourceNode with the actual image canvas projectId and nodeId. Other selection modes follow their source binding rules; latest_success and selected_result are explicit binding overrides. Browsing history does not restore generation settings."]
                : type === "set_director_production" ? ["Example is schema-valid only; replace hashes and engine with actual validated receipts."]
                : ["Target IDs, ownership, revision and production stage are checked against the current production."] };
        }),
    };
}

export function schemaDiagnostics(schema: z.ZodTypeAny, value: unknown, prefix = ""): ProductionDiagnostic[] {
    const parsed = schema.safeParse(value);
    return parsed.success ? [] : parsed.error.issues.map(issue => ({ code: issue.message.startsWith("UNSUPPORTED_PRODUCTION_FORMAT:") ? "UNSUPPORTED_PRODUCTION_FORMAT" : "INVALID_SCHEMA", path: [prefix, ...issue.path].filter(part => part !== "").join("."), message: issue.message, severity: "error" }));
}

export class ProductionValidationError extends Error {
    constructor(public readonly diagnostics: ProductionDiagnostic[]) { super(diagnostics.map(item => `${item.path}: ${item.message}`).join("; ")); }
}

export function ref2vaPromptDiagnostics(director: DirectorProduction, maximum: number | null): ProductionDiagnostic[] {
    const segments = Array.isArray(director.source.segments) ? director.source.segments as Array<Record<string, unknown>> : [];
    return (director.artifacts || []).flatMap((artifact, index) => {
        if (artifact.kind !== "h3" || artifact.status !== "ready" || segments.find(item => item.id === artifact.targetId)?.mode !== "Ref2VA") return [];
        // Inspect normalized newlines without changing the authored bytes/hash.
        const body = artifact.prompt.replace(/\r\n?/g, "\n").split("detailed_description:\n")[1]?.split("\n\noverall_soundscape:")[0] || "";
        const words = body.match(/\b[A-Za-z]+(?:[-'][A-Za-z]+)*\b/g)?.length || 0;
        const diagnostics = artifact.receipt.diagnostics as Record<string, any> | undefined;
        const declaredMinimum = diagnostics?.detailPolicy?.minimum_words;
        const matchedReceipt = artifact.receipt.validator === "compile_h3/validate_package"
            && artifact.receipt.engineRuntimeId === ((artifact.receipt.engine as DirectorProduction["engine"] | undefined) || director.engine)?.runtimeId
            && artifact.receipt.sourceHash === artifact.sourceHash
            && artifact.receipt.promptHash === artifact.sha256
            && diagnostics?.accepted === true && diagnostics?.formatPass === "PASSED";
        // Each artifact retains its actual compiler's policy after other targets use a newer engine.
        const minimum = matchedReceipt && Number.isInteger(declaredMinimum) && declaredMinimum >= 0 ? declaredMinimum : 2200;
        return words < minimum || (maximum !== null && words > maximum) ? [{ code: "INVALID_PROMPT_LENGTH", path: `director.artifacts.${index}.prompt`, targetId: artifact.targetId, message: `Ref2VA 正文词数不符合编译回执要求 (${words}, minimum ${minimum}, maximum ${maximum ?? "unbounded"})`, severity: "error" as const }] : [];
    });
}

const record = (value: unknown): Record<string, any> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
const modelTextFields = new Set([
    "action", "action_description", "accent", "anchor", "angle", "appearance", "anticipation", "attack", "camera",
    "camera_principle", "cause", "contact", "content", "continuation", "combat", "cue", "definition",
    "description", "delivery", "editorial_reason", "exclude", "exclude_scope", "focus", "foley", "framing",
    "face", "follow_through", "force_source", "gaze", "impact_hold", "label", "lens", "mode_selection_reason", "movement",
    "name", "non_diegetic_music", "overall_soundscape", "pace", "pauses", "path", "pitch",
    "performance", "preserve", "preserve_scope", "prompt", "prompt_description", "purpose", "references", "retention",
    "recoil", "resistance", "response", "result", "role", "settle", "selection_reason", "sound", "sound_principle",
    "speaker_name", "speech_anchor", "staging_principle", "summary", "target", "timing_principle", "trajectory", "transfer",
    "value_descriptions", "visibility", "visual", "voice_timbre", "volume", "audio",
]);

const nonPromptTextFields = new Set([
    "anchor_shot_ids", "assetId", "asset_id", "asset_ids", "beat_id", "beat_ids", "binding_id", "bindingId", "dominant_track",
    "entity_id", "entity_ids", "factId", "fact_id", "id", "no_low_frequency_reason", "ownerId", "owner_id", "segment_id",
    "segmentId", "shot_id", "shot_ids", "shotId", "start", "end", "story_order", "subject_id", "subjectId", "timeline_id",
]);
type ModelTextEntry = { text: string; path: string; targetId?: string };
/** Identifier collections (`camera.attention_subject_ids`, `subjectIds`, plain `ids` …) hold stable IDs,
 *  not model-facing prose: a subject ID such as `SUBJECT_…_library-AST-SCENE-PALACE` legitimately contains
 *  a registered asset ID, so scanning these arrays reported phantom INTERNAL_ID_IN_PROMPT errors and
 *  blocked unrelated edits (for example rebinding a Subject on delete). */
const isIdentifierCollection = (key: string) => key === "ids" || key.endsWith("_ids") || key.endsWith("Ids");
function modelTextValues(value: unknown, path: Array<string | number> = [], identityPath: Array<string | number> = [], targetId?: string, output = new Map<string, ModelTextEntry>()) {
    if (typeof value === "string") {
        const parentKey = typeof path.at(-2) === "string" ? String(path.at(-2)) : "";
        if (isIdentifierCollection(parentKey)) return output;
        if (path.some(part => typeof part === "string" && modelTextFields.has(part))
            && !path.some(part => typeof part === "string" && nonPromptTextFields.has(part))) {
            output.set(identityPath.join("."), { text: value, path: path.join("."), targetId });
        }
    } else if (Array.isArray(value)) {
        value.forEach((item, index) => {
            const stableId = item && typeof item === "object" && typeof (item as Record<string, unknown>).id === "string"
                ? String((item as Record<string, unknown>).id) : String(index);
            const collection = String(path.at(-1) || "");
            const itemTargetId = ["shots", "segments"].includes(collection) && typeof (item as Record<string, unknown> | null)?.id === "string"
                ? String((item as Record<string, unknown>).id) : targetId;
            modelTextValues(item, [...path, index], [...identityPath, `@${stableId}`], itemTargetId, output);
        });
    } else if (value && typeof value === "object") {
        for (const [key, item] of Object.entries(value)) modelTextValues(item, [...path, key], [...identityPath, key], targetId, output);
    }
    return output;
}

function sourceInternalIds(source: Record<string, unknown>) {
    const ids = new Set<string>();
    const publicNames = new Set(Object.values(record(source.prompt_bindings)).filter((value): value is string => typeof value === "string"));
    for (const field of ["character_registry", "scene_registry", "asset_plan", "asset_cards", "shots", "segments"]) {
        for (const item of Array.isArray(source[field]) ? source[field] as Array<Record<string, unknown>> : []) {
            const id = item?.id || item?.asset_id;
            if (typeof id === "string" && id !== item?.name && !publicNames.has(id)) ids.add(id);
        }
    }
    const ledger = record(source.ledger);
    for (const field of ["facts", "events", "requirements", "coverage"]) {
        for (const item of Array.isArray(ledger[field]) ? ledger[field] as Array<Record<string, unknown>> : []) {
            if (typeof item?.id === "string") ids.add(item.id);
        }
    }
    return [...ids].filter(id => id.length >= 3).sort((a, b) => b.length - a.length);
}

/** Reject newly written model-facing prose that contains registered production IDs. */
export function changedModelTextIdDiagnostics(before: Record<string, unknown>, after: Record<string, unknown>): ProductionDiagnostic[] {
    const previousText = modelTextValues(before);
    const nextText = modelTextValues(after);
    const ids = sourceInternalIds(after);
    const diagnostics: ProductionDiagnostic[] = [];
    for (const [identityPath, entry] of nextText) {
        if (previousText.get(identityPath)?.text === entry.text) continue;
        const instructions = entry.text.replace(/<d>[\s\S]*?<\/d>/g, "").replace(/"[^"\n]*"|“[^”\n]*”/g, "");
        for (const id of ids) {
            if (!new RegExp(`(?<![\\w])${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w])`).test(instructions)) continue;
            diagnostics.push({ code: "INTERNAL_ID_IN_PROMPT", path: `director.source.${entry.path}`, targetId: entry.targetId, matchedText: id,
                message: `模型指令文本包含内部 ID「${id}」；请改用自然语言描述，不要把稳定标识写进画面指令。`,
                severity: "error", blockingActions: ["edit", "compile"] });
        }
    }
    return diagnostics;
}

const mergeSourcePatchObject = (current: unknown, patch: unknown): unknown => {
    const before = record(current), incoming = record(patch);
    if (!current || typeof current !== "object" || Array.isArray(current) || !patch || typeof patch !== "object" || Array.isArray(patch)) return structuredClone(patch);
    const merged: Record<string, unknown> = structuredClone(before);
    for (const [key, value] of Object.entries(incoming)) merged[key] = value && typeof value === "object" && !Array.isArray(value)
        && before[key] && typeof before[key] === "object" && !Array.isArray(before[key])
        ? mergeSourcePatchObject(before[key], value)
        : structuredClone(value);
    return merged;
};

/** 静态景别词表，与编译器 FRAMINGS 对齐（acheng storyboard_policy.py）。 */
export const SHOT_FRAME_VALUES = ["EWS", "WS", "FS", "MS", "MCU", "CU", "ECU"] as const;
export const SHOT_FRAME_RECIPE = `景别只表达静态观测距离；过渡镜（如中景推成近景）请这样拆写：camera.framing 填落点或主导景别——从 medium 推成 close-up 就填 CU；起幅与推移过程写进 visual（画面动作），例如「起幅中景，随后推近至指尖占满画框的特写」；运镜方式补一句 camera.movement，例如 push-in：medium → close-up。`;
export function readShotFraming(camera: unknown): string | undefined {
    if (!camera || typeof camera !== "object" || Array.isArray(camera) || !Object.hasOwn(camera, "framing")) return undefined;
    const value = (camera as Record<string, unknown>).framing;
    return value === null || value === undefined ? undefined : String(value).trim();
}
export function requireShotFraming(camera: unknown, shotId?: string) {
    const framing = readShotFraming(camera);
    if (framing !== undefined && !(SHOT_FRAME_VALUES as readonly string[]).includes(framing)) throw new Error(`景别「${framing}」不在有效词表 ${SHOT_FRAME_VALUES.join("/")}；${SHOT_FRAME_RECIPE}${shotId ? `（镜头 ${shotId}）` : ""}`);
}

export function applyDirectorSourcePatch(director: DirectorProduction, entity: keyof typeof directorPatchFields, id: string | undefined, patch: Record<string, unknown>, options: { allowCreate?: boolean } = {}) {
        if (!Object.keys(patch).length) throw new Error("源字段修改内容为空");
        if (entity === "continuity") {
            if (id || Object.keys(patch).some(key => key !== "ledger") || !patch.ledger || typeof patch.ledger !== "object" || Array.isArray(patch.ledger)) throw new Error("连续性修改只接受无 ID 的 ledger 对象");
            director.source.ledger = patch.ledger;
        } else
        if (entity === "brief") {
            if (id || Object.keys(patch).some(key => key !== "value") || typeof patch.value !== "string") throw new Error("需求字段只接受不带 ID 的字符串 value");
            director.source.brief = patch.value;
        } else if (entity === "style") {
            if (id) throw new Error("风格锁修改不接受对象 ID");
            const forbidden = Object.keys(patch).filter(key => !(directorPatchFields.style as readonly string[]).includes(key));
            if (forbidden.length) throw new Error(`不允许直接修改风格字段：${forbidden.join(", ")}`);
            if (patch.style_policy !== undefined && !["required", "waived"].includes(String(patch.style_policy))) throw new Error("风格策略只能是 required 或 waived");
            if (patch.style_policy_reason !== undefined && typeof patch.style_policy_reason !== "string") throw new Error("风格理由必须是字符串");
            if (patch.anchor_asset_id !== undefined && typeof patch.anchor_asset_id !== "string") throw new Error("风格锚点 ID 必须是字符串");
            if (patch.style_anchor_node_id !== undefined && typeof patch.style_anchor_node_id !== "string") throw new Error("画布风格锚点节点 ID 必须是字符串");
            if (patch.anchor_asset_id) {
                const anchorId = String(patch.anchor_asset_id);
                const plans = Array.isArray(director.source.asset_plan) ? director.source.asset_plan.map(record) : [];
                if (!plans.some(item => String(item.asset_id || item.id || "") === anchorId && (String(item.role || item.asset_type || "").toUpperCase() === "STYLE_MOTHER" || String(item.kind || "").toLowerCase() === "style"))) throw new Error(`风格锚点 ${anchorId} 不是已登记的 STYLE_MOTHER 资产`);
            }
            const previousAnchorId = String(record(director.source.style_lock).anchor_asset_id || "");
            if (previousAnchorId && patch.anchor_asset_id !== undefined && !patch.anchor_asset_id) {
                const cards = Array.isArray(director.source.asset_cards) ? director.source.asset_cards.map(record) : [];
                const plans = Array.isArray(director.source.asset_plan) ? director.source.asset_plan.map(record) : [];
                const cardById = new Map(cards.map(card => [String(card.id || card.asset_id || ""), card]));
                for (const card of cards) {
                    const references = Array.isArray(card.references) ? card.references.map(record) : [];
                    card.references = references.filter(ref => !(String(ref.asset_id || "") === previousAnchorId && String(ref.role || "").toLowerCase() === "style"));
                    const stillUsed = (card.references as Array<Record<string, unknown>>).some(ref => String(ref.asset_id || "") === previousAnchorId);
                    if (stillUsed) continue;
                    const targetId = String(card.id || card.asset_id || "");
                    const plan = plans.find(item => String(item.asset_id || item.id || "") === targetId);
                    if (plan && Array.isArray(plan.depends_on)) plan.depends_on = plan.depends_on.filter((dependency: unknown) => String(dependency) !== previousAnchorId);
                }
                for (const plan of plans) {
                    const targetId = String(plan.asset_id || plan.id || "");
                    if (cardById.has(targetId)) continue;
                    const dependencyReferences = cards.some(card => String(card.id || card.asset_id || "") === targetId
                        && Array.isArray(card.references) && card.references.map(record).some(ref => String(ref.asset_id || "") === previousAnchorId));
                    if (!dependencyReferences && Array.isArray(plan.depends_on)) plan.depends_on = plan.depends_on.filter((dependency: unknown) => String(dependency) !== previousAnchorId);
                }
            }
            if (patch.style_policy !== undefined) director.source.style_policy = patch.style_policy;
            if (patch.style_policy_reason !== undefined) director.source.style_policy_reason = patch.style_policy_reason;
            if (patch.style_anchor_node_id !== undefined) {
                if (patch.style_anchor_node_id) {
                    director.source.style_anchor_node_id = patch.style_anchor_node_id;
                    delete director.source.style_lock;
                } else {
                    delete director.source.style_anchor_node_id;
                }
            }
            if (patch.anchor_asset_id !== undefined) {
                if (patch.anchor_asset_id) {
                    director.source.style_lock = { ...record(director.source.style_lock), anchor_asset_id: patch.anchor_asset_id };
                    delete director.source.style_anchor_node_id;
                } else if (patch.style_anchor_node_id !== undefined) {
                    delete director.source.style_lock;
                } else {
                    director.source.style_lock = { ...record(director.source.style_lock), anchor_asset_id: "" };
                }
            }
        } else if (entity === "spec") {
            // 文档级制作规格（fps、总时长、Clip 上限、交付范围、提示词细则）直接挂在 source 顶层，无对象 ID。
            if (id) throw new Error("制作规格不接受对象 ID");
            const forbidden = Object.keys(patch).filter(key => !(directorPatchFields.spec as readonly string[]).includes(key));
            if (forbidden.length) throw new Error(`不允许直接修改规格字段：${forbidden.join(", ")}`);
            for (const label of ["fps_num", "fps_den"]) if (Object.hasOwn(patch, label) && (!Number.isInteger(patch[label]) || Number(patch[label]) < 1)) throw new Error(`${label} 必须是 ≥1 的整数`);
            if (Object.hasOwn(patch, "generation_clip_limit") && (!Number.isInteger(patch.generation_clip_limit) || Number(patch.generation_clip_limit) < 1)) throw new Error("generation_clip_limit 必须是 ≥1 的整数");
            if (Object.hasOwn(patch, "delivery_scope") && typeof patch.delivery_scope !== "string") throw new Error("delivery_scope 必须是文字");
            if (Object.hasOwn(patch, "prompt_detail_policy")) {
                const policy = patch.prompt_detail_policy;
                if (!policy || typeof policy !== "object" || Array.isArray(policy) || typeof (policy as Record<string, unknown>).profile !== "string" || !String((policy as Record<string, unknown>).profile).trim()) throw new Error("prompt_detail_policy 必须是带非空 profile 的对象");
            }
            if (Object.hasOwn(patch, "production_total_duration")) {
                const value = String(patch.production_total_duration ?? "").trim();
                if (!value) delete director.source.production_total_duration;
                else if (!/^\d+(\.\d+)?$/.test(value) && !/^\d+\/\d+$/.test(value)) throw new Error("production_total_duration 只接受秒数或「帧数/每秒帧数」分数");
                else director.source.production_total_duration = /^\d+(\.\d+)?$/.test(value) ? Number(value) : value;
            }
            for (const key of ["fps_num", "fps_den", "generation_clip_limit", "delivery_scope", "prompt_detail_policy"] as const) if (Object.hasOwn(patch, key)) {
                if (key === "delivery_scope" && !String(patch[key]).trim()) delete director.source[key];
                else director.source[key] = patch[key];
            }
        } else if (entity === "story") {
            // 结构化故事线（梗概/A-B-C 支线/五幕弧光）合并进 source.story，保留其余键。
            if (id) throw new Error("故事线结构不接受对象 ID");
            const allowed = directorPatchFields.story as readonly string[];
            const forbidden = Object.keys(patch).filter(key => !allowed.includes(key));
            if (forbidden.length) throw new Error(`不允许直接修改故事线字段：${forbidden.join(", ")}`);
            const story = record(director.source.story);
            for (const key of ["synopsis", "A", "B", "C"] as const) if (Object.hasOwn(patch, key)) {
                if (typeof patch[key] !== "string") throw new Error(`故事线 ${key} 必须是文字`);
                story[key] = String(patch[key]);
            }
            if (Object.hasOwn(patch, "five_stage_arc")) {
                const arc = patch.five_stage_arc;
                if (!Array.isArray(arc) || arc.length !== 5 || arc.some(item => typeof item !== "string" || !String(item).trim())) throw new Error("five_stage_arc 必须是恰好五个非空阶段说明");
                story.five_stage_arc = arc.map(String);
            }
            if (Object.keys(patch).length) director.source.story = story;
        } else {
            if (!id) throw new Error("源对象修改缺少稳定 ID");
            const collection = ({ scene: "script_scenes", environment: "scene_registry", character: "character_registry", asset: "asset_plan", asset_card: "asset_cards", shot: "shots", segment: "segments" } as const)[entity];
            const items = Array.isArray(director.source[collection]) ? director.source[collection] as Array<Record<string, unknown>> : [];
            const fieldId = (item: Record<string, unknown>) => String(item.id || item.scene_id || item.asset_id || "");
            const target = items.find(item => fieldId(item) === id);
            if (!target) {
                if (options.allowCreate === false) throw Object.assign(new Error(`${entity} ${id} 在旧基线中已存在但当前已删除；历史快照不可用，保留草稿并回读目标`), { code: "BASE_HISTORY_UNAVAILABLE", conflictTargets: [`${entity}:${id}`] });
                // 允许外部 Agent（如 MCP 调用方）直接创建稳定对象，不再强制要求先由 Acheng 创建。
                const newItem: Record<string, unknown> = { id };
                if (entity === "asset_card") {
                    const matches = (Array.isArray(director.source.asset_plan) ? director.source.asset_plan.map(record) : [])
                        .filter(plan => String(plan.id || plan.asset_id || "") === id);
                    if (matches.length === 1 && ["character", "scene", "prop"].includes(String(matches[0].kind || matches[0].asset_kind))) {
                        const plan = matches[0];
                        Object.assign(newItem, { asset_id: id, asset_kind: plan.kind || plan.asset_kind, asset_version: plan.version || "v1", references: [], reference_policy: "none" });
                    }
                }
                items.push(newItem);
                director.source[collection] = items;
            }
            const resolvedTarget = items.find(item => fieldId(item) === id)!;
            const forbidden = Object.keys(patch).filter(key => !(directorPatchFields[entity] as readonly string[]).includes(key));
            if (forbidden.some(key => key === "performance" || key === "combat")) throw new Error(`字段 ${forbidden.filter(key => key === "performance" || key === "combat").join(", ")} 已下线（旧制作台字段族）：新版制作台不写它，请改用 action / imagePrompt / videoPrompt / state_description 描述表演与打戏`);
        if (forbidden.length) throw new Error(`不允许直接修改字段：${forbidden.join(", ")}`);
            if (entity === "shot") for (const field of ["camera", "performance"] as const) {
                if (patch[field] && typeof patch[field] === "object" && !Array.isArray(patch[field])) patch[field] = mergeSourcePatchObject(resolvedTarget[field], patch[field]);
            }
            if (entity === "scene" && Object.hasOwn(patch, "blocks")) {
                // 结构化剧本场次以整段数组替换 blocks（增段/删段/重排/换说话人都走这里）。
                // passthrough 保留编译期可能附加的段落扩展字段，不替作者删数据。
                const parsed = z.array(scriptBlockSchema.passthrough()).safeParse(patch.blocks);
                if (!parsed.success) throw new Error(`剧本段落必须是 {{id, kind: action|dialogue, text, speaker?}} 的数组；不合格条目：${parsed.error.issues.slice(0, 4).map(issue => issue.path.join(".") || "(根)").join(", ")}`);
                patch.blocks = parsed.data;
            }
            if (entity === "segment" && Object.hasOwn(patch, "styleTemplateId") && patch.styleTemplateId !== null && !(isH3StyleTemplateId(patch.styleTemplateId) || typeof patch.styleTemplateId === "string" && /^[a-z0-9][a-z0-9-]{0,47}$/i.test(patch.styleTemplateId))) throw new Error("无效 H3 风格模板 ID");
            if (entity === "asset" && patch.canvas_scope !== undefined && !["shared", "episode"].includes(String(patch.canvas_scope))) throw new Error("资产画布归属只能是 shared 或 episode");
            if (entity === "asset" && patch.sharedSource !== undefined) {
                const shared = record(patch.sharedSource);
                for (const field of ["dramaId", "assetId", "sourceProjectId", "sourceNodeId"]) {
                    if (!String(shared[field] || "").trim()) throw new Error(`共享来源缺少 ${field}`);
                }
            }
            if (entity === "asset" && patch.canvas_scope === "episode" && resolvedTarget.sharedSource) throw new Error("剧目共享源节点必须保留 shared 归属；需要本集专用版本时请新建分集资产");
            if (entity === "asset" && patch.status !== undefined && !["planned", "approved"].includes(String(patch.status))) throw new Error("资产计划状态只能是 planned 或 approved");
            if (entity === "asset" && patch.status !== undefined && id && Object.hasOwn(director.source, "style_lock")) {
                // style_lock 与锚点资产的审批状态必须同步：改锚点状态时校验不制造新的不一致。
                const lock = record(director.source.style_lock);
                const anchorId = String(lock.anchor_asset_id || "");
                if (anchorId === id) {
                    const lockStatus = String(lock.status || "planned");
                    const otherPlan = (Array.isArray(director.source.asset_plan) ? director.source.asset_plan : []).map(record)
                        .find(item => String(item.asset_id || item.id || "") === anchorId);
                    const planStatus = String(patch.status);
                    if (otherPlan && planStatus !== lockStatus && director.assets[anchorId]?.status !== planStatus)
                        throw new Error(`STYLE_MOTHER 状态必须与 style_lock.status（${lockStatus}）一致；请一并调整 style_lock 或先审批资产`);
                }
            }
            if (entity === "shot" && Object.hasOwn(patch, "features")) {
                const features = patch.features;
                if (!features || typeof features !== "object" || Array.isArray(features)) throw new Error("镜头特性必须是布尔标记对象");
                for (const [key, value] of Object.entries(features)) if (typeof value !== "boolean") throw new Error(`镜头特性 ${key} 只能是 true 或 false`);
            }
            // performance / combat 已退出写入白名单（旧制作台字段族），这里不再校验；
            // 新流程的表演意图写在 action / imagePrompt 里，最终由 segment.prompt 承载。
            // performance / combat 属旧制作台字段族，新版不再写入；白名单已移除，这里只留可执行的提示。
            for (const legacy of ["performance", "combat"] as const) {
                if (Object.hasOwn(patch, legacy)) throw new Error(`字段 ${legacy} 已下线（旧制作台字段族）：新版制作台不写它，请改用 action / imagePrompt / videoPrompt / state_description 描述表演与打戏`);
            }
            if (entity === "shot" && Object.hasOwn(patch, "camera")) requireShotFraming(patch.camera, id);
            if (entity === "segment" && Object.hasOwn(patch, "animation_term_ids")) {
                if (!Array.isArray(patch.animation_term_ids) || patch.animation_term_ids.some(item => typeof item !== "string" || !item.trim())) throw new Error("动画术语 ID 必须是非空字符串数组");
            }
            if (entity === "segment" && Object.hasOwn(patch, "animation_term_evidence")) {
                if (!Array.isArray(patch.animation_term_evidence)) throw new Error("动画术语证据必须是数组");
                const required = ["term_id", "term", "time_window", "observable_fact", "camera_or_layout", "sound_or_qa"];
                for (const [index, item] of patch.animation_term_evidence.entries()) {
                    const evidence = record(item);
                    for (const key of required) if (typeof evidence[key] !== "string" || !String(evidence[key]).trim()) throw new Error(`动画术语证据第 ${index + 1} 条缺少 ${key}`);
                }
            }
            if (entity === "segment" && Object.hasOwn(patch, "motion_profile")) {
                const profile = patch.motion_profile;
                if (!profile || typeof profile !== "object" || Array.isArray(profile)) throw new Error("运动档案必须是字符串键值对象");
                for (const [key, value] of Object.entries(profile)) if (typeof value !== "string") throw new Error(`运动档案 ${key} 只能是文字说明`);
            }
            if (entity === "segment" && Object.hasOwn(patch, "summary")) {
                if (typeof patch.summary !== "string") throw new Error("段摘要必须是文字");
                if (!String(patch.summary).trim()) { delete patch.summary; delete resolvedTarget.summary; }
            }
            if (entity === "segment" && Object.hasOwn(patch, "audio_bindings")) {
                const parsed = z.array(shotAudioBindingSchema).safeParse(patch.audio_bindings);
                if (!parsed.success) throw new Error(`音频绑定不合格：${parsed.error.issues.slice(0, 4).map(issue => issue.path.join(".") || "(根)").join(", ")}`);
                patch.audio_bindings = parsed.data;
            }
            const previousDuration = Number(resolvedTarget.duration_frames);
            // A user-adjusted quote is no longer proven to match the original
            // episode range. A model must not edit the derived anchor directly.
            if (entity === "shot" && Object.hasOwn(patch, "sourceQuote") && patch.sourceQuote !== resolvedTarget.sourceQuote) delete resolvedTarget.sourceAnchor;
            if (entity === "shot" && resolvedTarget.hermesReferenceTraceMode === "unresolved"
                && (Object.hasOwn(patch, "characters") || Object.hasOwn(patch, "subject_usages"))) delete resolvedTarget.hermesCharacterNames;
            Object.assign(resolvedTarget, patch);
            // 资产卡的图片路由/配方/模式/生成状态一律由卡片自身推导：旧卡缺少这些字段时，
            // 编译器只会抛 "IM2 alias routing missing"，所以任何一次写入都顺手补齐。
            if (entity === "asset_card" && collection === "asset_cards") Object.assign(resolvedTarget, normalizeAssetCard(resolvedTarget).card);
            // A production asset can point at a character/scene registry row. Keep
            // those display fields together at the source boundary so the normal
            // production projection updates the corresponding canvas entity node.
            if (entity === "asset" && resolvedTarget.entity_id) {
                const entityId = String(resolvedTarget.entity_id);
                const registries = [
                    ["character_registry", "character"],
                    ["scene_registry", "scene"],
                ] as const;
                const matches = registries.flatMap(([collection, kind]) => {
                    const row = (Array.isArray(director.source[collection]) ? director.source[collection] as Array<Record<string, any>> : [])
                        .find(item => String(item.id || "") === entityId);
                    return row ? [{ row, kind }] : [];
                });
                // Registry IDs are scoped by kind; an ambiguous cross-kind ID is
                // left untouched rather than guessing which entity owns the asset.
                if (matches.length === 1) {
                    const { row, kind } = matches[0];
                    if (["asset_name", "name", "title"].some(field => Object.hasOwn(patch, field))) {
                        row.name = String(patch.asset_name ?? patch.name ?? patch.title ?? "");
                    }
                    if (Object.hasOwn(patch, "description")) {
                        const fields = kind === "character" ? ["appearance", "description", "prompt_description", "identity"] : ["description", "prompt_description"];
                        const field = fields.find(key => typeof row[key] === "string" ? Boolean(row[key].trim()) : Boolean(row[key] && typeof row[key] === "object")) || fields[0];
                        const previous = row[field];
                        const description = patch.description;
                        row[field] = previous && typeof previous === "object"
                            ? { ...previous, ...(Object.hasOwn(previous, "description") ? { description } : Object.hasOwn(previous, "text") ? { text: description } : { description }) }
                            : description;
                    }
                }
            }
            if (entity === "shot" && isSubjectPromptAssembly(director.source) && previousDuration > 0 && Object.hasOwn(patch, "duration_frames") && Number.isInteger(resolvedTarget.duration_frames) && Number(resolvedTarget.duration_frames) > 0 && Number(resolvedTarget.duration_frames) !== previousDuration) {
                resizeShotAnchors(director.source, resolvedTarget, previousDuration);
            }
        }
        director.sourceHash = crypto.createHash("sha256").update(canonicalProduction(director.source)).digest("hex");
        // A changed source revision invalidates compile receipts. Recompilation may
        // retain identical prompts; target-level impact decides whether media is stale.
        director.artifacts = director.artifacts.map(artifact => currentCompilationArtifact(director, artifact) ? artifact : { ...artifact, status: "stale" as const });
        director.executionAuthorized = false;
    }

/** Continuation decisions belong to the authored adjacent edges, not inferred Clip defaults. */
export function continuityBoundaryDiagnostics(director: Pick<DirectorProduction,"source"|"boundaries">, stage: "edit" | "compile" | "publish" | "generate" = "compile"): ProductionDiagnostic[] {
    const segments = (Array.isArray(director.source.segments) ? director.source.segments : []) as Array<Record<string, any>>;
    const boundaries = Array.isArray(director.boundaries) ? director.boundaries : [];
    const ids = segments.map(segment => String(segment.id || ""));
    const expected = ids.slice(0, -1).map((from, index) => ({ from, to: ids[index + 1] }));
    const diagnostics: ProductionDiagnostic[] = [];
    const issue = (code: string, from: string, message: string) => diagnostics.push({ code, path: "director.boundaries", targetId: from, severity: "warning", message,
        ...(stage === "generate" && code === "CONTINUITY_MODES_CONFLICT" ? { blockingActions: ["generate"] as const } : {}) });
    for (const pair of expected) {
        const rows = boundaries.filter(edge => edge.from === pair.from && edge.to === pair.to);
        if (rows.length !== 1) issue(rows.length ? "DUPLICATE_CONTINUITY_BOUNDARY" : "MISSING_CONTINUITY_BOUNDARY", pair.from, `${pair.from} → ${pair.to} 必须登记唯一的尾帧与潜空间决定；缺项不能当作关闭`);
        else if (typeof rows[0].tailFrame !== "boolean" || typeof rows[0].motionContext !== "boolean") issue("MISSING_CONTINUITY_FLAGS", pair.from, `${pair.from} → ${pair.to} 两项开关必须显式为 true 或 false`);
        else if (Number(rows[0].tailFrame)+Number(rows[0].motionContext)+Number(rows[0].videoContinuation===true)>1) issue("CONTINUITY_MODES_CONFLICT", pair.from, `${pair.from} → ${pair.to} 尾帧参考、Motion Context、视频续写不能同时开启；请选择一种衔接方式，或全部关闭`);
        else if (typeof rows[0].reason !== "string" || !rows[0].reason.trim()) issue("CONTINUITY_REASON_REQUIRED", pair.from, `${pair.from} → ${pair.to} 需要说明承接的动作/状态或断链的叙事事实`);
    }
    for (const edge of boundaries) if (!expected.some(pair => pair.from === edge.from && pair.to === edge.to)) issue("NON_ADJACENT_CONTINUITY_BOUNDARY", edge.from, `${edge.from} → ${edge.to} 不是当前相邻 Segment，不能连接旧边界或末段`);
    // Ordinary edited scenes may legitimately use cuts on every boundary.
    // Repeated cut reasons alone are not evidence that latent continuation is needed.
    return diagnostics;
}

export function outgoingDirectorBoundary(director: DirectorProduction, segmentId: string) {
    const segments = (Array.isArray(director.source.segments) ? director.source.segments : []) as Array<Record<string, any>>;
    const index = segments.findIndex(segment => segment.id === segmentId);
    if (index < 0) throw new Error(`Segment 未登记：${segmentId}`);
    if (index === segments.length - 1) return undefined;
    const to = String(segments[index + 1].id);
    const matches = director.boundaries.filter(edge => edge.from === segmentId);
    if (matches.length !== 1 || matches[0].to !== to || typeof matches[0].tailFrame !== "boolean" || typeof matches[0].motionContext !== "boolean" || typeof matches[0].reason !== "string" || !matches[0].reason.trim()) return undefined;
    if (matches[0].tailFrame && matches[0].motionContext) throw new Error(`CONTINUITY_MODES_CONFLICT: ${segmentId} → ${to} 尾帧参考与 Motion Context 不能同时开启`);
    if (matches[0].videoContinuation && (matches[0].tailFrame || matches[0].motionContext)) throw new Error(`CONTINUITY_MODES_CONFLICT: ${segmentId} → ${to} 视频续写不能与尾帧参考或 Motion Context 同时开启`);
    return matches[0];
}
