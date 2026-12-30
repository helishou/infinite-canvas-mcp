import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalProduction, isSubjectPromptAssembly, pictureBindingPurposes, resolveSubjectPictureBindingIds, productionNumbering, type DirectorProduction, type ProductionOperation } from "@basketikun/canvas-agent/drama/production-contract";
import { compileReferenceSubmission, referencePromptEditPatch, mapH3PromptOutsideDialogue, REFERENCE_PROMPT_IDENTITY_ISSUE } from "@basketikun/canvas-agent/reference-contract";
import { selectedVideoArchiveDigest } from "../canvas/archived-media-digest.js";
import { withProjectRead } from "../stores/canvas-project-storage.js";
import { segmentExecutionIndex } from "./segment-execution.js";
import { clipPromptBasis } from "./episode-checkout.js";
import type { BackendDatabase, CanvasProject } from "../db.js";
import type { EpisodeProductionService } from "./production.js";
import type { CanvasOperation } from "../canvas/project-ops.js";
import type { CanvasCommit } from "../canvas/collaboration.js";
import { projectDirector } from "./director.js";
import type { EpisodeProductionData } from "@basketikun/canvas-agent/drama/production-contract";

type Row = Record<string, any>;
type SceneOperation = Extract<ProductionOperation, { type: "set_segment_scene_reference" }>;
type SceneBasis = NonNullable<SceneOperation["sceneReferenceBasis"]>;
const id = z.string().trim().min(1);
export const sceneReferenceBatchRequest = z.object({ assetId: id, pictureBindingId: id.optional(), targetIds: z.array(id).min(1).max(500).optional() }).strict();
type SceneRequest = z.infer<typeof sceneReferenceBatchRequest>;
const rows = (value: unknown): Row[] => Array.isArray(value) ? value : [];
const digest = (value: unknown) => createHash("sha256").update(canonicalProduction(value)).digest("hex");
const assetKey = (r: Row) => String(r.id || r.asset_id || "");
const uniqueShotMembership = (segments: Row[], targetId: string, shotIds: string[]) =>
    new Set(shotIds).size===shotIds.length
    && segments.filter(s=>s.id===targetId).length===1
    && shotIds.every(id=>segments.filter(s=>rows(s.shot_ids).map(String).includes(id)).length===1);
export const ordinarySceneReference = (r: Row) => ["scene", "environment"].includes(String(r.role)) && !["first_frame", "last_frame"].includes(String(r.usage));
export const sceneShotInputsHash = (director: DirectorProduction, shotIds: readonly string[]) =>
    digest(shotIds.map(id => [id, director.shotInputs[id] ?? null]));
export const isWorkspaceSceneBatch = (input: { workspaceClipBases?: unknown; ops: ProductionOperation[] }) =>
    !!input.workspaceClipBases && input.ops.length > 0 && input.ops.every(op => op.type === "set_segment_scene_reference" && !!op.sceneReferenceBasis);

/** Use the existing formal Subject / shared-source / image resolver, not name
 * matching or a client-supplied image key. Only the chosen Picture is read. */
