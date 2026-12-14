import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import { canonicalProduction } from "@basketikun/canvas-agent/drama/production-contract";
import { storedJsonText } from "./json-storage.js";

/**
 * 段提示词状态表回填（schema 53→54，阶段1双跑）。
 *
 * 权威段集合 = episode_productions.draft director.source.segments[]（现行派生同源）。
 * 每段一行：prompt_status/prompt_error/prompt_revision/input_hash/task_id。
 *
 * 回填规则（与现行 readSegmentStateRuntime 同键口径：project_id=本集画布、segment_id∈{targetId,clipId}）：
 * - 最近一条 canvas-text 任务（tasks 优先、generation_logs 同源兜底，按 updated_at 取最近）：
 *   queued/running/awaiting_confirmation → queued/running（awaiting_confirmation 归一为 queued，
 *   与 segment-state 现行派生一致）；failed/cancelled/error → failed 带真实错误文本（无错文案留空）；
 *   succeeded/success 且画布段有提示词正文 → ready；
 *   succeeded 但画布段无正文 → stale（任务成功未落稿，与现行「无 artifact/无正文 → none」不同：
 *   这里显式标 stale 以便双跑差异归因，不冒充 ready）。
 * - 无任务且画布段有正文 → stale；无任务且无正文 → none。
 * - prompt_error 仅 failed 时带任务真实 error 文本；其余状态为 NULL。
 * - prompt_revision：该段关联 canvas-text 任务条数（单调计数，迁移时点快照）。
 * - input_hash：段级输入指纹，定义见 segmentInputHash（复用 canonicalProduction+sha256，不发明新算法）。
 *   promptSourceHash 缺失段不回填其值，本指纹与 promptSourceHash 独立。
 *
 * 本函数由 db.migrate() 在调用方事务内调用（caller owns transaction）；
 * 也可单独在已建表库上重跑（INSERT OR REPLACE 幂等）。
 */

export type SegmentPromptStateRow = {
    episode_id: string;
    segment_id: string;
    prompt_status: string;
    prompt_error: string | null;
    prompt_revision: number;
    input_hash: string;
    task_id: string | null;
    updated_at: string;
};

const str = (value: unknown): string => (typeof value === "string" || typeof value === "number") ? String(value) : "";
const trimText = (value: unknown): string => str(value).trim();

/**
 * 段级输入指纹定义（阶段1冻结口径）：
 * sha256(canonicalProduction({
 *   segment: 段源对象仅 {id, shot_ids, mode, referenceBindings, styleTemplateId}（缺失字段按 undefined 省略）,
 *   shots:   按 shot_ids 顺序从 director.source.shots 取整镜对象（缺失镜置 null 占位，不跳位）,
 *   bindings: 画布段 referenceBindings 的规范化清单（每条仅 {storageKey,label,ordinal,enabled,assetId}，缺省省略），
 *   references: 画布段 artifact references 的同形清单（无 artifact 时省略该键）
 * }))
 * 复用现有 canonicalProduction（键排序、undefined 省略）+ node sha256，与 canvas-inputs.inputHash/clip-inputs.clipFieldHash 同工具链。
 */
export function segmentInputHash(input: {
    segment: Record<string, unknown>;
    shotsById: ReadonlyMap<string, unknown>;
    bindings?: unknown;
    artifactReferences?: unknown;
}): string {
    const segment = input.segment ?? {};
    const pick = (obj: Record<string, unknown>, keys: string[]) => {
        const out: Record<string, unknown> = {};
        for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
        return out;
    };
    const normBindings = (value: unknown): unknown => {
        if (!Array.isArray(value)) return undefined;
        return value.map((b: any) => {
            if (!b || typeof b !== "object") return null;
            return pick(b as Record<string, unknown>, ["storageKey", "label", "ordinal", "order", "enabled", "assetId"]);
        });
    };
    const shotIds = Array.isArray(segment.shot_ids) ? (segment.shot_ids as unknown[]).map(String) : [];
    const shots = shotIds.map((id) => input.shotsById.get(id) ?? null);
    const payload: Record<string, unknown> = {
        segment: pick(segment, ["id", "shot_ids", "mode", "referenceBindings", "styleTemplateId"]),
        shots,
    };
    const bindings = normBindings(input.bindings ?? segment.referenceBindings);
    if (bindings !== undefined) payload.bindings = bindings;
    const refs = normBindings(input.artifactReferences);
    if (refs !== undefined) payload.references = refs;
    return crypto.createHash("sha256").update(canonicalProduction(payload)).digest("hex");
}

function parseJson(value: unknown): any {
    try { return JSON.parse(storedJsonText(value)); } catch { return null; }
}

type WriteTask = { id: string; status: string; error: string | null; updatedAt: string };

function pickRecent(tasks: WriteTask[], logs: WriteTask[]): WriteTask | null {
    const all = [...tasks, ...logs].filter(t => t.id || t.status);
    if (!all.length) return null;
    all.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
    return all[0];
}

