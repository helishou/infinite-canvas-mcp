import fs from "node:fs";
import path from "node:path";
import { folderClipInput, folderExecutionHash, readFolderHistory, folderTailBasisMatches } from "@basketikun/canvas-agent/drama/folder-execution";
import { hashFolderFile, resolveFolderPath, type FolderProject } from "@basketikun/canvas-agent/drama/folder-project";
import { probeMedia } from "../engine-contract/media-tools.js";
import { JIANYING_ARCHIVE_MAX_BYTES, planJianyingDraftPreview, type JianyingPreflightSegmentInput } from "./jianying-preflight.js";
import { makeJianyingExportPlan } from "./jianying-export.js";
import { folderSubtitleSource } from "./folder-subtitles.js";

export type FolderDeliveryRequest={episodeId:string;draftRoot?:string};
type DeliverySegment=JianyingPreflightSegmentInput & {clipId:string;provenance:"verified-digest"|"unrecorded"|"unavailable";inputOutdated:boolean|null;timingInputVerified:boolean};

/** Verified-media handoff to the existing Jianying builder. No inference, timeline
 * rewriting, selection adoption, or database mirror. Never substitute planned
 * duration for unmeasured media, and distinguish old or unknown source inputs. */
export async function previewFolderDelivery(project:FolderProject,request:FolderDeliveryRequest){
    const ep=Object.hasOwn(project.episodes,request.episodeId)?project.episodes[request.episodeId]:undefined;
    if(!ep)throw Error("Unknown folder episode");
    const segments:DeliverySegment[]=[];
    for(const sceneId of ep.scenes){
        const scene=ep.sceneRecords[sceneId];
        for(const clip of scene.clips){
            const selection=Object.hasOwn(ep.selections,clip.id)?ep.selections[clip.id]:undefined;
            const row:DeliverySegment={id:clip.id,clipId:clip.id,title:typeof clip.title==="string"?clip.title:"Clip "+(segments.length+1),
                shotIds:clip.shotIds,estimatedDurationMs:0,resultStorageKey:"",stale:false,media:null,readable:false,provenance:"unavailable",inputOutdated:null,timingInputVerified:false};
            if(selection){
                row.resultStorageKey=selection.file;
                try{
                    const filePath=resolveFolderPath(project.root,selection.file);
                    const extension=path.extname(filePath).toLowerCase(),mimeType=extension===".mp4"?"video/mp4":extension===".webm"?"video/webm":null;
                    if(!mimeType)throw Error("Unsupported video format");
                    const stats=fs.statSync(filePath),sha256=hashFolderFile(project.root,selection.file);
                    if(selection.sha256&&selection.sha256!==sha256)throw Error("Selected archive digest changed");
                    if(project.inputHashes[selection.file]!==sha256)throw Error("Selected media changed after snapshot");
                    const history=readFolderHistory(project,ep.id,clip.id);
                    const selectedTake=selection.takeId?history.takes.find(t=>t.id===selection.takeId):undefined;
                    if(selection.takeId&&(!selectedTake||selectedTake.sha256!==sha256||selectedTake.file!==selection.file))throw Error("Selected take evidence mismatch");
                    row.provenance=selection.sha256||selectedTake?"verified-digest":"unrecorded";
                    let current:string|undefined;
                    try{current=folderExecutionHash(folderClipInput(project,ep.id,clip.id));}catch{/* edited prompt may be unready */}
                    const attempt=history.attempts.find(a=>a.id===selectedTake?.attemptId);
                    row.inputOutdated=attempt?current!==folderExecutionHash(attempt.input.clip)||!folderTailBasisMatches(project,attempt.input):
                        selectedTake?.legacy?.inputOutdated===true?true:selectedTake?.legacy?.folderBasis?current!==selectedTake.legacy.folderBasis:selectedTake?.legacy?.inputOutdated??null;
                    row.stale=row.inputOutdated===true;
                    // A migration's folderBasis describes the current snapshot,
                    // not necessarily the historically submitted dialogue. Only
                    // a matching frozen attempt establishes that relationship.
                    row.timingInputVerified=Boolean(current&&attempt&&row.inputOutdated===false);
                    const measured=await probeMedia(filePath);
                    if(!measured?.durationMs||!measured.width||!measured.height)throw Error("Selected video duration or picture cannot be measured");
                    const after=fs.statSync(resolveFolderPath(project.root,selection.file));
                    if(stats.size!==after.size||stats.mtimeMs!==after.mtimeMs||stats.ctimeMs!==after.ctimeMs||stats.ino!==after.ino||stats.dev!==after.dev)
                        throw Error("Selected media changed during probe");
                    row.media={storageKey:selection.file,filePath,mimeType,bytes:stats.size,durationMs:measured.durationMs,width:measured.width,height:measured.height,sha256,archivedSha256:selection.sha256??selectedTake?.sha256??null};
                    row.readable=true;
                }catch(error){row.provenanceBlocked=error instanceof Error?error.message:String(error);}
            }
            segments.push(row);
        }
    }
    const source=folderSubtitleSource(ep,new Set(segments.filter(s=>s.readable&&s.timingInputVerified).map(s=>s.clipId)));
    const sourceHash=folderExecutionHash([ep.id,ep.scenes,source,segments.map(s=>[s.id,s.shotIds,s.inputOutdated,s.provenance,s.resultStorageKey,s.media?.sha256])]);
    const preview=planJianyingDraftPreview({episodeId:ep.id,sourceHash,productionRevision:0,draftRoot:request.draftRoot,captions:true,source,segments});
    return {preview,sourceHash,source,segments,title:ep.title,unknownInputs:segments.filter(r=>r.readable&&r.inputOutdated===null).length};
}
export async function reviewFolderDelivery(project:FolderProject,request:FolderDeliveryRequest & {revision:string;allowHistorical:boolean}){
    const plan=await previewFolderDelivery(project,request);
    if(plan.preview.revision!==request.revision)throw Error("Folder delivery inputs changed; preview again");
    if(!plan.preview.totalSegments||plan.preview.missingSegments||plan.preview.mediaBytes>JIANYING_ARCHIVE_MAX_BYTES)
        throw Error("A complete measured episode within the archive size limit is required");
    if((plan.preview.staleSegments||plan.unknownInputs)&&!request.allowHistorical)throw Error("Historical or unknown-input selections require explicit review");
    return plan;
}
export async function prepareFolderDelivery(project:FolderProject,request:FolderDeliveryRequest & {revision:string;allowHistorical:boolean}){
    const plan=await reviewFolderDelivery(project,request);
    const draft=makeJianyingExportPlan({preview:plan.preview,segments:plan.segments,source:plan.source,sourceHash:plan.sourceHash,title:plan.title,draftRoot:request.draftRoot,captions:true});
    return {draft, evidence:{contract:"folder-delivery-v1",episodeId:request.episodeId,sourceHash:plan.sourceHash,
        inputEvidence:plan.segments.map(s=>({clipId:s.clipId,provenance:s.provenance,inputOutdated:s.inputOutdated})),captions:draft.captionCount?"authored-timing-review-required":"none-verified",historicalSubtitlePolicy:"archive-only"}};

}
