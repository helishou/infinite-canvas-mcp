import { createHash } from "node:crypto";
import { productionNumbering, type DirectorProduction, type EpisodeProductionData } from "@basketikun/canvas-agent/drama/production-contract";
import { compileReferenceSubmission, type ReferenceIssue, type CompiledReference } from "@basketikun/canvas-agent/reference-contract";
import { selectedVideoArchiveDigest } from "../canvas/archived-media-digest.js";
import { selectedClipProvenance, type ClipProvenance } from "./selected-clip-provenance.js";
import { selectedH3Take, takeSelectionEvidence } from "@basketikun/canvas-agent/runtime-fields";
import { inputHash } from "./canvas-inputs.js";
import { segmentExecutionIndex } from "./segment-execution.js";
import { withProjectRead } from "../stores/canvas-project-storage.js";
import type { BackendDatabase } from "../db.js";
import type { EpisodeProductionService } from "./production.js";

const rows = (value: unknown): Record<string, any>[] => Array.isArray(value) ? value.filter(row=>row && typeof row==="object") : [];

/** The baseline describes what the author actually saw. No task/result state or
 * canvas revision; unrelated canvas movements and generation progress aren't edits. */
type CheckoutReference = Pick<CompiledReference,"id"|"assetId"|"ordinal"|"mediaType"|"label"|"role"|"usage"|"storageKey"|"subjectId"|"pictureBindingId"|"picturePurpose"> & {sha256:string|null};
export type CheckoutBasis = {basis:string;references:CheckoutReference[];issues:ReferenceIssue[]};
export function clipPromptBasis(source: DirectorProduction["source"], targetId: string, project: Record<string, unknown>, nodeId: string, clip: Record<string, unknown>, db: Pick<BackendDatabase,"getMediaFile">): CheckoutBasis {
    const segment = rows(source.segments).find(row => row.id === targetId);
    const shots = (segment?.shot_ids || []).map((id: string) => rows(source.shots).find(row => row.id === id));
    const compiled = compileReferenceSubmission(project, { ...clip, prompt: "" });
    const digests=new Map<string,{verified:string|null;claim:string|null}>();
    const references = compiled.references.map(({id, assetId, ordinal, mediaType, label, role, usage, storageKey, subjectId, pictureBindingId, picturePurpose})=>{
        if(storageKey&&!digests.has(storageKey)){
            const media=db.getMediaFile(storageKey);
            digests.set(storageKey,{verified:selectedVideoArchiveDigest(media),claim:media?.sha256??null});
        }
        return {id, assetId, ordinal, mediaType, label, role, usage, storageKey, subjectId, pictureBindingId, picturePurpose,
            sha256:storageKey?digests.get(storageKey)?.verified??null:null};
    });
    const subjectIds = new Set<string>(shots.flatMap((shot: any) => rows(shot?.subject_usages).map(row => String(row.subjectId))));
    const subjects = rows(source.subject_registry).filter(row => subjectIds.has(String(row.id)));
    const utteranceIds = new Set(shots.flatMap((shot: any) => rows(shot?.utterance_refs).map(row=>String(row.utteranceId))));
    const utterances = rows(source.utterances).filter(row => utteranceIds.has(String(row.id)));
    const registry = [...rows(source.character_registry),...rows(source.scene_registry)];
    const entityIds = new Set(subjects.map(subject=>String(subject.entityRef?.id || "")));
    const assetIds = new Set(subjects.flatMap(subject=>rows(subject.pictureBindings).map(binding=>String(binding.assetId))));
    const basis = inputHash({projectId:project.id,targetId,nodeId,segmentId:clip.id,segment,shots,subjects,utterances,
        prompt: String(clip.prompt || ""), references, referenceArchiveClaims:compiled.references.map(ref=>ref.storageKey?digests.get(ref.storageKey)?.claim??null:null), referenceLocations:compiled.references.map(ref=>ref.storageKey?null:ref.url||null), subjectMap:compiled.subjectMap,
        entities:registry.filter(entity=>entityIds.has(String(entity.id))),
        assetPlans:rows(source.asset_plan).filter(asset=>assetIds.has(String(asset.asset_id||asset.id))),
        referenceIssues:compiled.issues,
        duration:clip.duration, storyboardShots:clip.storyboardShots, mode:clip.taskMode || clip.mode,selectedVideoModel:clip.selectedVideoModel,h3ParameterOverrides:clip.h3ParameterOverrides,
        styleTemplateId:clip.styleTemplateId, tailFrameContinuation:clip.tailFrameContinuation,
        motionContextEnabled:clip.motionContextEnabled,videoContinuation:clip.videoContinuation,
        fps:[source.fps_num,source.fps_den],backgroundMusic:source.background_music_enabled});
    return {basis,references,issues:compiled.issues};
}

