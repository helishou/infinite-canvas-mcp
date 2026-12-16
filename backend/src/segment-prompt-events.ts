import type { DatabaseSync } from "node:sqlite";
import { cleanWrittenPrompt, validateH3SixSectionPrompt } from "@basketikun/canvas-agent/drama/segment-writer";

export function uncommittedSegmentPromptError(result: unknown): string {
    // The provider task owns a candidate only; editable Clip and workflow state
    // are finalized by a separate canvas commit.
    const texts = (result as { texts?: unknown[] } | null)?.texts;
    const prompt = cleanWrittenPrompt(Array.isArray(texts) ? texts.map(item => typeof item === "string" ? item
        : (item as { content?: string } | null)?.content || "").join("\n") : "");
    if (!prompt) return "模型没有返回提示词，未写回画布";
    const check = validateH3SixSectionPrompt(prompt);
    return check.ok ? "提示词已生成但尚未写回画布；请保存正文或重试写回" : check.error;
}

/**
 * 段提示词状态事件落库（阶段2：状态表升为现行判据）。
 *
 * 裁决（影策语义，本轮写死）：
 * (a) 事件驱动落状态为真值优先于整集哈希派生过期：撰写终态 ready/failed
 *     优先于 promptSourceHash 与当前源稿不一致的派生 stale；整集 promptSourceHash
 *     与段级 input_hash 仅作画布对账诊断，不再作段卡状态判据。
 * (b) 有正文、无归属任务 → stale（无法核对≈不可信）；回填阶段已如此，
 *     事件路径同样适用（无任务正文段在 derive 中仍需可见态，见 segment-state）。
 *
 * 落库函数假设调用方已在事务内（与 production commitCore 同事务），
 * 失败向上抛回滚整笔写入，不吞错。
 */
export type SegmentPromptStatus = "none" | "queued" | "running" | "ready" | "stale" | "failed";

export function promptStatusAfterInputChange(current: string | null | undefined): SegmentPromptStatus {
    // 影策 promptStatusAfterInputChange 语义：ready/stale→stale、failed保持、其余→none。
    if (current === "failed") return "failed";
    if (current === "ready" || current === "stale") return "stale";
    return "none";
}

function str(v: unknown): string { return typeof v === "string" || typeof v === "number" ? String(v) : ""; }

export type SegmentStateRow = { prompt_status: string; prompt_revision: number; task_id: string | null; input_hash: string };

function ensureRow(db: DatabaseSync, episodeId: string, segmentId: string, now: string): SegmentStateRow {
    db.prepare("INSERT OR IGNORE INTO episode_segment_prompt_states (episode_id, segment_id, prompt_status, prompt_error, prompt_revision, input_hash, task_id, updated_at) VALUES (?,?,?,?,0,'',NULL,?)")
        .run(episodeId, segmentId, "none", null, now);
    return db.prepare("SELECT prompt_status, prompt_revision, task_id, input_hash FROM episode_segment_prompt_states WHERE episode_id=? AND segment_id=?")
        .get(episodeId, segmentId) as SegmentStateRow;
}

/** 输入变更（镜头改写/引用选角反查/参考变更）：本段按 promptStatusAfterInputChange 落库。 */
export function markSegmentInputChanged(db: DatabaseSync, episodeId: string, segmentId: string, now = new Date().toISOString()): void {
    if (!episodeId || !segmentId) return;
    const row = ensureRow(db, episodeId, segmentId, now);
    const next = promptStatusAfterInputChange(row.prompt_status);
    db.prepare("UPDATE episode_segment_prompt_states SET prompt_status=?, prompt_error=NULL, updated_at=? WHERE episode_id=? AND segment_id=?")
        .run(next, now, episodeId, segmentId);
}

/**
 * 请求撰写：清 ready→待派发（queued），修订号+1，记 taskId（可空，派发回填）。
 * 返回新修订号供 CAS 比对。
 */
export function markSegmentPromptRequested(db: DatabaseSync, episodeId: string, segmentId: string, taskId: string | null, now = new Date().toISOString()): number {
    const row = ensureRow(db, episodeId, segmentId, now);
    const rev = Number(row.prompt_revision || 0) + 1;
    db.prepare("UPDATE episode_segment_prompt_states SET prompt_status='queued', prompt_error=NULL, prompt_revision=?, task_id=?, updated_at=? WHERE episode_id=? AND segment_id=?")
        .run(rev, taskId, now, episodeId, segmentId);
    return rev;
}

