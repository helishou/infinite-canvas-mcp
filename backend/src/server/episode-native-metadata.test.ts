import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { productionPreflightRequestSchema } from "@basketikun/canvas-agent/drama/production-contract";
import { BackendDatabase } from "../db.js";
import { EpisodeProductionService } from "../drama/production.js";

test("a real saved episode can preflight and persist isolated administrative edits offline without touching sources, receipts or canvas", async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "episode-admin-offline-"));
    const previous = process.env.INFINITE_CANVAS_ACHENG_HOME;
    process.env.INFINITE_CANVAS_ACHENG_HOME = path.join(dir, "absent-runtime");
    const db = new BackendDatabase(path.join(dir, "production.sqlite"));
    t.after(async () => {
        if (previous === undefined) delete process.env.INFINITE_CANVAS_ACHENG_HOME;
        else process.env.INFINITE_CANVAS_ACHENG_HOME = previous;
        db.close(); await fs.rm(dir, { recursive: true, force: true });
    });
    db.upsertCanvasFolder({ id: "drama", name: "历史剧", isDrama: true, createdAt: new Date().toISOString() });
    const fixture = JSON.parse(await fs.readFile(new URL("./fixtures/version-compare-real.json", import.meta.url), "utf8"));
    const stored = JSON.parse(fixture.versions[2].snapshotJson);
    assert.ok(stored.director.source.shots.length && stored.director.source.segments.length && stored.director.artifacts.some((a: any) => a.receipt));
    const segments = stored.director.source.segments.map(({id}: {id: string}, i: number) => {
        const receipt = { generationLogId: "log-" + i, taskId: "task-" + i, storageKey: "video:take-" + i,
            sourceNodeId: "h3", sourceVersion: 3, sourceHash: stored.director.sourceHash };
        return { id: "physical-" + id, productionClipProjection: { targetId: id }, resultStorageKey: receipt.storageKey,
            generationLogId: receipt.generationLogId, results: [receipt] };
    });
    db.createCanvasProject({ id: "canvas", title: "历史画布", revision: 11, connections: [], nodes: [{
        id: "h3", type: "minimax-h3", metadata: { productionOwnerKind: "episode", productionOwnerId: "ep", segments },
    }] });
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "历史集", synopsis: "", canvasId: "canvas" });
    delete stored.shots; delete stored.scenes; delete stored.clipGroups;
    const json = JSON.stringify(stored);
    db.db.prepare("INSERT INTO episode_productions(episode_id,revision,draft_json,published_json,published_version,updated_at) VALUES ('ep',7,?,?,3,?)")
        .run(json, json, new Date().toISOString());
    // Leave the actual production service's engine resolver and validator intact.
    const service = new EpisodeProductionService(db, undefined, dir);
    const snapshot = service.get("ep"), canvas = db.getCanvasProject("canvas");
    const targets = snapshot.draft.clipGroups.map(clip => clip.id);
    assert.ok(targets.length && snapshot.draft.clipGroups.every(clip => clip.nodeId === "h3" && clip.selectedResult?.taskId));
    const preflight = (request: unknown) => service.preflight("ep", { action: "edit", request });
    const request = { expectedRevision: 7, operationId: "admin-only", ops: [{ type: "set_settings",
        patch: { parallelScenes: !snapshot.draft.settings.parallelScenes, mode: "manual", imageQuota: 5, h3Quota: 4,
            reviewPolicy: { mode: "mixed", shared: "automatic", scene: "manual" }, productionStage: { current: "shots", done: ["script"], note: "下一步拆镜" } } }] };
    const check = await preflight(request);
    assert.equal(check.valid, true, JSON.stringify(check.diagnostics));
    assert.equal(check.generationReady, false); assert.equal(service.get("ep").revision, 7);
    const changed = await service.edit("ep", request);
    assert.equal(changed.revision, 8);
    assert.equal(changed.draft.settings.parallelScenes, !snapshot.draft.settings.parallelScenes);
    assert.equal(changed.draft.settings.productionStage?.note, "下一步拆镜");
    assert.deepEqual(changed.draft.settings.reviewPolicy, request.ops[0].patch.reviewPolicy);
    assert.equal(changed.draft.settings.h3Quota, 4); assert.equal(changed.draft.settings.imageQuota, 5);
    assert.equal(changed.draft.settings.mode, "manual");
    assert.equal((await service.edit("ep", request)).replayed, true);
    const beats = { operationId: "offline-beats", ops: [{ type: "set_director_story_beats", hook: "新的开头", cliffhanger: "" }] };
    assert.equal((await preflight(beats)).valid, true);
    assert.equal((await service.edit("ep", beats)).draft.storyBeats?.hook, "新的开头");
    const directingRules={pacing:"standard",segmentRange:{min:4,max:15},dialogueDensity:"sparse"};
    assert.equal(service.get("ep").draft.settings.directingRules,undefined);
    const currentRevision=service.get("ep").revision;
    const ruleEdit={expectedRevision:currentRevision,operationId:"formal-rules",ops:[{type:"set_settings",patch:{directingRules}}]};
    assert.equal((await preflight(ruleEdit)).valid,true);
    assert.deepEqual((await service.edit("ep",ruleEdit)).draft.settings.directingRules,directingRules);
    assert.equal((await preflight({...ruleEdit,expectedRevision:currentRevision-1,operationId:"formal-rules-stale"})).valid,false);
    assert.equal((await preflight({...ruleEdit,expectedRevision:undefined,operationId:"formal-rules-missing"})).valid,false);
    const current = service.get("ep");
    assert.deepEqual(current.draft.director, snapshot.draft.director);
    assert.deepEqual(current.draft.shots, snapshot.draft.shots);
    assert.deepEqual(current.draft.clipGroups, snapshot.draft.clipGroups);
    assert.deepEqual(current.published, snapshot.published);
    assert.deepEqual(db.getCanvasProject("canvas"), canvas);
    const sourceOp = { type: "set_director_brief", brief: "edited source" };
    // V2 source edits now use the bundled validator without the old active package.
    // To prove the narrow metadata exception still cannot leak to source/generator
    // edits, make the bundled Python executable unavailable for these requests.
    const previousPython = process.env.ACHENG_PYTHON;
    process.env.ACHENG_PYTHON = path.join(dir, "unavailable-validator-python");
    try { for (const ops of [
        [sourceOp], [...request.ops, sourceOp],
        [{ type: "set_settings", patch: { parallelScenes: true, backgroundMusicEnabled: true } }],
        [{ type: "set_settings", patch: { storyboardImageMode: "generate" } }],
        [{ type: "set_settings", patch: { videoAspectRatio: "16:9" } }],
    ]) {
        const request = { operationId: "still-check-source", ops };
        const result = await preflight(request);
        assert.equal(result.valid, false, JSON.stringify(ops));
        assert.match(JSON.stringify(result.diagnostics), /ACHENG_PYTHON/);
        await assert.rejects(async () => service.edit("ep", request), /ACHENG_PYTHON/);
    } } finally {
        if (previousPython === undefined) delete process.env.ACHENG_PYTHON;
        else process.env.ACHENG_PYTHON = previousPython;
    }
    assert.equal((await preflight({ ...request, expectedRevision: 999 })).valid, false);
    assert.equal((await preflight({ ...request, ops: [{ type: "set_settings", patch: { reviewPolicy: { mode: "none", shared: "manual", scene: "none" } } }] })).valid, false);
    // An orchestration checkpoint must never turn into an unguarded metadata update.
    const fenced = { ...request, operationId: "fenced-admin", orchestrationIntentHash: "a".repeat(64) };
    assert.equal((await preflight(fenced)).valid, false);
    await assert.rejects(async () => service.edit("ep", fenced));
    // A valid generation request reaches its own checks, rather than failing schema validation.
    const generationInput = productionPreflightRequestSchema.parse({ action: "generate", request: {
        runId: "verify-only", idempotencyKey: "verify-only", expectedRevision: current.revision, version: 3, inputBasis: "published", targets: ["segment:" + targets[0]],
    } });
    const generation = await service.preflight("ep", generationInput);
    assert.equal(generation.generationReady, false); assert.equal(generation.valid, false);
    assert.ok(generation.diagnostics.some(d => !d.code.includes("SCHEMA")), JSON.stringify(generation.diagnostics));
    assert.deepEqual(service.get("ep"), current);
});
