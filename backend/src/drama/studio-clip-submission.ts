import { exactH3TailFrameKey } from "@basketikun/canvas-agent/runtime-fields";
import { clipDialogueWarnings, dialogueRepeatWarnings } from "./clip-dialogue-window.js";
import { formalClipScheduleIssue, writerQualityWarnings } from "@basketikun/canvas-agent/drama/segment-writer";
import { h3PreviousClip } from "../canvas/h3-boundary-source.js";
import { storyboardTargetKey } from "./storyboard-track.js";
import { H3RunPlanner } from "../canvas/h3-run-planner.js";
import { assertStoryboardPanelsAvailable } from "../canvas/storyboard-composite.js";
import { projectH3Submission, resolveClipContinuation } from "../canvas/h3-child-submission.js";
import { extractParams, recordOf, type H3Segment } from "../canvas/h3-run-input.js";
import { createStores } from "../stores/index.js";
import type { EpisodeProductionService } from "./production.js";
import { segmentExecutionTargets } from "./segment-execution.js";
import { h3VideoSettings } from "../canvas/h3-video-request.js";
import { generationSettingsSnapshot } from "../engine-contract/generation-settings.js";
import fs from "node:fs";
import { resolveDirectorReviewSource } from "./director-review-source.js";
import { selectedVideoArchiveDigest } from "../canvas/archived-media-digest.js";
import { withProjectRead } from "../stores/canvas-project-storage.js";

/** Resolve one editor draft against the same owned, derived Clip that a new H3 run would read.
 * Only the prompt is overlaid; the client cannot supply bindings, a catalog, or digests. */
export function previewStudioSubmission(service: EpisodeProductionService, episodeId: string, input: {
    canvasId: string; targetId: string; nodeId: string; segmentId: string; expectedCanvasRevision: number; prompt: string;
}) {
    const { canvasId, targetId, nodeId, segmentId } = input;
    const source = service.getForRead(episodeId).draft.director?.source;
    if (service.episodeInfo(episodeId).canvasId !== canvasId || !Array.isArray(source?.segments) || !source.segments.some(row => row?.id === targetId)) {
        throw new Error("找不到本集对应的剧情段");
    }
    const stores = createStores(service.storageDatabase());
    const planner = new H3RunPlanner(stores);
    const { project, stale, missingTiming } = planner.projectWithDerivedStoryboard(canvasId);
    if (!project || Number(project.revision || 0) !== input.expectedCanvasRevision || stale.includes(storyboardTargetKey(nodeId, segmentId))) {
        throw new Error("画布或分镜已变化，请刷新后核对参考图编号");
    }
    if (missingTiming.includes(storyboardTargetKey(nodeId, segmentId))) throw new Error("当前 Clip 的镜头时长无法解析，请核对镜头分组与帧率");
    const target = segmentExecutionTargets(project.nodes, service.ownerIdentity(episodeId), { targetIds: new Set([targetId]) }).get(targetId);
    if (target?.nodeId !== nodeId || target.segmentId !== segmentId) throw new Error("本集 Clip 绑定已变化，请刷新后重试");
    const node = (project.nodes as Record<string, unknown>[]).find(item => item.id === nodeId);
    const metadata = recordOf(node?.metadata);
    const segments = Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : [];
    const index = segments.indexOf(target.clip);
    if (index < 0) throw new Error("找不到当前 Clip，请刷新后重试");
    const schedule = formalClipScheduleIssue(source, targetId, input.prompt);
    if (schedule) throw Object.assign(new Error(schedule.message), { code: schedule.code });
    const segment = { ...target.clip, prompt: input.prompt };
    const defaults = planner.clips.defaults();
    const params = extractParams(segment, {}, metadata, defaults);
    const { previous, sourceClipNumber } = h3PreviousClip(project, nodeId, segmentId, segments[index - 1]);
    const { taskMode, composite, selected, promptFor, editableReferences } = projectH3Submission({
        project, segment, defaults, sceneDigest: key => stores.media.meta(key)?.sha256 || undefined,
    }, params, stores.settings.get("ai.config"), previous);

    if (composite) assertStoryboardPanelsAvailable(composite, editableReferences, stores.media);
    const { useTailFrame, useVideoContinuation } = resolveClipContinuation(segment, previous, false, params);
    if ((useTailFrame || useVideoContinuation) && !previous?.result) {
        throw new Error("上一段没有可用成品视频，请先完成上一段再复制提交全文");
    }
    // Dynamic images have no final storage key until the child prepares them. Never advertise a
    // storyboard panel as the composed sheet, or extract a frame while copying text.
    const images = selected.imageRefs.map((ref, i) => {
        const sheet = composite && ref.id === composite.representativeBindingId;
        const label = String(ref.label || ref.subjectId || ref.groupId || "").replace(/<Picture\s+\d+>/gi, "").trim();
        return { ordinal: i + 1, label: sheet ? "合成分镜图" : label, storageKey: sheet ? "" : String(ref.storageKey || "") };
    });
    if (useTailFrame) {
        images.push({ ordinal: images.length + 1, label: `Clip ${sourceClipNumber ?? index} 尾帧参考`, storageKey: exactH3TailFrameKey(previous) });
    }
    const warnings = [...clipDialogueWarnings(source, targetId), ...dialogueRepeatWarnings(String(segment.prompt || ""), source, targetId)];
    const runtimeMode=useTailFrame?"ref2va":taskMode;
    const video=h3VideoSettings(segment,metadata,params,runtimeMode);
    const reference=(ref:Record<string,unknown>,ordinal:number,mediaType:"image"|"video"|"audio",label?:string,storageKey?:string)=>{
        const key=storageKey ?? String(ref.storageKey||"");
        const media=key?stores.media.meta(key):null;
        return {ordinal,mediaType,label:label||String(ref.label||ref.name||ref.id||""),storageKey:key,
            role:String(ref.role||""),usage:String(ref.usage||""),sha256:media?.sha256??null,materialized:!!media?.filePath&&fs.existsSync(media.filePath)};
    };
    const referenceInputs=[
        ...images.map((image,i)=>reference(selected.imageRefs[i]||{},image.ordinal,"image",image.label,image.storageKey)),
        ...selected.videoRefs.map((ref,i)=>reference(ref,i+1,"video")),
        ...selected.audioRefs.map((ref,i)=>reference(ref,i+1,"audio")),
    ];
    if(useTailFrame)Object.assign(referenceInputs[images.length-1],{role:"motion_reference",usage:"continuity_reference"});
    const model=String(params.selectedVideoModel||"");
    const submissionPreview={basis:"planned" as const,model,workflow:null,engine:null,routeTarget:video.runTarget,taskMode:runtimeMode,
        duration:Number(video.seconds),width:video.params.width??null,height:video.params.height??null,
        resolution:video.params.resolution??null,requiresMaterialization:referenceInputs.some(ref=>!ref.materialized),referenceInputs,
        ...(useVideoContinuation?{continuationSource:{storageKey:previous?.resultStorageKey||null,kind:"previous_video"}}:{})};
    return { images, submissionPreview, authoredPrompt:input.prompt, warnings: [...warnings, ...writerQualityWarnings(input.prompt, editableReferences.filter(ref => ref.mediaType === "image").length).map(message => ({code: "PROMPT_DIRECTOR_QUALITY", message}))], tailFrameConstraint: useTailFrame ? "soft_reference" as const : "none" as const, compiledPrompt: promptFor(sourceClipNumber ?? index, useTailFrame ? images.length : undefined) };
}


