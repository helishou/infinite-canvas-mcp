import type { DatabaseSync } from "node:sqlite";
import type { BackendEventBus } from "../events.js";

export const HOSTED_RUN_NOTICE_SCHEMA = `
CREATE TABLE IF NOT EXISTS hosted_run_notice_state (
    episode_id TEXT NOT NULL, run_id TEXT NOT NULL, last_phase TEXT NOT NULL,
    PRIMARY KEY(episode_id,run_id));
CREATE TABLE IF NOT EXISTS hosted_run_notices (
    cursor INTEGER PRIMARY KEY AUTOINCREMENT, episode_id TEXT NOT NULL, run_id TEXT NOT NULL,
    phase TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS hosted_run_notices_by_run ON hosted_run_notices(episode_id,run_id,cursor);`;

type Batch = {episodeId:string;runId:string;status:string;hosted?:{clips:readonly {targetId:string; status:string}[];composition?:{status:string;taskId?:string;storageKey?:string}}};
export type HostedRunNotice = {cursor:number;episodeId:string;runId:string;type:"blocked"|"completed";createdAt:string;
    hermesGateway?:{state:"pending"|"accepted"|"duplicate"|"ignored";attempts:number;httpStatus?:number};
    clipCounts:Record<string,number>;blockedTargetIds:string[];composition?:{status:string;taskId?:string;storageKey?:string}};
const phaseOf = (batch: Batch) => batch.status === "succeeded" ? "completed" : batch.status === "failed" || batch.status === "awaiting_review" ? "blocked" : "";
/** Call inside the batch transaction: never notify for a rolled-back change, even on a crash. */
export function recordHostedRunNotice(db: DatabaseSync, _before: Batch|null, batch: Batch): HostedRunNotice|undefined {
    if (!batch.hosted) return;
    const {episodeId,runId}=batch, phase=phaseOf(batch);
    const wrote = db.prepare(`INSERT INTO hosted_run_notice_state(episode_id,run_id,last_phase) VALUES(?,?,?)
        ON CONFLICT(episode_id,run_id) DO UPDATE SET last_phase=excluded.last_phase WHERE last_phase!=excluded.last_phase`).run(episodeId,runId,phase);
    if (!phase || !wrote.changes) return;
    const clipCounts:Record<string,number>={}, blockedTargetIds:string[]=[];
    for (const clip of batch.hosted.clips) {
        clipCounts[clip.status]=(clipCounts[clip.status]??0)+1;
        if (clip.status==="blocked" && blockedTargetIds.length<20) blockedTargetIds.push(clip.targetId);
    }
    const c=batch.hosted.composition, payload={clipCounts,blockedTargetIds,...(c?{composition:{status:c.status,taskId:c.taskId,storageKey:c.storageKey}}:{})};
    const createdAt=new Date().toISOString(), row=db.prepare("INSERT INTO hosted_run_notices(episode_id,run_id,phase,payload,created_at) VALUES(?,?,?,?,?)").run(episodeId,runId,phase,JSON.stringify(payload),createdAt);
    return {cursor:Number(row.lastInsertRowid),episodeId,runId,type:phase,createdAt,...payload};
}
/** Live hints use the existing event bus. The durable run-scoped cursor is the delivery identity. */
export function publishHostedRunNotice(events:BackendEventBus|undefined, notice:HostedRunNotice|undefined) {
    if (notice) events?.publish({type:"production.hosted.notice",entityId:notice.episodeId,payload:notice});
}
export function readHostedRunNotices(db:DatabaseSync,episodeId:string,runId:string,after=0) {
    if (!Number.isSafeInteger(after)||after<0) throw new Error("事件游标必须是非负整数");
    const enabled=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='hosted_hermes_deliveries'").get();
    const projection=enabled ? ",d.state AS hermes_state,d.attempts,d.http_status" : "";
    const join=enabled ? `LEFT JOIN hosted_hermes_bridge h ON h.singleton=1 AND h.active=1
        LEFT JOIN hosted_hermes_deliveries d ON d.stream=h.stream AND d.notice_cursor=n.cursor` : "";
    const rows=db.prepare(`SELECT n.cursor,n.phase,n.payload,n.created_at ${projection} FROM hosted_run_notices n ${join}
        WHERE n.episode_id=? AND n.run_id=? AND n.cursor>? ORDER BY n.cursor LIMIT 101`).all(episodeId,runId,after);
    const events=rows.slice(0,100).map(row=>({episodeId,runId,cursor:Number(row.cursor),type:String(row.phase),createdAt:String(row.created_at),
        ...JSON.parse(String(row.payload)),...(row.hermes_state ? {hermesGateway:{state:row.hermes_state,attempts:Number(row.attempts),
            ...(row.http_status?{httpStatus:Number(row.http_status)}:{})}}:{})}) as HostedRunNotice);
    return {events,cursor:events.at(-1)?.cursor??after,hasMore:rows.length>100};
}
