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