export function backfillSegmentPromptStates(db: DatabaseSync, now: string): { episodes: number; rows: number; byStatus: Record<string, number> } {
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='episode_segment_prompt_states'").get();
    if (!hasTable) throw new Error("episode_segment_prompt_states missing; create table before backfill");
    const eps = db.prepare("SELECT episode_id, draft_json FROM episode_productions").all() as Array<{ episode_id: string; draft_json: unknown }>;
    const insert = db.prepare(
        `INSERT OR REPLACE INTO episode_segment_prompt_states
         (episode_id, segment_id, prompt_status, prompt_error, prompt_revision, input_hash, task_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const byStatus: Record<string, number> = {};
    let rows = 0;
    for (const ep of eps) {
        const draft = parseJson(ep.draft_json);
        const director = draft?.director ?? {};
        const source = director?.source ?? {};
        const segments = Array.isArray(source.segments) ? source.segments : [];
        if (!segments.length) continue;
        const episodeId = String(ep.episode_id);
        // 本集画布：drama_episodes.canvas_id（无则画布段真值不可读，task 匹配为空）
        const epRow = db.prepare("SELECT canvas_id FROM drama_episodes WHERE id=?").get(episodeId) as { canvas_id?: string } | undefined;
        const canvasId = str(epRow?.canvas_id);
        // 画布段真值：canvas_nodes.node_json → metadata.segments[]，按 productionClipProjection.targetId 索引
        const canvasSegByTarget = new Map<string, Record<string, any>>();
        if (canvasId) {
            const nodes = db.prepare("SELECT node_json FROM canvas_nodes WHERE project_id=?").all(canvasId) as Array<{ node_json: unknown }>;
            for (const n of nodes) {
                const node = parseJson(n.node_json);
                const segs = node?.metadata?.segments;
                if (!Array.isArray(segs)) continue;
                for (const s of segs) {
                    if (!s || typeof s !== "object") continue;
                    const target = str((s as any).productionClipProjection?.targetId);
                    if (target && !canvasSegByTarget.has(target)) canvasSegByTarget.set(target, s as Record<string, any>);
                }
            }
        }
        const shotsById = new Map<string, unknown>();
        if (Array.isArray(source.shots)) for (const s of source.shots) if (s && typeof s === "object" && (s as any).id) shotsById.set(str((s as any).id), s);
        const artifacts = Array.isArray(director.artifacts) ? director.artifacts : [];
        const artifactByTarget = new Map<string, any>();
        for (const a of artifacts) if (a && typeof a === "object" && (a as any).targetId) artifactByTarget.set(str((a as any).targetId), a);

        const segIds = segments.map((s: any) => str(s?.id)).filter(Boolean) as string[];
        // 候选归属键：段 id 本身 + 该段画布 clip id（现行 runtime 双键口径）
        const clipIdByTarget = new Map<string, string>();
        for (const [target, seg] of canvasSegByTarget) if (seg.id) clipIdByTarget.set(target, str(seg.id));
        const candidateKeys = [...new Set([...segIds, ...clipIdByTarget.values()])];
        type TaskAgg = { tasks: WriteTask[]; logs: WriteTask[]; count: number };
        const tasksByKey = new Map<string, TaskAgg>();
        if (canvasId && candidateKeys.length) {
            const placeholders = candidateKeys.map(() => "?").join(",");
            const queries: Array<{ sql: string; bucket: "tasks" | "logs" }> = [
                { sql: `SELECT id, segment_id, status, error, updated_at FROM tasks WHERE project_id=? AND kind IN ('canvas-text','canvas-browser-script') AND segment_id IN (${placeholders})`, bucket: "tasks" },
                { sql: `SELECT id, segment_id, status, error, updated_at FROM generation_logs WHERE project_id=? AND platform='canvas-text' AND segment_id IN (${placeholders})`, bucket: "logs" },
            ];
            for (const { sql, bucket } of queries) {
                const rowsDb = db.prepare(sql).all(canvasId, ...candidateKeys) as Array<{ id: unknown; segment_id: unknown; status: unknown; error: unknown; updated_at: unknown }>;
                for (const r of rowsDb) {
                    const key = str(r.segment_id);
                    if (!key) continue;
                    const agg = tasksByKey.get(key) ?? { tasks: [], logs: [], count: 0 };
                    const status = bucket === "logs" && str(r.status).toLowerCase() === "success" ? "succeeded" : str(r.status);
                    (agg as any)[bucket].push({ id: str(r.id), status, error: trimText(r.error) || null, updatedAt: str(r.updated_at) });
                    agg.count += 1;
                    tasksByKey.set(key, agg);
                }
            }
        }

        for (const segment of segments) {
            const segmentId = str((segment as any)?.id);
            if (!segmentId) continue;
            const keysToCheck = [segmentId, clipIdByTarget.get(segmentId) ?? ""].filter(Boolean);
            let recent: WriteTask | null = null;
            let revision = 0;
            for (const k of keysToCheck) {
                const agg = tasksByKey.get(k);
                if (!agg) continue;
                revision += agg.count;
                const r = pickRecent(agg.tasks, agg.logs);
                if (r && (!recent || String(r.updatedAt) > String(recent.updatedAt))) recent = r;
            }
            const canvasSeg = canvasSegByTarget.get(segmentId);
            const hasPrompt = Boolean(trimText(canvasSeg?.prompt));
            let status: string;
            let error: string | null = null;
            const writeStatus = str(recent?.status).toLowerCase();
            if (writeStatus === "queued" || writeStatus === "running") status = writeStatus;
            else if (writeStatus === "awaiting_confirmation") status = "queued";
            else if (["failed", "cancelled", "error"].includes(writeStatus)) { status = "failed"; error = recent?.error ?? null; }
            else if (writeStatus === "succeeded" || writeStatus === "success") status = hasPrompt ? "ready" : "stale";
            else status = hasPrompt ? "stale" : "none";
            const inputHash = segmentInputHash({
                segment: segment as Record<string, unknown>,
                shotsById,
                bindings: canvasSeg?.referenceBindings,
                artifactReferences: artifactByTarget.get(segmentId)?.references,
            });
            insert.run(episodeId, segmentId, status, error, revision, inputHash, recent?.id || null, now);
            byStatus[status] = (byStatus[status] ?? 0) + 1;
            rows += 1;
        }
    }
    return { episodes: eps.length, rows, byStatus };
}