/** A single SQLite snapshot, no writes, no media bytes or execution side effects.
 * Canonical source data is returned once; the clip projection only contributes
 * actual editable prompt, references, identity, selected output and its baseline. */
type CheckoutClip = Omit<ReturnType<typeof productionNumbering>["clips"][number],"segmentId"> & {
    targetId:string; nodeId:string|null;segmentId:string|null; bindingStatus:"resolved"|"missing"|"ambiguous";prompt:string|null;promptBasis:string|null;
    references?:CheckoutReference[];referenceIssues?:ReferenceIssue[];
    selectedResult?:{storageKey:string;sha256:string|null;durationMs:number|null;generationLogId:unknown;inputOutdated:boolean;provenance?:ClipProvenance;takeVersion?:number;takeSha256?:string}|null;
};
export type EpisodeCheckout = {
    owner:{kind:"episode"|"canvas";id:string};dramaId:string|null;episodeId:string;revision:number;publishedVersion:number;
    canvasId:string|null;canvasRevision:number|null;episodeNumber:number|null;episodeTitle:string|null;originalText:string;
    sourceTextBasis:string;archived:boolean;sourceHash:string|null;settings:EpisodeProductionData["settings"];
    scriptScenes:Record<string,any>[];storyBeats:EpisodeProductionData["storyBeats"];assets:Record<string,Record<string,any>[]>;
    shots:Record<string,any>[];segments:Record<string,any>[];utterances:Record<string,any>[];ledger:unknown;
    clips:CheckoutClip[];totalClips:number;selectedClips:number;finalResource:unknown;mediaSubmitted:false;checkoutFingerprint:string;
};
export function readEpisodeCheckout(service: EpisodeProductionService, id: string, targetIds?: string[]): EpisodeCheckout {
    const db = service.storageDatabase();
    return withProjectRead(db.db, () => {
        const current = service.getForRead(id);
        const owner = service.ownerIdentity(id);
        const info = service.episodeInfo(id);
        const episode = owner.kind==="episode" ? db.getDramaEpisode(owner.id) : null;
        const project = info.canvasId ? db.getCanvasProject(info.canvasId) : null;
        const source = current.draft.director?.source;
        const numbering = productionNumbering(source || {});
        const wanted = targetIds ? new Set(targetIds) : new Set(numbering.clips.map(row=>row.segmentId));
        if ([...wanted].some(target=>!numbering.clips.some(row=>row.segmentId===target))) throw Object.assign(new Error("找不到本集对应的剧情段"), {code:"CLIP_TARGET_UNKNOWN"});
        const scope = numbering.clips.filter(row=>wanted.has(row.segmentId));
        const shotIds = new Set(scope.flatMap(row=>row.shots.map(shot=>shot.shotId)));
        const index = segmentExecutionIndex(project?.nodes, owner, {targetIds:wanted});
        const clips: CheckoutClip[] = scope.map(row => {
            const live = index.byTarget.get(row.segmentId);
            if (!live || !project || !source) return {...row,targetId:row.segmentId,segmentId:null,nodeId:null,bindingStatus:index.ambiguous.has(row.segmentId)?"ambiguous":"missing",prompt:null,promptBasis:null};
            const {basis,references,issues} = clipPromptBasis(source,row.segmentId,project,live.nodeId,live.clip,db);
            const take = selectedH3Take(live.clip);
            const resultKey = typeof live.clip.resultStorageKey === "string" ? live.clip.resultStorageKey : null;
            const media = resultKey ? db.getMediaFile(resultKey) : null;
            return {...row,targetId:row.segmentId,bindingStatus:"resolved",nodeId:live.nodeId,segmentId:live.segmentId,
                prompt:String(live.clip.prompt || ""),promptBasis:basis,references,referenceIssues:issues,
                selectedResult: resultKey ? {storageKey:resultKey,sha256:media?.sha256??null,durationMs:media?.durationMs??null,generationLogId:take?.generationLogId || live.clip.generationLogId || null,inputOutdated:live.clip.inputOutdated===true, ...takeSelectionEvidence(take),
                    ...(owner.kind==="episode"?{provenance:selectedClipProvenance(db,{episodeId:owner.id,projectId:project.id,targetId:row.segmentId,nodeId:live.nodeId,segmentId:live.segmentId,clip:live.clip})}:{})}:null};
        });
        const body = {
            owner,dramaId:info.dramaId ?? null,episodeId:current.episodeId,revision:current.revision,
            publishedVersion:current.publishedVersion,canvasId:info.canvasId ?? null,canvasRevision:project ? Number(project.revision) : null,
            episodeNumber:episode?.episodeNumber??null,episodeTitle:episode?.title??null,
            originalText:episode?.sourceText||episode?.fullPlot||"",
            sourceTextBasis:episode?.sourceText?"imported_original":episode?.fullPlot?"current_plot":"unavailable",
            archived:!!current.archivedAt,sourceHash:current.draft.director?.sourceHash ?? null,
            settings:current.draft.settings,scriptScenes:rows(source?.script_scenes),storyBeats:current.draft.storyBeats,
            assets:{plans:rows(source?.asset_plan),cards:rows(source?.asset_cards),subjects:rows(source?.subject_registry),
                characters:rows(source?.character_registry),scenes:rows(source?.scene_registry)},
            shots:rows(source?.shots).filter(row=>shotIds.has(String(row.id))),
            segments:rows(source?.segments).filter(row=>wanted.has(String(row.id))),
            utterances:rows(source?.utterances),ledger:source?.ledger,
            clips,totalClips:numbering.clips.length,selectedClips:clips.length,
            finalResource:current.draft.director?.workflow.finalResource??(episode?.finalResource?{storageKey:episode.finalResource}:null),
            mediaSubmitted:false as const,
        };
        return {...body,checkoutFingerprint:inputHash(body)};
    });
}

