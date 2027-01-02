import type {DirectingRules} from "@basketikun/canvas-agent/drama/directing-rules";
import { getBackendTokenShared } from "@/lib/backend-token";
import { getBackendUrl, request } from "./backend-api";

export type SourceFile = {file:string;text:string;sha256:string};
export type Picture = {picture:number;assetId:string;name:string;lookId:string;purpose:string;file:string;sha256:string};
export type FolderSnapshot = {
    sessionId:string; directory:string; revision:string; project:{id:string;title:string;episodes:string[];retiredEpisodes?:Array<{id:string;title:string;position:number;operationId:string;retiredAt:string}>;directingRules?:DirectingRules;videoModel?:string;videoSize?:string};
    assets:Record<string,{id:string;name:string;kind:string;defaultLook:string;looks:Record<string,unknown>}>;
    episodes:Record<string,{id:string;title:string;archivedAt?:string;scenes:string[];script:string;sourceFormat?:"novel"|"script"|"storyboard";sourceText?:string;sourceChapterFiles?:Array<{file:string;no:number;title:string;sourceFormat:"novel"|"script"|"storyboard"}>;legacyEpisodeId?:string;directingRules?:DirectingRules;fps_num?:number;fps_den?:number;defaults?:{videoModel?:string;videoSize?:string};
        sceneRecords:Record<string,{id:string;shots:Array<{id:string;duration:number;visual?:string;[key:string]:unknown}>;clips:Array<{id:string;shotIds:string[];videoModel?:string;videoSize?:string;archived?:boolean;archivedAt?:string;inputLocked?:boolean;inputLockedAt?:string}>}>;
        prompts:Record<string,string>;selections:Record<string,{file:string;sha256?:string;takeId?:string}>}>;
    references:Array<{episodeId:string;sceneId:string;clipId:string;references:Picture[];warnings:string[];issues:Array<{message:string}>}>;
    continuity?:Record<string,{rows:Array<{from:string;to:string;decision:{tailFrame:boolean;motionContext:boolean;videoContinuation?:boolean;reason:string}|null;status:string;executionBlocked:boolean;findings:Array<{code:string;message:string}>}>;orphaned:Array<{code:string;message:string}>}>;
    files:SourceFile[];media:Array<{file:string;sha256:string}>;
};
export type FolderDraft={file:string;baseline:string;baselineHash:string;text:string;sourceEpisodeId?:string;unlockPrompt?:true};
export type FolderConflict={file:string;baseline:string;local:string;remote:string;remoteHash:string;conflicts:Array<{path:string}>};
const base="/folder-projects";
export type FolderCatalogEntry={directory:string;id:string;title:string;formatVersion:number;episodeCount:number};
export const fetchFolderCatalog=()=>request<{ok:true;dataDir:string;root:string;projects:FolderCatalogEntry[];mediaSubmitted:false}>("GET",base+"/catalog");
export const openFolder=(directory:string,title?:string)=>request<FolderSnapshot>("POST",base+"/open",{directory,...(title?{title}:{})});
export const refreshFolder=(sessionId:string,revision:string,signal?:AbortSignal)=>request<FolderSnapshot|{unchanged:true;revision:string}>("GET",base+"/"+encodeURIComponent(sessionId)+"?revision="+encodeURIComponent(revision),undefined,{signal});
export const saveFolder=(sessionId:string,draft:FolderDraft)=>request<FolderSnapshot & {merged:boolean;receipt:{writes:number}}>("POST",base+"/"+encodeURIComponent(sessionId)+"/save",draft);
export const folderMedia=(snapshot:FolderSnapshot,file:string)=>{
    const row=snapshot.media.find(m=>m.file===file);
    if(!row)return undefined;
    return getBackendUrl().replace(/\/$/,"")+base+"/"+encodeURIComponent(snapshot.sessionId)+"/media?"+new URLSearchParams({file,sha256:row.sha256,token:getBackendTokenShared()});
};

