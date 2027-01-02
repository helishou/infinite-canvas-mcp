import {createHash} from "node:crypto";
import {canonicalProduction,productionEditSchema} from "./production-contract.js";
import {productionOwnerPath,PRODUCTION_EDIT_SUFFIX} from "./production-owner.js";
import {productionWriteReceipt} from "./production-read.js";

type Api={get(path:string):Promise<unknown>;post(path:string,body:unknown):Promise<unknown>};
type Request={assetId:string;pictureBindingId?:string;targetIds?:string[]};
const digest=(value:unknown)=>createHash("sha256").update(canonicalProduction(value)).digest("hex");
const identity=(value:unknown):value is string=>typeof value==="string"&&value.trim().length>0;
function uniqueTargets(ids:unknown):ids is string[]{
    return Array.isArray(ids)&&ids.length>0&&ids.every(identity)&&new Set(ids).size===ids.length;
}
export async function previewEpisodeSceneReferenceBatch(api:Api,episodeId:string,request:Request){
    if(!identity(episodeId)||!identity(request.assetId)||request.pictureBindingId!==undefined&&!identity(request.pictureBindingId)||
        request.targetIds!==undefined&&!uniqueTargets(request.targetIds))throw Error("Specify exact stable scene asset and Clip identities");
    return api.post(productionOwnerPath({kind:"episode",id:episodeId})+"/scene-reference-batch/preview",request);
}
export async function applyEpisodeSceneReferenceBatch(api:Api,input:any){
    if(!input||input.ok!==true||!identity(input.episodeId)||!input.request||!identity(input.request.assetId)||
        !Array.isArray(input.ops)||!Array.isArray(input.bases)||!Number.isSafeInteger(input.revision)||input.mediaSubmitted!==false)
        throw Error("Expected an unblocked scene reference preview");
    const {episodeId,request,revision,ops,bases}=input;
    if(input.planId!==digest({episodeId,request,revision,ops,bases}))throw Error("Scene reference plan digest mismatch");
    if(request.targetIds!==undefined&&!uniqueTargets(request.targetIds))throw Error("Invalid scene target scope");
    if(request.pictureBindingId!==undefined&&!identity(request.pictureBindingId))throw Error("Invalid scene binding");
    const targets=new Set(bases.map((value:any)=>value.targetId));
    if(targets.size!==bases.length||ops.length!==targets.size||new Set(ops.map((op:any)=>op.segmentId)).size!==ops.length||
        ops.some((op:any)=>op.type!=="set_segment_scene_reference"||op.assetId!==request.assetId||
            request.pictureBindingId!==undefined&&op.pictureBindingId!==request.pictureBindingId||
            request.targetIds!==undefined&&!request.targetIds.includes(op.segmentId)||!targets.has(op.segmentId)||!uniqueTargets(op.shotIds)))
        throw Error("Invalid scene reference batch write scope");
    if(!ops.length)return {ok:true,noChanges:true,matched:input.matched,changed:0,mediaSubmitted:false};
    const body=productionEditSchema.parse({operationId:"scene-refs-"+input.planId,expectedRevision:revision,editOnly:true,ops,workspaceClipBases:bases});
    const result=productionWriteReceipt(await api.post(productionOwnerPath({kind:"episode",id:episodeId})+PRODUCTION_EDIT_SUFFIX,body),{tool:"production_edit",input:{kind:"episode",id:episodeId,...body}});
    if(result.ok!==true||result.mediaAuthorized!==false||result.mediaSubmitted!==false||!Number.isSafeInteger(result.production?.revision)||result.sceneBatchReceipt?.projectionVerified!==true||result.sceneBatchReceipt?.clips.length!==ops.length)
        throw Error("Unverified edit-only receipt; retry the exact same plan");
    return result;
}
export async function auditEpisodeReferences(api:Api,episodeId:string,detail=false,targetIds?:string[]){
    if(!identity(episodeId)||targetIds!==undefined&&!uniqueTargets(targetIds))throw Error("Specify exact stable episode and Clip IDs");
    const params=new URLSearchParams();
    if(detail)params.set("detail","true");
    if(targetIds)params.set("targetIds",targetIds.join(","));
    const response=await api.get(productionOwnerPath({kind:"episode",id:episodeId})+"/reference-audit"+(params.size?"?"+params:"")) as any;
    if(response?.ok!==true||!response?.audit)throw Error("Invalid reference audit response");
    return response.audit;
}
