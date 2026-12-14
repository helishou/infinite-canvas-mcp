import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { emptyEpisodeProduction } from "@basketikun/canvas-agent/drama/production-contract";
import { BackendDatabase } from "../db.js";
import { BackendEventBus } from "../events.js";
import { directorHash, projectDirector, withoutDirectorProjection } from "./director.js";
import { EpisodeProductionService } from "./production.js";

function fixture(t: test.TestContext) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "update-shot-dialogue-"));
    const file = path.join(directory, "db.sqlite");
    const db = new BackendDatabase(file);
    const events = new BackendEventBus();
    db.upsertCanvasFolder({ id: "drama", name: "Drama", createdAt: new Date().toISOString(), isDrama: true });
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "Episode", synopsis: "" });
    const service = new EpisodeProductionService(db, events, directory, false, () => {});
    t.after(() => { db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
    return { db, service };
}

/** 台词唯一真值在 Shot.dialogues；这里造一镜两句、第二镜无台词。 */
function directorWithDialogue() {
    const source = {
        version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1, style_policy: "waived", style_policy_reason: "test",
        subject_registry: [{ id: "SUB_A", kind: "character", entityRef: { ownerKind: "episode", ownerId: "ep", kind: "character", id: "CHAR_A" }, pictureBindings: [] }],
        character_registry: [{ id: "CHAR_A", name: "甲" }],
        scene_registry: [{ id: "room", name: "房间" }],
        script_scenes: [{ id: "sc", scene_id: "room", scene_name: "房间", text: "开场" }],
        asset_plan: [],
        shots: [{
            id: "s1", title: "镜一", scene_id: "room", source_scene_id: "sc", timeline_id: "main", story_order: 0,
            duration_frames: 120, visual: "甲站在门口", camera: { framing: "MS", movement: "static" },
            dialogues: [{ speaker: "甲", text: "哪来的？" }, { speaker: "旁白", text: "山雨欲来。" }],
        }, {
            id: "s2", title: "镜二", scene_id: "room", source_scene_id: "sc", timeline_id: "main", story_order: 1,
            duration_frames: 96, visual: "空镜", camera: { framing: "WS", movement: "static" },
        }],
        utterances: [],
        segments: [{ id: "seg1", timeline_id: "main", shot_ids: ["s1", "s2"], mode: "T2VA" }],
        ledger: { contract_version: 2, facts: [], timelines: [{ id: "main", start_frame: 0 }], initial: [], events: [], requirements: [], coverage: [] },
    };
    return {
        schemaVersion: 1,
        engine: { commit: "a".repeat(40), patchVersion: "test", runtimeId: "test-engine", version: "4.3.9" },
        source, sourceHash: directorHash(source), modules: {}, artifacts: [], assets: {}, shotInputs: {}, boundaries: [],
        executionAuthorized: false, unresolved: [], workflow: { mediaProductionMode: "per_item" },
    } as any;
}

function seed(t: test.TestContext) {
    const f = fixture(t);
    const draft = emptyEpisodeProduction();
    draft.director = structuredClone(directorWithDialogue());
    projectDirector(draft);
    f.db.db.prepare("INSERT INTO episode_productions (episode_id, revision, draft_json, published_json, published_version, updated_at) VALUES (?, 1, ?, NULL, 0, ?)")
        .run("ep", JSON.stringify(withoutDirectorProjection(draft)), new Date().toISOString());
    return f;
}
const edit = (service: EpisodeProductionService, revision: number, ops: any[]) =>
    service.edit("ep", { operationId: crypto.randomUUID(), expectedRevision: revision, ops });
const dialoguesOf = (production: any, shotId = "s1") =>
    production.draft.director!.source.shots.find((shot: any) => shot.id === shotId).dialogues as Array<{ speaker: string; text: string }>;

test("改台词只写镜头 dialogues，并重算 sourceHash、撤销执行授权", async t => {
    const { service } = seed(t);
    const before = service.get("ep");
    const text = "改过的台词文本，长度明显不同";
    const after = await edit(service, before.revision, [{ type: "update_shot_dialogue", shotId: "s1", dialogueIndex: 0, text }]);
    assert.equal(dialoguesOf(after)[0].text, text);
    assert.equal(dialoguesOf(after)[0].speaker, "甲", "没改说话人时原说话人保留");
    assert.notEqual(after.draft.director!.sourceHash, before.draft.director!.sourceHash);
    assert.equal(after.draft.director!.executionAuthorized, false);
    assert.equal((after.draft.director!.source.utterances as unknown[]).length, 0, "不再顺带新建 utterances");
    assert.equal(after.draft.director!.source.shots[0].utterance_refs, undefined, "也不再建 utterance_refs");
});

test("dialogueIndex 定位第几句；说话人改名只改指定那句", async t => {
    const { service } = seed(t);
    const changed = await edit(service, service.get("ep").revision, [
        { type: "update_shot_dialogue", shotId: "s1", dialogueIndex: 1, text: "风满楼。", speaker: "旁白甲" },
    ]);
    const rows = dialoguesOf(changed);
    assert.equal(rows[0].text, "哪来的？");
    assert.equal(rows[1].text, "风满楼。");
    assert.equal(rows[1].speaker, "旁白甲");
});

test("空镜新增台词不填说话人落「旁白」，不再触发二选一 400", async t => {
    const { service } = seed(t);
    const created = await edit(service, service.get("ep").revision, [
        { type: "update_shot_dialogue", shotId: "s2", text: "谁在外面？" },
    ]);
    const rows = dialoguesOf(created, "s2");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].text, "谁在外面？");
    assert.equal(rows[0].speaker, "旁白");
});

