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
import type { BackendDatabase } from "../db.js";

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
    /** 画布段的输入变化标记，供列表在「是否当前集」两条数据路上得到一致的 finalStale；版本快照行没有该字段。 */
    inputOutdated?: boolean;
};

const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";

/**
 * 逐集「已写好提示词的段数」真值。prompt 只存在于画布 H3 段（metadata.segments[].prompt），
 * 制作稿 draft.director.source.segments 上没有该字段，用它当分子会永远得到 0。
 * 只数当前制作稿仍引用的 clip（按 productionClipProjection.targetId 对齐），改编后画布残留的旧段不算。
 */
export function captureCanvasPromptReady(db: BackendDatabase, episodeId: string): number {
    const episode = db.db.prepare("SELECT canvas_id FROM drama_episodes WHERE id=?").get(episodeId) as { canvas_id?: string } | undefined;
    const canvasId = text(episode?.canvas_id);
    if (!canvasId) return 0;
    let currentIds: Set<string> | null = null;
    const prod = db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get(episodeId) as { draft_json?: string } | undefined;
    try {
        const draft = prod?.draft_json ? JSON.parse(prod.draft_json) as Record<string, any> : null;
        const groups = Array.isArray(draft?.clipGroups) ? draft.clipGroups : (Array.isArray(draft?.director?.source?.segments) ? draft.director.source.segments : []);
        if (Array.isArray(groups) && groups.length) currentIds = new Set(groups.map((g: any) => String(g?.id || "")));
    } catch { /* 草稿不可读时不限制集合 */ }
    const ready = new Set<string>();
    for (const row of db.db.prepare("SELECT node_json FROM canvas_nodes WHERE project_id=?").all(canvasId) as Array<{ node_json: string }>) {
        let node: Record<string, unknown>;
        try { node = JSON.parse(row.node_json) as Record<string, unknown>; }
        catch { continue; }
        const metadata = node.metadata && typeof node.metadata === "object" ? node.metadata as Record<string, unknown> : {};
        for (const raw of (Array.isArray(metadata.segments) ? metadata.segments : [])) {
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
            const segment = raw as Record<string, unknown>;
            if (!text(segment.prompt)) continue;
            const projection = segment.productionClipProjection && typeof segment.productionClipProjection === "object"
                ? segment.productionClipProjection as Record<string, unknown> : {};
            const clipId = text(projection.targetId) || text(segment.id);
            if (!clipId || (currentIds && !currentIds.has(clipId))) continue;
            ready.add(clipId);
        }
    }
    return ready.size;
}

/**
 * 捕获该集当前画布所有 H3 段的成片真值。按 clipId 去重（同一 clip 可能落多个 H3 节点），
 * 优先保留带 generationLogId 的结果；全部只读，不修改画布。
 */
