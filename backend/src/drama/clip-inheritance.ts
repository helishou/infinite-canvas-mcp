import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { selectedH3Take } from "@basketikun/canvas-agent/runtime-fields";
import { canonicalProduction } from "@basketikun/canvas-agent/drama/production-contract";
import type { BackendDatabase } from "../db.js";
import { selectedVideoArchiveDigest } from "../canvas/archived-media-digest.js";
import { readOrderedNodes, readProjectHeader, withProjectRead } from "../stores/canvas-project-storage.js";
import { segmentExecutionTargets } from "./segment-execution.js";

export type InheritanceDb = Pick<BackendDatabase, "db" | "getMediaFile" | "getGenerationLog" | "getTask">;
type Row = Record<string, any>;
const obj = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.map(obj) : [];
const str = (value: unknown) => typeof value === "string" ? value : "";
const hash = (value: unknown) => createHash("sha256").update(canonicalProduction(value)).digest("hex");
const sql = `SELECT * FROM clip_media_inheritances WHERE destination_episode_id=? AND destination_project_id=?
 AND destination_node_id=? AND destination_segment_id=? AND destination_target_id=? AND storage_key=? AND generation_log_id=?`;
export type InheritanceDestination = {
    episodeId: string; projectId: string; targetId: string; nodeId: string; segmentId: string; storageKey: string; generationLogId: string;
};
export type InheritedClipRow = {
    destination_episode_id: string; destination_project_id: string; destination_node_id: string;
    destination_segment_id: string; destination_target_id: string; source_episode_id: string; source_project_id: string;
    source_node_id: string; source_segment_id: string; source_target_id: string; source_version: number;
    storage_key: string; generation_log_id: string; source_task_id: string; sha256: string; operation_id: string; created_at: string;
};