export type FolderTarget={episodeId:string;clipId:string};
export type FolderPreviewRequest=FolderTarget&{model:string;useSavedModel?:true;size?:string};
export type FolderTailFrameProof={fromClipId:string;sourceTakeId:string;sourceFile:string;sourceSha256:string;sourceSelectionVersion:string;sourceInputHash:string;artifactSha256:string;captureMethod:"last-decoded-v1";slot:"first_frame"};
export type FolderExecutionPreview={inputHash:string;selectionVersion?:string;input:{model:string;size?:string;engineModel:string;workflowRevision:string;tailFrame?:FolderTailFrameProof;clip:{compiledPrompt:string;sourcePrompt:string;seconds:number;references:Picture[];warnings:string[]}}};
export type FolderAttempt=FolderExecutionPreview&{useSavedModel?:true;id:string;taskId:string;createdAt:string;status:string;progress:number;pending:boolean;canCloseUnsubmitted?:boolean;canReclaim:boolean;error?:string;capture?:{state:"pending"|"captured"|"selected"|"selection-skipped"|"blocked"|"terminal";reason?:string};selectIfUnchanged?:{selectionVersion:string}};
export type FolderTake={id:string;createdAt:string;file:string;sha256:string;source:"local"|"execution";inherited?:{episodeId:string;takeId:string;recordHash:string;attemptId?:string;taskId?:string};refinement?:{workspaceId:string;nodeId:string;segmentId:string;taskId:string;logId:string;storageKey:string;durationMs:number;model:string;prompt?:string;seedHash:string};attemptId?:string;engineTaskId?:string;available:boolean;verified:boolean;selected:boolean;inputOutdated:boolean|null};
export type FolderHistory={selectionHash:string;selectionVersion?:string;attempts:FolderAttempt[];takes:FolderTake[]};
const route=(sessionId:string,action:string)=>base+"/"+encodeURIComponent(sessionId)+"/"+action;
export type FolderEpisodeCreate={episodeId:string;expectedManifestHash:string;title:string;sourceFormat:"novel"|"script"|"storyboard";sourceText:string;anchor?:{episodeId:string;position:"before"|"after"}};
export const createFolderEpisode=(sessionId:string,input:FolderEpisodeCreate)=>request<FolderSnapshot&{receipt:{episodeId:string;episodeNumber:number;writes:number;mediaSubmitted:false}}>("POST",route(sessionId,"episodes/create"),input);
export type FolderEpisodeBatchCreate={expectedManifestHash:string;chapters:Record<string,string>;perEpisode:number};
export const batchCreateFolderEpisodes=(sessionId:string,input:FolderEpisodeBatchCreate)=>request<FolderSnapshot&{receipt:{created:number;writes:number;episodeIds:string[];mediaSubmitted:false}}>("POST",route(sessionId,"episodes/batch-create"),input);
export type FolderEpisodeMembership={episodeId:string;expectedManifestHash:string;action:"retire"|"restore";confirmText?:string};
export const setFolderEpisodeArchived=(sessionId:string,input:{episodeId:string;expectedHash:string;archived:boolean})=>request<FolderSnapshot&{receipt:{episodeId:string;archived:boolean;writes:number;mediaSubmitted:false}}>("POST",route(sessionId,"episodes/archive"),input);
export const changeFolderEpisodeMembership=(sessionId:string,input:FolderEpisodeMembership)=>request<FolderSnapshot&{receipt:{episodeId:string;action:"retire"|"restore";writes:number;mediaSubmitted:false}}>("POST",route(sessionId,"episodes/membership"),input);
export const folderModels=(sessionId:string)=>request<{models:{id:string;name:string}[]}>("GET",route(sessionId,"models"));
export type FolderPackEpisode={episodeId:string;title:string;fpsNum:number;fpsDen:number;clips:Array<{
    clipId:string;sceneId:string;shots:Array<Record<string,unknown>&{duration:number}>;prompt:string;
    references:Array<Picture&{role:string}>;incomingBoundary?:{from:string;to:string;tailFrame:boolean;motionContext:boolean;videoContinuation?:boolean};size?:string;
}>};
export const importFolderPack=(sessionId:string,input:Awaited<ReturnType<typeof import("@/lib/folder-director-pack").folderDirectorPackRequest>>)=>request<FolderSnapshot&{receipt:{clips:number;shots:number;uploaded:number;writes:number;mediaSubmitted:false}}>("POST",route(sessionId,"director-pack-import"),input);
export type FolderEpisodeSplitInput={episodeId:string;afterTargetIds:string[];titles?:string[];expectedTargetOrder?:string[]};
export type FolderSplitBoundary={from:{id:string;no:number;scene:number;label:string};to:{id:string;no:number;scene:number;label:string}};
export const previewFolderEpisodeSplit=(sessionId:string,input:FolderEpisodeSplitInput)=>request<import("./backend-api").EpisodeSplitPlan&{boundaries:FolderSplitBoundary[]}>("POST",route(sessionId,"episodes/split-preview"),input);
export const applyFolderEpisodeSplit=(sessionId:string,input:FolderEpisodeSplitInput&{expectedPlanHash:string})=>request<FolderSnapshot&{receipt:{planId:string;writes:number;mediaSubmitted:false}}>("POST",route(sessionId,"episodes/split-apply"),input);
export const folderPackPreview=(sessionId:string,episodeIds:string[],prompts:boolean)=>request<{sessionId:string;projectId:string;revision:string;episodes:FolderPackEpisode[]}>("POST",route(sessionId,"director-pack-preview"),{episodeIds,prompts});
export const setFolderSegmentInputLock=(sessionId:string,input:{episodeId:string;segmentIds:string[];inputLocked:boolean;expected:Record<string,boolean>})=>request<FolderSnapshot>("POST",route(sessionId,"segment-input-lock"),input);
export const setFolderSegmentArchive=(sessionId:string,input:{episodeId:string;segmentIds:string[];archived:boolean;expected:Record<string,boolean>})=>request<FolderSnapshot>("POST",route(sessionId,"segment-archive"),input);
export const saveFolderSegmentSizes=(sessionId:string,input:{episodeId:string;values:Record<string,string|null>;expected:Record<string,string|null>})=>request<FolderSnapshot & {receipt:{writes:number};mediaSubmitted:false}>("POST",route(sessionId,"segment-video-sizes"),input);
export const folderSegmentModels=(sessionId:string,episodeId:string)=>request<import("./backend-api").StudioClipVideoModels>("GET",route(sessionId,"segment-video-models")+"?"+new URLSearchParams({episodeId}));
export const saveFolderSegmentModels=(sessionId:string,input:{episodeId:string;segmentIds:string[];model:string|null;expected:Record<string,string|null>})=>request<FolderSnapshot & import("./backend-api").StudioClipVideoModelReceipt>("POST",route(sessionId,"segment-video-models"),input);
export const folderHistory=(sessionId:string,target:FolderTarget,signal?:AbortSignal)=>request<FolderHistory>("GET",route(sessionId,"history")+"?"+new URLSearchParams(target),undefined,{signal});
export const folderInputOutdated=(sessionId:string,episodeId:string,signal?:AbortSignal)=>request<{ok:true;episodeId:string;outdated:Record<string,true>}>("GET",route(sessionId,"input-outdated")+"?"+new URLSearchParams({episodeId}),undefined,{signal});
export const previewFolderRun=(sessionId:string,input:Omit<FolderPreviewRequest,"model">&{model?:string})=>request<FolderExecutionPreview>("POST",route(sessionId,"preview"),input);
export const submitFolderRun=(sessionId:string,input:FolderPreviewRequest&{attemptId:string;expectedHash:string;selectIfUnchanged?:{selectionVersion:string}})=>request<{attempt:FolderAttempt;status:string}>("POST",route(sessionId,"run"),input);
export type FolderBatchPlan={version:1;projectId:string;scope:string;planId:string;requests:Array<FolderPreviewRequest&{attemptId:string;expectedHash:string;selectIfUnchanged?:{selectionVersion:string}}>};
export type FolderBatchPreview={plan:FolderBatchPlan|null;rows:Array<FolderTarget&{preview?:FolderExecutionPreview;error?:string}>};
export type FolderBatchResult={planId:string;rows:Array<FolderTarget&{attemptId:string;result?:{attempt:FolderAttempt;status:string};error?:string}>};
export const previewFolderBatch=(sessionId:string,input:{episodeId:string;clipIds:string[];model?:string;size?:string;selectIfUnchanged?:boolean})=>request<FolderBatchPreview>("POST",route(sessionId,"batch-preview"),input);
export const submitFolderBatch=(sessionId:string,plan:FolderBatchPlan)=>request<FolderBatchResult>("POST",route(sessionId,"batch-run"),plan);
export const closeFolderUnsubmitted=(sessionId:string,target:FolderTarget,attemptId:string)=>request<unknown>("POST",route(sessionId,"close-unsubmitted"),{...target,attemptId});
export const reclaimFolderRun=(sessionId:string,target:FolderTarget,attemptId:string)=>request<unknown>("POST",route(sessionId,"reclaim"),{...target,attemptId});
export const captureFolderTake=(sessionId:string,target:FolderTarget,attemptId:string)=>request<{take:FolderTake}>("POST",route(sessionId,"capture"),{...target,attemptId});
export const recordFolderLocalTake=(sessionId:string,target:FolderTarget)=>request<unknown>("POST",route(sessionId,"local-take"),target);
export const adoptFolderTake=(sessionId:string,target:FolderTarget,takeId:string,basis:Pick<FolderHistory,"selectionHash"|"selectionVersion">)=>request<FolderSnapshot>("POST",route(sessionId,"adopt"),{...target,takeId,...(basis.selectionVersion?{selectionVersion:basis.selectionVersion}:{selectionHash:basis.selectionHash})});
export const folderHistoryMedia=(sessionId:string,target:FolderTarget,take:Pick<FolderTake,"file"|"sha256">)=>getBackendUrl().replace(/\/$/,"")+route(sessionId,"media")+"?"+new URLSearchParams({...target,file:take.file,sha256:take.sha256,token:getBackendTokenShared()});