export function captureCanvasClipVideos(db: BackendDatabase, episodeId: string): ClipVideoTruth[] {
    const episode = db.db.prepare("SELECT canvas_id FROM drama_episodes WHERE id=?").get(episodeId) as { canvas_id?: string } | undefined;
    const canvasId = text(episode?.canvas_id);
    if (!canvasId) return [];
    const nodeRows = db.db.prepare("SELECT node_json FROM canvas_nodes WHERE project_id=?").all(canvasId) as Array<{ node_json: string }>;
    const found = new Map<string, ClipVideoTruth>();
    for (const nodeRow of nodeRows) {
        let node: Record<string, unknown>;
        try { node = JSON.parse(nodeRow.node_json) as Record<string, unknown>; }
        catch { continue; }
        const metadata = node.metadata && typeof node.metadata === "object" ? node.metadata as Record<string, unknown> : {};
        const segments = Array.isArray(metadata.segments) ? metadata.segments : [];
        for (const raw of segments) {
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
            const segment = raw as Record<string, unknown>;
            const storageKey = text(segment.resultStorageKey);
            if (!storageKey) continue;
            const projection = segment.productionClipProjection && typeof segment.productionClipProjection === "object"
                ? segment.productionClipProjection as Record<string, unknown> : {};
            const clipId = text(projection.targetId) || text(segment.id);
            if (!clipId) continue;
            const media = db.db.prepare("SELECT duration_ms FROM media_files WHERE storage_key=?").get(storageKey) as { duration_ms?: number | null } | undefined;
            const results = Array.isArray(segment.results) ? segment.results.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object") : [];
            const chosen = results.find((item) => text(item.storageKey) === storageKey) ?? null;
            const generationLogId = text(chosen?.generationLogId);
            const truth: ClipVideoTruth = {
                clipId,
                segmentId: text(segment.id),
                title: text(segment.title),
                storageKey,
                durationMs: typeof media?.duration_ms === "number" ? media.duration_ms : null,
                source: text(chosen?.source) || (generationLogId ? "generation" : null),
                generationLogId: generationLogId || null,
                status: text(segment.status) || null,
                inputOutdated: segment.inputOutdated === true,
            };
            const previous = found.get(clipId);
            if (!previous || (!previous.generationLogId && truth.generationLogId)) found.set(clipId, truth);
        }
    }
    return [...found.values()].sort((a, b) => a.clipId.localeCompare(b.clipId));
}

/** 发布版本时把捕获到的逐clip成片真值按版本落库；同版本重复写入为幂等 upsert。 */
export function recordClipVideoVersions(db: BackendDatabase, episodeId: string, version: number, rows: ClipVideoTruth[], createdAt = new Date().toISOString()): number {
    const upsert = db.db.prepare(`INSERT INTO clip_video_versions
        (episode_id, version, clip_id, segment_id, title, storage_key, duration_ms, source, generation_log_id, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(episode_id, version, clip_id) DO UPDATE SET
            segment_id=excluded.segment_id, title=excluded.title, storage_key=excluded.storage_key,
            duration_ms=excluded.duration_ms, source=excluded.source, generation_log_id=excluded.generation_log_id,
            status=excluded.status, updated_at=excluded.updated_at`);
    for (const row of rows) {
        upsert.run(episodeId, version, row.clipId, row.segmentId, row.title, row.storageKey,
            row.durationMs, row.source, row.generationLogId, row.status, createdAt, createdAt);
    }
    return rows.length;
}

/** 影策式 take 版本：同一 owner 每次成功产物递增 version，task_id 重复不插行，adopt 只改当前采用标记。 */
export type TakeInput = {
    episodeId: string;
    ownerId: string;
    kind: "video" | "final" | "cast";
    storageKey: string;
    taskId?: string;
    sha256?: string;
    title?: string;
    segmentId?: string;
    /** 实测时长（毫秒）；只有 provider/媒体归档给出的真实值才写，不按请求时长猜。 */
    durationMs?: number | null;
};

