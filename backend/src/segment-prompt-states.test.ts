import assert from "node:assert/strict";
import test from "node:test";

import { BackendDatabase } from "./db.js";
import { backfillSegmentPromptStates, segmentInputHash } from "./segment-prompt-states.js";
import { withSegmentState } from "./drama/segment-state.js";
import { readSegmentStateRuntime } from "./server/drama-production-routes.js";
import type { EpisodeProductionService } from "./drama/production.js";
import { compressStoredJsonText } from "./json-storage.js";

const savedSixSections = ["subject_definitions:\n角色甲", "summary:\n角色甲在雨中等候", "retention_analysis:\nN/A", "detailed_description:\n中景，角色甲扶门", "overall_soundscape:\n雨声", "non_diegetic_music:\nN/A"].join("\n\n");

function fixture(t: { after: (fn: () => void) => void }, savedPrompt = savedSixSections) {
    const db = new BackendDatabase(":memory:");
    t.after(() => db.close());
    const now = new Date().toISOString();
    db.upsertCanvasFolder({ id: "drama", name: "Drama", isDrama: true, createdAt: now });
    // 画布段：SEG-FAIL（正文存在但最近撰写 failed）、SEG-OK（succeeded+正文→ready）、SEG-STALE（有正文无任务→stale）、SEG-NONE（无正文无任务→none）
    db.createCanvasProject({
        id: "canvas",
        nodes: [{ id: "h3", type: "minimax-h3", metadata: { segments: [
            { id: "clip-fail", prompt: "旧稿失败段", productionClipProjection: { targetId: "SEG-FAIL" }, promptSourceHash: "src-old" },
            { id: "clip-ok", prompt: savedPrompt, productionClipProjection: { targetId: "SEG-OK" }, promptSourceHash: "src-cur" },
            { id: "clip-fail2", prompt: "哈希一致失败段", productionClipProjection: { targetId: "SEG-FAIL2" }, promptSourceHash: "src-cur" },
            { id: "clip-stale", prompt: "无任务正文", productionClipProjection: { targetId: "SEG-STALE" } },
            { id: "clip-none", productionClipProjection: { targetId: "SEG-NONE" } },
        ] } }],
        connections: [],
    });
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "E", synopsis: "", canvasId: "canvas" });
    const draft = {
        director: {
            sourceHash: "src-cur",
            source: {
                segments: [
                    { id: "SEG-FAIL", shot_ids: ["s1"], mode: "ref2va" },
                    { id: "SEG-FAIL2", shot_ids: ["s1"], mode: "ref2va" },
                    { id: "SEG-OK", shot_ids: ["s2"], mode: "ref2va" },
                    { id: "SEG-STALE", shot_ids: ["s3"], mode: "t2va" },
                    { id: "SEG-NONE", shot_ids: ["s4"], mode: "t2va" },
                ],
                shots: [
                    { id: "s1", scene_id: "env-a" },
                    { id: "s2", scene_id: "env-b" },
                    { id: "s3", scene_id: "env-c" },
                    { id: "s4", scene_id: "env-d" },
                ],
            },
            artifacts: [],
        },
    };
    db.db.prepare("INSERT INTO episode_productions (episode_id, revision, draft_json, published_json, updated_at) VALUES (?,?,?,?,?)")
        .run("ep", 1, compressStoredJsonText(JSON.stringify(draft)), null, now);
    const insertTask = (id: string, status: string, segmentId: string, error: string | null, updatedAt: string) =>
        db.db.prepare("INSERT INTO tasks (id, kind, status, input_json, params_json, created_at, updated_at, project_id, segment_id, error) VALUES (?,?,?,?,?,?,?,?,?,?)")
            .run(id, "canvas-text", status, "{}", "{}", updatedAt, updatedAt, "canvas", segmentId, error);
    insertTask("pw-fail-1", "failed", "SEG-FAIL", "local is not ready (target fixture); switch or start it", "2026-01-02T00:00:00.000Z");
    insertTask("pw-fail-2", "failed", "SEG-FAIL2", "渠道拒绝：模型未登记", "2026-01-02T00:00:00.000Z");
    insertTask("pw-ok-1", "succeeded", "SEG-OK", null, "2026-01-02T00:00:00.000Z");
    insertTask("pw-ok-old", "failed", "SEG-OK", "更早的失败不应覆盖最近成功", "2026-01-01T00:00:00.000Z");
    const service = {
        storageDatabase: () => db,
        episodeInfo: (id: string) => ({ id, canvasId: id === "ep" ? "canvas" : null }),
        get: () => ({ draft }),
    } as unknown as EpisodeProductionService;
    return { db, service, draft, now };
}

const stateOf = (db: BackendDatabase, segmentId: string) =>
    db.db.prepare("SELECT * FROM episode_segment_prompt_states WHERE episode_id='ep' AND segment_id=?").get(segmentId) as Record<string, any>;

