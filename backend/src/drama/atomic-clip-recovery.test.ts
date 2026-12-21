import express from "express";
import { once } from "node:events";
import { registerDramaProductionRoutes } from "../server/drama-production-routes.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { directorProductionSchema } from "@basketikun/canvas-agent/drama/production-contract";
import { compileReferenceSubmission } from "@basketikun/canvas-agent/reference-contract";
import { h3Prompt } from "../../tests/h3-prompt.js";
import type { CanvasGenerationService } from "../canvas/generation-service.js";
import { BackendDatabase } from "../db.js";
import { BackendEventBus } from "../events.js";
import { createStores } from "../stores/index.js";
import { directorHash } from "./director.js";
import { ensureProductionCanvas } from "./production-canvas.js";
import { EpisodeProductionRunner } from "./production-runner.js";
import { EpisodeProductionService } from "./production.js";

async function fixture(t: test.TestContext) {
    const dir = mkdtempSync(join(tmpdir(), "atomic-clip-recovery-"));
    const connect = () => {
        const db = new BackendDatabase(join(dir, "episode.sqlite")), events = new BackendEventBus();
        const service = new EpisodeProductionService(db, events, dir, false, () => {});
        const deltas: number[] = [];
        db.onCanvasCommit(commit => deltas.push(commit.revision));
        return { db, events, service, deltas };
    };
    let f = connect();
    t.after(() => { f.db.close(); rmSync(dir, { recursive: true, force: true }); });
    f.db.upsertCanvasFolder({ id: "drama", name: "Drama", createdAt: new Date().toISOString(), isDrama: true });
    f.db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "Episode", synopsis: "" });
    const projectId = ensureProductionCanvas(f.db, "episode", "ep").project.id;
    const source = { version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1,
        scene_registry: [{ id: "room", name: "Room" }], script_scenes: [{ id: "entry", scene_id: "room", scene_name: "Visit", text: "Arrival", beat_ids: ["b1"] }],
        subject_registry: [], asset_plan: [],
        shots: [{ id: "s", title: "Visitor", scene_id: "room", timeline_id: "main", story_beat_ids: ["b1"], story_order: 0, duration_frames: 120, visual: "Enter", camera: "static" }],
        segments: [{ id: "c", timeline_id: "main", shot_ids: ["s"], mode: "Ref2VA" }],
        ledger: { contract_version: 2, facts: [], timelines: [{ id: "main", start_frame: 0 }], initial: [], events: [], requirements: [], coverage: [] } };
    const director = directorProductionSchema.parse({ schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "test", runtimeId: "test", version: "test" },
        source, sourceHash: directorHash(source), assets: {}, shotInputs: { s: { assetIds: [], keyframePolicy: "none" } }, modules: {}, artifacts: [], boundaries: [], unresolved: [], workflow: {}, executionAuthorized: false });
    const seeded = await f.service.edit("ep", { operationId: "init", expectedRevision: 0, ops: [{ type: "set_director_production", director }] });
    const runner = new EpisodeProductionRunner(f.service, createStores(f.db), {} as CanvasGenerationService);
    const ready = await runner.prepareTargets("ep", seeded.revision, ["segment:c"], "prepare");
    const { nodeId, segmentId } = ready.draft.clipGroups.find(group => group.id === "c")!;
    const canvas = () => f.db.getCanvasProject(projectId)!;
    const clip = () => (canvas().nodes as any[]).find(node => node.id === nodeId).metadata.segments.find((item: any) => item.id === segmentId);
    const refs = ["one", "two"].map(id => ({ id, assetId: id, storageKey: "image:" + id, mediaType: "image", usage: "reference", enabled: true }));
    f.db.applyCanvasProjectOperations(projectId, Number(canvas().revision), [{ type: "update_h3_segment", nodeId: nodeId!, segmentId: segmentId!,
        patch: { prompt: h3Prompt("A visitor lifts the first object shown in <Picture 1>."), referenceBindings: refs, referenceOrder: ["one", "two"] },
    }], { operationId: "seed", runtimeWrite: true });
    const expectedCanvasRevision = Number(canvas().revision), operationId = "save-clip";
    const ops = [
        { type: "patch_director_source", entity: "shot", id: "s", patch: { visual: "Set down the other object.", duration_frames: 144 } },
        { type: "set_segment_reference_policy", canvasEdit: { projectId, nodeId, segmentId, expectedCanvasRevision }, segmentId: "c", mode: "manual", order: ["two", "one"], disabled: ["one"] },
        { type: "set_director_clip_prompt", shotId: "s", confirmed: true, allowDirectClipEdit: true, reason: "Update the same Clip.", prompt: h3Prompt("A visitor sets down the object from <Picture 1>.") },
    ];
    const request = { operationId, expectedRevision: ready.revision, ops };
    const state = () => ({
        revision: f.service.get("ep").revision, source: f.service.get("ep").draft.director!.source, canvas: canvas(),
        promptState: f.db.db.prepare("SELECT * FROM episode_segment_prompt_states WHERE episode_id='ep' AND segment_id='c'").get(),
        receipt: f.db.db.prepare("SELECT request_hash FROM episode_production_operations WHERE operation_id=?").get(operationId),
        key: f.db.db.prepare("SELECT committed_revision FROM production_operation_keys WHERE owner_kind='episode' AND owner_id='ep' AND operation_id=?").get(operationId),
    });
    f.deltas.length = 0;
    return { directory: dir, get current() { return f; }, request, state, canvas, clip, restart() { f.db.close(); f = connect(); } };
}

