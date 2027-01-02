import type { BackendDatabase } from "../db.js";
import { decodeStoredJson } from "../json-storage.js";
import { withProjectRead } from "../stores/canvas-project-storage.js";

type Row = Record<string, any>;
const obj = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const nonnegative = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && !!item) : [];
const kindOf = (task: Row) => {
    if (task.kind === "video-concat") return "compose";
    if (task.kind === "canvas-h3-run" || task.kind === "canvas-video" || String(task.kind).startsWith("video:")) return "video";
    if (task.kind === "canvas-image" || String(task.kind).startsWith("image:")) return "image";
    if (task.kind === "canvas-text" || task.kind === "canvas-browser-script" && task.input?.mode === "text") return "text";
    return undefined;
};
function metric(values: Array<number | null>) {
    const known = values.filter((value): value is number => value !== null);
    return { value: known.length === values.length ? known.reduce((sum, n) => sum + n, 0) : null,
        knownSubtotal: known.reduce((sum, n) => sum + n, 0), measured: known.length, unknown: values.length - known.length };
}
function usage(task: Row, fields: string[], cached = false) {
    // Only explicit provider-returned fields are actual usage; pipeline budget log
    // costSource=pipeline may be estimated, so is deliberately not included.
    for (const row of [obj(task.result?.usage), obj(task.result?.usageResponse)]) {
        const source = cached ? obj(row.prompt_tokens_details || row.input_tokens_details) : row;
        for (const key of fields) {
            const value = nonnegative(source[key]); if (value !== null) return value;
        }
    }
    return null;
}
function terminalDuration(task: Row) {
    if (!["succeeded", "failed", "cancelled"].includes(task.status)) return null;
    const ms = Date.parse(task.updatedAt) - Date.parse(task.createdAt);
    return nonnegative(ms);
}

/** Read-only, exact-episode attribution. Historical data may have lost task IDs;
 * never present the surviving subset as complete historical billing. */
