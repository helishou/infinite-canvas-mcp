import { createHash } from "node:crypto";
import { canonicalProduction, directorProductionSchema, episodeProductionDataSchema, isSubjectPromptAssembly, productionSceneEntries,
    productionScriptGroups, resolveSubjectPictureBindingIds, type EpisodeProductionData } from "@basketikun/canvas-agent/drama/production-contract";
import { selectedH3Take, compactH3SegmentStarts } from "@basketikun/canvas-agent/runtime-fields";
import type { BackendDatabase, CanvasProject } from "../db.js";
import type { CanvasCommit } from "../canvas/collaboration.js";
import type { CanvasOperation } from "../canvas/project-ops.js";
import { readRawProject, withProjectRead } from "../stores/canvas-project-storage.js";
import { segmentExecutionTargets, isOwnedH3ExecutionNode } from "./segment-execution.js";
import { directorHash, projectDirector, withoutDirectorProjection } from "./director.js";
import { selectedVideoArchiveDigest } from "../canvas/archived-media-digest.js";
import { archiveProof, insertInheritance, type InheritanceDestination } from "./clip-inheritance.js";
import { creativeJobBlockers, holdAgentEpisode } from "./execution-only.js";
import { SourceHistory } from "./production-edit/source-history.js";
import { captureCanvasClipVideos, recordClipVideoVersions, recordTake } from "./clip-video-versions.js";
import { compileProductionLayout } from "./production-layout.js";
import { productionLayoutStableId } from "./production-layout-geometry.js";
import { sourceClipTiming, matchesSourceClipTiming } from "./clip-timing.js";

type Row=Record<string,any>;
const obj=(value:unknown):Row=>value&&typeof value==="object"&&!Array.isArray(value)?value as Row:{};
const rows=(value:unknown):Row[]=>Array.isArray(value)?value.map(obj):[];
const str=(value:unknown)=>typeof value==="string"?value:"";
const hash=(value:unknown)=>createHash("sha256").update(canonicalProduction(value)).digest("hex");
const textHash=(value:string)=>createHash("sha256").update(value).digest("hex");
const active=new Set(["pending","queued","running","loading","generating","awaiting_confirmation","awaiting_review"]);
export type SplitRequest={afterTargetIds:string[]; titles?:string[]};
export type SplitGroup={episodeId:string; episodeNumber:number; title:string; targetIds:string[]; selectedVideos:number};
export type SplitPreview={sourceEpisodeId:string;planHash:string;groups:SplitGroup[];blockedIssues:string[];predictedNewVideoGenerations:0};
type PlannedGroup=SplitGroup & {draft:EpisodeProductionData;canvas:CanvasProject;sourceText:string;fullPlot:string};

