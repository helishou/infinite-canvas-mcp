import { existsSync as fsExists, statSync } from "node:fs";
import { selectedVideoArchiveDigest } from "../canvas/archived-media-digest.js";
import { promptWithoutOwnedStoryboardCues } from "@basketikun/canvas-agent/reference-contract";
import { selectedH3Take, takeSelectionEvidence } from "@basketikun/canvas-agent/runtime-fields";
/**
 * 逐clip成片真值链（只读画布 + 写 clip_video_versions）。
 *
 * 查证结论：episode_production_versions.snapshot_json 的 director.artifacts 里 h3 clip 只有
 * id/kind/targetId/prompt/sha256/sourceHash/status/references/receipt，没有任何成片 storageKey；
 * 快照里唯一的成片地址是整集 director.workflow.finalResource.storageKey。逐段成片真值只存在于
 * 画布节点 metadata.segments[].resultStorageKey（results[] 里带 storageKey/generationLogId），
 * 真实 mp4 归档在 media_files（duration_ms 为真值）。因此发布版本时按 clip 捕获画布当前段结果，
 * 按 (episode_id, version, clip_id) 落库，供版本对比逐 clip 判定成片是否更换。
 *
 * 本模块只认真实存在的值：storageKey 必须来自段结果，durationMs 必须来自 media_files；
 * 查不到就写 null，不按时间、标题或其它版本回填，不生成占位地址。
 */
import { H3RunPlanner, type H3SelectedOutputState } from "../canvas/h3-run-planner.js";
import { createStores } from "../stores/index.js";
import type { BackendDatabase } from "../db.js";
import { readOrderedNodes, withProjectRead } from "../stores/canvas-project-storage.js";
import { segmentExecutionTargets, type SegmentExecutionOwner } from "./segment-execution.js";

export type ClipVideoTruth = {
    /** 制作稿 clip 的稳定 ID = 画布段 productionClipProjection.targetId（无则段 ID）。 */
    clipId: string;
    /** 画布 H3 段 ID（真值所在位置）。 */
    segmentId: string;
    title: string;
    storageKey: string;
    /** media_files.duration_ms 的真实值；未归档为 null。 */
    durationMs: number | null;
    source: string | null;
    generationLogId: string | null;
    status: string | null;
    takeVersion?: number;
    takeSha256?: string;
    /** 画布段的输入变化标记，供列表在「是否当前集」两条数据路上得到一致的 finalStale；版本快照行没有该字段。 */
    inputOutdated?: boolean;
    outputState?: H3SelectedOutputState;
};

const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";

/** One snapshot for live video and prompt counts. The structured source takes
 * precedence over an obsolete projection, even when all Clips were removed. */
