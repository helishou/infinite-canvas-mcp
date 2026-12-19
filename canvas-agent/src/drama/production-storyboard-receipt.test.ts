import assert from "node:assert/strict";
import test from "node:test";
import { executeProductionTool } from "./production-tools.js";

// 动机：写工具必须只回操作投影（mcp-contracts 第 10 行）。写镜与 production_edit 共用 /ops 端点，
// 但此前没登记进投影名单，真写时把后端完整响应（实测一次 239,651 字符）原样交给模型。
test("写镜真写只回短回执，不把后端完整制作稿交给模型", async () => {
    const hugeDraft = { director: { source: { segments: [], shots: [{ id: "S".repeat(2000) }] } } };
    const seen: string[] = [];
    const api = {
        get: async (path: string) => { seen.push(`GET ${path}`); return {}; },
        post: async (path: string, body: unknown) => {
            seen.push(`POST ${path}`);
            assert.ok(JSON.stringify(body).includes("replace_director_scene_storyboard"), "应走场次原子替换 op");
            return {
                ok: true,
                operationId: "op-1",
                production: {
                    episodeId: "ep", revision: 7, publishedVersion: 0, updatedAt: "2026-01-01T00:00:00.000Z",
                    draft: hugeDraft,
                    published: null,
                    layoutReceipt: { planHash: "h", created: [{ id: "n1" }], reused: [], diagnostics: [] },
                },
            };
        },
    };
    const result = await executeProductionTool(api, "production_write_storyboard", {
        kind: "episode", id: "ep", chapterId: "ch1",
        scene: { environmentId: "env-1", beats: [{ title: "开场", action: "林晚推门", seconds: 3 }] },
        operationId: "op-1", expectedRevision: 6,
        clipIds: ["CLIP_A"], mode: "replace",
    }) as Record<string, any>;

    assert.equal(result.ok, true);
    assert.equal(result.production.revision, 7, "回执保留 revision 以便复用已知输入");
    assert.equal(result.production.draft, undefined, "完整制作稿不得出现在写回执里");
    assert.equal(result.production.published, undefined);
    assert.ok(result.counts, "回执带 counts");
    assert.ok(result.readPolicy, "回执带读取策略，避免整稿回读");
    assert.ok(JSON.stringify(result).length < 5000, `写回执应远小于后端完整响应，实际 ${JSON.stringify(result).length} 字符`);
    assert.equal(seen.filter(line => line.startsWith("GET ")).length, 0, "显式给出 clipIds 时不应再读源稿");
});

test("写镜从实际多分区投影保留已有 Clip，预演与提交使用相同分组", async () => {
    const source = {
        prompt_assembly: { version: 2 },
        script_scenes: [{ id: "scene-1", scene_id: "env", title: "场次" }],
        shots: ["S1", "S2"].map((id, i) => ({ id, source_scene_id: "scene-1", scene_id: "env", story_order: i, duration_frames: 240 })),
        segments: [{ id: "CLIP_A", shot_ids: ["S1"] }, { id: "CLIP_B", shot_ids: ["S2"] }],
    };
    const { projectProductionRead } = await import("./production-read.js");
    let revision = 6, writes = 0, intentHash: string | undefined;
    const api = {
        get: async (path: string) => {
            const url = new URL(path, "http://fixture");
            if (url.pathname.endsWith("/receipt")) {
                assert.equal(url.searchParams.get("intentHash"), intentHash);
                return { ok: true, found: true, production: { episodeId: "ep", revision: 7, replayed: true } };
            }
            return { ok: true, production: projectProductionRead({ episodeId: "ep", revision, draft: {director: { source }} }, {
                view: "source", snapshot: "draft", sourceSections: url.searchParams.get("sourceSections")!.split(","),
            }) };
        },
        post: async (_path: string, body: unknown) => {
            const command = body as { ops: Array<{ segments: Array<{ id: string }> }>; orchestrationIntentHash: string };
            const ops = command.ops;
            intentHash = command.orchestrationIntentHash;
            writes++;
            revision++;
            assert.deepEqual(ops[0].segments.map(segment => segment.id), ["CLIP_A", "CLIP_B"]);
            return { ok: true, production: { revision: 7 } };
        },
    };
    const input = {
        kind: "episode", id: "ep", chapterId: "ch1", mode: "replace",
        operationId: "op-1", expectedRevision: 6,
        scene: { sourceSceneId: "scene-1", environmentId: "env", beats: [
            { title: "推门", action: "推门", seconds: 8 },
            { title: "关门", action: "关门", seconds: 8 },
        ] },
    };
    const preview = await executeProductionTool(api, "production_write_storyboard", { ...input, dryRun: true }) as any;
    assert.equal(preview.ops[0].segments, 2);
    await executeProductionTool(api, "production_write_storyboard", input);
    const replay = await executeProductionTool(api, "production_write_storyboard", input) as any;
    assert.equal(replay.replayed, true);
    assert.equal(replay.production.revision, 7);
    assert.equal(writes, 1);
    await assert.rejects(executeProductionTool(api, "production_write_storyboard", { ...input, expectedRevision: 5, dryRun: true }), /REVISION_CONFLICT/);
});

test("对白补丁批量零部分写入，保存后读取失败或编译阻断均返回可恢复状态", async () => {
    const source = (text: string) => ({
        shots: [{ id: "S1", dialogues: [{ speaker: "甲", text }] }],
        segments: [{ id: "C1", shot_ids: ["S1"] }], utterances: [],
    });
    const line = { shotId: "S1", kind: "spoken", oldText: "你好。", newText: "再见。" };
    const input = { kind: "episode", id: "ep", expectedRevision: 2, operationId: "lines-1", lines: [line] };
    let writes = 0, saved = false, failRead = false;
    const api = {
        get: async (path: string) => {
            if (path.includes("/compilations/")) return { compilation: { status: "blocked" } };
            if (saved && failRead) throw new Error("fixture read unavailable");
            return { revision: saved ? 3 : 2, sources: source(saved ? line.newText : line.oldText) };
        },
        post: async (path: string) => {
            if (path.endsWith("/ops")) { writes++; saved = true; return { ok: true, production: { revision: 3 } }; }
            if (path.endsWith("/compile")) return { ok: true };
            assert.fail(path);
        },
    };
    const rejected = await executeProductionTool(api, "production_patch_lines", {
        ...input, lines: [line, { ...line, shotId: "S2" }],
    }) as any;
    assert.equal(rejected.status, "rejected");
    assert.equal(writes, 0);

    failRead = true;
    const unverified = await executeProductionTool(api, "production_patch_lines", input) as any;
    assert.equal(unverified.status, "source_unverified");
    assert.equal(unverified.sourceSaved, true);
    assert.equal(unverified.applied, false);

    saved = false;
    failRead = false;
    const blocked = await executeProductionTool(api, "production_patch_lines", { ...input, compileAndApply: true }) as any;
    assert.equal(blocked.sourceSaved, true);
    assert.equal(blocked.applied, false);
    assert.equal(blocked.status, "compile_not_applied");
    assert.equal(blocked.compileOperationId, "lines-1:compile");
});