for (const fault of ["ABORT", "ROLLBACK"]) test(`late SQLite ${fault} rolls back the Clip, Shot, receipt and notices; after reopen the original request commits exactly once`, async t => {
    const fixtureState = await fixture(t);
    const { state, request, canvas, clip } = fixtureState, baseline = state();
    const { db, service, deltas, events } = fixtureState.current;
    const cursor = events.replay().cursor;
    // Fires after the canvas operations and production row + receipt have already been written.
    db.db.exec(`CREATE TEMP TRIGGER simulate_full BEFORE INSERT ON production_operation_keys WHEN NEW.operation_id='save-clip' BEGIN SELECT RAISE(${fault}, 'simulated late write failure'); END`);
    await assert.rejects(async () => service.edit("ep", request), /simulated late write failure/);
    assert.deepEqual(state(), baseline);
    assert.deepEqual(deltas, []);
    assert.deepEqual(events.since(cursor), []);
    fixtureState.restart(); // also drops the failing, connection-local trigger
    assert.deepEqual(state(), baseline);
    const accepted = await fixtureState.current.service.edit("ep", request);
    assert.equal(accepted.revision, baseline.revision + 1);
    const committed = state();
    assert.equal((committed.source.shots as any[])[0].duration_frames, 144);
    assert.deepEqual((committed.source.segments as any[])[0].referenceOverrides.disabled, ["one"]);
    assert.equal(clip().duration, 6);
    assert.match(clip().prompt, /sets down the object from <Picture 1>/);
    assert.deepEqual(compileReferenceSubmission(canvas(), clip()).references.map(r => r.id), ["two"]);
    assert.equal(committed.promptState?.prompt_status, "ready");
    assert.equal(committed.key?.committed_revision, accepted.revision);
    assert.ok(committed.receipt);
    fixtureState.restart();
    assert.deepEqual(state(), committed);
    const s = fixtureState.current.service;
    const replay = await s.edit("ep", request);
    assert.equal(replay.replayed, true);
    assert.equal(replay.revision, accepted.revision);
    await assert.rejects(async () => s.edit("ep", { ...request, ops: request.ops.slice(0, -1) }), /operationId/);
    assert.deepEqual(state(), committed);
    assert.deepEqual(fixtureState.current.deltas, []);
});

test("a failing postcommit production listener cannot turn a committed Clip edit into a failed save or suppress the canvas deltas", async t => {
    const f = await fixture(t), { events, service, deltas } = f.current, before = f.state();
    const unsubscribe = events.subscribe(event => {
        if (event.type === "drama-production.updated") throw new Error("simulated production listener failure");
    });
    const liveUpdates: number[] = [];
    events.subscribe(event => { if (event.type === "drama-production.updated") liveUpdates.push(Number((event.payload as { revision: number }).revision)); });
    const saved = await service.edit("ep", f.request);
    unsubscribe();
    assert.equal(saved.replayed, false);
    assert.equal(saved.revision, before.revision + 1);
    assert.deepEqual(liveUpdates, [saved.revision]);
    assert.ok(deltas.length > 0, "a failed production listener does not suppress committed canvas notifications");
    const after = f.state();
    f.restart();
    assert.deepEqual(f.state(), after);
    assert.equal((await f.current.service.edit("ep", f.request)).replayed, true);
    assert.deepEqual(f.state(), after);
});

test("an atomic slot change requires confirmation in the cited text, not an unrelated prose or header edit", async t => {
    const f = await fixture(t), { service } = f.current, before = f.state();
    const [shot, policy, prompt] = f.request.ops;
    const old = String(f.clip().prompt);
    const soundEdit = old.replace("Footsteps", "Creaking floorboards");
    const changedLegend = "参考图对应：<Picture 1> 替换图。\n" + old;
    for (const [index, draft] of [soundEdit, changedLegend].entries()) {
        const request = { ...f.request, operationId: `unconfirmed-${index}`, ops: [shot, policy, { ...prompt, prompt: draft }] };
        await assert.rejects(async () => service.edit("ep", request), /CLIP_PICTURE_CONFLICT.*Picture 1/);
        assert.deepEqual(f.state(), before);
    }
    // An explicit stable binding tag confirms the new image even when all other
    // prose is unchanged. The writer stores the final ordinal, not the marker.
    const explicit = old.replace("<Picture 1>", "{{picture:two}}");
    const saved = await service.edit("ep", { ...f.request, ops: [shot, policy, { ...prompt, prompt: explicit }] });
    assert.equal(saved.revision, before.revision + 1);
    assert.equal(f.clip().prompt, old);
    assert.deepEqual(compileReferenceSubmission(f.canvas(), f.clip()).references.map(ref => [ref.id, ref.ordinal]), [["two", 1]]);
});

