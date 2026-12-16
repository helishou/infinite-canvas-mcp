import assert from "node:assert/strict";
import test from "node:test";
import { BackendDatabase } from "./db.js";

function jobRow(db: BackendDatabase, id: string) {
    return db.db.prepare("SELECT id, status, task_id, payload_json, error FROM drama_pipeline_jobs WHERE id=?").get(id) as any;
}

test("制作台直写复用统一段级作业行，文本完成不算保存，实际 Clip 提交才成功", () => {
    const db = new BackendDatabase(":memory:");
    try {
        db.upsertCanvasFolder({ id: "drama-write-queue", name: "剧目", createdAt: "2026-01-01", isDrama: true });
        const projectId = "production-episode-write-queue";
        const targetId = "clip-write-queue";
        db.createCanvasProject({ id: projectId, title: "画布", nodes: [{
            id: "h3", type: "minimax-h3", metadata: { segments: [
                { id: "canvas-clip", prompt: "", productionClipProjection: { targetId } },
            ] },
        }], connections: [] } as never);
        db.upsertDramaEpisode({
            id: "episode-write-queue", dramaId: "drama-write-queue", episodeNumber: 2,
            title: "第二集", synopsis: "", canvasId: "production-episode-write-queue",
        });
        const jobId = "drama-write-queue:episode-write-queue:segment_prompt:0";
        // 写回 payload.segmentIndex/episodeNumber 与流水线扇出（fanoutSegmentJobs/upsertSegmentJob）同形状：
        // segmentQueue 经 segmentJobKey 按 index 查行，jobAllowed/render 依赖经 payload 查同段行。
        const task = db.createTask("canvas-text-write-queue", "canvas-text",
            { projectId: "production-episode-write-queue", segmentId: "clip-write-queue", prompt: "fixture", count: 1 }, {});
        const row = jobRow(db, jobId);
        assert.ok(row, `撰写应产生统一键 ${jobId} 的作业行（运行列表/段队列按此键读取），实际未建`);
        assert.equal(row.status, "queued");
        assert.equal(row.task_id, task.id);
        assert.equal(db.db.prepare("SELECT prompt_status FROM episode_segment_prompt_states WHERE episode_id='episode-write-queue' AND segment_id='clip-write-queue'").get()?.prompt_status, "queued");

        db.updateTask(task.id, { status: "running" });
        assert.equal(jobRow(db, jobId).status, "running", "任务 running 时作业行必须同步为 running");
        assert.equal(db.db.prepare("SELECT prompt_status FROM episode_segment_prompt_states WHERE episode_id='episode-write-queue' AND segment_id='clip-write-queue'").get()?.prompt_status, "running");

        const text = ["subject_definitions:\n角色甲", "summary:\n角色甲在雨中等候", "retention_analysis:\nN/A", "detailed_description:\n中景，角色甲扶门", "overall_soundscape:\n雨声", "non_diegetic_music:\nN/A"].join("\n\n");
        const candidate = db.updateTask(task.id, { status: "succeeded", result: { texts: [{ content: text }] } });
        assert.equal(candidate.status, "succeeded", "模型的文本候选仍保留原任务成功状态");
        assert.equal(jobRow(db, jobId).status, "failed", "只有文本候选不能放行下游出片，也不能永远卡排队");
        assert.match(jobRow(db, jobId).error, /尚未写回画布/);
        const promptState = () => db.db.prepare("SELECT prompt_status, prompt_error FROM episode_segment_prompt_states WHERE episode_id='episode-write-queue' AND segment_id=?").get(targetId);
        assert.equal(promptState()?.prompt_status, "failed");

        const operation = { type: "update_h3_segment", nodeId: "h3", segmentId: "canvas-clip",
            promptWriteTaskId: task.id, patch: { prompt: text, promptCustom: false } };
        const commit = db.applyCanvasProjectOperations(projectId, undefined, [operation], { operationId: "save-write-queue" });
        assert.deepEqual(commit.operationResults[0].updatedSegmentIds, ["canvas-clip"]);
        const [h3] = (commit.project.nodes || []) as Array<{ metadata: { segments: Array<{ prompt: string }> } }>;
        assert.equal(h3.metadata.segments[0].prompt, text);
        assert.equal(jobRow(db, jobId).task_id, task.id);
        assert.equal(jobRow(db, jobId).status, "succeeded");
        assert.equal(jobRow(db, jobId).error, null);
        assert.equal(promptState()?.prompt_status, "ready");
        assert.equal(promptState()?.prompt_error, null);
        assert.equal(db.applyCanvasProjectOperations(projectId, undefined, [operation], { operationId: "save-write-queue" }).duplicated, true);
    } finally { db.close(); }
});