export function captureCanvasClipSummary(db: BackendDatabase, owner: SegmentExecutionOwner, verifyCurrent = false) {
    return withProjectRead(db.db, () => {
        const row = db.db.prepare(owner.kind === "episode"
            ? `SELECT e.canvas_id, p.draft_json FROM drama_episodes e
               LEFT JOIN episode_productions p ON p.episode_id=e.id WHERE e.id=?`
            : `SELECT c.id AS canvas_id, p.draft_json FROM canvas_projects c
               LEFT JOIN canvas_productions p ON p.project_id=c.id WHERE c.id=?`
        ).get(owner.id) as { canvas_id: string | null; draft_json: string | null } | undefined;
        const clipVideos: ClipVideoTruth[] = [];
        let promptReady = 0;
        if (!row?.canvas_id) return { clipVideos, promptReady };
        const draft = row.draft_json ? JSON.parse(row.draft_json) : null;
        const segments = draft?.director?.source?.segments;
        const groups = Array.isArray(segments) ? segments
            : Array.isArray(draft?.clipGroups) && draft.clipGroups.length ? draft.clipGroups : undefined;
        const targetIds = groups ? new Set<string>(groups.map((group: { id?: string }) => text(group?.id))) : undefined;
        if (targetIds?.size === 0) return { clipVideos, promptReady };
        const project = verifyCurrent ? db.getCanvasProject(row.canvas_id) : null;
        const targets = segmentExecutionTargets(project?.nodes ?? readOrderedNodes(db.db, row.canvas_id), owner, {
            targetIds, allowUnprojected: !Array.isArray(segments),
        });
        const evidence = project && [...targets.values()].some(t => t.clip.resultStorageKey)
            ? new Map(new H3RunPlanner(createStores(db)).selectedOutputStates(project).map(r => [JSON.stringify([r.nodeId, r.segmentId]), r.state])) : null;
        const duration = db.db.prepare("SELECT duration_ms,sha256 FROM media_files WHERE storage_key=?");
        for (const [clipId, { clip: segment, segmentId, nodeId }] of targets) {
            if (text(promptWithoutOwnedStoryboardCues(segment))) promptReady++;
            const storageKey = text(segment.resultStorageKey);
            if (!storageKey) continue;
            const media = duration.get(storageKey) as { duration_ms?: number | null; sha256?: string } | undefined;
            const chosen = selectedH3Take(segment);
            const generationLogId = text(chosen?.generationLogId);
            const proof = takeSelectionEvidence(chosen);
            const verifiedTake = owner.kind === "episode" && proof.takeVersion && media?.sha256 === proof.takeSha256
                && !!db.db.prepare("SELECT 1 FROM clip_video_versions WHERE episode_id=? AND clip_id=? AND kind='video' AND source='take' AND version=? AND storage_key=? AND (sha256='' OR sha256=?)")
                    .get(owner.id,clipId,proof.takeVersion,storageKey,proof.takeSha256 ?? "");
            clipVideos.push({
                clipId, segmentId, title: text(segment.title), storageKey,
                durationMs: typeof media?.duration_ms === "number" ? media.duration_ms : null,
                source: text(chosen?.source) || (generationLogId ? "generation" : null),
                generationLogId: generationLogId || null,
                ...(verifiedTake ? proof : {}),
                status: text(segment.status) || null,
                inputOutdated: segment.inputOutdated === true,
                ...(evidence ? { outputState: evidence.get(JSON.stringify([nodeId, segmentId])) ?? "unverified" } : {}),
            });
        }
        clipVideos.sort((a, b) => a.clipId.localeCompare(b.clipId));
        return { clipVideos, promptReady };
    });
}

export function captureCanvasClipVideos(db: BackendDatabase, episodeId: string): ClipVideoTruth[] {
    return captureCanvasClipSummary(db, { kind: "episode", id: episodeId }).clipVideos;
}

export function captureCanvasPromptReady(db: BackendDatabase, episodeId: string): number {
    return captureCanvasClipSummary(db, { kind: "episode", id: episodeId }).promptReady;
}

// Legacy releases have a nullable source; recordTake always writes 'take'.
// The physical primary key predates takes and does not include kind or source.
const releaseFilter = "kind='video' AND source IS NOT 'take' AND source_task_id=''";

/** Never overwrite an existing release or take. Return only newly captured rows. */
export function recordClipVideoVersions(db: BackendDatabase, episodeId: string, version: number, rows: ClipVideoTruth[], createdAt = new Date().toISOString()): number {
    const insert = db.db.prepare(`INSERT INTO clip_release_selections
        (episode_id, version, clip_id, segment_id, title, storage_key, duration_ms, source, generation_log_id, status, take_version, take_sha256, created_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (
            SELECT 1 FROM clip_video_versions WHERE episode_id=? AND version=? AND clip_id=? AND ${releaseFilter})
        ON CONFLICT(episode_id, version, clip_id) DO NOTHING`);
    let inserted = 0;
    for (const row of rows) {
        const result = insert.run(episodeId, version, row.clipId, row.segmentId, row.title, row.storageKey,
            row.durationMs, row.source, row.generationLogId, row.status, row.takeVersion ?? null, row.takeSha256 ?? null, createdAt, episodeId, version, row.clipId);
        inserted += Number(result.changes);
    }
    return inserted;
}

/** 影策式 take 版本：同一 owner 每次成功产物递增 version，task_id 重复不插行，adopt 只改当前采用标记。 */
export type TakeLineage = {
    kind: "audio_repair" | "manual_edit";
    sourceStorageKey: string;
    sourceSha256: string;
    operationId: string;
};
export type TakeInput = {
    episodeId: string;
    ownerId: string;
    kind: "video" | "final" | "cast";
    storageKey: string;
    taskId?: string;
    sha256?: string;
    title?: string;
    segmentId?: string;
    lineage?: TakeLineage;
    /** 实测时长（毫秒）；只有 provider/媒体归档给出的真实值才写，不按请求时长猜。 */
    durationMs?: number | null;
};

