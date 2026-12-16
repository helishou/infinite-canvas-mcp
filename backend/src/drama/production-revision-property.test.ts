/**
 * 属性测试：制作稿编辑事务的 revision 语义（重放 / 冲突拒绝 / 推进）。
 *
 * 对应历史 bug 区：重复提交推进版本、重放再次执行写、过期请求覆盖新稿无提示。
 * 钉住 commitCore 的现行契约（见 production.ts 内注释「乐观锁放行」）：
 * 1. 实质写入把 revision 恰好推进 1，且不是重放。
 * 2. 同 operationId + 同请求 → replayed=true，revision 不推进。
 * 3. 同 operationId + 不同内容 → 拒绝（operationId 已用于不同制作稿操作）。
 * 4. expectedRevision 超过当前 revision（未来版本）→ ProductionConflictError。
 * 5. 过期但非未来的 expectedRevision → 乐观锁放行（last-write-wins），
 *    revision 仍推进 1，且写入内容生效。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { h3Prompt } from "../../tests/h3-prompt.js";
import type { CanvasGenerationService } from "../canvas/generation-service.js";
import { ensureProductionCanvas } from "./production-canvas.js";
import { EpisodeProductionRunner } from "./production-runner.js";
import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { BackendEventBus } from "../events.js";
import { EpisodeProductionService, ProductionConflictError } from "./production.js";
import { directorHash, promptHash } from "./director.js";
import type { DirectorProduction } from "@basketikun/canvas-agent/drama/production-contract";

function fixture(t: test.TestContext) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "production-revision-"));
    const file = path.join(directory, "db.sqlite"), db = new BackendDatabase(file), stores = createStores(db), events = new BackendEventBus();
    db.onCanvasCommit(commit => events.publishCanvasDelta({ entityId: commit.projectId, revision: commit.revision, operations: commit.operations }));
    db.upsertCanvasFolder({ id: "drama", name: "Drama", createdAt: new Date().toISOString(), isDrama: true });
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "Episode", synopsis: "" });
    const episode = new EpisodeProductionService(db, events, directory, false, () => {});
    t.after(() => { db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
    return { db, stores, events, episode, directory };
}

function director(): DirectorProduction {
    const source = { version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1, style_policy: "waived", style_policy_reason: "one existing identity reference",
        subject_registry: [], character_registry: [], scene_registry: [{ id: "room", name: "Room" }], script_scenes: [{ id: "morning", scene_id: "room", scene_name: "Morning", text: "First visit", beat_ids: ["b1"] }, { id: "night", scene_id: "room", scene_name: "Night", text: "Return", beat_ids: ["b2"] }],
        asset_plan: [{ asset_id: "ROLE", asset_name: "Character", version: "v1", depends_on: [] }, { asset_id: "FRAME", asset_name: "Opening frame", version: "v1", depends_on: ["ROLE"] }],
        shots: [{ id: "s1", title: "Entrance", scene_id: "room", timeline_id: "main", story_beat_ids: ["b1"], story_order: 0, duration_frames: 120, visual: "Enter", camera: "static" },
            { id: "s2", title: "Return", scene_id: "room", timeline_id: "main", story_beat_ids: ["b2"], story_order: 1, duration_frames: 120, visual: "Return", camera: "static" }],
        segments: [{ id: "seg1", timeline_id: "main", shot_ids: ["s1"], mode: "T2VA" }, { id: "seg2", timeline_id: "main", shot_ids: ["s2"], mode: "T2VA" }], ledger: { contract_version: 2, facts: [], timelines: [{ id: "main", start_frame: 0 }], initial: [], events: [], requirements: [], coverage: [] } };
    const sourceHash = directorHash(source), engine = { commit: "a".repeat(40), patchVersion: "test", runtimeId: "test-engine", version: "4.3.9" };
    const artifacts: DirectorProduction["artifacts"] = ["ROLE", "FRAME", "seg1", "seg2"].map(id => {
        const prompt = `integrated_multimodal_description:\n[Shot 1] Complete ${id}.\n\noverall_soundscape:\nN/A\n\nnon_diegetic_music:\nN/A\n`, sha256 = promptHash(prompt);
        return { id, targetId: id, kind: id.startsWith("seg") ? "h3" : "image", prompt, sha256, sourceHash, status: "ready", references: [], receipt: { sourceHash, promptHash: sha256, engineRuntimeId: engine.runtimeId, validator: "fixture" } };
    });
    return { schemaVersion: 1, engine, source, sourceHash, artifacts, assets: { ROLE: { version: "v1", status: "planned" } },
        modules: { story: { status: "committed", evidence: [], unresolved: [] } }, shotInputs: { s1: { assetIds: ["ROLE"], keyframePolicy: "new", keyframeAssetId: "FRAME" }, s2: { assetIds: ["ROLE"], keyframePolicy: "none" } },
        boundaries: [{ from: "seg1", to: "seg2", tailFrame: false, motionContext: false, reason: "Authored cut" }], executionAuthorized: false, unresolved: [], workflow: { mediaProductionMode: "automatic" } };
}

/** 与 production-canvas.test.ts 的 save() 相同：把 sourceHash 对齐到当前 source。 */
function normalize(d: DirectorProduction): DirectorProduction {
    d.sourceHash = directorHash(d.source);
    for (const artifact of d.artifacts) {
        if (artifact.status === "ready") {
            artifact.sourceHash = d.sourceHash;
            artifact.receipt.sourceHash = d.sourceHash;
        }
    }
    return d;
}