export type FolderReferenceRequest={kind:"look";assetId:string;lookId:string;episodeId?:string}|{kind:"scene";assetId:string;episodeId:string;sceneId:string;lookId?:string;targetIds?:string[]};
export type FolderReferencePlan={planId:string|null;affected:Array<{episodeId:string;clipId:string;sceneId:string;promptReviewRequired:boolean;selectedMediaRetained:boolean}>;blockers:Array<{clipId:string;issues:Array<{message:string}>}>};
export const previewFolderReference=(sessionId:string,input:FolderReferenceRequest)=>request<FolderReferencePlan>("POST",route(sessionId,"reference-preview"),input);
export const applyFolderReference=(sessionId:string,input:FolderReferenceRequest,planId:string)=>request<FolderSnapshot>("POST",route(sessionId,"reference-apply"),{request:input,planId});

export type FolderDeliveryPreview={revision:string;totalSegments:number;availableSegments:number;missingSegments:number;staleSegments:number;durationMs:number;mediaBytes:number;captionCount:number;subtitleReport?:{sourceLines:number;timedLines:number;unresolvedLines:number;excludedLines:number};warnings:string[];segments:Array<{index:number;title:string;included:boolean;durationMs:number;stale:boolean;reason?:string}>};
export const previewFolderDelivery=(sessionId:string,episodeId:string,draftRoot?:string)=>request<{preview:FolderDeliveryPreview;unknownInputs:number}>("POST",route(sessionId,"delivery-preview"),{episodeId,...(draftRoot?{draftRoot}:{})});
export const importFolderDelivery=(sessionId:string,input:{episodeId:string;draftRoot:string;revision:string;allowHistorical:boolean})=>request<{ok:true;result:import("./backend-api").JianyingLocalImportResult;mediaSubmitted:false}>("POST",route(sessionId,"delivery-import"),input);
export async function exportFolderDelivery(sessionId:string,episodeId:string,revision:string,allowHistorical:boolean) {
    const url=getBackendUrl().replace(/\/$/,"")+route(sessionId,"delivery-export")+"?token="+encodeURIComponent(getBackendTokenShared());
    const res=await fetch(url,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({episodeId,revision,allowHistorical})});
    if(!res.ok)throw Error((await res.json().catch(()=>({}))).error??("HTTP "+res.status));
    return await res.blob();
}