test("回填：failed 带真实错误、succeeded+正文→ready、无任务有正文→stale、无任务无正文→none", (t) => {
    const { db, now } = fixture(t);
    const result = backfillSegmentPromptStates(db.db, now);
    assert.equal(result.rows, 5);
    const fail = stateOf(db, "SEG-FAIL");
    assert.equal(fail.prompt_status, "failed");
    assert.match(String(fail.prompt_error), /local is not ready/);
    assert.equal(fail.task_id, "pw-fail-1");
    assert.equal(Number(fail.prompt_revision), 1);
    assert.ok(String(fail.input_hash).length === 64, "input_hash 为 sha256 十六进制");
    const ok = stateOf(db, "SEG-OK");
    assert.equal(ok.prompt_status, "ready", "succeeded 且画布段有正文 → ready（更早 failed 不覆盖最近成功）");
    assert.equal(ok.prompt_error, null);
    assert.equal(ok.task_id, "pw-ok-1");
    assert.equal(Number(ok.prompt_revision), 2, "revision 计关联任务条数");
    const stale = stateOf(db, "SEG-STALE");
    assert.equal(stale.prompt_status, "stale", "有正文无任务 → stale");
    assert.equal(stale.task_id, null);
    const none = stateOf(db, "SEG-NONE");
    assert.equal(none.prompt_status, "none", "无任务无正文 → none");
});

test("input_hash：同输入同哈希、镜头内容变化哈希变化（canonicalProduction 口径）", () => {
    const shots = new Map([["s1", { id: "s1", scene_id: "env-a" }]]);
    const a = segmentInputHash({ segment: { id: "SEG", shot_ids: ["s1"], mode: "ref2va" }, shotsById: shots });
    const b = segmentInputHash({ segment: { id: "SEG", shot_ids: ["s1"], mode: "ref2va" }, shotsById: shots });
    assert.equal(a, b);
    const changed = segmentInputHash({
        segment: { id: "SEG", shot_ids: ["s1"], mode: "ref2va" },
        shotsById: new Map([["s1", { id: "s1", scene_id: "env-CHANGED" }]]),
    });
    assert.notEqual(a, changed, "镜头变更必须改变段指纹");
});

test("阶段2裁决(a)：状态表为现行判据——撰写failed优先于出处哈希过期stale，缺行回退标记", (t) => {
    const { db, service, draft, now } = fixture(t);
    backfillSegmentPromptStates(db.db, now);
    const runtime = readSegmentStateRuntime(service, "ep") as any;
    assert.ok(runtime.promptStates, "读到状态表");
    const production = {
        episodeId: "ep", revision: 1,
        draft: { director: { sourceHash: "src-cur", source: draft.director.source, artifacts: [] } },
    };
    const out = withSegmentState(production, runtime, "ep");
    const segs = out.draft.director.source.segments as Array<Record<string, any>>;
    const byId = Object.fromEntries(segs.map((s) => [s.id, s.state]));
    assert.equal(byId["SEG-FAIL"].promptStatus, "failed", "裁决(a)：状态表failed优先于出处哈希过期");
    assert.equal(byId["SEG-FAIL2"].promptStatus, "failed");
    assert.match(String(byId["SEG-FAIL2"].promptError), /渠道拒绝/, "段 state 带状态表真实失败原因");
    assert.equal(byId["SEG-OK"].promptStatus, "ready");
    assert.equal(byId["SEG-STALE"].promptStatus, "stale", "裁决(b)：有正文无任务→stale");
    assert.equal(byId["SEG-NONE"].promptStatus, "none");
    assert.equal(byId["SEG-FAIL"]._promptStateFallback, undefined, "有行不标记回退");
    db.db.prepare("DELETE FROM episode_segment_prompt_states WHERE episode_id='ep' AND segment_id='SEG-OK'").run();
    const runtime2 = readSegmentStateRuntime(service, "ep") as any;
    const out2 = withSegmentState(production, runtime2, "ep");
    const ok = (out2.draft.director.source.segments as Array<Record<string, any>>).find((x) => x.id === "SEG-OK")!;
    assert.equal(ok.state._promptStateFallback, true, "缺行回退标记");
});

test("旧库回填的 ready 行不能盖过当前画布上实际残缺的正文", t => {
    const { db, service, draft, now } = fixture(t, "subject_definitions:\n角色甲\n\nsummary:\n[detailed_description_placeholder]");
    backfillSegmentPromptStates(db.db, now);
    assert.equal(stateOf(db, "SEG-OK").prompt_status, "ready", "复刻旧库误标的事件行");
    const runtime = readSegmentStateRuntime(service, "ep");
    const out = withSegmentState({ draft }, runtime, "ep");
    const state = (out.draft.director.source.segments as Array<Record<string, any>>).find(x => x.id === "SEG-OK")!.state;
    assert.equal(state.promptStatus, "failed");
    assert.match(state.promptError, /当前画布上的提示词为空或不完整/);
    assert.equal(state._promptStateFallback, undefined, "不能回退到旧编译或旧任务来报成功");
});