function editRaw(service: EpisodeProductionService, id: string, operationId: string, expectedRevision: number, d: DirectorProduction) {
    const director = normalize(structuredClone(d));
    const compiledTargets = new Set(director.artifacts.filter(artifact => artifact.status === "ready").map(artifact => artifact.targetId));
    return service.edit(id, { operationId, expectedRevision, ops: [{ type: "set_director_production", director }] }, undefined, false, undefined, undefined, compiledTargets);
}

async function captureResult(action: () => unknown): Promise<{ value?: unknown; error?: unknown }> {
    try {
        const result = action();
        return { value: result instanceof Promise ? await result : result };
    } catch (error) { return { error }; }
}

function mulberry32(seed: number) {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let value = state;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
}

test("property: 实质写入推进 1、同请求重放不推进、同 ID 不同内容拒绝、未来版本冲突", async (t) => {
    const f = fixture(t);
    const service = f.episode;
    const rand = mulberry32(20261208);
    let revision = service.get("ep").revision;
    for (let step = 1; step <= 8; step += 1) {
        const d = director();
        const sceneIndex = Math.floor(rand() * d.source.script_scenes.length);
        d.source.script_scenes[sceneIndex].text = `第 ${step} 轮场景文本修订 ${Math.floor(rand() * 1e6)}`;
        const operationId = `op-${step}`;
        const before = revision;

        // 1. 当前 revision 实质写入：恰好推进 1，且不是重放。
        const first = await captureResult(() => editRaw(service, "ep", operationId, before, d));
        assert.ok(!first.error, `step ${step}: 意外错误 ${String((first.error as Error)?.message ?? first.error)}`);
        assert.notEqual((first.value as { replayed?: boolean }).replayed, true, `step ${step}: 首写不应是重放`);
        revision = service.get("ep").revision;
        assert.equal(revision, before + 1, `step ${step}: revision 应恰好推进 1`);

        // 2. 同 operationId + 同请求重放：revision 不推进，标记 replayed。
        const replay = await captureResult(() => editRaw(service, "ep", operationId, before, d));
        assert.ok(!replay.error, `step ${step}: 重放意外错误 ${String((replay.error as Error)?.message ?? replay.error)}`);
        assert.equal((replay.value as { replayed?: boolean }).replayed, true, `step ${step}: 重放应标记 replayed`);
        assert.equal(service.get("ep").revision, before + 1, `step ${step}: 重放不应推进 revision`);

        // 3. 同 operationId + 不同内容：拒绝，revision 不动。
        const different = structuredClone(d);
        const scenes = different.source.script_scenes as Array<Record<string, unknown>>;
        scenes[sceneIndex].text = `${String(scenes[sceneIndex].text)}-changed`;
        const conflict = await captureResult(() => editRaw(service, "ep", operationId, before + 1, different));
        assert.ok(conflict.error instanceof Error, `step ${step}: 同 ID 不同内容应被拒绝`);
        assert.match((conflict.error as Error).message, /operationId 已用于不同制作稿操作/, `step ${step}`);
        assert.equal(service.get("ep").revision, before + 1, `step ${step}: 拒绝后 revision 不应变化`);

        // 4. expectedRevision 超过当前 revision（未来版本）：ProductionConflictError。
        const future = await captureResult(() => editRaw(service, "ep", `op-future-${step}`, before + 3, director()));
        assert.ok(future.error instanceof ProductionConflictError, `step ${step}: 未来版本应抛 ProductionConflictError`);
        assert.equal(service.get("ep").revision, before + 1, `step ${step}: 冲突后 revision 不应变化`);

        revision = before + 1;
    }
});