export type FolderFinalIdentity={episodeId:string;revision:string;attemptId:string};
export type FolderFinalExportState={taskId:string;status:"not_submitted"|"queued"|"running"|"succeeded"|"failed"|"cancelled"|"awaiting_confirmation";progress?:number;error?:string|null;receipt?:{file:string;sha256:string;durationMs:number}};
export const startFolderFinalExport=(sessionId:string,input:FolderFinalIdentity&{allowHistorical:boolean})=>request<FolderFinalExportState>("POST",route(sessionId,"final-export"),input);
export const folderFinalExportStatus=(sessionId:string,input:FolderFinalIdentity,signal?:AbortSignal)=>request<FolderFinalExportState>("POST",route(sessionId,"final-export-status"),input,{signal});
export const folderFinalDownloadUrl=(sessionId:string,input:FolderFinalIdentity)=>getBackendUrl().replace(/\/$/,"")+route(sessionId,"final-export-download")+"?"+new URLSearchParams({...input,token:getBackendTokenShared()});

export type FolderRecoveryHistory={projectId:string;snapshots:Array<{id:string;kind:string;createdAt:string;files:number}>};
export type FolderRecoveryDiff={snapshotId:string;identityVerified:boolean;counts:Record<string,number>;episodes:Array<{episodeId:string;formalPrompts:number;present:number;missing:number;unknown:number;recoverable?:number;needsReview?:number;recoveryBlocked?:string}>;entries:Array<{path:string;status:string}>;issues:Array<{path:string;message:string}>};
export type FolderRecoveryPlan={id:string;episodeId:string;missing:Array<{path:string;sha256:string}>;preserved:Array<{path:string;reason:string}>;mediaSubmitted:false};
export const folderRecoveryHistory=(directory:string)=>request<FolderRecoveryHistory>("POST",base+"/recovery/history",{directory});
export const folderRecoveryDiff=(directory:string,snapshotId:string)=>request<FolderRecoveryDiff>("POST",base+"/recovery/diff",{directory,snapshotId});
export const folderRecoveryPreview=(directory:string,snapshotId:string,episodeId:string)=>request<{plan:FolderRecoveryPlan}>("POST",base+"/recovery/preview",{directory,snapshotId,episodeId});
export const folderRecoveryApply=(directory:string,snapshotId:string,plan:FolderRecoveryPlan)=>request<{restored:number;mediaSubmitted:false}>("POST",base+"/recovery/apply",{directory,snapshotId,episodeId:plan.episodeId,planId:plan.id});

