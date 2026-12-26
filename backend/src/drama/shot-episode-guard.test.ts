import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BackendDatabase } from "../db.js";
import { EpisodeProductionService } from "./production.js";
import { emptyEpisodeProduction } from "@basketikun/canvas-agent/drama/production-contract";

import { shotEpisodeMismatch } from "./production-edit/episode-target.js";

const EMPTY_PRODUCTION = JSON.stringify(emptyEpisodeProduction());

test("跨集镜头 ID 被识别：第 1 集镜头写到第 4 集", () => {
    const ops = [{ type: "patch_director_source", entity: "shot", id: "SHOT-EP1-PALACE-009", patch: { text: "x" } }];
    const mismatch = shotEpisodeMismatch(ops as any, 4);
    assert.equal(mismatch?.code, "EPISODE_SHOT_MISMATCH");
    assert.equal(mismatch?.targetId, "SHOT-EP1-PALACE-009");
    assert.equal(mismatch?.path, "ops.0.id");
});

test("同集镜头 ID 放行：第 4 集镜头写到第 4 集", () => {
    const ops = [{ type: "patch_director_source", entity: "shot", id: "shot-ep4s9-c", patch: { text: "x" } }];
    assert.equal(shotEpisodeMismatch(ops as any, 4), undefined);
});

test("无集号的随机镜头 ID 不触发校验", () => {
    const ops = [
        { type: "patch_director_source", entity: "shot", id: "SHOT_55UagzSM3D-ZXjqGaNE4W", patch: {} },
        { type: "set_director_clip_prompt", shotId: "shot-k7b533p6rsaa", prompt: ["x"], confirmed: true },
    ];
    assert.equal(shotEpisodeMismatch(ops as any, 4), undefined);
});

test("多种带 shotId 的操作类型同样纳入校验", () => {
    const ops = [{ type: "set_director_clip_prompt", shotId: "SHOT-EP2-001", prompt: ["x"], confirmed: true }];
    const mismatch = shotEpisodeMismatch(ops as any, 4);
    assert.equal(mismatch?.targetId, "SHOT-EP2-001");
    assert.equal(mismatch?.path, "ops.0.shotId");
});

test("无集号上下文（projectScope）不做校验", () => {
    const ops = [{ type: "patch_director_source", entity: "shot", id: "SHOT-EP1-009", patch: {} }];
    assert.equal(shotEpisodeMismatch(ops as any, 0), undefined);
});

test("非镜头地址（主体/文件名）不触发校验", () => {
    const ops = [{ type: "patch_director_source", entity: "subject", id: "SHOT-EP1-009", patch: {} }];
    assert.equal(shotEpisodeMismatch(ops as any, 4), undefined);
});

test("真实 edit 拒绝跨集镜头写入，且不产生任何落库", t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "shot-guard-"));
    const db = new BackendDatabase(path.join(directory, "db.sqlite"));
    t.after(() => { db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
    db.upsertCanvasFolder({ id: "drama", name: "万妖姬录传", createdAt: new Date().toISOString(), isDrama: true });
    db.upsertDramaEpisode({ id: "ep4", dramaId: "drama", episodeNumber: 4, title: "第 4 集", synopsis: "" });
    db.db.prepare("INSERT INTO episode_productions (episode_id, revision, draft_json, published_json, published_version, updated_at) VALUES ('ep4', 740, ?, NULL, 0, '2026-01-01')").run(EMPTY_PRODUCTION);
    const service = new EpisodeProductionService(db, undefined, directory, false, () => {});

    assert.throws(
        () => service.edit("ep4", {
            operationId: "wrong-episode", expectedRevision: 740,
            ops: [{ type: "patch_director_source", entity: "shot", id: "shot-ep1s9-c", patch: { description: "古镜壁" } }],
        }),
        (error: any) => error?.diagnostics?.[0]?.code === "EPISODE_SHOT_MISMATCH",
    );
    assert.equal(db.db.prepare("SELECT revision FROM episode_productions WHERE episode_id='ep4'").get()!.revision, 740);
});