export function recordTake(db: BackendDatabase, input: TakeInput): { version: number; inserted: boolean } {
    const now = new Date().toISOString();
    const taskId = text(input.taskId);
    if (taskId) {
        const prior = db.db.prepare(
            "SELECT version FROM clip_video_versions WHERE episode_id=? AND clip_id=? AND kind=? AND source_task_id=? ORDER BY version DESC LIMIT 1"
        ).get(input.episodeId, input.ownerId, input.kind, taskId) as { version: number } | undefined;
        if (prior) return { version: Number(prior.version), inserted: false };
    }
    const max = db.db.prepare(
        "SELECT COALESCE(MAX(version), 0) AS v FROM clip_video_versions WHERE episode_id=? AND clip_id=? AND kind=?"
    ).get(input.episodeId, input.ownerId, input.kind) as { v: number };
    const version = Number(max.v) + 1;
    db.db.prepare(`INSERT INTO clip_video_versions
        (episode_id, version, clip_id, segment_id, title, storage_key, duration_ms, source, generation_log_id, status, kind, adopted, sha256, source_task_id, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(input.episodeId, version, input.ownerId, text(input.segmentId), text(input.title), input.storageKey,
            typeof input.durationMs === "number" && Number.isFinite(input.durationMs) ? input.durationMs : null,
            "take", null, "ready", input.kind, 0, text(input.sha256), taskId, now, now);
    return { version, inserted: true };
}

/** 读某 owner 的全部版本；adopted=1 是当前采用，其余为历史（不删除，可随时切回）。 */
export function listTakes(db: BackendDatabase, episodeId: string, ownerId: string, kind: TakeInput["kind"]): Array<Record<string, unknown>> {
    return db.db.prepare(`SELECT version, storage_key, duration_ms, source_task_id, sha256, adopted, created_at FROM clip_video_versions
        WHERE episode_id=? AND clip_id=? AND kind=? ORDER BY version DESC`)
        .all(episodeId, ownerId, kind) as Array<Record<string, unknown>>;
}

/** 采用指定版本：同 owner+kind 的其它版本清 adopted，选中的置 1。返回是否命中该版本。 */
export function adoptTake(db: BackendDatabase, episodeId: string, ownerId: string, kind: TakeInput["kind"], version: number): boolean {
    const found = db.db.prepare("SELECT 1 FROM clip_video_versions WHERE episode_id=? AND clip_id=? AND kind=? AND version=?")
        .get(episodeId, ownerId, kind, version);
    if (!found) return false;
    const now = new Date().toISOString();
    db.db.exec("BEGIN");
    try {
        db.db.prepare("UPDATE clip_video_versions SET adopted=0, updated_at=? WHERE episode_id=? AND clip_id=? AND kind=?")
            .run(now, episodeId, ownerId, kind);
        db.db.prepare("UPDATE clip_video_versions SET adopted=1, updated_at=? WHERE episode_id=? AND clip_id=? AND kind=? AND version=?")
            .run(now, episodeId, ownerId, kind, version);
        db.db.exec("COMMIT");
    } catch (error) {
        db.db.exec("ROLLBACK");
        throw error;
    }
    return true;
}

const rowToTruth = (row: Record<string, unknown>): ClipVideoTruth => ({
    clipId: text(row.clip_id), segmentId: text(row.segment_id), title: text(row.title),
    storageKey: text(row.storage_key),
    durationMs: typeof row.duration_ms === "number" ? row.duration_ms : null,
    source: typeof row.source === "string" ? row.source : null,
    generationLogId: typeof row.generation_log_id === "string" ? row.generation_log_id : null,
    status: typeof row.status === "string" ? row.status : null,
});

/** 读指定版本已记录的逐clip成片真值；没有记录返回空数组（旧版本诚实显示「无记录」）。 */
export function readClipVideoVersions(db: BackendDatabase, episodeId: string, versions: number[]): Map<number, ClipVideoTruth[]> {
    const result = new Map<number, ClipVideoTruth[]>();
    for (const version of versions) result.set(version, []);
    if (!versions.length) return result;
    const placeholders = versions.map(() => "?").join(",");
    const rows = db.db.prepare(`SELECT version, clip_id, segment_id, title, storage_key, duration_ms, source, generation_log_id, status
        FROM clip_video_versions WHERE episode_id=? AND version IN (${placeholders}) ORDER BY clip_id`)
        .all(episodeId, ...versions) as Array<Record<string, unknown> & { version: number }>;
    for (const row of rows) result.get(row.version)?.push(rowToTruth(row));
    return result;
}

/** 该集各版本已记录的逐clip成片条数（给版本列表显示，不推断历史缺失的记录）。 */
export function countClipVideoVersions(db: BackendDatabase, episodeId: string): Map<number, number> {
    const rows = db.db.prepare("SELECT version, COUNT(*) AS count FROM clip_video_versions WHERE episode_id=? GROUP BY version")
        .all(episodeId) as Array<{ version: number; count: number }>;
    return new Map(rows.map((row) => [row.version, Number(row.count)]));
}
