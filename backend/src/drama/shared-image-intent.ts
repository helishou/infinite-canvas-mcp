import { randomUUID } from "node:crypto";
import type { BackendDatabase } from "../db.js";
import type { ExactSource } from "./shared-identity.js";

/** An automatic first-image request is one durable intent per canonical source.
 * A missing runtime receipt is NOT permission to launch another request. */
export type SharedImageIntent = {
    taskId: string;
    identityRevision: number;
    sourceRevision: number;
    state: "submitting" | "committed";
    storageKey: string | null;
    createdAt: string;
};
type Row = { task_id:string; identity_revision:number; source_revision:number; state:SharedImageIntent["state"]; storage_key:string|null; created_at:string };
const args=(source:ExactSource)=>[source.dramaId,source.assetId,source.sourceProjectId,source.sourceNodeId];
function read(db:BackendDatabase,source:ExactSource):SharedImageIntent|undefined {
    const row=db.db.prepare(`SELECT task_id,identity_revision,source_revision,state,storage_key,created_at
        FROM shared_asset_image_intents WHERE drama_id=? AND asset_id=? AND project_id=? AND node_id=?`).get(...args(source)) as Row|undefined;
    return row && {taskId:row.task_id,identityRevision:row.identity_revision,sourceRevision:row.source_revision,state:row.state,storageKey:row.storage_key,createdAt:row.created_at};
}
export function reserveSharedImageIntent(db:BackendDatabase,source:ExactSource,proof:{identityRevision:number;sourceRevision:number}) {
    // INSERT OR IGNORE is atomic across SQLite connections. The loser must observe
    // the winner's exact task, regardless of its own episode or configured model.
    const id="shared-first-image:"+randomUUID();
    const result=db.db.prepare(`INSERT OR IGNORE INTO shared_asset_image_intents
        (drama_id,asset_id,project_id,node_id,task_id,identity_revision,source_revision,state,created_at)
        VALUES(?,?,?,?,?,?,?,'submitting',?)`).run(...args(source),id,proof.identityRevision,proof.sourceRevision,new Date().toISOString());
    const intent=read(db,source);
    if (!intent) throw new Error("SHARED_IMAGE_INTENT_MISSING: 持久化任务凭证不可读");
    return {intent, maySubmit:Number(result.changes)===1};
}
export function commitSharedImageIntent(db:BackendDatabase,source:ExactSource,taskId:string,storageKey:string) {
    const updated=db.db.prepare(`UPDATE shared_asset_image_intents SET state='committed',storage_key=?
        WHERE drama_id=? AND asset_id=? AND project_id=? AND node_id=? AND task_id=?
        AND (state='submitting' OR storage_key=?)`).run(storageKey,...args(source),taskId,storageKey);
    if (Number(updated.changes)!==1) throw new Error("SHARED_IMAGE_INTENT_CONFLICT: 原任务结果与已登记凭证不一致");
}
export function readSharedImageIntent(db:BackendDatabase,source:ExactSource){return read(db,source);}