function verifyTakeLineage(db: Pick<BackendDatabase,"db">, input: TakeInput) {
    const lineage = input.lineage;
    if (!lineage) return null; // Legacy imported take, lineage unknown.
    if (input.kind!=="video" || lineage.sourceStorageKey===input.storageKey || !text(lineage.operationId)) throw new Error("后期版本需要原始片段与操作标识");
    const verifyMedia = (key:string, digest: string) => {
        const media = db.db.prepare("SELECT file_path,file_size,sha256 FROM media_files WHERE storage_key=? AND mime_type LIKE 'video/%'").get(key);
        const file = media && typeof media.file_path === "string" && statSync(media.file_path,{throwIfNoEntry:false});
        if (!media || !file || !file.isFile() || !file.size || file.size!==media.file_size || !digest || digest!==media.sha256 || selectedVideoArchiveDigest({filePath:String(media.file_path),sha256:digest})!==digest)
            throw new Error("后期版本来源或归档摘要无效");
    };
    verifyMedia(lineage.sourceStorageKey,lineage.sourceSha256);
    verifyMedia(input.storageKey,text(input.sha256));
    const knownTake = db.db.prepare(`SELECT 1 FROM clip_video_versions WHERE episode_id=? AND clip_id=? AND kind='video' AND source='take' AND storage_key=? AND sha256=?`)
        .get(input.episodeId,input.ownerId,lineage.sourceStorageKey,lineage.sourceSha256);
    const episode = db.db.prepare("SELECT canvas_id FROM drama_episodes WHERE id=?").get(input.episodeId);
    const target = episode?.canvas_id && segmentExecutionTargets(readOrderedNodes(db.db,String(episode.canvas_id)),{kind:"episode",id:input.episodeId},{targetIds:new Set([input.ownerId])}).get(input.ownerId);
    if (!knownTake && (!target || target.clip.resultStorageKey!==lineage.sourceStorageKey)) throw new Error("后期来源不属于本段当前选片或已登记版本");
    return {kind:lineage.kind,sourceStorageKey:lineage.sourceStorageKey,sourceSha256:lineage.sourceSha256,operationId:lineage.operationId};
}