const key = (d: InheritanceDestination) => [d.episodeId, d.projectId, d.nodeId, d.segmentId, d.targetId, d.storageKey, d.generationLogId] as const;
const activeStatuses = new Set(["queued", "pending", "loading", "running", "generating", "awaiting_confirmation"]);
function episode(db: InheritanceDb, episodeId: string, allowArchived = false) {
    const value = db.db.prepare(`SELECT e.id,e.drama_id,e.canvas_id,p.revision,p.draft_json,p.archived_at
        FROM drama_episodes e JOIN episode_productions p ON p.episode_id=e.id WHERE e.id=?`).get(episodeId);
    if (!value || !value.canvas_id || (!allowArchived && value.archived_at)) throw new Error("分集或活动制作稿不存在");
    const director = obj(JSON.parse(String(value.draft_json)).director);
    return { id: episodeId, dramaId: String(value.drama_id), canvasId: String(value.canvas_id), revision: Number(value.revision), director, source: obj(director.source) };
}
function historicalSource(db: InheritanceDb, episodeId: string, version: number) {
    const row = db.db.prepare("SELECT snapshot_json FROM episode_production_versions WHERE episode_id=? AND version=?").get(episodeId, version);
    if (!row) throw new Error("找不到拆集前正式发布版本");
    const director = obj(JSON.parse(String(row.snapshot_json)).director);
    const source = obj(director.source);
    if (!Array.isArray(source.segments) || !str(director.sourceHash) || hash(source) !== director.sourceHash)
        throw new Error("历史正式稿源摘要无效");
    return { source, sourceHash: str(director.sourceHash) };
}
function formalSegment(source: Row, targetId: string) {
    const segments = rows(source.segments).filter(segment => segment.id === targetId);
    if (segments.length !== 1 || !Array.isArray(segments[0].shot_ids) || !segments[0].shot_ids.length) throw new Error("正式分段身份不唯一或无镜头");
    const ids = segments[0].shot_ids.map(str) as string[];
    if (ids.some(id => !id) || new Set(ids).size !== ids.length || ids.some(id => rows(source.shots).filter(shot => shot.id === id).length !== 1))
        throw new Error("正式镜头身份不唯一");
    return { segment: segments[0], ids };
}
function taskIsLive(db: InheritanceDb, projectId: string, nodeId: string, segmentId: string) {
    // Parent jobs may omit segment_id and have not yet bound a child. Fail closed while
    // any H3 task on this precise node is still active.
    return Boolean(db.db.prepare(`SELECT 1 FROM tasks WHERE project_id=? AND node_id=?
        AND (segment_id=? OR segment_id IS NULL OR segment_id='') AND status IN ('queued','running','awaiting_confirmation') LIMIT 1`)
        .get(projectId,nodeId,segmentId));
}
function destinationProof(db: InheritanceDb, dest: InheritanceDestination, targetEpisode = episode(db, dest.episodeId), historicalCandidate = false) {
    if (targetEpisode.canvasId !== dest.projectId) throw new Error("目标画布归属已变化");
    const formal = formalSegment(targetEpisode.source, dest.targetId);
    const target = segmentExecutionTargets(readOrderedNodes(db.db, dest.projectId), {kind:"episode",id:dest.episodeId},
        {targetIds:new Set([dest.targetId])}).get(dest.targetId);
    // Legacy permissive owner checks are insufficient for a new cross-episode grant.
    const meta = obj(target?.node.metadata);
    const matches = historicalCandidate ? rows(target?.clip.results).filter(row => row.storageKey === dest.storageKey && row.generationLogId === dest.generationLogId) : [];
    const take = historicalCandidate ? (matches.length === 1 ? matches[0] : undefined) : selectedH3Take(target?.clip);
    if (!target || target.nodeId !== dest.nodeId || target.segmentId !== dest.segmentId
        || meta.productionOwnerKind !== "episode" || meta.productionOwnerId !== dest.episodeId)
        throw new Error("目标分段没有唯一正式画布归属");
    if (!take || (!historicalCandidate && target.clip.resultStorageKey !== dest.storageKey) || take.generationLogId !== dest.generationLogId)
        throw new Error("目标当前选片或生成日志已变化");
    if (target.clip.firstPassReady === true || target.clip.status !== "success" || activeStatuses.has(str(target.clip.status))
        || taskIsLive(db,dest.projectId,dest.nodeId,dest.segmentId))
        throw new Error("目标分段生成尚未完成或正在执行");
    return { target, formal, take };
}
export function archiveProof(db: InheritanceDb, destination: InheritanceDestination, sourceEpisodeId: string, sourceVersion: number,
    originalOwnerMayStillHaveTarget = false, historicalCandidate = false) {
    const origin = episode(db,sourceEpisodeId,true), targetEpisode = episode(db,destination.episodeId);
    if (origin.dramaId !== targetEpisode.dramaId || (originalOwnerMayStillHaveTarget
        ? origin.id !== targetEpisode.id || origin.canvasId !== targetEpisode.canvasId
        : origin.id === targetEpisode.id || origin.canvasId === targetEpisode.canvasId))
        throw new Error("仅允许同剧目不同分集的正式历史继承");
    const { target, formal, take } = destinationProof(db, destination, targetEpisode, historicalCandidate);
    const historical = historicalSource(db,sourceEpisodeId,sourceVersion);
    const old = formalSegment(historical.source,destination.targetId);
    if (JSON.stringify(old.ids) !== JSON.stringify(formal.ids))
        throw new Error("目标与原正式历史 Clip 镜头身份或顺序不一致");
    if (!originalOwnerMayStillHaveTarget && rows(origin.source.segments).some(segment => segment.id === destination.targetId))
        throw new Error("原分集仍拥有相同正式 Clip，不能推断拆集关系");

    const log = db.getGenerationLog(destination.generationLogId);
    if (!log || log.projectId !== origin.canvasId || !log.nodeId || !log.segmentId || !log.runtimeTaskId || log.status !== "success")
        throw new Error("原始生成日志归属错误或尚未成功");
    // Source must terminate at its own native generation log, never another inheritance.
    const task = db.getTask(log.runtimeTaskId);
    if (!task || task.kind !== "canvas-video" || task.status !== "succeeded"
        || task.projectId !== origin.canvasId || task.nodeId !== log.nodeId || task.segmentId !== log.segmentId
        || taskIsLive(db,origin.canvasId,log.nodeId,log.segmentId))
        throw new Error("原始任务、日志归属不一致或仍在执行");
    const scope = obj(task.params.canvasBinding);
    if ([["projectId",log.projectId],["nodeId",log.nodeId],["segmentId",log.segmentId],["generationLogId",log.id]]
        .some(([field,expected]) => scope[field!] != null && scope[field!] !== expected)) throw new Error("原始任务绑定与日志冲突");
    if (take.taskId && take.taskId !== task.id && take.taskId !== task.parentTaskId && take.taskId !== task.params.parentTaskId)
        throw new Error("目标选片记录任务与原始日志冲突");

    const submission = obj(log.params.submission), snapshot = obj(submission.shotSnapshot);
    const targetClaims = [snapshot.targetId,obj(submission.numbering).segmentId].filter(x => x != null);
    if (targetClaims.some(id => id !== destination.targetId)) throw new Error("原始日志指向其他正式 Clip");
    const shots = rows(snapshot.shots);
    if (shots.length && JSON.stringify(shots.map(shot => shot.id)) !== JSON.stringify(old.ids))
        throw new Error("原始日志的历史镜头身份或顺序不一致");
    // Some old runs don't persist a full shot snapshot. Accept a matching immutable
    // historical release selection or a frozen generation plan with exact addresses;
    // a copied backup, display number, or just matching physical ID isn't authority.
    const release = db.db.prepare(`SELECT 1 FROM clip_release_selections WHERE episode_id=? AND version=? AND clip_id=?
        AND segment_id=? AND storage_key=? AND generation_log_id=? UNION ALL
        SELECT 1 FROM clip_video_versions WHERE episode_id=? AND version=? AND clip_id=? AND segment_id=? AND storage_key=?
         AND generation_log_id=? AND source IS NOT 'take' AND source_task_id='' LIMIT 1`)
        .get(sourceEpisodeId,sourceVersion,destination.targetId,log.segmentId,destination.storageKey,log.id,
            sourceEpisodeId,sourceVersion,destination.targetId,log.segmentId,destination.storageKey,log.id);
    const parentId = str(task.parentTaskId || task.params.parentTaskId || task.input.parentTaskId);
    const parent = parentId ? db.getTask(parentId) : null;
    const run = obj(parent?.input.runPlan), matches = rows(run.plans).filter(p => p.nodeId === log.nodeId && p.segmentId === log.segmentId);
    const frozenNodes = rows(obj(run.project).nodes).filter(n => n.id === log.nodeId);
    const frozenMeta = obj(frozenNodes[0]?.metadata), frozenClips = rows(frozenMeta.segments).filter(s => s.id === log.segmentId);
    const frozen = frozenClips[0];
    const parentExact = parent?.kind === "canvas-h3-run" && parent.projectId === origin.canvasId && run.version === 1
        && frozenNodes.length === 1 && frozenClips.length === 1 && matches.length === 1
        && frozenMeta.productionOwnerKind === "episode" && frozenMeta.productionOwnerId === sourceEpisodeId
        && obj(frozen.productionClipProjection).targetId === destination.targetId
        && str(frozen.sourceShotId) === old.ids.join("~");
    const direct = targetClaims.length > 0 && (shots.length > 0 || submission.shotSnapshotSourceHash === historical.sourceHash
        || submission.sourceHash === historical.sourceHash);
    if (!release && !direct && !parentExact) throw new Error("缺少原正式 Clip 与原始生成回执的独立关联证据");
    const outputs = [...(task.outputs || []), ...rows(obj(task.result).media)];
    const logged = log.outputs.filter(output => output.storageKey === destination.storageKey);
    const produced = outputs.filter(output => output.storageKey === destination.storageKey);
    if (logged.length !== 1 || !produced.length) throw new Error("归档视频不在原始任务及日志的共同输出中");
    const media = db.getMediaFile(destination.storageKey);
    const digest = media && selectedVideoArchiveDigest(media);
    const stat = media && statSync(media.filePath,{throwIfNoEntry:false});
    if (!media || !media.mimeType.startsWith("video/") || !stat || !stat.isFile() || stat.size !== media.bytes
        || !digest || !media.sha256 || digest !== media.sha256 || [...logged,...produced].some(output => output.sha256 && output.sha256 !== digest))
        throw new Error("原始视频归档文件缺失、损坏或摘要不一致");
    return {
        destination_episode_id: destination.episodeId, destination_project_id: destination.projectId,
        destination_node_id: target.nodeId, destination_segment_id: target.segmentId, destination_target_id: destination.targetId,
        source_episode_id: sourceEpisodeId, source_project_id: origin.canvasId, source_node_id: log.nodeId,
        source_segment_id: log.segmentId, source_target_id: destination.targetId, source_version: sourceVersion,
        storage_key: destination.storageKey, generation_log_id: log.id, source_task_id: task.id, sha256: digest,
    } satisfies Omit<InheritedClipRow,"created_at"|"operation_id">;
}