/** A chunk cursor binds the exact serialized checkout, including live selection.
 * A caller must restart rather than mixing pages after an edit or result change. */
type CheckoutChunk = Pick<EpisodeCheckout,"owner"|"episodeId"|"revision"|"checkoutFingerprint"> & {
    chunk: {sha256:string;bytes:number;offset:number;text:string;nextCursor:string|null}
};
export function chunkEpisodeCheckout(snapshot: EpisodeCheckout, chunkBytes?: number, cursor?: string): EpisodeCheckout|CheckoutChunk {
    if (cursor && !chunkBytes) throw new Error("checkout 游标必须携带 chunkBytes");
    if (!chunkBytes) return snapshot;
    if (!Number.isInteger(chunkBytes) || chunkBytes < 4 || chunkBytes > 65536) throw new Error("checkout chunkBytes 必须在 4 至 65536");
    const bytes = Buffer.from(JSON.stringify(snapshot));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    let offset = 0;
    if (cursor) {
        let value: {sha256:string;offset:number};
        try { value = JSON.parse(Buffer.from(cursor,"base64url").toString("utf8")); } catch { throw new Error("INVALID_CURSOR"); }
        if (!value || value.sha256 !== sha256) throw Object.assign(new Error("READ_CURSOR_EXPIRED: 分集上下文已变化，请从第一页重新读取"),{code:"READ_CURSOR_EXPIRED"});
        offset=value.offset;
        if (!Number.isSafeInteger(offset)||offset<0||offset>=bytes.length||(bytes[offset]&0xc0)===0x80) throw new Error("INVALID_CURSOR");
    }
    let end=Math.min(bytes.length,offset+chunkBytes);
    while(end<bytes.length&&(bytes[end]&0xc0)===0x80) end--;
    return {owner:snapshot.owner,episodeId:snapshot.episodeId,revision:snapshot.revision,checkoutFingerprint:snapshot.checkoutFingerprint,
        chunk:{sha256,bytes:bytes.length,offset,text:bytes.subarray(offset,end).toString("utf8"),nextCursor:end<bytes.length?Buffer.from(JSON.stringify({sha256,offset:end})).toString("base64url"):null}};
}