test("已有扇出行时直写按 payload.segmentId 找段级队列真行（segmentQueue 按 index 查；直写不得另占末尾空索引）", () => {
    const db = new BackendDatabase(":memory:");
    try {
        db.upsertCanvasFolder({ id: "drama-write-index", name: "剧目", createdAt: "2026-01-01", isDrama: true });
        db.createCanvasProject({ id: "production-episode-write-index", title: "画布", nodes: [], connections: [] } as never);
        db.upsertDramaEpisode({
            id: "episode-write-index", dramaId: "drama-write-index", episodeNumber: 4,
            title: "第四集", synopsis: "", canvasId: "production-episode-write-index",
        });
        // 流水线扇出已为 0..9 建行（payload.segmentId 与生产段序一致），随后前端直写生产第 9 号段（index 9）。
        const now = "2026-01-01T00:00:00.000Z";
        for (let i = 0; i < 10; i += 1) {
            const key = `drama-write-index:episode-write-index:segment_prompt:${i}`;
            db.db.prepare("INSERT INTO drama_pipeline_jobs(id,drama_id,episode_id,kind,stage,status,priority,attempt,dedupe_key,label,payload_json,attempts_json,created_at,updated_at,task_id) VALUES(?,?,?,?,?,'succeeded',0,0,?,?,?, '[]',?,?,?)")
                .run(key, "drama-write-index", "episode-write-index", "segment_prompt", "segment_prompt", key, `第4集 · 段 ${i + 1} · 视频提示词`, JSON.stringify({ episodeId: "episode-write-index", episodeNumber: 4, segmentIndex: i, segmentId: `clip-${i}` }), now, now, `canvas-text-old-${i}`);
        }
        const task = db.createTask("canvas-text-write-index", "canvas-text",
            { projectId: "production-episode-write-index", segmentId: "clip-9", prompt: "fixture", count: 1 }, {});
        // segmentQueue 按 drama:episode:segment_prompt:<生产index> 查行：第 9 号段必须落在 :9，
        // 否则队列拿生产第 9 段的 state（可能 none/stale）冒充、真行却在别处，底部计数与进行中列表对不上。
        const row9 = jobRow(db, "drama-write-index:episode-write-index:segment_prompt:9");
        assert.ok(row9, "直写行必须落在生产 index 对应键 :9");
        assert.equal(row9.status, "queued");
        assert.equal(row9.task_id, task.id);
        const payload9 = JSON.parse(row9.payload_json);
        assert.equal(payload9.segmentId, "clip-9");
        assert.equal(payload9.segmentIndex, 9);
        assert.equal(payload9.directWrite, true);
        const all = db.db.prepare("SELECT id FROM drama_pipeline_jobs WHERE drama_id='drama-write-index'").all() as any[];
        assert.equal(all.length, 10, "直写复用既有扇出行，不得新建第二行/末尾空索引行");
        db.updateTask(task.id, { status: "running" });
        assert.equal(jobRow(db, "drama-write-index:episode-write-index:segment_prompt:9").status, "running");
    } finally { db.close(); }
});

test("同段重复撰写复用统一作业行并回填新任务号，不新建第二行", () => {
    const db = new BackendDatabase(":memory:");
    try {
        db.upsertCanvasFolder({ id: "drama-write-dedupe", name: "剧目", createdAt: "2026-01-01", isDrama: true });
        db.createCanvasProject({ id: "production-episode-write-dedupe", title: "画布", nodes: [], connections: [] } as never);
        db.upsertDramaEpisode({
            id: "episode-write-dedupe", dramaId: "drama-write-dedupe", episodeNumber: 1,
            title: "第一集", synopsis: "", canvasId: "production-episode-write-dedupe",
        });
        const first = db.createTask("canvas-text-write-dedupe-1", "canvas-text",
            { projectId: "production-episode-write-dedupe", segmentId: "clip-write-dedupe", prompt: "fixture", count: 1 }, {});
        db.updateTask(first.id, { status: "failed", error: "boom" });
        assert.equal(jobRow(db, "drama-write-dedupe:episode-write-dedupe:segment_prompt:0").status, "failed");
        const second = db.createTask("canvas-text-write-dedupe-2", "canvas-text",
            { projectId: "production-episode-write-dedupe", segmentId: "clip-write-dedupe", prompt: "fixture", count: 1 }, {});
        const rows = db.db.prepare("SELECT id, status, task_id FROM drama_pipeline_jobs WHERE drama_id='drama-write-dedupe'").all() as any[];
        assert.equal(rows.length, 1, "同段二次撰写必须复用同一作业行");
        assert.equal(rows[0].status, "queued");
        assert.equal(rows[0].task_id, second.id);
    } finally { db.close(); }
});
