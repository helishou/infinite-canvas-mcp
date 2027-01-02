import { createHash } from "node:crypto";
import { inspectEpisode } from "./episode-workspace.js";
import { canonicalProduction, productionEditSchema, workspaceDefaultIdentityBinding, type ProductionOperation } from "./production-contract.js";
import { productionOwnerPath, PRODUCTION_EDIT_SUFFIX } from "./production-owner.js";
import { productionWriteReceipt } from "./production-read.js";

type Api = { get(path:string):Promise<unknown>; post(path:string,body:unknown):Promise<unknown> };
type Snapshot = Awaited<ReturnType<typeof inspectEpisode>>;
type Request = {episodeId:string;subjectId:string;fromStorageKey:string;toStorageKey:string};
const rows=(v:unknown):Record<string,any>[]=>Array.isArray(v)?v:[];
const hash=(v:unknown)=>createHash("sha256").update(canonicalProduction(v)).digest("hex");

/** Bridge for existing database projects. Only a visible usage of the current
 * node-selected identity can be changed by this batch: any explicit fixed
 * look, additional attributes/pose, disabled/missing slots or ambiguous
 * identity remains authored and is excluded. The existing Backend writer
 * resolves the target catalog entry and projects the resulting references. */
export function planEpisodeReferenceBatch(snapshot:Snapshot,request:Request) {
    if(snapshot.owner.kind!=="episode"||snapshot.owner.id!==request.episodeId)throw new Error("Episode identity mismatch");
    if(!request.subjectId||!request.fromStorageKey||!request.toStorageKey||request.fromStorageKey===request.toStorageKey)
        throw new Error("Specify an exact subject and two different archive keys");
    const subjects=rows((snapshot.assets as any)?.subjects).filter(s=>s.id===request.subjectId&&s.kind==="character");
    if(subjects.length!==1)throw new Error("Expected one exact registered character Subject");
    const subject=subjects[0],shots=new Map(snapshot.shots.map(s=>[String(s.id),s]));
    const ops:ProductionOperation[]=[],bases:Array<{targetId:string;nodeId:string;segmentId:string;basis:string}>=[],skipped:Array<{targetId:string;shotId:string;reason:string}>=[];
    for(const clip of snapshot.clips){
        const planned:Array<{shotId:string;storageKey:string}>=[];
        for(const {shotId} of clip.shots??[]){
            const shot=shots.get(shotId);
            const selection=workspaceDefaultIdentityBinding(subject,shot);
            if(!selection.bindingId){
                if(selection.reason&&selection.reason!=="unused")skipped.push({targetId:clip.targetId,shotId,reason:selection.reason});
                continue;
            }
            const ref=rows(clip.references).filter(r=>r.subjectId===subject.id&&r.pictureBindingId===selection.bindingId&&r.storageKey===request.fromStorageKey&&r.role==="character_identity"&&r.usage==="reference"&&r.sha256);
            if(ref.length!==1||clip.bindingStatus!=="resolved"||!clip.promptBasis||!clip.nodeId||!clip.segmentId){
                skipped.push({targetId:clip.targetId,shotId,reason:"unverified_current_reference"});continue;
            }
            planned.push({shotId,storageKey:request.toStorageKey});
        }
        if(planned.length){
            ops.push({type:"set_segment_subject_look",segmentId:clip.targetId,subjectId:request.subjectId,shotLooks:planned});
            bases.push({targetId:clip.targetId,nodeId:clip.nodeId!,segmentId:clip.segmentId!,basis:clip.promptBasis!});
        }
    }
    const draft={episodeId:request.episodeId,request,revision:snapshot.revision,ops,bases};
    return {...draft,planId:hash(draft),affectedClips:bases.map(b=>b.targetId),skipped,mediaSubmitted:false as const,
        promptReviewRequired:bases.length>0};
}
export async function previewEpisodeReferenceBatch(api:Api,request:Request){
    return planEpisodeReferenceBatch(await inspectEpisode(api,{kind:"episode",id:request.episodeId}),request);
}
export async function applyEpisodeReferenceBatch(api:Api,input:ReturnType<typeof planEpisodeReferenceBatch>) {
    if(!input||!input.request||!Array.isArray(input.ops)||!Array.isArray(input.bases)||input.request.episodeId!==input.episodeId)
        throw new Error("Invalid reference batch preview");
    const {episodeId,request,revision,ops,bases}=input;
    if(input.planId!==hash({episodeId,request,revision,ops,bases}))throw new Error("Reference batch plan digest mismatch");
    if(!ops.length)return {ok:true,noChanges:true,mediaSubmitted:false};
    // The original request ID and exact initial bases are retained across
    // retries (including a lost response). No second read or resubmission
    // under a new ID is required after a commit.
    const targets=new Set(bases.map(b=>b.targetId));
    if(ops.some(op=>op.type!=="set_segment_subject_look"||op.subjectId!==request.subjectId||!op.shotLooks?.length
        ||op.shotLooks.some(v=>v.storageKey!==request.toStorageKey)||!targets.has(op.segmentId)))
        throw new Error("Invalid reference batch write scope");
    const body=productionEditSchema.parse({operationId:"refs-"+input.planId,expectedRevision:revision,editOnly:true,ops,workspaceClipBases:bases});
    const result=productionWriteReceipt(await api.post(productionOwnerPath({kind:"episode",id:episodeId})+PRODUCTION_EDIT_SUFFIX,body),
        {tool:"production_edit",input:{kind:"episode",id:episodeId,...body}});
    if(result.ok!==true||result.mediaAuthorized!==false||result.mediaSubmitted!==false||!Number.isSafeInteger(result.production?.revision))
        throw new Error("Unverified edit-only receipt; retry the exact same plan");
    return result;
}
