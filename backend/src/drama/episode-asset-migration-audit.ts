import type { BackendDatabase } from "../db.js";
import {decodeStoredJson} from "../json-storage.js";
import {resolveExactSharedIdentity,isSharedKind,searchSharedIdentityCandidates} from "./shared-identity.js";
import {readRawProject} from "../stores/canvas-project-storage.js";
import {imageStorageKey} from "./reference-storage.js";
import {readArchivedImage} from "./pipeline-asset-image.js";
type Row=Record<string,any>;
const rows=(v:unknown):Row[]=>Array.isArray(v)?v.filter(x=>x&&typeof x==="object"):[];
const text=(v:unknown)=>typeof v==="string"?v:"";
const norm=(v:unknown)=>text(v).normalize("NFKC").trim().toLocaleLowerCase();

/** Read-only candidate plan. Even identical media/name is not identity proof.
 * Completed/frozen and active consumer records are declared, never rewritten. */
export function auditEpisodeAssetMigration(db:BackendDatabase,dramaId:string,options?:{verifyImage:(key:string)=>boolean}){
    if(!db.isDramaProject(dramaId))throw new Error("DRAMA_NOT_FOUND");
    const active=db.listActiveTaskBindings();
    const episodes=db.listDramaEpisodes(dramaId);
    const catalog=(["character","scene","prop"] as const).flatMap(kind=>{
        const shared=db.listCanvasFolders(dramaId)[0]?.sharedAssetCanvasId;
        return shared?searchSharedIdentityCandidates(db,{consumerOwner:{kind:"canvas",id:shared},kind}):[];
    });
    const reports: Array<{episodeId:string;episodeNumber:number;assets:Row[];revision?:number;frozen?:boolean;running?:boolean;issue?:string}>=[];
    for(const episode of episodes){
        const raw=db.db.prepare("SELECT revision,draft_json,published_json,archived_at FROM episode_productions WHERE episode_id=?").get(episode.id);
        if(!raw)continue;
        let draft:Row;
        try{
            draft=decodeStoredJson<Row>(raw.draft_json);
            if(!draft||typeof draft!=="object"||Array.isArray(draft)||draft.director&&
                (typeof draft.director!=="object"||Array.isArray(draft.director)||!draft.director.source||typeof draft.director.source!=="object"||Array.isArray(draft.director.source)))
                throw Error("Invalid persisted production source");
        }catch{
            reports.push({episodeId:episode.id,episodeNumber:episode.episodeNumber,assets:[],issue:"CORRUPT_DRAFT"});continue;
        }
        const director=draft.director||{},source=director.source||{};
        const project=episode.canvasId?readRawProject(db.db,episode.canvasId):null;
        const owned=rows(project?.nodes);
        const frozen=Boolean(raw.archived_at||episode.finalResource||raw.published_json||director.workflow?.finalResource);
        const running=active.some(t=>t.projectId===episode.canvasId);
        const jobs=db.db.prepare("SELECT 1 FROM drama_pipeline_jobs WHERE episode_id=? AND status IN ('queued','running','awaiting_review') LIMIT 1").get(episode.id);
        const assets=rows(source.asset_plan).map(plan=>{
            const assetId=text(plan.id||plan.asset_id),kind=text(plan.kind||plan.asset_kind),name=text(plan.asset_name||plan.name);
            const entityId=text(plan.entity_id||plan.entityId)||(kind==="prop"?assetId:"");
            const exact=owned.filter(n=>n.type===kind&&n.metadata?.productionEntity?.ownerKind==="episode"&&
                n.metadata.productionEntity.ownerId===episode.id&&n.metadata.productionEntity.entityId===entityId);
            const node=exact.length===1?exact[0]:undefined;
            const blockers:string[]=[];
            if(!assetId||!entityId||!isSharedKind(kind)||exact.length!==1)blockers.push("LOCAL_IDENTITY_UNVERIFIED");
            if(frozen)blockers.push("FROZEN_OR_PUBLISHED");
            if(running||jobs)blockers.push("ACTIVE_WORK");
            if(rows(source.asset_plan).filter(p=>text(p.id||p.asset_id)===assetId).length!==1)blockers.push("DUPLICATE_PLAN");
            const storageKey=node?imageStorageKey(node.metadata||{}):"";
            if(kind==="character"&&rows(node?.metadata?.characterImages).filter(img=>img.storageKey).length>1)blockers.push("MULTIPLE_LOOKS");
            let mediaVerified=false;
            if(storageKey)try{if(options){if(!options.verifyImage(storageKey))throw Error("MEDIA_UNVERIFIED");}else readArchivedImage(db,storageKey,"PIPELINE_ASSET_IMAGE");mediaVerified=true;}catch{blockers.push("MEDIA_UNVERIFIED");}
            const proofInputs=[plan.sharedSource,node?.metadata?.sharedAssetReference,node?.metadata?.sharedAssetOrigin].filter(Boolean);
            let proved:any=null;
            if(isSharedKind(kind)&&proofInputs.length){
                const proofs=proofInputs.map(p=>["dramaId","assetId","sourceProjectId","sourceNodeId"].every(k=>typeof p[k]==="string"&&p[k])
                    ?resolveExactSharedIdentity(db,{...p,kind,consumerOwner:{kind:"episode",id:episode.id}}):{status:"conflict"} as const);
                const first=proofs[0];
                if(first.status==="resolved"&&proofs.every(p=>p.status==="resolved"&&
                    JSON.stringify(p.canonical)===JSON.stringify(first.canonical)))proved=first;
                else blockers.push("SOURCE_IDENTITY_CONFLICT");
            }
            if(proved && storageKey){
                const canonicalProject=db.getCanvasProject(proved.canonical.sourceProjectId);
                const canonicalNode=rows(canonicalProject?.nodes).find(n=>n.id===proved.canonical.sourceNodeId);
                const canonicalKey=canonicalNode?imageStorageKey(canonicalNode.metadata||{}):"";
                if(canonicalKey!==storageKey)blockers.push("SELECTED_MEDIA_DIFFERS");
            }
            const candidates=isSharedKind(kind)?catalog.filter(c=>c.kind===kind&&[c.name,...c.aliases].some(n=>norm(n)===norm(name)))
                .map(c=>({assetId:c.assetId,sourceProjectId:c.sourceProjectId,sourceNodeId:c.sourceNodeId,sourceRole:c.sourceRole})):[];
            const subjects=rows(source.subject_registry).filter(sub=>sub.entityRef?.id===entityId);
            // A borrowed outfit can pin this asset on an entirely different Subject.
            const pinned=rows(source.subject_registry).flatMap(sub=>rows(sub.pictureBindings).filter(p=>
                (subjects.includes(sub)||p.assetId===assetId||p.sourceNode?.projectId===episode.canvasId&&p.sourceNode?.nodeId===node?.id)
                && p.selection?.mode==="selected_result"));
            if(pinned.length)blockers.push("PINNED_PICTURES");
            const consumers=rows(source.shots).filter(shot=>rows(shot.subject_usages).some(u=>rows(source.subject_registry)
                .some(sub=>sub.id===u.subjectId&&sub.entityRef?.id===entityId))
                ||(Array.isArray(shot.characters)&&shot.characters.some((c:any)=>(typeof c==="string"?c:c?.id)===entityId))
                ||rows(shot.subject_usages).some(u=>rows(source.subject_registry).some(sub=>sub.id===u.subjectId&&rows(sub.pictureBindings).some(p=>p.assetId===assetId&&Array.isArray(u.pictureBindingIds)&&u.pictureBindingIds.includes(p.id))))
                ||shot.scene_id===entityId||director.shotInputs?.[shot.id]?.sceneAssetId===assetId
                ||director.shotInputs?.[shot.id]?.assetIds?.includes(assetId)).map(s=>String(s.id));
            const status=blockers.length?"blocked":proved?(plan.sharedSource?"already_shared":"verified_source_candidate"):
                candidates.length?"identity_review":"independent";
            return {assetId,kind,name,entityId,nodeId:node?.id||null,storageKey:storageKey||null,mediaVerified,status,blockers,
                ...(proved?{canonical:proved.canonical,identityRevision:proved.identityRevision,sourceRevision:proved.sourceRevision}:{}),
                candidates,shotIds:consumers,pinnedPictureIds:pinned.map(p=>String(p.id||""))};
        });
        reports.push({episodeId:episode.id,episodeNumber:episode.episodeNumber,revision:Number(raw.revision),frozen,running:running||Boolean(jobs),assets});
    }
    return {dramaId,readOnly:true,episodes:reports,counts:Object.fromEntries(["blocked","already_shared","verified_source_candidate","identity_review","independent"].map(status=>[status,reports.flatMap(r=>r.assets).filter(a=>a.status===status).length]))};
}