export function recordTake(db: Pick<BackendDatabase, "db">, input: TakeInput): { version: number; inserted: boolean } {
    const now = new Date().toISOString();
    const taskId = text(input.taskId);
    if (taskId || input.lineage) {
        const prior = db.db.prepare(
            `SELECT version,storage_key,sha256,provenance_json FROM clip_video_versions WHERE episode_id=? AND clip_id=? AND kind=? AND source='take' AND (${taskId ? "source_task_id=?" : "json_extract(provenance_json,'$.operationId')=?"}) ORDER BY version DESC LIMIT 1`
        ).get(input.episodeId, input.ownerId, input.kind, taskId || input.lineage!.operationId) as {version:number;storage_key:string;sha256:string;provenance_json:string|null} | undefined;
        if (prior) {
            if (prior.storage_key!==input.storageKey || (input.sha256 && prior.sha256!==input.sha256)
                || (input.lineage && prior.provenance_json!==JSON.stringify({kind:input.lineage.kind,sourceStorageKey:input.lineage.sourceStorageKey,sourceSha256:input.lineage.sourceSha256,operationId:input.lineage.operationId}))) throw new Error("同一 take 任务标识的归档或来源已变更");
            return { version: Number(prior.version), inserted: false };
        }
    }
    const provenance = verifyTakeLineage(db,input);
    // Reserve the next unoccupied physical key, including historical releases.
    const max = db.db.prepare(
        "SELECT COALESCE(MAX(version), 0) AS v FROM clip_video_versions WHERE episode_id=? AND clip_id=?"
    ).get(input.episodeId, input.ownerId) as { v: number };
    const version = Number(max.v) + 1;
    db.db.prepare(`INSERT INTO clip_video_versions
        (episode_id, version, clip_id, segment_id, title, storage_key, duration_ms, source, generation_log_id, status, kind, adopted, sha256, source_task_id, provenance_json, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(input.episodeId, version, input.ownerId, text(input.segmentId), text(input.title), input.storageKey,
            typeof input.durationMs === "number" && Number.isFinite(input.durationMs) ? input.durationMs : null,
            "take", null, "ready", input.kind, 0, text(input.sha256), taskId, provenance ? JSON.stringify(provenance):null, now, now);
    return { version, inserted: true };
}

/** 读某 owner 的全部版本；adopted=1 是当前采用，其余为历史（不删除，可随时切回）。 */
export function listTakes(db: BackendDatabase, episodeId: string, ownerId: string, kind: TakeInput["kind"]): Array<Record<string, unknown>> {
    return db.db.prepare(`SELECT version, storage_key, duration_ms, source_task_id, sha256, adopted, provenance_json, created_at FROM clip_video_versions
        WHERE episode_id=? AND clip_id=? AND kind=? AND source='take' ORDER BY version DESC`)
        .all(episodeId, ownerId, kind) as Array<Record<string, unknown>>;
}

/** 采用指定版本：同 owner+kind 的其它版本清 adopted，选中的置 1。返回是否命中该版本。 */
export function adoptTake(db: BackendDatabase, episodeId: string, ownerId: string, kind: TakeInput["kind"], version: number): boolean {
    const found = db.db.prepare("SELECT 1 FROM clip_video_versions WHERE episode_id=? AND clip_id=? AND kind=? AND source='take' AND version=?")
        .get(episodeId, ownerId, kind, version);
    if (!found) return false;
    const now = new Date().toISOString();
    db.db.exec("BEGIN");
    try {
        db.db.prepare("UPDATE clip_video_versions SET adopted=0, updated_at=? WHERE episode_id=? AND clip_id=? AND kind=? AND source='take'")
            .run(now, episodeId, ownerId, kind);
        db.db.prepare("UPDATE clip_video_versions SET adopted=1, updated_at=? WHERE episode_id=? AND clip_id=? AND kind=? AND source='take' AND version=?")
            .run(now, episodeId, ownerId, kind, version);
        db.db.exec("COMMIT");
    } catch (error) {
        db.db.exec("ROLLBACK");
        throw error;
    }
    return true;
}

/** 采纳一个已归档的修正版 take（如局部音轨修正）作为该 Clip 的正式选片。
 * 正式选片真值在画布 resultStorageKey，take 版本库的 adopted 标记不会自动被合成读取，
 * 因此采纳时必须按现有 update_h3_segment 操作回写画布；随后由既有合成触发器重新合成。 */
export function adoptTakeAsCanvasSelection(
    db: BackendDatabase, input: { episodeId: string; ownerId: string; kind: "video" | "final" | "cast"; version: number },
): { storageKey: string; nodeId: string; segmentId: string; changed: boolean } {
    const row = db.db.prepare(`SELECT storage_key,sha256,duration_ms,segment_id,source_task_id,title
        FROM clip_video_versions WHERE episode_id=? AND clip_id=? AND kind=? AND source='take' AND version=?`)
        .get(input.episodeId, input.ownerId, input.kind, input.version) as Record<string, unknown> | undefined;
    if (!row) throw new Error("版本不存在");
    const storageKey = text(row.storage_key);
    const media = db.getMediaFile(storageKey);
    if (!media || !media.mimeType.startsWith("video/") || !fsExists(media.filePath)) throw new Error("该版本归档视频不可用");
    const stat = statSync(media.filePath);
    if (!stat.isFile() || stat.size <= 0 || stat.size !== media.bytes || (text(row.sha256) && text(row.sha256) !== media.sha256)
        || !media.sha256 || selectedVideoArchiveDigest(media) !== media.sha256) throw new Error("该版本归档视频摘要与字节数已变化");
    const episode = db.getDramaEpisode(input.episodeId);
    if (!episode?.canvasId) throw new Error("分集画布不存在");
    const target = segmentExecutionTargets(readOrderedNodes(db.db, episode.canvasId),
        { kind: "episode", id: input.episodeId }, { targetIds: new Set([input.ownerId]) }).get(input.ownerId);
    if (!target) throw new Error("该 Clip 不在当前正式分镜中");
    const evidence = takeSelectionEvidence(selectedH3Take(target.clip));
    const alreadySelected = target.clip.resultStorageKey === storageKey && evidence.takeVersion === input.version && evidence.takeSha256 === media.sha256;
    if (input.kind !== "video" || alreadySelected) {
        if (!adoptTake(db, input.episodeId, input.ownerId, input.kind, input.version)) throw new Error("版本不存在");
        return { storageKey, nodeId: target.nodeId, segmentId: target.segmentId, changed: false };
    }
    // Adopt marker follows the authoritative canvas operation; a failed write cannot change the marker.
    const url = `/media/${encodeURIComponent(storageKey)}`;
    const project = db.getCanvasProject(episode.canvasId);
    db.applyCanvasProjectOperations(episode.canvasId, Number(project?.revision || 0), [{
        type: "update_h3_segment", nodeId: target.nodeId, segmentId: target.segmentId,
        patch: {
            result: url, resultStorageKey: storageKey, results: [
                ...(Array.isArray(target.clip.results) ? target.clip.results.filter(item => item?.storageKey !== storageKey) : []),
                { url, storageKey, mimeType: media.mimeType }],
            status: "success", progress: 1, generationLogId: "", errorDetails: "",
            archivedResultOrigin: { storageKey, taskId: text(row.source_task_id), sha256: media.sha256, source: "take", adoptedVersion: input.version },
        },
    }], { runtimeWrite: true, source: { kind: "system", clientId: "production:adopt-take", label: "采纳已归档的段级修正版本" } });
    if (!adoptTake(db, input.episodeId, input.ownerId, input.kind, input.version)) throw new Error("版本不存在");
    return { storageKey, nodeId: target.nodeId, segmentId: target.segmentId, changed: true };
}

const rowToTruth = (row: Record<string, unknown>): ClipVideoTruth => ({
    clipId: text(row.clip_id), segmentId: text(row.segment_id), title: text(row.title),
    storageKey: text(row.storage_key),
    durationMs: typeof row.duration_ms === "number" ? row.duration_ms : null,
    source: typeof row.source === "string" ? row.source : null,
    generationLogId: typeof row.generation_log_id === "string" ? row.generation_log_id : null,
    status: typeof row.status === "string" ? row.status : null,
    ...(typeof row.take_version === "number" && text(row.take_sha256) ? {takeVersion: row.take_version, takeSha256: text(row.take_sha256)} : {}),
});

/** 读指定版本已记录的逐clip成片真值；没有记录返回空数组（旧版本诚实显示「无记录」）。 */
export function readClipVideoVersions(db: BackendDatabase, episodeId: string, versions: number[]): Map<number, ClipVideoTruth[]> {
    const result = new Map<number, ClipVideoTruth[]>();
    for (const version of versions) result.set(version, []);
    if (!versions.length) return result;
    const placeholders = versions.map(() => "?").join(",");
    const rows = db.db.prepare(`SELECT version, clip_id, segment_id, title, storage_key, duration_ms, source, generation_log_id, status, take_version,take_sha256
        FROM (SELECT episode_id,version,clip_id,segment_id,title,storage_key,duration_ms,source,generation_log_id,status,NULL AS take_version,NULL AS take_sha256 FROM clip_video_versions WHERE ${releaseFilter}
        UNION ALL SELECT episode_id,version,clip_id,segment_id,title,storage_key,duration_ms,source,generation_log_id,status,take_version,take_sha256 FROM clip_release_selections) WHERE episode_id=? AND version IN (${placeholders}) ORDER BY clip_id`)
        .all(episodeId, ...versions) as Array<Record<string, unknown> & { version: number }>;
    for (const row of rows) result.get(row.version)?.push(rowToTruth(row));
    // Only a frozen, non-stale final manifest with exact IDs and matching existing
    // release rows can recover missing historical slots. Never read current canvas
    // or assume a take's numeric version is a publication number.
    const hasVersions = db.db.prepare("SELECT 1 FROM sqlite_master WHERE name='episode_production_versions'").get();
    if (hasVersions) for (const version of new Set(versions)) {
        const release = db.db.prepare("SELECT snapshot_json,created_at FROM episode_production_versions WHERE episode_id=? AND version=?")
            .get(episodeId,version) as {snapshot_json:string;created_at:string} | undefined;
        if (!release) continue;
        try {
            const snapshot = JSON.parse(release.snapshot_json);
            const final = snapshot?.director?.workflow?.finalResource;
            const manifest = final?.clipManifest;
            const groups = snapshot?.director?.source?.segments ?? snapshot?.clipGroups;
            const existing = result.get(version)!;
            if (db.db.prepare("SELECT 1 FROM clip_release_selections WHERE episode_id=? AND version=? LIMIT 1").get(episodeId,version)) continue;
            if (!existing.length || !final?.storageKey || final.stale !== false || manifest?.version !== 1 || !Array.isArray(manifest.clips)
                || !Array.isArray(groups) || groups.length !== manifest.clips.length || !groups.length
                || new Set(groups.map((group:Record<string,unknown>)=>text(group.id))).size !== groups.length
                || manifest.clips.some((clip:Record<string,unknown>,index:number)=>!text(clip.targetId) || clip.targetId !== groups[index]?.id
                    || !text(clip.nodeId) || !text(clip.segmentId) || !text(clip.storageKey))
                || existing.some(row=>!manifest.clips.some((clip:Record<string,unknown>)=>clip.targetId===row.clipId && clip.segmentId===row.segmentId && clip.storageKey===row.storageKey))) continue;
            for (const clip of manifest.clips) {
                if (existing.some(row=>row.clipId===clip.targetId)) continue;
                const media = db.db.prepare("SELECT duration_ms,sha256 FROM media_files WHERE storage_key=? AND mime_type LIKE 'video/%'").get(clip.storageKey);
                // The manifest itself is exact assembly provenance, even if the
                // original generation log was absent. An optional matching take
                // is reported only when uniquely supported by stored digest.
                const takes = db.db.prepare(`SELECT version,sha256 FROM clip_video_versions WHERE episode_id=? AND clip_id=? AND kind='video' AND source='take'
                    AND storage_key=? AND sha256<>'' AND sha256=? AND created_at<=?`).all(episodeId,clip.targetId,clip.storageKey,media?.sha256 ?? "",release.created_at);
                const take = takes.length===1 ? takes[0] : undefined;
                existing.push({clipId:clip.targetId,segmentId:clip.segmentId,title:text(groups.find((group:Record<string,unknown>)=>group.id===clip.targetId)?.title), storageKey:clip.storageKey,
                    durationMs:typeof media?.duration_ms==="number"?media.duration_ms:null,source:"assembly_manifest",generationLogId:text(clip.generationLogId)||null,status:null,
                    ...(take && typeof take.version==="number" ? {takeVersion:take.version,takeSha256:text(take.sha256)} : {})});
            }
            existing.sort((a,b)=>a.clipId.localeCompare(b.clipId));
        } catch { /* malformed or incomplete old history remains unverified */ }
    }
    return result;
}

/** 该集各版本已记录的逐clip成片条数（给版本列表显示，不推断历史缺失的记录）。 */
export function countClipVideoVersions(db: BackendDatabase, episodeId: string): Map<number, number> {
    const rows = db.db.prepare(`SELECT version, COUNT(*) AS count FROM (SELECT episode_id,version,clip_id FROM clip_video_versions WHERE ${releaseFilter} UNION SELECT episode_id,version,clip_id FROM clip_release_selections) WHERE episode_id=? GROUP BY version`)
        .all(episodeId) as Array<{ version: number; count: number }>;
    const counts = new Map(rows.map((row) => [row.version, Number(row.count)]));
    if (db.db.prepare("SELECT 1 FROM sqlite_master WHERE name='episode_production_versions'").get()) {
        const releases = db.db.prepare("SELECT version FROM episode_production_versions WHERE episode_id=?").all(episodeId) as {version:number}[];
        for (const [v, records] of readClipVideoVersions(db,episodeId,releases.map(row=>row.version))) if (records.length) counts.set(v,records.length);
    }
    return counts;
}