function cutText(raw:string, source:Row, shotGroups:string[][]): {texts:string[];offsets:number[]} {
    if(!raw.trim()) return {texts:shotGroups.map(()=>raw),offsets:shotGroups.map(()=>0)};
    const sourceDigest=textHash(raw), shots=rows(source.shots);
    const groups=shotGroups.map(ids=>ids.map(id=>shots.find(s=>s.id===id)!));
    const starts:number[]=[0];
    let previous=-1;
    for(const [index,group] of groups.entries()) {
        const spans=group.flatMap(shot=>{
            const anchor=obj(shot.sourceAnchor),quote=str(shot.sourceQuote);
            if (!quote.trim()) return [];
            if(anchor.unit==="utf16"&&anchor.sourceDigest===sourceDigest&&Number.isSafeInteger(anchor.start)&&Number.isSafeInteger(anchor.end)
                &&raw.slice(anchor.start,anchor.end)===quote) return [{start:Number(anchor.start),end:Number(anchor.end)}];
            const at=raw.indexOf(quote);
            if(at<0||raw.indexOf(quote,at+1)>=0) return [];
            return [{start:at,end:at+quote.length}];
        });
        if(!spans.length||spans.some((s,i)=>i>0&&s.start<spans[i-1].start)) throw new Error("无法核验原文切点：分组缺少可唯一定位的顺序原文锚点");
        if(index>0) {
            if(spans[0].start<previous) throw new Error("原文锚点跨拆集边界或交叠，拒绝猜测切点");
            starts.push(spans[0].start);
        }
        previous=Math.max(previous,...spans.map(s=>s.end));
    }
    if(starts.some((v,i)=>i>0&&v<=starts[i-1])) throw new Error("原文切点不唯一");
    return {texts:starts.map((at,i)=>raw.slice(at,starts[i+1]??raw.length)),offsets:starts};
}
function rebaseValue(value:unknown,fromEpisode:string,toEpisode:string,fromCanvas:string,toCanvas:string):any {
    if(Array.isArray(value))return value.map(v=>rebaseValue(v,fromEpisode,toEpisode,fromCanvas,toCanvas));
    if(!value||typeof value!=="object")return value;
    const immutable = new Set(["sharedSource","sharedAssetReference","archivedResultOrigin","results","outputConfirmation","tailFrameAnchor"]);
    const out=Object.fromEntries(Object.entries(value).map(([k,v])=>[k,immutable.has(k)?v:rebaseValue(v,fromEpisode,toEpisode,fromCanvas,toCanvas)]));
    // Stable IDs, references and text stay unchanged. Rebase exact old local
    // addresses only; external shared-source claims must not be re-owned.
    if(out.ownerKind==="episode"&&out.ownerId===fromEpisode)out.ownerId=toEpisode;
    if(out.productionOwnerKind==="episode"&&out.productionOwnerId===fromEpisode)out.productionOwnerId=toEpisode;
    if(out.projectId===fromCanvas&&str(out.nodeId))out.projectId=toCanvas;
    if(out.sourceProjectId===fromCanvas&&str(out.sourceNodeId))out.sourceProjectId=toCanvas;
    return out;
}
function partitionDraft(original:EpisodeProductionData, group:SplitGroup, beforeEpisode:string,beforeCanvas:string,destinationCanvas:string,sourceText:string,sourceOffset:number) {
    const draft=structuredClone(original), director=draft.director!, source=director.source as Row;
    const targetIds=new Set(group.targetIds), allShots=rows(source.shots), originalSegments=rows(source.segments);
    const shotIds=new Set(originalSegments.filter(s=>targetIds.has(s.id)).flatMap(s=>s.shot_ids));
    const allScenes=productionSceneEntries(source), groups=productionScriptGroups(rows(source.script_scenes));
    const includedScenes=allScenes.filter(s=>s.shotIds.some(id=>shotIds.has(id)));
    if(includedScenes.some(scene=>scene.shotIds.some(id=>!shotIds.has(id)))) throw new Error("拆集切点横跨正式剧本场次，需先在分镜中明确分场，避免复制或丢失原剧本块");
    const scripts=new Set(includedScenes.flatMap(scene=>groups.find(g=>g.key===scene.id)?.blocks.map(b=>b.id)||[]));
    source.script_scenes=rows(source.script_scenes).filter(b=>scripts.has(b.id));
    source.segments=originalSegments.filter(s=>targetIds.has(s.id));
    source.shots=allShots.filter(s=>shotIds.has(s.id)).map(s=>{
        const next={...s};
        if(next.sourceAnchor) {
            const a=obj(next.sourceAnchor),start=Number(a.start)-sourceOffset,end=Number(a.end)-sourceOffset;
            if(a.unit!=="utf16"||sourceText.slice(start,end)!==next.sourceQuote||start<0||end>sourceText.length)
                throw new Error("拆集后无法保持原文锚点证据");
            next.sourceAnchor={...a,start,end,sourceDigest:textHash(sourceText)};
        }
        return next;
    });
    const utteranceIds=new Set(rows(source.shots).flatMap(s=>rows(s.utterance_refs).map(r=>r.utteranceId)));
    source.utterances=rows(source.utterances).filter(u=>utteranceIds.has(u.id));
    // Preserve state at the new first Shot by replaying authored preceding
    // events into the existing timeline initial values, never guess states.
    const ledger=obj(source.ledger), allEvents=rows(ledger.events);
    const firstShot=allShots.findIndex(s=>shotIds.has(s.id));
    const precedingIds=new Set(allShots.slice(0,firstShot).map(s=>s.id));
    const startState=new Map(rows(ledger.initial).map(s=>[`${s.timeline_id}\0${s.fact_id}`,structuredClone(s)]));
    const earlier=allEvents.filter(e=>precedingIds.has(e.shot_id)).sort((a,b)=>allShots.findIndex(s=>s.id===a.shot_id)-allShots.findIndex(s=>s.id===b.shot_id)||Number(a.local_frame)-Number(b.local_frame)||String(a.id).localeCompare(String(b.id)));
    for(const e of earlier){
        const key=`${e.timeline_id}\0${e.fact_id}`, prior=startState.get(key);
        startState.set(key,{...(prior||{}),timeline_id:e.timeline_id,fact_id:e.fact_id,value:e.after});
    }
    ledger.initial=[...startState.values()];
    ledger.events=allEvents.filter(e=>shotIds.has(e.shot_id));
    const eventIds=new Set(rows(ledger.events).map(e=>e.id));
    for(const key of ["requirements","coverage"])if(Array.isArray(ledger[key]))ledger[key]=rows(ledger[key]).flatMap(item=>{
        if((item.shot_id||item.shotId)&&!shotIds.has(item.shot_id||item.shotId))return [];
        if(item.start?.shotId&&!shotIds.has(item.start.shotId)||item.end?.shotId&&!shotIds.has(item.end.shotId))return [];
        if(item.source_anchor?.block_id&&!scripts.has(item.source_anchor.block_id)||item.block_id&&!scripts.has(item.block_id))return [];
        if(Array.isArray(item.shot_ids)){const kept=item.shot_ids.filter((id:string)=>shotIds.has(id)); if(!kept.length)return [];return [{...item,shot_ids:kept,...(Array.isArray(item.event_ids)?{event_ids:item.event_ids.filter((id:string)=>eventIds.has(id))}:{})}];}
        return [item];
    });
    source.ledger=ledger;
    if(source.project_id===beforeCanvas)source.project_id=destinationCanvas;
    if(source.episode_id===beforeEpisode)source.episode_id=group.episodeId;
    if(Object.hasOwn(source,"production_total_duration")) {
        const frames=rows(source.shots).reduce((sum,s)=>sum+Number(s.duration_frames),0);
        source.production_total_duration=`${frames*Number(source.fps_den||1)}/${Number(source.fps_num||24)}`;
    }
    director.shotInputs=Object.fromEntries(Object.entries(director.shotInputs||{}).filter(([id])=>shotIds.has(id)));
    director.boundaries=director.boundaries.filter(e=>targetIds.has(e.from)&&targetIds.has(e.to));
    director.artifacts=director.artifacts.filter(a=>a.kind!=="h3"||targetIds.has(a.targetId)).map(a=>({...a,status:"stale"}));
    director.executionAuthorized=false;
    // Preserve historical work in the immutable previous release and reset live
    // tasks/reviews rather than copying an active owner or final to each piece.
    for(const key of ["finalResource","finalCutpointReviews","currentWork","agentThreadId","pendingDecisions","sceneWorks","sharedReviewWorks","sharedReviewContinuation"])
        delete (director.workflow as Row)[key];
    draft.keyframes=Object.fromEntries(Object.entries(draft.keyframes||{}).filter(([id])=>shotIds.has(id)));
    draft.keyframeReviews=Object.fromEntries(Object.entries(draft.keyframeReviews||{}).filter(([id])=>shotIds.has(id)));
    draft.settings.h3Models=Object.fromEntries(Object.entries(draft.settings.h3Models||{}).filter(([id])=>targetIds.has(id)));
    delete (draft.settings as Row).productionStage;
    const rebased=rebaseValue(draft,beforeEpisode,group.episodeId,beforeCanvas,destinationCanvas) as EpisodeProductionData;
    rebased.director!.sourceHash=directorHash(rebased.director!.source);
    directorProductionSchema.parse(rebased.director);
    projectDirector(rebased,false);
    return rebased;
}
function groupCanvas(raw:CanvasProject, group:SplitGroup, draft:EpisodeProductionData, srcEpisode:string,destCanvas:string, retainedOriginal:boolean) {
    const nodes=rows(raw.nodes), targetIds=new Set(group.targetIds), source=obj(draft.director?.source);
    const shotIds=new Set(rows(source.shots).map(s=>s.id));
    const sceneIds=new Set(productionSceneEntries(source).flatMap(s=>[s.id,s.environmentId]));
    const scriptIds=new Set(rows(source.script_scenes).map(s=>s.id));
    const all=nodes.flatMap(node=>{
        const metadata=obj(node.metadata);
        const isH3=isOwnedH3ExecutionNode(node,{kind:"episode",id:srcEpisode});
        if(isH3) {
            const clips=rows(metadata.segments);
            if(!clips.length&&!sceneIds.has(metadata.productionSceneId))return retainedOriginal?[node]:[];
            const kept=clips.filter(c=>targetIds.has(obj(c.productionClipProjection).targetId));
            if(!kept.length) {
                // Preserve user-authored/free H3 history in the original canvas;
                // owned moved Clips are retained marked as non-executable archives.
                if(retainedOriginal)return [{...node,metadata:{...metadata,productionArchiveLabel:"分集拆分历史归档"}}];
                return [];
            }
            const remapped=kept.map(c=>{
                const projection:Row={...obj(c.productionClipProjection),sourceHash:draft.director!.sourceHash};
                const clip:Row={...c,directorSourceHash:draft.director!.sourceHash,productionClipProjection:projection};
                // Never certify new generation inputs. Keep the existing selected
                // archived bytes; origin hash is not the new generation fingerprint.
                const last=group.targetIds.at(-1)===projection.targetId;
                if(last&&(clip.tailFrameContinuation||clip.motionContextEnabled||clip.videoContinuation)) {
                    clip.tailFrameContinuation=false;clip.motionContextEnabled=false;clip.videoContinuation=false;
                    if(clip.resultStorageKey)clip.inputOutdated=true;
                }
                if(!retainedOriginal) {
                    if(clip.resultStorageKey)clip.inputOutdated=true;
                    for(const key of ["runtimeTaskId","parentTaskId","recoverableVideoTaskId","outputConfirmation","cacheFingerprint"])delete clip[key];
                }
                return clip;
            });
            return [{...node,metadata:{...metadata,segments:compactH3SegmentStarts(remapped)}}];
        }
        if(retainedOriginal)return [node]; // original user data stays in place
        if(metadata.productionShotId&&!shotIds.has(metadata.productionShotId))return [];
        if(metadata.productionScriptId&&!scriptIds.has(metadata.productionScriptId))return [];
        if(metadata.productionSceneId&&!sceneIds.has(metadata.productionSceneId))return [];
        if(metadata.productionArchiveLabel)return [];
        // Copy reference nodes by identity, not bytes. Existing shared-library
        // pointers are unchanged; local source addresses are rebased below.
        return [node];
    });
    const liveIds=new Set(all.map(x=>x.id)), connections=rows(raw.connections).filter(c=>liveIds.has(c.fromNodeId)&&liveIds.has(c.toNodeId));
    const remapped=rebaseValue({...raw,id:destCanvas,nodes:all,connections},srcEpisode,group.episodeId,raw.id,destCanvas);
    const rawRefs=rows(remapped.referenceCatalog);
    // Avoid retaining a reference-catalog entry to a moved physical source
    // unless its source is external or its original archive has a storage key.
    if(rawRefs.length)remapped.referenceCatalog=rawRefs;
    remapped.title=group.title; remapped.productionBindingSeed={kind:"episode",id:group.episodeId};
    return remapped as CanvasProject;
}
/** Ensure we do not produce a new canvas whose formal picture binding
 * points at an omitted local projection. Shared external references keep
 * their explicit owner; no new asset or image is generated to mask a gap. */