export function resolveSceneReferenceChoice(service: EpisodeProductionService, ownerId: string, director: DirectorProduction, request: Pick<SceneRequest, "assetId"|"pictureBindingId">, project: CanvasProject) {
    const source = director.source;
    if (!isSubjectPromptAssembly(source)) throw new Error("SCENE_REFERENCE_V2_REQUIRED: 场景替换需要正式 Subject Prompt v2 源稿");
    const plans = rows(source.asset_plan).filter(p => assetKey(p) === request.assetId && String(p.kind || p.asset_kind) === "scene");
    if (plans.length !== 1) throw new Error("SCENE_REFERENCE_ASSET_UNKNOWN: 请选择唯一已登记场景资产");
    const plan = plans[0], entityId = String(plan.entity_id || plan.entityId || request.assetId);
    const subjects = rows(source.subject_registry).filter(s => s.kind === "scene" && s.entityRef?.kind === "scene" && String(s.entityRef.id) === entityId);
    if (subjects.length !== 1) throw new Error("SCENE_REFERENCE_AMBIGUOUS: 场景需要唯一正式主体");
    const subject = subjects[0];
    const selected = resolveSubjectPictureBindingIds(subject, {subjectId: subject.id, presentation:"state_context", referencePurpose:["environment"],
        pictureBindingMode: request.pictureBindingId ? "explicit" : "default", pictureBindingIds: request.pictureBindingId ? [request.pictureBindingId] : [], continuityFactIds:[], stateRequirements:[]});
    const bindings = rows(subject.pictureBindings).filter(b => selected.bindingIds.includes(String(b.id)));
    if (selected.issues.length || selected.bindingIds.length !== 1 || bindings.length !== 1
        || bindings[0].assetId !== request.assetId || !pictureBindingPurposes(bindings[0]).includes("environment"))
        throw new Error("SCENE_REFERENCE_PICTURE_INVALID: " + (selected.issues.join("；") || "场景环境图片身份不唯一或不匹配"));
    const binding = bindings[0], bindingId = String(binding.id);
    if (rows(source.subject_registry).flatMap(s => rows(s.pictureBindings)).filter(b => b.id === binding.id).length !== 1)
        throw new Error("SCENE_REFERENCE_PICTURE_AMBIGUOUS: 图片绑定 ID 重复");
    const resolved = service.resolveSubjectPictureInputs(ownerId, director, [], false, [String(subject.id)], undefined, {
        canvasProjects: new Map([[project.id, project]]),
        editBindingIds: new Set([bindingId]), strictEditBindingIds: new Set([bindingId]),
    });
    const selectedAsset = resolved.assets[request.assetId], storageKey = selectedAsset?.storageKey;
    const db = service.storageDatabase(), media = storageKey ? db.getMediaFile(storageKey) : null;
    const sha256 = media?.mimeType?.startsWith("image/") ? selectedVideoArchiveDigest(media) : null;
    if (!storageKey || !sha256 || selectedAsset.sha256 !== sha256)
        throw new Error("SCENE_REFERENCE_ARCHIVE_UNVERIFIED: 选中场景没有可核实的已归档图片");
    // Prove formal source identity, including canonical resolver address. The
    // actual archived bytes are an independent fence and are checked again on apply.
    const choiceHash = digest([plan, subject.entityRef, subject.id, binding, selectedAsset.selectedResult]);
    return { assetId: request.assetId, bindingId, subjectId: String(subject.id), storageKey, sha256, choiceHash, selectedAsset };
}
type SceneChoice = ReturnType<typeof resolveSceneReferenceChoice>;
export type SceneBatchContext = {
    project: CanvasProject;
    choices: Map<string, SceneChoice>;
    targets: ReturnType<typeof segmentExecutionIndex>["byTarget"];
    operations: CanvasOperation[];
    changedSourceTargets: Set<string>;
    receipt: SceneBatchReceipt;
};
export type SceneBatchReceipt = {
    sourceSaved: true; projectionVerified: true; mediaSubmitted: false;
    matched: number; changed: number; revalidated: number; needsAuthorReview: number;
    clips: Array<{targetId:string; shotIds:string[]; assetId:string; pictureBindingId:string; storageKey:string; sha256:string; promptReviewRequired:boolean; promptValidation:"verified"|"needs_author_review"; selectedMediaRetained:boolean}>;
};
export function makeSceneBatchContext(project: CanvasProject, owner: {kind:"episode";id:string}, ops: SceneOperation[], director: DirectorProduction, resolve: (op:SceneOperation)=>SceneChoice): SceneBatchContext {
    const targets = segmentExecutionIndex(project.nodes, owner, {targetIds: new Set(ops.map(op=>op.segmentId))});
    const choices=new Map<string,SceneChoice>(), usedShots=new Set<string>();
    const segments=rows(director.source.segments);
    for(const op of ops){
        if(!op.sceneReferenceBasis || !op.pictureBindingId)throw Error("SCENE_REFERENCE_BASIS_REQUIRED");
        const segment=segments.filter(s=>s.id===op.segmentId);
        const membership=Array.isArray(segment[0]?.shot_ids)?segment[0].shot_ids.map(String):[];
        if(segment.length!==1||segment[0].locked||!targets.byTarget.has(op.segmentId)||targets.ambiguous.has(op.segmentId)
            || !membership.length || digest(membership)!==digest(op.shotIds)
            || op.shotIds.some(id=>usedShots.has(id)) || !uniqueShotMembership(segments,op.segmentId,op.shotIds))
            throw Error("SCENE_REFERENCE_SCOPE_CHANGED: 仅支持已物化且未锁定的完整正式 Clip，镜头成员不得重复");
        op.shotIds.forEach(id=>usedShots.add(id));
        const basis=op.sceneReferenceBasis;
        if(sceneShotInputsHash(director, op.shotIds)!==basis.oldShotInputsHash)
            throw Error("SCENE_REFERENCE_SOURCE_CHANGED: 受影响镜头的输入已变化，请重新预览");
        const key=JSON.stringify([op.assetId,op.pictureBindingId]);
        let choice=choices.get(key);
        if(!choice){choice=resolve(op);choices.set(key,choice);}
        if(choice.storageKey!==basis.storageKey||choice.sha256!==basis.sha256||choice.choiceHash!==basis.choiceHash)
            throw Error("SCENE_REFERENCE_CHOICE_CHANGED: 目标场景、图片来源或归档字节已变化，请重新预览");
    }
    return {project,choices,targets:targets.byTarget,operations:[],changedSourceTargets:new Set(),receipt:{sourceSaved:true,projectionVerified:true,mediaSubmitted:false,matched:ops.length,changed:0,revalidated:0,needsAuthorReview:0,clips:[]}};
}
function refsInOrder(project: CanvasProject, clip: Row) {
    return compileReferenceSubmission(project,{...clip,prompt:""}).references;
}
function protectedReferenceIdentity(r: Row) {
    return [r.id,r.assetId,r.subjectId,r.pictureBindingId,r.picturePurpose,r.storageKey,r.sourceNodeId,r.role,r.usage,r.mediaType,r.url];
}
function verifySceneClip(db:BackendDatabase, beforeProject:CanvasProject, before:Row, project:CanvasProject, live:Row, choice:SceneChoice){
    const old=refsInOrder(beforeProject,before), actual=refsInOrder(project,live);
    const stripOrdinals=(text:string)=>mapH3PromptOutsideDialogue(text,part=>part.replace(/<(Picture|Subject|Audio|Video)\s+\d+>/giu,(_,kind)=>"<"+kind+">"));
    const promptBefore=String(before.prompt||""),promptAfter=String(live.prompt||"");
    const expected=referencePromptEditPatch(beforeProject,before,{...before,referenceBindings:live.referenceBindings,referenceOrder:live.referenceOrder});
    // In a scene-only edit no authored text or storyboard slot can change.
    // For changed numeric labels, the exact existing unique mapping is the
    // authority; compare the full strings too so dialogue cannot be rewritten.
    if(stripOrdinals(promptBefore)!==stripOrdinals(promptAfter)||promptAfter!==(expected.prompt??promptBefore))
        throw Error("SCENE_REFERENCE_PROMPT_CHANGED: 正文或不可唯一证明的编号发生变化");
    const protectedRows=(clip:Row)=>rows(clip.referenceBindings).filter(r=>!ordinarySceneReference(r));
    if(digest(protectedRows(before))!==digest(protectedRows(live)))
        throw Error("SCENE_REFERENCE_PROTECTED_ROWS_CHANGED: 非场景引用（含禁用项）被修改");
    const projectionBody=(clip:Row)=>Object.fromEntries(Object.entries(clip.productionClipProjection??{}).filter(([k])=>k!=="referencePromptBaseline"));
    if(digest(projectionBody(before))!==digest(projectionBody(live)))
        throw Error("SCENE_REFERENCE_PROJECTION_CHANGED: 其他正式 Clip 投影字段被修改");
    const wanted=actual.filter(ordinarySceneReference);
    if(wanted.length!==1 || wanted[0].assetId!==choice.assetId||wanted[0].subjectId!==choice.subjectId||wanted[0].pictureBindingId!==choice.bindingId
        ||wanted[0].storageKey!==choice.storageKey || selectedVideoArchiveDigest(db.getMediaFile(choice.storageKey))!==choice.sha256)
        throw Error("SCENE_REFERENCE_PROJECTION_MISMATCH: 新场景未完整进入当前正式 Clip 引用");
    if(digest(old.filter(r=>!ordinarySceneReference(r)).map(protectedReferenceIdentity))!==digest(actual.filter(r=>!ordinarySceneReference(r)).map(protectedReferenceIdentity)))
        throw Error("SCENE_REFERENCE_PROTECTED_INPUT_CHANGED: 非场景参考的身份或顺序发生变化；本批已回滚");
    const legacyProtected=(row:Row)=>Object.fromEntries(Object.entries(row).filter(([k])=>!["referenceBindings","referenceOrder","productionClipProjection","referencePromptBaseline","prompt","storyboardPromptCues","inputOutdated"].includes(k)));
    // Selection receipts, generation logs, result bytes, duration and authored
    // options are untouched. Only reference metadata and deterministic prompt
    // ordinal edits are allowed in this operation.
    if(digest(legacyProtected(before))!==digest(legacyProtected(live)))throw Error("SCENE_REFERENCE_HISTORY_CHANGED: 非场景参数或历史选片被改变");
    return compileReferenceSubmission(project,live);
}
/** Apply all deferred direct reference updates in a single canvas command.
 * Verify the read-back before the enclosing production transaction commits. */
