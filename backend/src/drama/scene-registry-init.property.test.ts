import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackendDatabase } from "../db.js";
import { EpisodeProductionService } from "./production.js";

/**
 * 属性测试：把 initialize_director_from_demand 的「集名/章名不得泄漏成场景」修复固化成不变量。
 *
 * 背景 bug（2026-12-08，第 4 集）：需求正文没有「场景：」标记时，location 回退成 episode.title。
 * 第 4 集标题恰是「第 4 集」，于是集名被当成场景 ID 写进 scene_registry，随后扩散进镜头
 * subject_usages，触发「Shot 引用了未登记 Subject」让整集无法保存。修复：纯集/章编号标题不再当场景。
 *
 * 不变量：需求无场景标记时——
 *   - 标题是纯集/章编号（第N集/第X章…）→ scene_registry 留空（不伪造场景）；
 *   - 标题是地点式（非纯编号）→ 仍按回退登记为场景（保留既有行为）。
 */

function fixture() {
    const dir = mkdtempSync(join(tmpdir(), "scene-init-"));
    const db = new BackendDatabase(join(dir, "p.sqlite"));
    db.upsertCanvasFolder({ id: "drama", name: "测试剧目", createdAt: new Date().toISOString(), isDrama: true });
    db.createCanvasProject({ id: "canvas", title: "画布", revision: 0, nodes: [], connections: [] });
    return { dir, db, service: new EpisodeProductionService(db, undefined, dir) };
}

async function initSceneRegistry(title: string, synopsis: string) {
    const { dir, db, service } = fixture();
    db.upsertDramaEpisode({ id: "episode", dramaId: "drama", episodeNumber: 1, title, synopsis, fullPlot: "", canvasId: "canvas" });
    try {
        const saved: any = await service.edit("episode", { operationId: "op-" + title, expectedRevision: 0, ops: [{ type: "initialize_director_from_demand" }] });
        return (saved.draft.director.source.scene_registry || []) as Array<{ id: string }>;
    } finally {
        db.close(); rmSync(dir, { recursive: true, force: true });
    }
}

// 与 production.ts 修复处的判别式同口径：纯集/章编号标题。
const LABEL_PATTERN = /^第[\s\d一二三四五六七八九十百零两]+[集章话节回卷部篇]$/;

const LABEL_TITLES = [
    "第 4 集", "第4集", "第一集", "第二章", "第三章", "第十话", "第100节", "第一回", "第 12 部", "第 7 篇",
];
const LOCATION_TITLES = ["澜河河底", "龙宫镜墙", "荒郊破庙", "雨夜街角", "古城遗址"];

// 不变量 1：纯集/章编号标题（无场景标记）绝不写进 scene_registry。
test("PROPERTY: 集/章编号标题不泄漏成场景", async () => {
    for (const title of LABEL_TITLES) {
        assert.ok(LABEL_PATTERN.test(title), `前置：${title} 应被编号判别式匹配`);
        const registry = await initSceneRegistry(title, "少年剑客雨夜遇少女，反派追至。");
        assert.deepEqual(registry, [], `集名标题「${title}」不应写进 scene_registry，实际 ${JSON.stringify(registry)}`);
    }
});

// 不变量 2：地点式标题（无场景标记）仍按回退登记为场景（保留既有行为，不被修复误伤）。
test("PROPERTY: 地点式标题仍登记为场景", async () => {
    for (const title of LOCATION_TITLES) {
        assert.ok(!LABEL_PATTERN.test(title), `前置：${title} 不应被编号判别式匹配`);
        const registry = await initSceneRegistry(title, "没有场景标记的正文。");
        assert.equal(registry.length, 1, `地点标题「${title}」应登记 1 个场景`);
        assert.equal(registry[0].id, title, `场景 id 应为标题「${title}」`);
    }
});

// 不变量 3（反例对照）：需求带「场景：」标记时，用标记里的地点，与标题无关。
test("PROPERTY: 有场景标记时用标记地点而非标题", async () => {
    const registry = await initSceneRegistry("第 9 集", "【场景】柴庐·门前\n【时间】暴雨\n正文。");
    assert.equal(registry.length, 1);
    assert.equal(registry[0].id, "柴庐·门前", "有场景标记时应取标记地点，不是集名");
});