export type FolderManualReviewState="not_checked"|"manual_observed"|"needs_repair"|"uncertain"|"stale";
export type FolderManualReviewDecision="acceptable"|"needs_repair"|"uncertain";
export type FolderManualReviewReceipt={operationId:string;dimension:"visual"|"audio";decision:FolderManualReviewDecision;note:string;createdAt:string;basis:string};
export type FolderQualityRow={clipId:string;selection?:{file:string;sha256:string;takeId?:string};basis?:string;selectionVersion?:string;archiveState:"missing"|"verified_bytes"|"insufficient";inputState:"current"|"outdated"|"unverified";provenance:"portable_execution_receipt"|"unverified"|"none";visual:{state:FolderManualReviewState;receipt?:FolderManualReviewReceipt};audio:{state:FolderManualReviewState;receipt?:FolderManualReviewReceipt};issues:string[]};
export type FolderQualityReport={episodeId:string;projectId:string;rows:FolderQualityRow[];automatedReview:false;mediaSubmitted:false};
export const folderQualityReview=(sessionId:string,episodeId:string,signal?:AbortSignal)=>request<FolderQualityReport>("GET",route(sessionId,"quality-review")+"?"+new URLSearchParams({episodeId}),undefined,{signal});
export const recordFolderQuality=(sessionId:string,input:{episodeId:string;clipId:string;basis:string;dimension:"visual"|"audio";decision:FolderManualReviewDecision;note:string;operationId:string})=>request<{receipt:FolderManualReviewReceipt;mediaSubmitted:false}>("POST",route(sessionId,"quality-review"),input);

export type FolderProductionTarget={episodeId:string;clipId:string;model:string;size?:string;creativeInputHash:string;selectionVersion:string;disposition:"generate"|"skip"|"blocked";reason?:string;predecessor?:{mode:"planned"|"selected";episodeId:string;clipId:string}};
export type FolderReviewedProductionPlan={version:1;reviewId:string;scope:string;planId:string;plan:{version:1;id:string;projectId:string;targets:FolderProductionTarget[]};pins:Array<{workflowRevision:string;routeHash:string;localQueue?:{id:string;routeHash:string;channelId:string};advisories?:Array<{code:string;message:string}>}|{blocked:string}|null>};
export type FolderProductionState="pending"|"waiting-tailframe"|"submitting"|"running"|"capturing"|"completed"|"skipped"|"blocked"|"failed"|"reconciling"|"cancelled";
export type FolderProductionStatus={planId:string;state:"running"|"paused"|"cancelled"|"finished";createdAt?:string;rows:Array<FolderProductionTarget&{ordinal:number;attemptId:string;taskId?:string;state:FolderProductionState;reason?:string}>;counts:Record<string,number>};
export const folderProductionPreview=(sessionId:string,input:{targets:FolderTarget[];model?:string;size?:string;skipCurrentSelected:boolean})=>request<{plan:FolderReviewedProductionPlan}>("POST",route(sessionId,"production/preview"),input);
export const folderProductionStart=(sessionId:string,plan:FolderReviewedProductionPlan)=>request<FolderProductionStatus>("POST",route(sessionId,"production/start"),plan);
export type FolderQueueTask={episodeId:string;clipId:string;attemptId:string;taskId:string;state:string;reason?:string;model?:string;progress:number;updatedAt?:string;createdAt?:string};
export type FolderQueueSnapshot={tasks:FolderQueueTask[];runs:FolderProductionStatus[]};
export const folderQueue=(sessionId:string,signal?:AbortSignal)=>request<FolderQueueSnapshot>("GET",route(sessionId,"queue"),undefined,{signal});
export const folderProductionStatus=(sessionId:string,signal?:AbortSignal)=>request<{runs:FolderProductionStatus[]}>("GET",route(sessionId,"production/status"),undefined,{signal});
export const folderProductionControl=(sessionId:string,planId:string,action:"pause"|"resume"|"cancel")=>request<FolderProductionStatus>("POST",route(sessionId,"production/control"),{planId,action});