async function httpProduction(t: test.TestContext, f: Awaited<ReturnType<typeof fixture>>, reopens: string[], onReopen?: () => void) {
    const { db, service } = f.current;
    const app = express();
    app.use(express.json());
    const canvasService = new EpisodeProductionService(db, undefined, f.directory, true, () => {});
    const reopen = (id: string) => { reopens.push(id); onReopen?.(); };
    registerDramaProductionRoutes(app, service, undefined, undefined, undefined, undefined, reopen);
    registerDramaProductionRoutes(app, canvasService, undefined, "/canvas/projects/:episodeId/production", undefined, undefined, reopen);
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    t.after(() => server.close());
    const url = `http://127.0.0.1:${(server.address() as {port:number}).port}`;
    return (path: string, body?: unknown) => fetch(url + path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
}

test("HTTP save notifies the canonical episode, never an unrelated identically named canvas, and a failed scheduler wake does not reject the save", async t => {
    const f = await fixture(t), { db, service } = f.current, reopened: string[] = [];
    const http = await httpProduction(t, f, reopened, () => { throw new Error("simulated scheduler failure"); });
    const projectId = f.canvas().id;
    const path = "/canvas/projects/" + projectId + "/production/ops";
    const response = await http(path, f.request);
    const data = await response.json() as any;
    assert.equal(response.status, 200, JSON.stringify({ error: data.error, reopened, committed: service.operationReceipt("ep", f.request.operationId)?.revision }));
    assert.equal(data.production.episodeId, "ep");
    assert.deepEqual(reopened, ["ep"]);
    assert.equal((await (await http(path, f.request)).json() as any).production.replayed, true);
    assert.deepEqual(reopened, ["ep"]);
    db.createCanvasProject({ id: "ep", title: "unrelated", nodes: [], connections: [] });
    await http("/canvas/projects/ep/production/ops", { operationId: "standalone", expectedRevision: 0, ops: [{ type: "set_settings", patch: { parallelScenes: true } }] }).then(async r => assert.equal(r.status, 200, JSON.stringify(await r.json())));
    assert.deepEqual(reopened, ["ep"], "the standalone canvas must not wake the episode whose ID is the same string");
});

test("a pruned HTTP receipt remains distinguishable from a never-committed edit without an orchestration hash", async t => {
    const f = await fixture(t), { db, service } = f.current;
    const http = await httpProduction(t, f, []);
    const accepted = await service.edit("ep", f.request);
    const path = "/drama/episodes/ep/production/operations/" + f.request.operationId + "/receipt";
    const historic = await (await http(path)).json() as any;
    assert.equal(historic.production.revision, accepted.revision);
    db.db.prepare("DELETE FROM episode_production_operations WHERE episode_id=? AND operation_id=?").run("ep", f.request.operationId);
    assert.equal(db.db.prepare("SELECT committed_revision FROM production_operation_keys WHERE owner_kind='episode' AND owner_id='ep' AND operation_id=?").get(f.request.operationId)?.committed_revision, accepted.revision);
    const pruned = await http(path), parsed = await pruned.json() as any;
    assert.equal(parsed.committed, true, JSON.stringify(parsed));
    assert.equal(parsed.code, "OPERATION_RECEIPT_UNAVAILABLE");
    assert.equal(pruned.status, 409);
    assert.deepEqual(await (await http(path.replace("save-clip", "never-written"))).json(), { ok: true, found: false });
    assert.deepEqual(await (await http(path.replace("/ep/", "/another-episode/"))).json(), { ok: true, found: false });
});

test("an atomic picture recovery rolls the reference edit back when final prose cites a nonexistent picture", async t => {
    const f = await fixture(t), baseline = f.state();
    const [shot, references, prompt] = f.request.ops;
    await assert.rejects(async () => f.current.service.edit("ep", { ...f.request, ops: [shot, references,
        { ...prompt, prompt: h3Prompt("A visitor sets down the object from <Picture 99>.") },
    ] }), /Picture 99/);
    assert.deepEqual(f.state(), baseline);
    await f.current.service.edit("ep", f.request);
    assert.deepEqual(compileReferenceSubmission(f.canvas(), f.clip()).references.map(r => r.id), ["two"]);
});