export function finishSceneReferenceBatch(draft:EpisodeProductionData, ctx: SceneBatchContext, db:BackendDatabase, owner:{kind:"episode";id:string}, canvasCommits:CanvasCommit[], ops:SceneOperation[]){
    projectDirector(draft);
    const projected=ctx.operations.length?db.applyCanvasProjectOperations(ctx.project.id,Number(ctx.project.revision),ctx.operations,
        {runtimeWrite:true,withinTransaction:true,deferredCommits:canvasCommits,source:{kind:"system",clientId:"production:scene-reference-batch",label:"批量场景参考替换"}}).project:ctx.project;
    const targets=segmentExecutionIndex(projected.nodes, owner,{targetIds:new Set(ops.map(op=>op.segmentId))});
    for(const op of ops){
        const choice=ctx.choices.get(JSON.stringify([op.assetId,op.pictureBindingId]))!, before=ctx.targets.get(op.segmentId)!;
        const live=targets.byTarget.get(op.segmentId);
        if(!live||targets.ambiguous.has(op.segmentId)||live.nodeId!==before.nodeId||live.segmentId!==before.segmentId)
            throw Error("SCENE_REFERENCE_PROJECTION_MISMATCH: 正式 Clip 画布落点不一致");
        if(op.shotIds.some(id=>draft.director!.shotInputs[id]?.sceneAssetId!==op.assetId))throw Error("SCENE_REFERENCE_SOURCE_MISMATCH");
        const sourceShots=rows(draft.director!.source.shots).filter(shot=>op.shotIds.includes(String(shot.id)));
        const subject=rows(draft.director!.source.subject_registry).find(s=>s.id===choice.subjectId);
        if(sourceShots.length!==op.shotIds.length||sourceShots.some(shot=>{
            const usages=rows(shot.subject_usages).filter(u=>u.subjectId===choice.subjectId);
            return usages.length!==1||resolveSubjectPictureBindingIds(subject,usages[0]).bindingIds[0]!==choice.bindingId;
        }))throw Error("SCENE_REFERENCE_SOURCE_MISMATCH: 正式镜头场景主体未一致写回");
        const compiled=verifySceneClip(db,ctx.project,before.clip,projected,live.clip,choice);
        const old=refsInOrder(ctx.project,before.clip).filter(ordinarySceneReference);
        const oldIdentity=old.length===1&&old[0].assetId===choice.assetId&&old[0].pictureBindingId===choice.bindingId
            && old[0].subjectId===choice.subjectId&&old[0].storageKey===choice.storageKey;
        // This is current structural verification, not proof of historical generated inputs.
        const promptReviewRequired=!String(live.clip.prompt||"").trim()||!oldIdentity||compiled.issues.some(i=>i.severity==="error"||i.code===REFERENCE_PROMPT_IDENTITY_ISSUE);
        ctx.receipt.clips.push({targetId:op.segmentId,shotIds:op.shotIds,assetId:op.assetId,pictureBindingId:choice.bindingId,
            storageKey:choice.storageKey,sha256:choice.sha256,promptReviewRequired,promptValidation:promptReviewRequired?"needs_author_review":"verified",
            selectedMediaRetained:!!before.clip.resultStorageKey});
        if(ctx.changedSourceTargets.has(op.segmentId)||ctx.operations.some(o=>o.type==="update_h3_segment"&&o.nodeId===live.nodeId&&o.segmentId===live.segmentId))ctx.receipt.changed++;
        ctx.receipt.revalidated++;
        if(promptReviewRequired)ctx.receipt.needsAuthorReview++;
    }
    return ctx.receipt;
}
/** One read-only plan per Episode and exact formal target scope. */
export function previewSceneReferenceBatch(service:EpisodeProductionService, ownerId:string, request:SceneRequest){
    const db=service.storageDatabase();
    return withProjectRead(db.db,()=>{
        const record=service.getForRead(ownerId), owner=service.ownerIdentity(ownerId), director=record.draft.director;
        if(owner.kind!=="episode"||owner.id!==ownerId||!director||record.archivedAt)throw Error("SCENE_REFERENCE_SCOPE: 请选择当前未归档正式分集");
        const canvasId=service.episodeInfo(ownerId).canvasId, project=canvasId?db.getCanvasProject(canvasId):null;
        if(!project)throw Error("SCENE_REFERENCE_TARGET_UNBOUND: 缺少正式制作画布");
        const choice=resolveSceneReferenceChoice(service,ownerId,director,request,project);
        const all=productionNumbering(director.source).clips;
        const wanted=request.targetIds??all.map(c=>c.segmentId);
        if(!wanted.length||new Set(wanted).size!==wanted.length||wanted.some(t=>!all.some(c=>c.segmentId===t)))throw Error("SCENE_REFERENCE_SCOPE: 正式 Clip ID 不存在或重复");
        const index=segmentExecutionIndex(project.nodes,owner,{targetIds:new Set(wanted)});
        const ops:SceneOperation[]=[],bases:Array<{targetId:string;nodeId:string;segmentId:string;basis:string}>=[];
        const shots=new Map(rows(director.source.shots).map(s=>[String(s.id),s]));
        const segments=rows(director.source.segments);
        for(const targetId of wanted){
            const live=index.byTarget.get(targetId), source=segments.find(s=>s.id===targetId);
            const shotIds=source?.shot_ids?.map(String)??[];
            if(!live||index.ambiguous.has(targetId)||source?.locked||!shotIds.length||!uniqueShotMembership(segments,targetId,shotIds)||shotIds.some((id:string)=>!shots.has(id)))
                throw Error("SCENE_REFERENCE_TARGET_UNBOUND: "+targetId+" 缺少当前正式 Clip 或已锁定");
            const basis=clipPromptBasis(director.source,targetId,project,live.nodeId,live.clip,db);
            const sceneRefs=basis.references.filter(ordinarySceneReference);
            const alreadyCorrect=sceneRefs.length===1&&sceneRefs[0].assetId===request.assetId&&sceneRefs[0].subjectId===choice.subjectId&&sceneRefs[0].pictureBindingId===choice.bindingId
                && sceneRefs[0].storageKey===choice.storageKey&&sceneRefs[0].sha256===choice.sha256
                && shotIds.every((id:string)=>director.shotInputs[id]?.sceneAssetId===request.assetId&&rows(shots.get(id)?.subject_usages)
                    .some(u=>u.subjectId===choice.subjectId&&u.pictureBindingMode==="explicit"&&u.pictureBindingIds?.length===1&&u.pictureBindingIds[0]===choice.bindingId));
            if(alreadyCorrect)continue;
            ops.push({type:"set_segment_scene_reference",segmentId:targetId,shotIds,assetId:request.assetId,pictureBindingId:choice.bindingId,
                sceneReferenceBasis:{storageKey:choice.storageKey,sha256:choice.sha256,choiceHash:choice.choiceHash,oldShotInputsHash:sceneShotInputsHash(director,shotIds)}});
            bases.push({targetId,nodeId:live.nodeId,segmentId:live.segmentId,basis:basis.basis});
        }
        const plan={episodeId:ownerId,request,revision:record.revision,ops,bases};
        return {ok:true,...plan,planId:digest(plan),affectedClips:bases.map(b=>b.targetId),matched:wanted.length,mediaSubmitted:false,promptReviewRequired:ops.length>0};
    });
}