function validateLocalReferences(canvas:CanvasProject,draft:EpisodeProductionData) {
    const nodeIds=new Set(rows(canvas.nodes).map(n=>n.id));
    const source=draft.director!.source, subjects=new Map(rows(source.subject_registry).map(s=>[s.id,s]));
    const verify=(address:unknown)=>{
        const a=obj(address);
        if(a.projectId===canvas.id&&str(a.nodeId)&&!nodeIds.has(a.nodeId))throw new Error("拆分后存在不属于目标画布的本地参考节点："+a.nodeId);
    };
    for(const shot of rows(source.shots)) {
        for(const usage of rows(shot.subject_usages)) {
            const subject=subjects.get(usage.subjectId);
            if(!subject)continue;
            const bindingIds=new Set(resolveSubjectPictureBindingIds(subject as any,usage as any).bindingIds);
            for(const binding of rows(subject.pictureBindings))if(bindingIds.has(binding.id))verify(binding.sourceNode);
        }
        for(const ref of [...rows(shot.reference_requirements),...rows(shot.keyframes)])verify(ref.sourceNode);
    }
    for(const node of rows(canvas.nodes))if(isOwnedH3ExecutionNode(node,{kind:"episode",id:str(obj(obj(canvas).productionBindingSeed).id)})) {
        for(const clip of rows(node.metadata?.segments))for(const binding of rows(clip.referenceBindings)) {
            verify(binding.sourceNode);
            if(binding.sourceProjectId===canvas.id)verify({projectId:binding.sourceProjectId,nodeId:binding.sourceNodeId});
        }
    }
}
function syncDependencies(db:BackendDatabase,group:SplitGroup,draft:EpisodeProductionData) {
    const source=draft.director!.source, shots=new Map(rows(source.shots).map(s=>[s.id,s])),subjects=new Map(rows(source.subject_registry).map(s=>[s.id,s]));
    db.db.prepare("DELETE FROM production_clip_source_dependencies WHERE owner_kind='episode' AND owner_id=?").run(group.episodeId);
    const insert=db.db.prepare(`INSERT OR IGNORE INTO production_clip_source_dependencies(owner_kind,owner_id,segment_id,source_project_id,source_node_id,binding_id,asset_id,subject_id,role)
        VALUES('episode',?,?,?,?,?,?,?,?)`);
    for(const seg of rows(source.segments))for(const shotId of seg.shot_ids||[]) {
        const shot=shots.get(shotId)!;
        for(const usage of rows(shot.subject_usages)) {
            const subject=subjects.get(usage.subjectId);
            if(!subject)continue;
            const bindingIds=new Set(resolveSubjectPictureBindingIds(subject as any,usage as any).bindingIds);
            for(const binding of rows(subject.pictureBindings))if(bindingIds.has(binding.id)) insert.run(group.episodeId,seg.id,str(binding.sourceNode?.projectId),str(binding.sourceNode?.nodeId),str(binding.id),str(binding.assetId),str(subject.id),"subject");
        }
        for(const ref of rows(shot.reference_requirements))if(ref.requiredForSubmission) insert.run(group.episodeId,seg.id,str(ref.sourceNode?.projectId),str(ref.sourceNode?.nodeId),str(ref.id||ref.asset_id),str(ref.asset_id),"","composition");
        for(const frame of rows(shot.keyframes))if(frame.requiredForSubmission)insert.run(group.episodeId,seg.id,str(frame.sourceNode?.projectId),str(frame.sourceNode?.nodeId),str(frame.id),str(frame.assetId||frame.id),str(frame.subjectIds?.[0]),frame.anchor==="composition"?"composition":"keyframe");
    }
}
function buildPlan(db:BackendDatabase,episodeId:string,request:SplitRequest) {
    const ep=db.getDramaEpisode(episodeId);
    const record=db.db.prepare("SELECT revision,draft_json,published_json,published_version,archived_at FROM episode_productions WHERE episode_id=?").get(episodeId);
    const raw=ep?.canvasId&&readRawProject(db.db,ep.canvasId);
    if(!ep||!raw||!record||record.archived_at)throw new Error("分集或活动制作画布不存在");
    const original=episodeProductionDataSchema.parse(JSON.parse(String(record.draft_json)));
    const director=original.director;
    if(!director||!isSubjectPromptAssembly(director.source))throw new Error("仅支持当前正式 Subject 制作稿拆集");
    const source=obj(director.source), ids=rows(source.segments).map(s=>str(s.id));
    const indices=request.afterTargetIds.map(id=>ids.indexOf(id));
    if(!indices.length||indices.some((index,i)=>index<0||index>=ids.length-1||(i>0&&index<=indices[i-1]))||new Set(ids).size!==ids.length)
        throw new Error("请使用严格递增的正式分段 ID，末段不能作为切点");
    if(request.titles&&request.titles.length!==indices.length+1)throw new Error("分集标题数量与拆分组数不一致");
    const boundaries=[-1,...indices,ids.length-1];
    const targets=segmentExecutionTargets(raw.nodes,{kind:"episode",id:episodeId});
    const groups:SplitGroup[]=boundaries.slice(1).map((last,i)=>{
        const targetIds=ids.slice(boundaries[i]+1,last+1);
        const groupId=i===0?episodeId:productionLayoutStableId("episode-split",episodeId,...request.afterTargetIds,String(i));
        return {episodeId:groupId,episodeNumber:ep.episodeNumber+i,title:request.titles?.[i]?.trim()||(!i?ep.title:`${ep.title}（${i+1}）`),targetIds,
            selectedVideos:targetIds.filter(id=>!!targets.get(id)?.clip.resultStorageKey).length};
    });
    const issues:string[]=[];
    if(ep.chapterIds.length)issues.push("原文来自已绑定章节，需先明确每一新集的章节区间，避免完整章节复制；当前未拆分");
    if(db.db.prepare("SELECT 1 FROM drama_pipelines WHERE drama_id=? AND status='running'").get(ep.dramaId)) issues.push("剧目流水线正在运行，请暂停后再拆分");
    const pending=creativeJobBlockers(db.db,episodeId);
    if(pending.length)issues.push(...pending.map(x=>x.message));
    const activeRows=db.db.prepare(`SELECT id FROM tasks WHERE project_id=? AND
        (status IN ('queued','running','awaiting_confirmation') OR (json_valid(stored_json_text(COALESCE(result_json,'{}'))) AND
        NOT COALESCE(json_extract(stored_json_text(COALESCE(result_json,'{}')),'$.submissionReviewDisposition') IN ('archived_unverified','released_cancelled'),0) AND
        (json_extract(stored_json_text(COALESCE(result_json,'{}')),'$.engineSubmissionPending')=1 OR (status='failed' AND json_type(stored_json_text(COALESCE(result_json,'{}')),'$.submissionReviewChildTaskId')='text'))))`).all(str(raw.id));
    if(activeRows.length)issues.push("源画布仍有活动任务或提交未知回执");
    if(db.db.prepare("SELECT 1 FROM episode_production_runs WHERE episode_id=? AND status IN ('pending','running','paused','awaiting_review')").get(episodeId)
      ||db.db.prepare("SELECT 1 FROM production_task_bindings WHERE owner_kind='episode' AND owner_id=? AND status='submitted'").get(episodeId))
        issues.push("源分集仍有生产执行或待核对回执");
    if(!record.published_json||!Number(record.published_version))issues.push("缺少正式发布历史，请先确认制作稿");
    const published=record.published_json?obj(JSON.parse(String(record.published_json))).director:null;
    if(published?.sourceHash!==director.sourceHash)issues.push("正式稿存在未发布变更，请先确认当前版本");
    const oldFinalKey=ep.finalResource||str(obj(director.workflow).finalResource?.storageKey);
    const oldFinal=oldFinalKey&&db.getMediaFile(oldFinalKey);
    if(oldFinalKey&&(!oldFinal||!oldFinal.sha256||selectedVideoArchiveDigest(oldFinal)!==oldFinal.sha256!))issues.push("原成片归档不可核验，暂不拆分");
    const nodes=rows(raw.nodes);
    if(nodes.some(n=>isOwnedH3ExecutionNode(n,{kind:"episode",id:episodeId})&&rows(n.metadata?.segments).some(c=>active.has(str(c.status))||c.firstPassReady)))issues.push("源画布有待确认或执行中的片段");
    for(const group of groups.slice(1))if(db.getDramaEpisode(group.episodeId)||db.getCanvasProject(productionLayoutStableId("production-episode",group.episodeId)))
        issues.push("目标新分集 ID 已存在，不能覆盖");
    for(const targetId of ids) {
        const t=targets.get(targetId),segment=rows(source.segments).find(s=>s.id===targetId)!;
        if(!t||obj(t.node.metadata).productionOwnerKind!=="episode"||obj(t.node.metadata).productionOwnerId!==episodeId||!matchesSourceClipTiming(t.clip,sourceClipTiming(source,{id:targetId,shotIds:segment.shot_ids}))) {issues.push(`${targetId}: 正式镜头时间或画布投影不唯一`);continue;}
        const storageKey=str(t.clip.resultStorageKey);
        if(!storageKey)continue;
        const take=selectedH3Take(t.clip),logId=str(take?.generationLogId);
        // Prospective native check shares the exact archive proof with apply;
        // the current source ownership is intentionally still in place.
        try { archiveProof(db,{episodeId,projectId:str(raw.id),targetId,nodeId:t.nodeId,segmentId:t.segmentId,storageKey,generationLogId:logId},episodeId,Number(record.published_version),true); }
        catch(e) { issues.push(`${targetId}: 当前视频的原始回执或归档不可核验：${e instanceof Error?e.message:String(e)}`); }
    }
    const shotGroups=groups.map(g=>rows(source.segments).filter(s=>g.targetIds.includes(s.id)).flatMap(s=>s.shot_ids));
    let planned:PlannedGroup[]=[];
    try {
        const sourceParts=cutText(ep.sourceText,source,shotGroups);
        const plotParts=ep.fullPlot===ep.sourceText?sourceParts:cutText(ep.fullPlot,source,shotGroups);
        planned=groups.map((g,i)=>{
            const canvasId=!i?str(raw.id):productionLayoutStableId("production-episode",g.episodeId);
            const draft=partitionDraft(original,g,episodeId,str(raw.id),canvasId,sourceParts.texts[i],sourceParts.offsets[i]);
            const canvas=groupCanvas(raw as CanvasProject,g,draft,episodeId,canvasId,!i);
            validateLocalReferences(canvas,draft);
            return {...g,draft,canvas,sourceText:sourceParts.texts[i],fullPlot:plotParts.texts[i]};
        });
    } catch(e){issues.push(e instanceof Error?e.message:String(e));}
    const sibling=db.listDramaEpisodes(ep.dramaId);
    const planHash=hash({episodeId,request,revision:record.revision,version:record.published_version,canvasRevision:raw.revision,ep,sibling,groups,issues,
        selected:[...targets].map(([id,t])=>({id,nodeId:t.nodeId,segmentId:t.segmentId,media:t.clip.resultStorageKey||"",log:selectedH3Take(t.clip)?.generationLogId||"",sha:db.getMediaFile(str(t.clip.resultStorageKey))?.sha256||""})),
        partitions:planned.map(p=>({id:p.episodeId,sourceHash:p.draft.director!.sourceHash,sourceText:textHash(p.sourceText),fullPlot:textHash(p.fullPlot)}))});
    const preview:SplitPreview={sourceEpisodeId:episodeId,planHash,groups,blockedIssues:[...new Set(issues)],predictedNewVideoGenerations:0};
    return {preview,planned,record,ep:ep!,raw:raw as CanvasProject,oldFinalKey};
}
export function previewEpisodeSplit(db:BackendDatabase,episodeId:string,request:SplitRequest):SplitPreview {
    return withProjectRead(db.db,()=>buildPlan(db,episodeId,request).preview);
}
export function applyEpisodeSplit(db:BackendDatabase,episodeId:string,request:SplitRequest&{operationId:string;expectedPlanHash:string}) {
    const requestHash=hash({episodeId,...request}), commits:CanvasCommit[]=[];
    db.db.exec("BEGIN IMMEDIATE");
    let result:SplitPreview&{applied:true;replayed:boolean};
    try {
        const prior=db.db.prepare("SELECT operation_kind,episode_id,request_hash,result_json FROM episode_structure_operations WHERE operation_id=?").get(request.operationId);
        if(prior){
            if(prior.operation_kind!=="split"||prior.episode_id!==episodeId||prior.request_hash!==requestHash)throw new Error("操作标识已被其他拆集请求占用");
            const {previousFinal:_previousFinal,...saved}=JSON.parse(String(prior.result_json));
            db.db.exec("COMMIT");return {...saved,replayed:true};
        }
        const {preview,planned,record,ep,raw,oldFinalKey}=buildPlan(db,episodeId,{afterTargetIds:request.afterTargetIds,titles:request.titles});
        if(preview.planHash!==request.expectedPlanHash)throw Object.assign(new Error("拆集预览已变化，请重新预览"),{code:"REVISION_CONFLICT"});
        if(preview.blockedIssues.length)throw new Error("拆集未执行："+preview.blockedIssues.join("；"));
        const now=new Date().toISOString(),delta=planned.length-1;
        const oldSource=obj(JSON.parse(String(record.draft_json)).director).source;
        const oldVersion=Number(record.published_version);
        // Preserve original publication media truth and all previous snapshots.
        // New structural commits only append versions and allow zero generation.
        for(const sibling of db.listDramaEpisodes(ep.dramaId).filter(e=>e.episodeNumber>ep.episodeNumber).sort((a,b)=>b.episodeNumber-a.episodeNumber))
            db.updateDramaEpisode(sibling.id,{episodeNumber:sibling.episodeNumber+delta});
        if(oldFinalKey) {
            // Archive the exact pre-split selected final as a take if it was not
            // captured already. No invented generation/report receipt.
            const oldFinal=db.getMediaFile(oldFinalKey)!;
            if(!db.db.prepare("SELECT 1 FROM clip_video_versions WHERE episode_id=? AND clip_id=? AND kind='final' AND storage_key=? AND sha256=?").get(episodeId,"final:"+episodeId,oldFinalKey,oldFinal.sha256!))
                recordTake(db,{episodeId,ownerId:"final:"+episodeId,kind:"final",storageKey:oldFinalKey,sha256:oldFinal.sha256!,durationMs:oldFinal.durationMs});
        }
        const sourceCanvasBefore=rows(raw.nodes);
        for(const [index,group] of planned.entries()){
            const version=index?1:oldVersion+1,revision=index?1:Number(record.revision)+1;
            const first=!index;
            if(!first) {
                // Full canvas creation is allowed only for a fresh ID. Preserve
                // individual reference identities and never duplicate media bytes.
                db.createCanvasProject(group.canvas,true);
                db.upsertDramaEpisode({id:group.episodeId,dramaId:ep.dramaId,episodeNumber:group.episodeNumber,title:group.title,synopsis:ep.synopsis,
                    fullPlot:group.fullPlot,sourceText:group.sourceText,sourceFormat:ep.sourceFormat,canvasId:group.canvas.id});
            } else {
                // Only change the original H3 membership and archive old moved
                // nodes; leave non-production user nodes in place. Versioned
                // canvas operations preserve exact pre-split snapshot history.
                db.updateDramaEpisode(episodeId,{title:group.title,fullPlot:group.fullPlot,sourceText:group.sourceText});
                const ops:CanvasOperation[]=[];
                for(const node of rows(group.canvas.nodes)){
                    if(!isOwnedH3ExecutionNode(sourceCanvasBefore.find(n=>n.id===node.id)||{}, {kind:"episode",id:episodeId}))continue;
                    if(node.metadata?.productionArchiveLabel)ops.push({type:"update_node",id:node.id,metadata:{productionArchiveLabel:node.metadata.productionArchiveLabel}});
                    else ops.push({type:"replace_h3_segments",nodeId:node.id,segments:node.metadata.segments});
                }
                if(ops.length)db.applyCanvasProjectOperations(raw.id,Number(raw.revision),ops,{operationId:request.operationId+":source",runtimeWrite:true,withinTransaction:true,
                    deferredCommits:commits,source:{kind:"system",clientId:"production:episode-split",label:"正式拆集"}});
                // Old final belongs to the pre-split full sequence, not the
                // shortened cut. Archive references remain in the prior release.
                db.db.prepare("UPDATE drama_episodes SET final_resource='',final_stale=0,subtitle_srt='' WHERE id=?").run(episodeId);
            }
            const snapshot=JSON.stringify(withoutDirectorProjection(group.draft));
            if(first)db.db.prepare("UPDATE episode_productions SET revision=?,draft_json=?,published_json=?,published_version=?,updated_at=? WHERE episode_id=?").run(revision,snapshot,snapshot,version,now,group.episodeId);
            else db.db.prepare("INSERT INTO episode_productions(episode_id,revision,draft_json,published_json,published_version,updated_at) VALUES(?,?,?,?,?,?)").run(group.episodeId,revision,snapshot,snapshot,version,now);
            db.db.prepare("INSERT INTO episode_production_versions(episode_id,version,stage,snapshot_json,impact_json,created_at) VALUES(?,?,?,?,?,?)")
                .run(group.episodeId,version,"director",snapshot,JSON.stringify({splitOperationId:request.operationId,sourceEpisodeId:episodeId,sourceVersion:oldVersion}),now);
            const history=new SourceHistory(db.db,{kind:"episode",id:group.episodeId});
            history.ensureBaseline(first?Number(record.revision):0,first?oldSource:undefined);history.recordChanges(first?oldSource:undefined,group.draft.director!.source,revision,request.operationId);
            holdAgentEpisode(db.db,group.episodeId);
            syncDependencies(db,group,group.draft);
            const projected=rows(db.getCanvasProject(group.canvas.id)?.nodes);
            const targets=segmentExecutionTargets(projected,{kind:"episode",id:group.episodeId});
            const promptRows=db.db.prepare("SELECT prompt_status,prompt_error,prompt_revision,input_hash FROM episode_segment_prompt_states WHERE episode_id=? AND segment_id=?");
            if(!first)for(const targetId of group.targetIds){
                const prior=promptRows.get(episodeId,targetId);
                if(prior)db.db.prepare("INSERT INTO episode_segment_prompt_states(episode_id,segment_id,prompt_status,prompt_error,prompt_revision,input_hash,task_id,updated_at) VALUES(?,?,?,?,?,?,NULL,?)")
                    .run(group.episodeId,targetId,prior.prompt_status,prior.prompt_error,prior.prompt_revision,prior.input_hash,now);
            }
            for(const [targetId,target] of targets) {
                if(!group.targetIds.includes(targetId))continue;
                const storageKey=str(target.clip.resultStorageKey),generationLogId=str(selectedH3Take(target.clip)?.generationLogId);
                if(!first&&storageKey) {
                    const address:InheritanceDestination={episodeId:group.episodeId,projectId:group.canvas.id,targetId,nodeId:target.nodeId,segmentId:target.segmentId,storageKey,generationLogId};
                    insertInheritance(db,archiveProof(db,address,episodeId,oldVersion),request.operationId,now);
                }
            }
            const layoutProject=db.getCanvasProject(group.canvas.id)!;
            db.saveProductionLayoutPlan(group.canvas.id,compileProductionLayout({canvasId:group.canvas.id,owner:{kind:"episode",id:group.episodeId},production:group.draft,project:layoutProject}));
            recordClipVideoVersions(db,group.episodeId,version,captureCanvasClipVideos(db,group.episodeId),now);
        }
        result={...preview,applied:true,replayed:false};
        db.db.prepare("INSERT INTO episode_structure_operations VALUES(?,?,?,?,?,?)").run(request.operationId,"split",episodeId,requestHash,JSON.stringify({...result,previousFinal:{storageKey:oldFinalKey,subtitleSrt:ep.subtitleSrt,stale:ep.finalStale}}),now);
        db.db.exec("COMMIT");
    } catch(e){if(db.db.isTransaction)db.db.exec("ROLLBACK");throw e;}
    for(const commit of commits)db.notifyCanvasCommit(commit);
    return result!;
}