/** 撰写结果回写 CAS：expectedRevision 不一致作废（不落 ready），返回 false。 */
export function completeSegmentPromptWrite(
    db: DatabaseSync, episodeId: string, segmentId: string,
    opts: { expectedRevision: number; ok: boolean; error?: string | null; taskId?: string | null; now?: string },
): boolean {
    const now = opts.now || new Date().toISOString();
    const row = db.prepare("SELECT prompt_revision FROM episode_segment_prompt_states WHERE episode_id=? AND segment_id=?")
        .get(episodeId, segmentId) as { prompt_revision: number } | undefined;
    if (!row) return false;
    if (Number(row.prompt_revision) !== opts.expectedRevision) return false;
    db.prepare("UPDATE episode_segment_prompt_states SET prompt_status=?, prompt_error=?, task_id=CASE WHEN ? THEN ? ELSE task_id END, updated_at=? WHERE episode_id=? AND segment_id=? AND prompt_revision=?")
        .run(opts.ok ? "ready" : "failed", opts.ok ? null : (opts.error || null), opts.taskId !== undefined ? 1 : 0, opts.taskId ?? null, now, episodeId, segmentId, opts.expectedRevision);
    return true;
}

/**
 * 显式授权的人工回写（set_director_clip_prompt 等）终态：画布正文已落，状态表同步记 ready。
 * 写入路径与状态表必须同源，否则上一轮级联的 stale 会一直残留——段卡在新鲜授权写入后仍误报「提示词已过期」。
 * CAS 防并发撰写任务；缺行先补行再落。返回是否落了终态（false 不影响画布正文本身）。
 */
export function completeAuthorizedPromptWrite(db: DatabaseSync, episodeId: string, segmentId: string, now = new Date().toISOString()): boolean {
    if (!episodeId || !segmentId) return false;
    const row = ensureRow(db, episodeId, segmentId, now);
    const completed = completeSegmentPromptWrite(db, episodeId, segmentId, { expectedRevision: Number(row.prompt_revision || 0), ok: true, taskId: null, now });
    if (completed && row.task_id) {
        // Authoritative manual text satisfies the workflow step, but never
        // changes the previous provider task's terminal status or output.
        db.prepare(`UPDATE drama_pipeline_jobs SET status='succeeded', error=NULL, finished_at=?, updated_at=?, task_id=NULL
            WHERE episode_id=? AND kind='segment_prompt' AND task_id=? AND json_valid(payload_json)
            AND json_extract(payload_json, '$.directWrite')=1`).run(now, now, episodeId, row.task_id);
    }
    return completed;
}
/** 串行级联调用方需在同事务取消后续段 queued segment_prompt 作业行（见 production.ts 级联段）。视频维 ready/running→stale 由既有 clip-inputs inputOutdated 投影负责，状态表无视频列不重复落库。 */
export function cascadeSerialSegmentInvalidation(
    db: DatabaseSync, episodeId: string, fromIndex: number, segmentIdsInOrder: string[],
    videoStatusBySegment: ReadonlyMap<string, string>, now = new Date().toISOString(),
): string[] {
    const affected: string[] = [];
    for (let i = fromIndex + 1; i < segmentIdsInOrder.length; i++) {
        const segId = segmentIdsInOrder[i];
        const vs = String(videoStatusBySegment.get(segId) || "").toLowerCase();
        // 视频维：ready/running → inputOutdated 标记由 clip-inputs 投影负责；此处只落提示词状态维与作业取消（状态表无视频列，视频 stale 不在此重复落库）。
        const row = db.prepare("SELECT prompt_status FROM episode_segment_prompt_states WHERE episode_id=? AND segment_id=?")
            .get(episodeId, segId) as { prompt_status: string } | undefined;
        if (row?.prompt_status === "running") {
            db.prepare("UPDATE episode_segment_prompt_states SET prompt_status='none', prompt_error=NULL, updated_at=? WHERE episode_id=? AND segment_id=?")
                .run(now, episodeId, segId);
            affected.push(segId);
        } else if (row?.prompt_status === "ready" || row?.prompt_status === "stale") {
            // 级联输入变更同样走 promptStatusAfterInputChange（ready→stale）
            db.prepare("UPDATE episode_segment_prompt_states SET prompt_status=?, prompt_error=NULL, updated_at=? WHERE episode_id=? AND segment_id=?")
                .run(promptStatusAfterInputChange(row.prompt_status), now, episodeId, segId);
            affected.push(segId);
        }
        void vs;
    }
    return affected;
}
