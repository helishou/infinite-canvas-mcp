import { randomUUID } from "node:crypto";
import type { BackendDatabase } from "../db.js";
import { decodeStoredJson } from "../json-storage.js";
import { commandFingerprint } from "../canvas/collaboration.js";
import { imageStorageKey } from "./reference-storage.js";

type Row=Record<string,any>;
const rows=(v:unknown):Row[]=>Array.isArray(v)?v.filter(x=>x&&typeof x==="object"):[];
export type LocalImageTarget={dramaId:string;episodeId:string;assetId:string;projectId:string;nodeId:string;kind:string};
type Intent={task_id:string;fingerprint:string;state:string;storage_key:string|null;created_at:string};
const values=(t:LocalImageTarget)=>[t.dramaId,t.episodeId,t.assetId,t.projectId,t.nodeId];
export function readLocalImageTarget(db:BackendDatabase,target:LocalImageTarget){
    const ep=db.getDramaEpisode(target.episodeId);
    if(ep?.dramaId!==target.dramaId||ep.canvasId!==target.projectId)throw new Error("LOCAL_IMAGE_TARGET_CONFLICT: 分集或画布归属已变化");
    const row=db.db.prepare("SELECT draft_json,archived_at FROM episode_productions WHERE episode_id=?").get(ep.id);
    if(!row||row.archived_at)throw new Error("LOCAL_IMAGE_TARGET_CONFLICT: 无当前可编辑制作稿");
    const draft=decodeStoredJson<Row>(row.draft_json),director=draft.director||{},source=director.source||{};
    const matches=rows(source.asset_plan).filter(p=>String(p.id||p.asset_id)===target.assetId);
    if(matches.length!==1)throw new Error("LOCAL_IMAGE_TARGET_CONFLICT: 正式资产身份不唯一");
    const plan=matches[0],cards=rows(source.asset_cards).filter(c=>String(c.id||c.asset_id)===target.assetId);
    if(plan.kind!==target.kind || plan.sharedSource || cards.some(c=>c.sharedSource)||cards.length>1)
        throw new Error("LOCAL_IMAGE_TARGET_CONFLICT: 本地资产类型或共享归属已变化");
    const entityId=String(plan.entity_id||plan.entityId||(target.kind==="prop"?target.assetId:""));
    const nodes=rows(db.getCanvasProject(target.projectId)?.nodes);
    const exact=nodes.filter(n=>n.type===target.kind && n.metadata?.productionEntity?.ownerKind==="episode" &&
        n.metadata.productionEntity.ownerId===target.episodeId && n.metadata.productionEntity.entityId===entityId);
    const node=exact[0],md=node?.metadata||{};
    if(!entityId||exact.length!==1||node.id!==target.nodeId||md.sharedAssetReference||md.sharedAssetOrigin)
        throw new Error("LOCAL_IMAGE_TARGET_CONFLICT: 未能证明唯一的本地实体节点");
    const selected=target.kind==="character"?md.characterImages?.[Number(md.characterPrimaryIndex||0)]:md[target.kind+"Image"];
    const selectedDeclared=target.kind==="character"?Array.isArray(md.characterImages):Object.hasOwn(md,target.kind+"Image");
    const fingerprint=commandFingerprint({plan,card:cards[0]||null,title:node.title,entityId,
        pinnedBindings:rows(source.subject_registry).filter(sub=>sub.entityRef?.id===entityId).flatMap(sub=>rows(sub.pictureBindings)).filter(p=>p.selection?.mode==="selected_result"),
        description:md[target.kind+"Description"],look:md.characterGenerationTargetIndex,scheme:cards[0]?.view_layout});
    return {fingerprint,storageKey:selectedDeclared?String(selected?.storageKey||""):imageStorageKey(md),selectedTaskId:String(selected?.generationTaskId||md.generationTaskId||""),node};
}
export function getLocalImageIntent(db:BackendDatabase,target:LocalImageTarget){
    return db.db.prepare(`SELECT task_id,fingerprint,state,storage_key,created_at FROM local_asset_image_intents
        WHERE drama_id=? AND episode_id=? AND asset_id=? AND project_id=? AND node_id=?`).get(...values(target)) as Intent|undefined;
}
export function reserveLocalImageIntent(db:BackendDatabase,target:LocalImageTarget,fingerprint:string){
    const id="local-first-image:"+randomUUID();
    const result=db.db.prepare(`INSERT OR IGNORE INTO local_asset_image_intents
        (drama_id,episode_id,asset_id,project_id,node_id,task_id,fingerprint,state,created_at)
        VALUES(?,?,?,?,?,?,?,'submitting',?)`).run(...values(target),id,fingerprint,new Date().toISOString());
    const intent=getLocalImageIntent(db,target);
    if(!intent)throw new Error("LOCAL_IMAGE_INTENT_CONFLICT: 缺少持久化任务凭证");
    return {intent,maySubmit:Number(result.changes)===1};
}
export function commitLocalImageIntent(db:BackendDatabase,target:LocalImageTarget,taskId:string,storageKey:string){
    const r=db.db.prepare(`UPDATE local_asset_image_intents SET state='committed',storage_key=?
        WHERE drama_id=? AND episode_id=? AND asset_id=? AND project_id=? AND node_id=? AND task_id=?
        AND (state='submitting' OR storage_key=?)`).run(storageKey,...values(target),taskId,storageKey);
    if(Number(r.changes)!==1)throw new Error("LOCAL_IMAGE_INTENT_CONFLICT: 原任务凭证已变化");
}

/** A pre-upgrade image request is not authorized to be replaced just because
 * there is no new durable intent. Retain any exact active task on the entity
 * or its deterministic result node for review. */
export function priorLocalImageTask(db:BackendDatabase,target:LocalImageTarget){
    const rows=db.db.prepare("SELECT id FROM tasks WHERE project_id=? AND kind='canvas-image' ORDER BY CASE WHEN status IN ('queued','running','awaiting_confirmation') THEN 0 ELSE 1 END,created_at DESC")
        .all(target.projectId);
    for(const row of rows){
        const task=db.getTask(String(row.id));
        if(task&&(task.nodeId===target.nodeId||task.input?.sourceNodeId===target.nodeId))return {id:task.id,active:["queued","running","awaiting_confirmation"].includes(task.status)};
    }
    return undefined;
}