/** History is a different fact from preview: read only the log bound to the
 * currently selected take, never pick the latest log or infer provider inputs. */
export function selectedStudioSubmission(service:EpisodeProductionService,episodeId:string,targetId:string) {
    const db=service.storageDatabase();
    return withProjectRead(db.db,()=>{
        const current=service.getForRead(episodeId),source=current.draft.director?.source;
        if(!Array.isArray(source?.segments)||!source.segments.some(row=>row.id===targetId))throw new Error("找不到本集对应的剧情段");
        const projectId=service.episodeInfo(episodeId).canvasId;
        const project=projectId?db.getCanvasProject(projectId):null;
        const target=segmentExecutionTargets(project?.nodes,service.ownerIdentity(episodeId),{targetIds:new Set([targetId])}).get(targetId);
        const key=target?.clip.resultStorageKey;
        const currentPrompt=target?String(target.clip.prompt||""):null;
        const selected=target&&projectId&&key?resolveDirectorReviewSource(db,{episodeId,projectId,targetId,nodeId:target.nodeId,segmentId:target.segmentId,clip:target.clip}):null;
        const log=selected?.log;
        const common={targetId,currentPrompt,storageKey:key?String(key):null,sha256:key?selectedVideoArchiveDigest(db.getMediaFile(String(key))):null,
            generationLogId:log?.id??null,selectedGenerationLogId:selected?.selectedGenerationLogId??null,provenance:selected?.provenance??null,takeLineage:selected?.takeLineage??null};
        if(!log)
            return {basis:"unavailable" as const,...common,reason:"当前选片缺少可确认的原始提交回执"};
        const submission=recordOf(log.params.submission),provider=recordOf(log.params.providerSubmission),route=recordOf(log.params.executionRoute);
        const actual=Array.isArray(submission.actualReferences)?submission.actualReferences:null;
        const refs=(actual||log.references||[]).map(value=>recordOf(value));
        const counts:Record<string,number>={};
        const referenceInputs=refs.map(ref=>{
            const mediaType=String(ref.mediaType||ref.type||"unknown");
            counts[mediaType]=(counts[mediaType]||0)+1;
            const storageKey=String(ref.storageKey||"");
            const media=storageKey?db.getMediaFile(storageKey):null;
            return {ordinal:counts[mediaType],mediaType,label:String(ref.label||ref.name||ref.id||""),storageKey,
                role:String(ref.role||""),usage:String(ref.usage||""),sha256:typeof ref.sha256==="string"?ref.sha256:null,
                materialized:!!media?.filePath&&fs.existsSync(media.filePath),
                verified:typeof ref.sha256==="string"&&!!media?.filePath&&selectedVideoArchiveDigest(media)===ref.sha256.toLowerCase()};
        });
        // Allowlist route fields, no endpoint URLs or credentials.
        const routeInfo=Object.fromEntries(["requestedModel","workflowId","workflowName","engine","driver","model","reason","strategy"].flatMap(key=>typeof route[key]==="string"?[[key,route[key]]]:[]));
        return {basis:actual?"recorded_submission" as const:"historical_log" as const,...common,taskId:log.runtimeTaskId||null,
            authoredPrompt:typeof submission.authoredPrompt==="string"?submission.authoredPrompt:null,
            compiledPrompt:typeof submission.compiledPrompt==="string"?submission.compiledPrompt:log.prompt||null,
            providerPrompt:typeof provider.prompt==="string"?provider.prompt:null,
            model:log.model||null,workflow:log.workflow||null,route:routeInfo,
            parameters:generationSettingsSnapshot(recordOf(log.params.generationSettings),{}),
            referenceInputs,providerRouteRecorded:!!log.runtimeTaskId&&Object.keys(routeInfo).length>0};
    });
}