export type RefinementTarget = { assetId: string; lookId: string };
export type RefinementCandidate = { nodeId: string; storageKey: string; sha256: string; mimeType: string; title: string };
export type RefinementWorkspace = RefinementTarget & {
    workspaceId: string;
    source: Pick<RefinementCandidate, "storageKey" | "sha256" | "mimeType"> & { width: number; height: number; bytes: number };
    currentSha256: string;
    canRestore: boolean;
};
type WorkspaceTarget = RefinementTarget & { workspaceId: string };
type RefinementChange = WorkspaceTarget & { expectedSha256: string; operationId: string };
export const openRefinement = (session: string, target: RefinementTarget) =>
    request<RefinementWorkspace>("POST", route(session, "refinement/open"), target);
export const refinementCandidates = (session: string, target: WorkspaceTarget) =>
    request<{ candidates: RefinementCandidate[] }>("POST", route(session, "refinement/candidates"), target);
export const adoptRefinement = (session: string, change: RefinementChange, { nodeId, storageKey, sha256 }: RefinementCandidate) =>
    request<RefinementWorkspace>("POST", route(session, "refinement/adopt"), { ...change, nodeId, storageKey, sha256 });
export const restoreRefinement = (session: string, change: RefinementChange) =>
    request<RefinementWorkspace>("POST", route(session, "refinement/restore"), change);

export type ClipRefinementWorkspace=FolderTarget&{workspaceId:string;nodeId:string;segmentId:string;seedHash:string;inputHash:string;selectionVersion:string};
export type ClipRefinementCandidate={id:string;nodeId:string;segmentId:string;logId:string;taskId:string;storageKey:string;sha256:string;durationMs:number|null;model:string;prompt?:string;createdAt:string};
export const openClipRefinement=(session:string,target:FolderTarget)=>request<ClipRefinementWorkspace>("POST",route(session,"clip-refinement/open"),target);
export const clipRefinementCandidates=(session:string,target:FolderTarget&{workspaceId:string})=>request<ClipRefinementWorkspace&{candidates:ClipRefinementCandidate[]}>("POST",route(session,"clip-refinement/candidates"),target);
export const adoptClipRefinement=(session:string,input:FolderTarget&{workspaceId:string;candidateId:string;expectedSelectionVersion:string;expectedInputHash:string;operationId:string})=>request<{snapshot:FolderSnapshot;take:FolderTake}>("POST",route(session,"clip-refinement/adopt"),input);
export type ClipAuthorField="prompt"|"references"|"model"|"size";
export type ClipAuthoringInputs={prompt?:string;model:string;size?:string;references?:Array<{id?:string;sha256:string;usage:string;role?:string}>};
export type ClipAuthorReview={planId:string;before:ClipAuthoringInputs;after:ClipAuthoringInputs;expectedInputHash:string;expectedSelectionVersion:string};
export type ClipAuthorRequest=FolderTarget&{workspaceId:string;candidateId:string;fields:ClipAuthorField[];includeVideo:boolean};
export const previewClipAuthoring=(session:string,input:ClipAuthorRequest)=>request<ClipAuthorReview>("POST",route(session,"clip-refinement/author-preview"),input);
export const applyClipAuthoring=(session:string,input:ClipAuthorRequest&Pick<ClipAuthorReview,"planId"|"expectedInputHash"|"expectedSelectionVersion">&{operationId:string})=>request<{snapshot:FolderSnapshot;planId:string;take?:FolderTake}>("POST",route(session,"clip-refinement/author-apply"),input);