/** Receipt is permission to use the original immutable media, not a freshness
 * assertion or an exception from ownership checks. Recheck actual bytes and
 * the exact current selected destination; a later local take is never replaced. */
function verifyInheritedClip(db: InheritanceDb, destination: InheritanceDestination, historicalCandidate: boolean): InheritedClipRow | null {
    try {
        return withProjectRead(db.db, () => {
            const row = db.db.prepare(sql).get(...key(destination)) as InheritedClipRow | undefined;
            if (!row) return null;
            const verified = archiveProof(db,destination,row.source_episode_id,row.source_version,false,historicalCandidate);
            return Object.entries(verified).every(([field,value]) => row[field as keyof InheritedClipRow] === value) ? row : null;
        });
    } catch { return null; }
}

export function findVerifiedInheritedClip(db: InheritanceDb, destination: InheritanceDestination): InheritedClipRow | null {
    return verifyInheritedClip(db, destination, false);
}

/** A retained historical result is selectable only via its existing exact durable grant.
 * This does not verify the current selection or allow new inheritance claims. */
export function findVerifiedInheritedClipCandidate(db: InheritanceDb, destination: InheritanceDestination): InheritedClipRow | null {
    return verifyInheritedClip(db, destination, true);
}

export type PreviewEntry = { targetId:string; nodeId:string; segmentId:string; storageKey:string; generationLogId:string; status:"inheritable"|"already_verified"|"local"|"blocked"; reason?:string; sha256?:string };
type InheritanceRequest = {sourceEpisodeId:string; sourceVersion:number};
export type InheritancePreview = InheritanceRequest & {destinationEpisodeId:string; planHash:string; entries:PreviewEntry[]; inheritanceCount:number; blockedCount:number};
function buildPreview(db: InheritanceDb, destinationEpisodeId:string, input:InheritanceRequest) {
    const origin = episode(db,input.sourceEpisodeId,true), dest = episode(db,destinationEpisodeId);
    if (origin.id === dest.id || origin.dramaId !== dest.dramaId || origin.canvasId === dest.canvasId) throw new Error("仅允许同剧目不同分集的正式历史继承");
    const historical = historicalSource(db,origin.id,input.sourceVersion);
    const entries:PreviewEntry[] = [], candidates:Omit<InheritedClipRow,"operation_id"|"created_at">[] = [];
    const targets = segmentExecutionTargets(readOrderedNodes(db.db,dest.canvasId),{kind:"episode",id:dest.id});
    for (const segment of rows(dest.source.segments)) {
        const targetId = str(segment.id), target = targets.get(targetId);
        const take = selectedH3Take(target?.clip);
        const entry:PreviewEntry = {targetId,nodeId:str(target?.nodeId),segmentId:str(target?.segmentId),storageKey:str(target?.clip.resultStorageKey),generationLogId:str(take?.generationLogId),status:"blocked"};
        try {
            if (!target || !entry.storageKey) throw new Error("目标没有唯一已选归档视频");
            // Local regeneration is authoritative. Do not replace or bless it
            // with a historical source receipt (local verification has its own gate).
            const log = entry.generationLogId ? db.getGenerationLog(entry.generationLogId) : null;
            if (log?.projectId === dest.canvasId && log.nodeId === target.nodeId && log.segmentId === target.segmentId && log.status === "success") {
                destinationProof(db,{episodeId:dest.id,projectId:dest.canvasId,...entry});
                entry.status = "local";
            } else {
                const address = {episodeId:dest.id,projectId:dest.canvasId,...entry};
                if (findVerifiedInheritedClip(db,address)) entry.status = "already_verified";
                else {
                    const proof = archiveProof(db,address,origin.id,input.sourceVersion);
                    entry.status = "inheritable"; entry.sha256 = proof.sha256;
                    candidates.push(proof);
                }
            }
        } catch (error) { entry.reason = error instanceof Error ? error.message : String(error); }
        entries.push(entry);
    }
    if (!entries.length) throw new Error("目标制作稿没有正式分段");
    const preview = { ...input,destinationEpisodeId,entries,inheritanceCount:candidates.length,blockedCount:entries.filter(x=>x.status==="blocked").length,
        planHash:hash({input,destinationEpisodeId,originRevision:origin.revision,destinationRevision:dest.revision,sourceHash:historical.sourceHash,
            destinationCanvasRevision:readProjectHeader(db.db,dest.canvasId)?.revision,entries,candidates}) };
    return {preview,candidates};
}
export function previewMediaInheritance(db:InheritanceDb,destinationEpisodeId:string,input:InheritanceRequest):InheritancePreview {
    return withProjectRead(db.db,()=>buildPreview(db,destinationEpisodeId,input).preview);
}
export function applyMediaInheritance(db:InheritanceDb,destinationEpisodeId:string,input:InheritanceRequest & {expectedPlanHash:string;operationId:string}) {
    const requestHash = hash({destinationEpisodeId,...input});
    db.db.exec("BEGIN IMMEDIATE");
    try {
        const prior=db.db.prepare("SELECT operation_kind,episode_id,request_hash,result_json FROM episode_structure_operations WHERE operation_id=?").get(input.operationId);
        if(prior) {
            if (prior.operation_kind !== "inheritance" || prior.episode_id !== destinationEpisodeId || prior.request_hash !== requestHash)
                throw Object.assign(new Error("操作标识已被其他请求占用"),{code:"IDEMPOTENCY_CONFLICT"});
            db.db.exec("COMMIT");
            return {...JSON.parse(String(prior.result_json)),replayed:true};
        }
        const {preview,candidates}=buildPreview(db,destinationEpisodeId,{sourceEpisodeId:input.sourceEpisodeId,sourceVersion:input.sourceVersion});
        if (preview.planHash!==input.expectedPlanHash) throw Object.assign(new Error("继承预览已变化，请重新预览"),{code:"REVISION_CONFLICT"});
        if (preview.blockedCount) throw new Error("存在不可核验分段，未写入任何继承凭据");
        const createdAt=new Date().toISOString();
        for(const candidate of candidates) insertInheritance(db,candidate,input.operationId,createdAt);
        const result={...preview,applied:true,replayed:false};
        db.db.prepare("INSERT INTO episode_structure_operations VALUES(?,?,?,?,?,?)").run(input.operationId,"inheritance",destinationEpisodeId,requestHash,JSON.stringify(result),createdAt);
        db.db.exec("COMMIT"); return result;
    } catch (error) { if(db.db.isTransaction) db.db.exec("ROLLBACK"); throw error; }
}
export function insertInheritance(db:InheritanceDb, row:Omit<InheritedClipRow,"operation_id"|"created_at">,operationId:string,time:string) {
    db.db.prepare(`INSERT INTO clip_media_inheritances(destination_episode_id,destination_project_id,destination_node_id,destination_segment_id,
        destination_target_id,source_episode_id,source_project_id,source_node_id,source_segment_id,source_target_id,source_version,
        storage_key,generation_log_id,source_task_id,sha256,operation_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        row.destination_episode_id,row.destination_project_id,row.destination_node_id,row.destination_segment_id,row.destination_target_id,
        row.source_episode_id,row.source_project_id,row.source_node_id,row.source_segment_id,row.source_target_id,row.source_version,
        row.storage_key,row.generation_log_id,row.source_task_id,row.sha256,operationId,time);
}
