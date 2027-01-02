import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackendDatabase } from "../db.js";
import { EpisodeProductionService } from "./production.js";

/** 不变量：初始化制作稿只以正文显式地点为准，不从标题或内部 ID 造场景。 */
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

const EPISODE_TITLES = [
    "第 4 集", "第一集", "第十话", "第 7 篇", "第三章 除妖",
    "轮回殿幻局", "澜河河底", "龙宫镜墙", "荒郊破庙", "雨夜街角", "古城遗址",
];

test("PROPERTY: any episode title is excluded from scene registry without a real heading", async () => {
    for (const title of EPISODE_TITLES) {
        const registry = await initSceneRegistry(title, "少年剑客写下‘场景：龙宫’，但实际并未到过那里。");
        assert.deepEqual(registry, [], `标题「${title}」和正文内提及不得变成场景`);
    }
});

// 不变量 3（反例对照）：需求带「场景：」标记时，用标记里的地点，与标题无关。
test("PROPERTY: 有场景标记时用标记地点而非标题", async () => {
    for (const title of EPISODE_TITLES) {
        const registry = await initSceneRegistry(title, "【场景】柴庐·门前\n【时间】暴雨\n正文。");
        assert.deepEqual(registry.map(scene => scene.id), ["柴庐·门前"]);
    }
});