test("property: 过期但非未来的 expectedRevision 乐观锁放行，写入生效且 revision 推进", async (t) => {
    const f = fixture(t);
    const service = f.episode;
    const r0 = service.get("ep").revision;
    const d1 = director();
    (d1.source.script_scenes as Array<Record<string, unknown>>)[0].text = "第一次写入";
    const first = await captureResult(() => editRaw(service, "ep", "op-first", r0, d1));
    assert.ok(!first.error, `首写意外错误 ${String((first.error as Error)?.message ?? first.error)}`);
    const r1 = service.get("ep").revision;
    assert.equal(r1, r0 + 1);

    const d2 = director();
    (d2.source.script_scenes as Array<Record<string, unknown>>)[1].text = "过期写入";
    // commitCore 现行语义（源码注释）：乐观锁放行，客户端过期 revision 不再拦截，版本号继续自增。
    const stale = await captureResult(() => editRaw(service, "ep", "op-stale", r0, d2));
    assert.ok(!stale.error, `过期写入意外错误 ${String((stale.error as Error)?.message ?? stale.error)}`);
    assert.notEqual((stale.value as { replayed?: boolean }).replayed, true);
    assert.equal(service.get("ep").revision, r1 + 1, "过期写入仍应推进 revision");
    const draft = service.get("ep").draft as { director?: DirectorProduction };
    const scenes = draft.director?.source.script_scenes as Array<Record<string, unknown>> | undefined;
    assert.equal(String(scenes?.[1]?.text), "过期写入", "last-write-wins：过期请求的内容应生效");
});
test("property: direct prompt batches are atomic at every failure point and replay only for their owner", async t => {
    const { db, stores, episode, directory, events } = fixture(t);
    const standalone = new EpisodeProductionService(db, events, directory, true, () => {});
    const episodeProject = ensureProductionCanvas(db, "episode", "ep").project.id;
    db.createCanvasProject({ id: "ep", title: "Standalone", nodes: [], connections: [], viewport: { x: 0, y: 0, k: 1 } });
    const owners = [
        { kind: "episode", service: episode, project: episodeProject },
        { kind: "canvas", service: standalone, project: "ep" },
    ] as const;
    for (const { kind, service } of owners) {
        const data = director();
        for (const input of Object.values(data.shotInputs)) {
            input.assetIds = [];
            input.keyframePolicy = "none";
            delete input.keyframeAssetId;
        }
        await editRaw(service, "ep", kind + "-source", service.get("ep").revision, data);
        const runner = new EpisodeProductionRunner(service, stores, {} as CanvasGenerationService);
        await runner.prepareTargets("ep", service.get("ep").revision, ["segment:seg1", "segment:seg2"], kind + "-prepare");
    }

    const notices: string[] = [];
    db.onCanvasCommit(commit => notices.push(commit.projectId + ":" + commit.revision));
    const prompts = () => db.db.prepare("SELECT * FROM episode_segment_prompt_states ORDER BY episode_id,segment_id").all();
    const snapshot = () => ({
        owners: owners.map(({ service, project }) => ({ record: service.get("ep"), project: db.getCanvasProject(project) })),
        prompts: prompts(),
        keys: db.db.prepare("SELECT * FROM production_operation_keys ORDER BY rowid").all(),
        receipts: owners.map(({ kind }) => db.db.prepare(`SELECT * FROM ${kind}_production_operations ORDER BY rowid`).all()),
        notices: notices.slice(),
    });
    const write = (shot: number, prompt: string) => ({
        type: "set_director_clip_prompt", shotId: "s" + shot, confirmed: true, prompt: h3Prompt(prompt),
        allowDirectClipEdit: true, reason: "测试正式片段的原子写回与幂等重放",
    });
    let rollbacks = 0, batches = 0;
    // Exhaust all nonempty words over two targets with length <= 2. This includes repeated writes to a single Clip.
    for (const word of [[1], [2], [1, 1], [1, 2], [2, 1], [2, 2]]) {
        for (const [index, { service, project, kind }] of owners.entries()) {
            const before = snapshot();
            const peer = 1 - index;
            const operationId = "batch-" + word.join(""); // identical IDs across both namespaces
            const trace = JSON.stringify({ word, kind });
            const request = {
                operationId, expectedRevision: service.get("ep").revision,
                ops: word.map((shot, i) => write(shot, [kind, operationId, i].join("-"))),
            };
            for (let failure = 0; failure <= word.length; failure++) {
                const ops: Array<ReturnType<typeof write> & { canvasRevision?: number }> = request.ops.slice();
                if (failure < word.length) ops[failure] = { ...ops[failure], canvasRevision: 0 };
                const abort = () => {
                    const key = db.db.prepare("SELECT 1 FROM production_operation_keys WHERE owner_kind=? AND owner_id='ep' AND operation_id=?")
                        .get(kind, operationId);
                    assert.ok(key, "the commit hook must observe the staged key");
                    throw new Error("abort after receipt");
                };
                await assert.rejects(async () => service.edit("ep", { ...request, ops }, undefined, false,
                    failure === word.length ? abort : undefined), failure < word.length ? /画布版本/ : /abort after receipt/, trace);
                assert.deepEqual(snapshot(), before, trace + " failure=" + failure);
                rollbacks++;
            }
            const committed = await service.edit("ep", request);
            const after = snapshot();
            assert.deepEqual(after.owners[peer], before.owners[peer], trace);
            if (kind === "canvas") assert.deepEqual(after.prompts, before.prompts, trace);
            assert.equal(after.keys.length, before.keys.length + 1, trace);
            assert.equal(after.receipts[index].length, before.receipts[index].length + 1, trace);
            assert.equal(after.receipts[peer].length, before.receipts[peer].length, trace);
            assert.ok(after.notices.length > before.notices.length, trace);
            const model = new Map(word.map((shot, i) => ["seg" + shot, request.ops[i].prompt]));
            for (const [target, expected] of model) {
                const group = committed.draft.clipGroups.find(group => group.id === target)!;
                const nodes = db.getCanvasProject(project)!.nodes as Array<{
                    id: string; metadata: { segments: Array<{ id: string; prompt: string }> };
                }>;
                const node = nodes.find(node => node.id === group.nodeId)!;
                assert.equal(node.metadata.segments.find(segment => segment.id === group.segmentId)!.prompt, expected, trace);
                if (kind === "episode") assert.ok(after.prompts.some(row => row.segment_id === target && row.prompt_status === "ready"), trace);
            }
            const replay = await service.edit("ep", request);
            assert.equal(replay.replayed, true, trace);
            assert.equal(replay.revision, committed.revision, trace);
            await assert.rejects(async () => service.edit("ep", { ...request, ops: [write(1, "different")] }), /operationId/, trace);
            assert.deepEqual(snapshot(), after, trace);
            db.db.prepare(`DELETE FROM ${kind}_production_operations WHERE operation_id=?`).run(operationId);
            const pruned = snapshot();
            await assert.rejects(async () => service.edit("ep", request), { code: "OPERATION_RECEIPT_UNAVAILABLE" }, trace);
            assert.deepEqual(snapshot(), pruned, trace);
            batches++;
        }
    }
    assert.deepEqual({ batches, rollbacks }, { batches: 12, rollbacks: 32 });
    assert.equal(stores.tasks.list().length, 0);
});