test("原样重放不改 sourceHash；对不存在的镜头报错", async t => {
    const { service } = seed(t);
    const first = service.get("ep");
    const noop = await edit(service, first.revision, [{ type: "update_shot_dialogue", shotId: "s1", dialogueIndex: 0, text: "哪来的？" }]);
    assert.equal(noop.draft.director!.sourceHash, first.draft.director!.sourceHash);
    await assert.rejects(
        async () => { await edit(service, noop.revision, [{ type: "update_shot_dialogue", shotId: "nope", text: "x" }]); },
        /镜头不存在/,
    );
});

test("老稿只有 source.utterances 时，用 utteranceId 定位并把改动写成镜头台词", async t => {
    const f = fixture(t);
    const draft = emptyEpisodeProduction();
    const director = structuredClone(directorWithDialogue());
    director.source.shots[0].dialogues = undefined;
    director.source.shots[0].utterance_refs = [{ utteranceId: "U1", role: "speaker", localStartFrame: 10, localEndFrame: 60, textStart: 0, textEnd: 4 }];
    director.source.utterances = [{
        id: "U1", speakerSubjectId: "SUB_A", text: "哪来的？", delivery: "轻", voiceover: false,
        start: { shotId: "s1", localFrame: 10 }, end: { shotId: "s1", localFrame: 60 },
    }];
    director.sourceHash = directorHash(director.source);
    draft.director = director;
    projectDirector(draft);
    f.db.db.prepare("INSERT INTO episode_productions (episode_id, revision, draft_json, published_json, published_version, updated_at) VALUES (?, 1, ?, NULL, 0, ?)")
        .run("ep", JSON.stringify(withoutDirectorProjection(draft)), new Date().toISOString());

    const changed = await edit(f.service, f.service.get("ep").revision, [
        { type: "update_shot_dialogue", shotId: "s1", utteranceId: "U1", text: "谁准你上龙背。" },
    ]);
    const source = changed.draft.director!.source;
    assert.deepEqual(source.shots[0].dialogues, [{ speaker: "旁白", text: "谁准你上龙背。" }]);
    assert.equal((source.utterances as Array<{ text: string }>)[0].text, "哪来的？", "历史 utterances 保持只读，不被改写");
});
