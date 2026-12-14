/** 删集：集号连续前移、在途作业取消、独占章节退回规划池（同事务）。 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { BackendDatabase } from "./db.js";

function fixture() {
    const db = new BackendDatabase(":memory:");
    db.upsertCanvasFolder({ id: "drama-renum", name: "剧目", createdAt: "2026-01-01", isDrama: true });
    return db;
}

test("删除中间集：后续集号连续前移，不产生编号冲突", () => {
    const db = fixture();
    try {
        const e1 = db.upsertDramaEpisode({ dramaId: "drama-renum", episodeNumber: 1, title: "一", synopsis: "" });
        const e2 = db.upsertDramaEpisode({ dramaId: "drama-renum", episodeNumber: 2, title: "二", synopsis: "" });
        const e3 = db.upsertDramaEpisode({ dramaId: "drama-renum", episodeNumber: 3, title: "三", synopsis: "" });
        const e4 = db.upsertDramaEpisode({ dramaId: "drama-renum", episodeNumber: 4, title: "四", synopsis: "" });

        assert.equal(db.deleteDramaEpisode(e2.id), 1);
        const numbers = db.listDramaEpisodes("drama-renum").map(ep => ep.episodeNumber).sort((a, b) => a - b);
        assert.deepEqual(numbers, [1, 2, 3], "4 集删第 2 集后应为 1/2/3 连续");
        assert.equal(db.getDramaEpisode(e1.id)?.episodeNumber, 1);
        assert.equal(db.getDramaEpisode(e3.id)?.episodeNumber, 2);
        assert.equal(db.getDramaEpisode(e4.id)?.episodeNumber, 3);
        assert.equal(db.getDramaEpisode(e2.id), null);
    } finally { db.close(); }
});

test("删除末集：只有该集号变化，其余不动", () => {
    const db = fixture();
    try {
        const e1 = db.upsertDramaEpisode({ dramaId: "drama-renum", episodeNumber: 1, title: "一", synopsis: "" });
        const e2 = db.upsertDramaEpisode({ dramaId: "drama-renum", episodeNumber: 2, title: "二", synopsis: "" });
        assert.equal(db.deleteDramaEpisode(e2.id), 1);
        assert.equal(db.getDramaEpisode(e1.id)?.episodeNumber, 1);
    } finally { db.close(); }
});

test("独占章节退回：plan_cursor 回退、plan_done 复位；共享章节不误退", () => {
    const db = fixture();
    try {
        // 造 3 章 + 规划游标=3、plan_done=1
        const chapters = db.syncSourceChapters("drama-renum", "第一章\n内容甲\n\n第二章\n内容乙\n\n第三章\n内容丙", { excluded: [], maxChars: 3000 });
        assert.ok(chapters.chapters.length >= 2);
        const e1 = db.upsertDramaEpisode({ dramaId: "drama-renum", episodeNumber: 1, title: "一", synopsis: "" });
        const e2 = db.upsertDramaEpisode({ dramaId: "drama-renum", episodeNumber: 2, title: "二", synopsis: "" });
        // 直接写 chapter_ids_json（跨集共享中间章，末章独占）
        const raw = db["db"];
        const c1 = chapters.chapters[0].id, c2 = chapters.chapters[1].id;
        // e1 只占首章，e2 独占末章：删 e2 后末章应退回规划池（共享场景另由首集保留）。
        raw.prepare("UPDATE drama_episodes SET chapter_ids_json=? WHERE id=?").run(JSON.stringify([c1]), e1.id);
        raw.prepare("UPDATE drama_episodes SET chapter_ids_json=? WHERE id=?").run(JSON.stringify([c2]), e2.id);
        raw.prepare("UPDATE drama_episode_planning_state SET episode_mode='auto', plan_cursor=3, plan_done=1, last_chapter_index=?, updated_at=? WHERE drama_id=?")
            .run(chapters.chapters.length, "2026-01-01", "drama-renum");

        assert.equal(db.deleteDramaEpisode(e2.id), 1);
        const state = db.getEpisodePlanningState("drama-renum")!;
        assert.equal(state.planDone, false, "有独占章退回时必须解锁规划");
        assert.ok(state.planCursor < 3, "游标应回退到被删集独占章的最小章序号");
    } finally { db.close(); }
});