export function readEpisodeProductionCost(db: BackendDatabase, dramaId: string, episodeId: string) {
    return withProjectRead(db.db, () => {
        const episode = db.getDramaEpisode(episodeId);
        if (!episode || episode.dramaId !== dramaId) throw new Error("EPISODE_DRAMA_MISMATCH: 分集不存在或不属于该剧目");
        const ids = new Set<string>();
        const add = (id: unknown) => { if (typeof id === "string" && id) ids.add(id); };
        const jobs = db.db.prepare("SELECT task_id,payload_json,attempts_json FROM drama_pipeline_jobs WHERE drama_id=? AND episode_id=?").all(dramaId, episodeId);
        for (const job of jobs) {
            add(job.task_id);
            const payload = obj(decodeStoredJson(job.payload_json));
            add(payload.recoveryTaskId);
            strings(payload.costTaskIds).forEach(add);
            const attempts = decodeStoredJson<unknown>(job.attempts_json);
            if (Array.isArray(attempts)) for (const attempt of attempts) add(obj(obj(attempt).result).taskId);
        }
        for (const row of db.db.prepare("SELECT task_id FROM production_task_bindings WHERE owner_kind='episode' AND owner_id=? UNION SELECT task_id FROM local_asset_image_intents WHERE drama_id=? AND episode_id=?").all(episodeId, dramaId, episodeId)) add(row.task_id);
        if (episode.canvasId) {
            for (const row of db.db.prepare("SELECT id FROM tasks WHERE project_id=? UNION SELECT runtime_task_id AS id FROM generation_logs WHERE project_id=?").all(episode.canvasId, episode.canvasId)) add(row.id);
        }
        // Automatic recompose tasks use the exact stable episode ID and an immutable
        // input digest. Avoid LIKE wildcard semantics on arbitrary episode IDs.
        const prefix = "final-recompose-" + episodeId + "-";
        for (const row of db.db.prepare("SELECT id FROM tasks WHERE kind='video-concat' AND substr(id,1,?)=? AND length(id)=?").all(prefix.length,prefix,prefix.length+24)) {
            if (/^[a-f0-9]{24}$/.test(String(row.id).slice(prefix.length))) add(row.id);
        }
        // Frozen episode publication snapshots retain successful final receipts.
        const draftRow = db.db.prepare("SELECT draft_json,published_json,published_version FROM episode_productions WHERE episode_id=?").get(episodeId);
        const snapshots = db.db.prepare("SELECT snapshot_json FROM episode_production_versions WHERE episode_id=?").all(episodeId);
        const finalOf = (raw: unknown) => raw ? obj(obj(decodeStoredJson(raw)).director?.workflow?.finalResource) : {};
        for (const raw of [draftRow?.draft_json, draftRow?.published_json, ...snapshots.map(row=>row.snapshot_json)]) add(finalOf(raw).taskId);
        const final = finalOf(draftRow?.draft_json);
        const tasks = new Map<string, Row>(), missing = new Set<string>(), foreign = new Set<string>();
        // Shared image tasks may be used by several episodes. Their expense is not
        // independently attributable; leave shared project tasks outside this total.
        const ownerOk = (task: Row) => !task.projectId || task.projectId === episode.canvasId;
        for (const id of ids) {
            const task = db.getTask(id);
            if (!task) { missing.add(id); continue; }
            if (!ownerOk(task)) { foreign.add(id); continue; }
            tasks.set(id, task);
        }
        // Child requests often repeat parent receipts. Group each observed logical
        // task by exact parent identity, never add the parent and child costs.
        for (const task of [...tasks.values()]) {
            const seen = new Set([task.id]); let current = task;
            while (typeof current.parentTaskId === "string" && !seen.has(current.parentTaskId)) {
                seen.add(current.parentTaskId);
                const parent = db.getTask(current.parentTaskId);
                if (!parent || !ownerOk(parent) || kindOf(parent) !== kindOf(task)) break;
                tasks.set(parent.id,parent); current = parent;
            }
        }
        const roots = [...tasks.values()].filter(task => !tasks.has(task.parentTaskId) || kindOf(tasks.get(task.parentTaskId)!) !== kindOf(task));
        const unresolvedParentCount = [...tasks.values()].filter(task => task.parentTaskId && !tasks.has(task.parentTaskId)).length;
        const kinds = ["text","image","video","compose"] as const;
        const stages = Object.fromEntries(kinds.map(kind => {
            const rows = roots.filter(task => kindOf(task) === kind);
            return [kind,{ recordedTasks: rows.length, succeeded: rows.filter(t=>t.status==="succeeded").length,
                failed: rows.filter(t=>t.status==="failed").length, cancelled: rows.filter(t=>t.status==="cancelled").length,
                active: rows.filter(t=>["queued","running","awaiting_confirmation"].includes(t.status)).length,
                observedElapsedMs: metric(rows.map(terminalDuration)) }];
        }));
        const textTasks = roots.filter(task => kindOf(task) === "text");
        const billable = roots.filter(t => ["text","image","video"].includes(kindOf(t) || ""));
        const finalKey = typeof final.storageKey === "string" && final.storageKey ? final.storageKey : episode.finalResource || null;
        const media = finalKey ? db.getMediaFile(finalKey) : null;
        return { schemaVersion: 1, dramaId, episodeId, title: episode.title, readOnly: true,
            scope: "retained_exact_episode_receipts", historicalCoverage: "partial_or_unknown",
            stages, observedElapsedMs: metric(roots.filter(t=>kindOf(t)).map(terminalDuration)),
            tokens: { input: metric(textTasks.map(t=>usage(t,["prompt_tokens","input_tokens","inputTokens"]))),
                output: metric(textTasks.map(t=>usage(t,["completion_tokens","output_tokens","outputTokens"]))),
                cachedInput: metric(textTasks.map(t=>usage(t,["cached_tokens"],true))) },
            observedChargedMicrocredits: metric(billable.map(t=>usage(t,["costMicrocredits","microcredits"]))),
            receiptCoverage: { missingTaskCount: missing.size, excludedOtherProjectTaskCount: foreign.size, retainedTaskCount: roots.length, unresolvedParentCount },
            humanIntervention: { contentApprovals: Number(db.db.prepare("SELECT count(*) AS n FROM drama_pipeline_review_receipts WHERE drama_id=? AND episode_id=? AND kind='content'").get(dramaId,episodeId)?.n || 0), corrections: null },
            sharedAssetCost: null, actualProviderSubmissions: null, imageReuseCount: null, retryCount: null, queueWaitMs: null, firstPassQualityRate: null,
            dialogueQuality: { missing: null, repeated: null, extra: null, note: "须读取对应选片的实际对白审计；本报告不从任务成功推断语音通过。" },
            delivery: { publishedVersion: draftRow?.published_version ?? null, storageKey: finalKey, durationMs: media?.durationMs ?? null,
                archiveSha256: media?.sha256 || null, selectionValidation: null },
            notes: ["任务耗时为已登记任务创建至终态最后更新的累计时间，包含等待，不是纯推理或墙钟时间。",
                "父子任务按同类型真实父任务标识去重；仅计父回执上的实际用量，没有实际用量则未知。",
                "共享资源、未保留历史、未有精确归属的任务与未计量字段不分摊或猜测。"] };
    });
}
