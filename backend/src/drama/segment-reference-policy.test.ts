import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import express from "express";

import { createStores } from "../stores/index.js";
import { registerDramaProductionRoutes } from "../server/drama-production-routes.js";
import { EpisodeProductionRunner } from "./production-runner.js";
import type { CanvasGenerationService } from "../canvas/generation-service.js";
import { characterGroupBindings, clipReferencePolicyBaseline, compileReferenceSubmission } from "@basketikun/canvas-agent/reference-contract";
import { BackendDatabase } from "../db.js";
import { EpisodeProductionService, ProductionConflictError } from "./production.js";
import { ensurePictureTagsForBindings } from "./production-edit/prompt.js";
import { H3RunPlanner } from "../canvas/h3-run-planner.js";
import { compileH3Submission } from "../canvas/h3-clip-compilation.js";
import { applySegmentReferenceOverrides } from "./clip-inputs.js";
import { sourceDirectSegment } from "./clip-inputs.js";
import { compilationScopeInput } from "@basketikun/canvas-agent/drama/compilation-scope";
import { productionEditSchema } from "@basketikun/canvas-agent/drama/production-contract";
import { clipRefreshScope } from "./clip-refresh.js";
import type { DirectorProduction } from "@basketikun/canvas-agent/drama/production-contract";

const compilerScopeHash = (director: DirectorProduction, segmentId: string) =>
    compilationScopeInput(director, clipRefreshScope(segmentId)).inputHash;

const HASH = "b".repeat(64);
const engine = { commit: "a".repeat(40), patchVersion: "p", runtimeId: "r", version: "4.3.9" };

function seededDirector(): DirectorProduction {
    return {
        schemaVersion: 1,
        engine,
        source: {
            version: 2,
            prompt_assembly: { version: 2 },
            subject_registry: [],
            shots: [{ id: "S1", scene_id: "SC_A", timeline_id: "main", story_order: 0, duration_frames: 96, subject_usages: [], keyframes: [], utterance_refs: [] }],
            segments: [{ id: "seg-1", shot_ids: ["S1"], mode: "Ref2VA" }],
            script_scenes: [{ id: "SC_A", scene_id: "SC_A", scene_name: "房间", blocks: [{ id: "B1", kind: "action", text: "她拿起信封。" }] }],
            utterances: [],
            asset_plan: [],
            character_registry: [],
            scene_registry: [],
            ledger: { contract_version: 2, facts: [], timelines: [{ id: "main" }], initial: [], events: [], requirements: [], coverage: [] },
        },
        sourceHash: HASH,
        modules: {},
        artifacts: [],
        assets: {},
        shotInputs: {},
        boundaries: [],
        executionAuthorized: false,
        unresolved: [],
        workflow: {},
    };
}

function fixture(t: test.TestContext) {
    const dir = mkdtempSync(join(tmpdir(), "segment-reference-policy-"));
    const db = new BackendDatabase(join(dir, "production.sqlite"));
    db.upsertCanvasFolder({ id: "drama", name: "测试剧目", createdAt: new Date().toISOString(), isDrama: true });
    db.createCanvasProject({ id: "canvas", title: "第一集", revision: 0, nodes: [], connections: [] });
    db.upsertDramaEpisode({ id: "episode", dramaId: "drama", episodeNumber: 1, title: "首集", synopsis: "梗概", fullPlot: "剧情", canvasId: "canvas" });
    // These tests verify the editor and projection without an external compiler runtime.
    const service = new EpisodeProductionService(db, undefined, dir, false, () => {});
    t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
    return { db, service, dir };
}

async function seed(t: test.TestContext) {
    const f = fixture(t);
    await f.service.edit("episode", {
        operationId: "seed", expectedRevision: 0,
        ops: [{ type: "set_director_production", director: seededDirector() }],
    });
    return f;
}

const seg = (id: string) => ({ id, storageKey: `media-${id}`, label: `<Picture ${id}>`, role: "character", enabled: true, usage: "reference" });

test("projection reorders and disables references strictly by the source-truth override", () => {
    const sourceSegments = [{ id: "seg-1", referenceOverrides: { mode: "manual", order: ["b", "a", "c"], disabled: ["b"] } }];
    const base = { referenceBindings: [seg("a"), seg("b"), seg("c")] };
    const out = applySegmentReferenceOverrides({ ...base, referenceBindings: [...base.referenceBindings] }, sourceSegments, "seg-1");
    assert.deepEqual(out.referenceOrder, ["b", "a", "c"]);
    assert.deepEqual(out.referenceBindings.map((b: any) => [b.id, b.enabled]), [["b", false], ["a", true], ["c", true]]);
    // 未列入 order 的绑定保持相对顺序追加到末尾，不丢失引用
    const partial = applySegmentReferenceOverrides({ referenceBindings: [seg("a"), seg("b"), seg("c")] },
        [{ id: "seg-1", referenceOverrides: { mode: "manual", order: ["c"], disabled: [] } }], "seg-1");
    assert.deepEqual(partial.referenceOrder, ["c", "a", "b"]);
});

test("projection leaves auto/unknown/unlisted overrides untouched and is idempotent", () => {
    const base = () => ({ referenceBindings: [seg("a"), seg("b")], referenceOrder: ["a", "b"] });
    const auto = applySegmentReferenceOverrides(base(), [{ id: "seg-1", referenceOverrides: { mode: "auto", order: ["b"], disabled: ["a"] } }], "seg-1");
    assert.deepEqual(auto.referenceOrder, ["a", "b"]);
    assert.deepEqual(auto.referenceBindings.map((b: any) => b.enabled), [true, true]);
    const unknown = applySegmentReferenceOverrides(base(), [], "missing");
    assert.deepEqual(unknown.referenceOrder, ["a", "b"]);
    const once = applySegmentReferenceOverrides(base(), [{ id: "seg-1", referenceOverrides: { mode: "manual", order: ["b", "a"], disabled: ["a"] } }], "seg-1");
    const twice = applySegmentReferenceOverrides(structuredClone(once), [{ id: "seg-1", referenceOverrides: { mode: "manual", order: ["b", "a"], disabled: ["a"] } }], "seg-1");
    assert.deepEqual(twice, once);
});

test("set_segment_reference_policy writes source truth, restores auto, and is idempotent by operationId", async (t) => {
    const { service } = await seed(t);
    let current = service.get("episode");
    const request = {
        operationId: "policy-manual", expectedRevision: current.revision,
        ops: [{ type: "set_segment_reference_policy" as const, segmentId: "seg-1", mode: "manual" as const, order: ["b", "a"], disabled: ["b"] }],
    };
    const saved = await service.edit("episode", request);
    assert.deepEqual((saved.draft.director!.source.segments as any[])[0].referenceOverrides, { mode: "manual", order: ["b", "a"], disabled: ["b"] });
    current = service.get("episode");
    const replay = await service.edit("episode", request);
    assert.equal(replay.revision, current.revision, "replay must not advance revision");

    // partial update merges into existing override
    const merged = await service.edit("episode", {
        operationId: "policy-partial", expectedRevision: replay.revision,
        ops: [{ type: "set_segment_reference_policy", segmentId: "seg-1", disabled: ["a"] }],
    });
    assert.deepEqual((merged.draft.director!.source.segments as any[])[0].referenceOverrides, { mode: "manual", order: ["b", "a"], disabled: ["a"] });

    // auto mode clears the override entirely -> derived again
    const auto = await service.edit("episode", {
        operationId: "policy-auto", expectedRevision: merged.revision,
        ops: [{ type: "set_segment_reference_policy", segmentId: "seg-1", mode: "auto" }],
    });
    assert.equal(Object.hasOwn((auto.draft.director!.source.segments as any[])[0], "referenceOverrides"), false);
});

test("additions append from studio and replace from canvas keep sorting policy", async (t) => {
    const { service } = await seed(t);
    const refA = { id: "a-ref", assetId: "a-asset", label: "A", role: "other", storageKey: "image:a", mediaType: "image", enabled: true, usage: "reference" };
    const refB = { id: "b-ref", assetId: "b-asset", label: "B", role: "other", storageKey: "image:b", mediaType: "image", enabled: true, usage: "reference" };
    // 制作台追加 + 人工排序启停
    let current = service.get("episode");
    let saved = await service.edit("episode", {
        operationId: "studio-add", expectedRevision: current.revision,
        ops: [{ type: "set_segment_reference_policy", segmentId: "seg-1", mode: "manual", order: ["a-ref", "b-ref"], disabled: ["b-ref"], additions: [refA, refB] }],
    });
    let policy = (saved.draft.director!.source.segments as any[])[0].referenceOverrides;
    assert.deepEqual(policy.additions.map((r: any) => r.id), ["a-ref", "b-ref"]);
    assert.deepEqual(policy.disabled, ["b-ref"]);
    // 画布手工删除 b、保留 a：replace 才真的移除，且保留人工排序/启停策略。
    current = service.get("episode");
    saved = await service.edit("episode", {
        operationId: "canvas-replace", expectedRevision: current.revision,
        ops: [{ type: "set_segment_reference_policy", segmentId: "seg-1", mode: "manual", order: ["a-ref"], disabled: [], additions: [refA], additionsMode: "replace" }],
    });
    policy = (saved.draft.director!.source.segments as any[])[0].referenceOverrides;
    assert.deepEqual(policy.additions.map((r: any) => r.id), ["a-ref"]);
    assert.equal(policy.mode, "manual");
    assert.deepEqual(policy.order, ["a-ref"]);
    assert.deepEqual(policy.disabled, []);
    // 投影结果只剩 a，且不会再冒出被删的 b
    const projected = applySegmentReferenceOverrides({ referenceBindings: [] },
        [{ id: "seg-1", referenceOverrides: policy }], "seg-1");
    assert.deepEqual(projected.referenceBindings.map((r: any) => r.id), ["a-ref"]);
});

test("set_segment_reference_policy rejects unknown segment and stale revision", async (t) => {
    const { service } = await seed(t);
    const current = service.get("episode");
    let unknownMessage = "";
    try {
        await service.edit("episode", { operationId: "unknown-target", expectedRevision: current.revision,
            ops: [{ type: "set_segment_reference_policy", segmentId: "missing", mode: "manual", order: [] }] });
    } catch (error) { unknownMessage = String((error as Error)?.message || error); }
    assert.match(unknownMessage, /SEGMENT_REFERENCE_TARGET_UNKNOWN/);

    let staleMessage = "";
    try {
        await service.edit("episode", { operationId: "stale", expectedRevision: current.revision + 1,
            ops: [{ type: "set_segment_reference_policy", segmentId: "seg-1", mode: "manual", order: [] }] });
    } catch (error) { staleMessage = String((error as Error)?.message || error); }
    assert.match(staleMessage, /revision|REVISION_CONFLICT|版本已变化/i);
});

test("policy edit changes the segment compilation-scope hash so H3 clip recompilation is triggered", async (t) => {
    const { service } = await seed(t);
    const before = structuredClone(service.get("episode").draft.director!);
    const beforeHash = compilerScopeHash(before, "seg-1");
    const current = service.get("episode");
    const saved = await service.edit("episode", {
        operationId: "policy-recompile", expectedRevision: current.revision,
        ops: [{ type: "set_segment_reference_policy", segmentId: "seg-1", mode: "manual", order: ["b", "a"], disabled: ["b"] }],
    });
    const afterHash = compilerScopeHash(saved.draft.director!, "seg-1");
    assert.notEqual(afterHash, beforeHash, "source override must alter compilationScope inputHash");
});

test("POST /production/episodes/:id/ops body is accepted by the shared edit contract", () => {
    const body = {
        operationId: "ui-reference-policy-1",
        expectedRevision: 12,
        ops: [{ type: "set_segment_reference_policy", segmentId: "seg-1", mode: "manual", order: ["b", "a"], disabled: ["b"] }],
    };
    assert.equal(productionEditSchema.safeParse(body).success, true);
    const restore = { ...body, operationId: "ui-reference-policy-2", ops: [{ type: "set_segment_reference_policy", segmentId: "seg-1", mode: "auto" }] };
    assert.equal(productionEditSchema.safeParse(restore).success, true);
});

test("投影按 excluded 排除已被画布删除的自动派生绑定，不复活场景图", () => {
    const segScene = { id: "scene-binding", assetId: "scene-asset", storageKey: "image:scene", label: "<Picture 1>", role: "scene", mediaType: "image", enabled: true, usage: "reference" };
    const segChar = { id: "char-binding", assetId: "char-asset", storageKey: "image:char", label: "<Picture 2>", role: "character_identity", mediaType: "image", enabled: true, usage: "reference" };
    const derived = () => ({ referenceBindings: [structuredClone(segScene), structuredClone(segChar)], referenceOrder: ["scene-binding", "char-binding"] });
    // 画布删除场景图后全量清单只剩角色图；源稿 excluded 记录被删的场景绑定快照。
    const policy = [{ id: "seg-1", referenceOverrides: { mode: "manual" as const, order: ["char-binding"], disabled: [], excluded: [segScene] } }];
    const out = applySegmentReferenceOverrides(derived(), policy, "seg-1");
    assert.deepEqual(out.referenceBindings.map((b: any) => b.id), ["char-binding"], "被删场景图不应在投影时复活");
    assert.deepEqual(out.referenceOrder, ["char-binding"]);
    // 幂等：重复投影不继续变化。
    const twice = applySegmentReferenceOverrides(structuredClone(out), policy, "seg-1");
    assert.deepEqual(twice.referenceBindings.map((b: any) => b.id), ["char-binding"]);
});

test("画布替换场景图：旧图被 exclusion 排除，新图经 additions 进入投影", () => {
    const oldScene = { id: "scene-binding", assetId: "scene-asset", storageKey: "image:scene-old", label: "<Picture 1>", role: "scene", mediaType: "image", enabled: true, usage: "reference" };
    const newScene = { id: "scene-binding", assetId: "new-asset", storageKey: "image:scene-new", label: "<Picture 1>", role: "scene", mediaType: "image", enabled: true, usage: "reference" };
    const derived = { referenceBindings: [structuredClone(oldScene)], referenceOrder: ["scene-binding"] };
    const policy = [{ id: "seg-1", referenceOverrides: { mode: "manual" as const, order: ["scene-binding"], disabled: [], additions: [newScene], excluded: [oldScene] } }];
    const out = applySegmentReferenceOverrides(derived, policy, "seg-1");
    assert.deepEqual(out.referenceBindings.map((b: any) => b.storageKey), ["image:scene-new"], "替换后应只剩新场景图，旧图不复活");
});

test("set_segment_reference_policy replace 模式按 excluded 持久化删除并投影生效", async (t) => {
    const { service } = await seed(t);
    const sceneRef = { id: "scene-1", assetId: "scene-asset", label: "<Picture 1>", role: "scene", storageKey: "image:scene", mediaType: "image", enabled: true, usage: "reference" };
    const charRef = { id: "char-1", assetId: "char-asset", label: "<Picture 2>", role: "character_identity", storageKey: "image:char", mediaType: "image", enabled: true, usage: "reference" };
    let current = service.get("episode");
    await service.edit("episode", {
        operationId: "canvas-delete-scene", expectedRevision: current.revision,
        ops: [{ type: "set_segment_reference_policy", segmentId: "seg-1", mode: "manual" as const, order: ["char-1"], disabled: [], additions: [charRef], additionsMode: "replace" as const, excluded: [sceneRef] }],
    });
    const policy = (service.get("episode").draft.director!.source.segments as any[])[0].referenceOverrides;
    assert.deepEqual(policy.excluded?.map((r: any) => r.id), ["scene-1"], "删除应持久化为 excluded");
    // 投影：派生重新产出场景+角色（像 prepare 重投影），场景图必须被排除。
    const projected = applySegmentReferenceOverrides({ referenceBindings: [structuredClone(sceneRef), structuredClone(charRef)] },
        [{ id: "seg-1", referenceOverrides: policy }], "seg-1");
    assert.deepEqual(projected.referenceBindings.map((r: any) => r.id), ["char-1"]);
    // 恢复自动应清除 excluded，场景图回来。
    current = service.get("episode");
    await service.edit("episode", {
        operationId: "canvas-restore-auto", expectedRevision: current.revision,
        ops: [{ type: "set_segment_reference_policy", segmentId: "seg-1", mode: "auto" as const }],
    });
    const restored = (service.get("episode").draft.director!.source.segments as any[])[0].referenceOverrides;
    assert.equal(restored?.excluded, undefined, "auto 应清除 excluded");
});

test("同 assetId 换图：excluded 只认旧 storageKey，新图不被误杀", () => {
    // 替换图与被删图同 assetId、不同 storageKey：旧口径按 assetId 排除会把新图误杀。
    const oldScene = { id: "scene-binding", assetId: "scene-asset", storageKey: "image:scene-old", label: "<Picture 1>", role: "scene", mediaType: "image", enabled: true };
    const newScene = { id: "scene-binding-2", assetId: "scene-asset", storageKey: "image:scene-new", label: "<Picture 1>", role: "scene", mediaType: "image", enabled: true };
    const derived = { referenceBindings: [structuredClone(oldScene), structuredClone(newScene)] };
    const policy = [{ id: "seg-1", referenceOverrides: { mode: "manual" as const, order: [], disabled: [], excluded: [oldScene] } }];
    const out = applySegmentReferenceOverrides(derived, policy, "seg-1");
    assert.deepEqual(out.referenceBindings.map((b: any) => b.storageKey), ["image:scene-new"], "同资产新图不应被旧排除误杀");
});

test("源稿直投也过覆写投影：已删场景图不借直投路径复活", () => {
    const scene = { id: "rb-scene", assetId: "scene-1", role: "scene", mediaType: "image", storageKey: "image:scene-del", enabled: true };
    const char = { id: "rb-char", assetId: "char-1", role: "character", mediaType: "image", storageKey: "image:char", enabled: true };
    const data: any = {
        director: {
            assets: {}, shotInputs: {}, artifacts: [], boundaries: [],
            source: {
                fps_num: 24, fps_den: 1,
                shots: [{ id: "SH-1", scene_id: "ROOM-A", duration_frames: 96 }],
                segments: [{
                    id: "CLIP_A", shot_ids: ["SH-1"], mode: "Ref2VA",
                    referenceOverrides: { mode: "manual", order: ["rb-char"], disabled: [], excluded: [{ ...scene }] },
                }],
                subject_registry: [], asset_plan: [],
            },
            sourceHash: "h",
        },
        clipGroups: [{ id: "CLIP_A", shotIds: ["SH-1"], nodeId: "H3-A", segmentId: "clip-a" }],
        settings: {},
    };
    const project: any = { id: "CANVAS", revision: 1, nodes: [{ id: "H3-A", type: "minimax-h3", metadata: { segments: [] } }], connections: [] };
    const existing: any = { id: "clip-a", prompt: "<Picture 1> 提示词", referenceBindings: [{ ...char }], referenceOrder: ["rb-char"] };
    const seg = sourceDirectSegment(project, data, data.clipGroups[0], "clip-a", existing, {}, false);
    assert.ok(seg, "直投应产出段");
    const projected = applySegmentReferenceOverrides(seg!, data.director.source.segments, "CLIP_A");
    assert.deepEqual(projected.referenceBindings.map((b: any) => b.storageKey), ["image:char"], "直投路径同样不得复活已删场景图");
});

test("auto 模式：无覆写时派生原样通过，手动删除后切回 auto 恢复派生", () => {
    const scene = { id: "s1", assetId: "a1", storageKey: "image:scene", label: "<Picture 1>", role: "scene", mediaType: "image", enabled: true };
    const derived = () => ({ referenceBindings: [structuredClone(scene)] });
    const autoPolicy = [{ id: "seg-1", referenceOverrides: { mode: "auto" as const, order: [], disabled: [] } }];
    assert.deepEqual(applySegmentReferenceOverrides(derived(), autoPolicy, "seg-1").referenceBindings.map((b: any) => b.id), ["s1"]);
    const manualPolicy = [{ id: "seg-1", referenceOverrides: { mode: "manual" as const, order: [], disabled: [], excluded: [scene] } }];
    assert.deepEqual(applySegmentReferenceOverrides(derived(), manualPolicy, "seg-1").referenceBindings, [], "manual+excluded 应排除");
    assert.deepEqual(applySegmentReferenceOverrides(derived(), autoPolicy, "seg-1").referenceBindings.map((b: any) => b.id), ["s1"], "切回 auto 后派生恢复");
});

const slot = (id: string, mediaType = "image", role = "other", enabled = true) => ({
    id, assetId: "asset-" + id, label: id, role, storageKey: mediaType + ":" + id, mediaType, enabled, usage: "reference",
});

async function boundClip(t: test.TestContext, prompt: string, director = seededDirector()) {
    const { db, service } = fixture(t);
    await service.edit("episode", {
        operationId: "seed", expectedRevision: 0, ops: [{ type: "set_director_production", director }],
    });
    const runner = new EpisodeProductionRunner(service, createStores(db), {} as CanvasGenerationService);
    const revision = () => service.get("episode").revision;
    const prepare = (operation: string) => runner.prepareTargets("episode", revision(), ["segment:seg-1"], operation);
    await prepare("materialize");
    const group = service.get("episode").draft.clipGroups[0];
    const project = () => db.getCanvasProject("canvas")!;
    const clip = () => (project().nodes as any[]).find(n => n.id === group.nodeId).metadata.segments.find((s: any) => s.id === group.segmentId);
    const address = () => ({
        projectId: "canvas", nodeId: group.nodeId!, segmentId: group.segmentId!, expectedCanvasRevision: Number(project().revision),
    });
    const referenceBindings = [slot("a"), slot("voice", "audio"), slot("off", "image", "other", false), slot("b")];
    db.applyCanvasProjectOperations("canvas", address().expectedCanvasRevision, [{
        type: "update_h3_segment", nodeId: group.nodeId!, segmentId: group.segmentId!,
        patch: { prompt, promptSourceHash: HASH, referenceBindings, referenceOrder: referenceBindings.map(ref => ref.id),
            resultStorageKey: "video:prior", results: [{ storageKey: "video:prior", prompt, referenceBindings }] },
    }], { operationId: "manual", runtimeWrite: true });
    const request = (operationId: string, changes: Record<string, unknown> = {}) => ({
        operationId, expectedRevision: revision(),
        ops: [{ type: "set_segment_reference_policy", segmentId: "seg-1", mode: "manual",
            order: ["b", "off", "voice", "a"], disabled: ["off"], ...changes }],
    });
    return { service, db, revision, project, clip, address, prepare, request };
}

for (const role of ["keyframe", "other"]) test(`detaching an unbound Clip first frame (role=${role}) preserves Shots and regenerates the automatic legend`, async t => {
    const f = await boundClip(t, "Original.");
    const anchor = { ...slot("first", "image", role), usage: "first_frame" };
    const retained = [slot("a"), slot("b")];
    const refs = { referenceBindings: [retained[0], anchor, retained[1]], referenceOrder: ["a", "first", "b"] };
    const set = (operationId: string, patch: Record<string, unknown>) => {
        const addr = f.address();
        f.db.applyCanvasProjectOperations(addr.projectId, addr.expectedCanvasRevision, [
            { type: "update_h3_segment", nodeId: addr.nodeId, segmentId: addr.segmentId, patch },
        ], { operationId, runtimeWrite: true });
    };
    const remove = async (operationId: string, id: string) => f.service.edit("episode", {
        operationId, expectedRevision: f.revision(), ops: [{ type: "replace_director_clip_storyboard",
            segmentId: "seg-1", canvasEdit: f.address(), patch: true, shots: [], removedStoryboardBindingIds: [id] }],
    });
    const body = "Keep the composition.";
    const candidate = { ...f.clip(), ...refs, prompt: "" };
    const oldSlots = compileReferenceSubmission(f.project(), candidate).references;
    const ordinal = oldSlots.find(ref => ref.id === anchor.id)!.ordinal;
    set("cited-anchor", { ...refs, prompt: `Match <Picture ${ordinal}> exactly.` });
    const cited = structuredClone(f.clip());
    await remove("remove-cited-frame", anchor.id);
    assert.deepEqual(f.clip().referenceBindings, retained);
    assert.equal(f.clip().prompt, cited.prompt);
    assert.ok(compileReferenceSubmission(f.project(), f.clip()).issues.some(i => i.code === "prompt_reference_identity_changed"));
    // Independently check an exact generated legend when removing the same kind of frame.
    set("implicit-anchor", { ...refs, productionClipProjection: cited.productionClipProjection, prompt: ensurePictureTagsForBindings(body, oldSlots) });
    const sourceBefore = structuredClone(f.service.get("episode").draft.director!.source);
    const canvasBefore = structuredClone(f.clip());
    await assert.rejects(() => remove("reject-non-frame", "a"), /CLIP_FRAME_REMOVE_CONFLICT/);
    await remove("remove-first-frame", anchor.id);
    const clip = f.clip();
    assert.deepEqual(clip.referenceBindings, retained);
    assert.deepEqual(clip.referenceOrder, ["a", "b"]);
    assert.deepEqual(clip.storyboardShots, canvasBefore.storyboardShots);
    assert.deepEqual(f.service.get("episode").draft.director!.source, sourceBefore);
    assert.deepEqual(clip.results, canvasBefore.results);
    assert.equal(clip.inputOutdated, true);
    const remaining = compileReferenceSubmission(f.project(), clip).references;
    assert.deepEqual(remaining.map(ref => ref.id), ["a", "b"]);
    assert.equal(clip.prompt, ensurePictureTagsForBindings(body, remaining));
});

test("HTTP: removing a storyboard thumbnail keeps other reference IDs and never writes projected Clip state", async t => {
    const assetId = "SHARED_production-shared-assets-dramaf_key_library-AST-CHAR-MULI";
    const director = seededDirector();
    director.source.asset_plan = [{ id: assetId, kind: "prop", asset_name: "留用素材", version: "v1", depends_on: [] }];
    const f = await boundClip(t, "Keep the wide shot.", director);
    const removed = slot("orphan-storyboard", "image", "storyboard");
    const retained = [slot("a"), slot("voice", "audio"), { ...slot("b"), assetId }];
    f.db.applyCanvasProjectOperations("canvas", f.address().expectedCanvasRevision, [{
        type: "update_h3_segment", nodeId: f.address().nodeId, segmentId: f.address().segmentId,
        patch: { referenceBindings: [removed, ...retained], referenceOrder: [removed, ...retained].map(ref => ref.id) },
    }], { operationId: "add-orphan-storyboard", runtimeWrite: true });
    const app = express();
    app.use(express.json());
    registerDramaProductionRoutes(app, f.service);
    const server = app.listen(0, "127.0.0.1");
    t.after(() => { server.closeAllConnections(); server.close(); });
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/drama/episodes/episode/production`;
    const read = async () => {
        const response = await fetch(url);
        const body = await response.json();
        assert.equal(response.status, 200, JSON.stringify(body));
        return body.production;
    };
    const post = async (operationId: string, production: any, segment: Record<string, unknown>) => {
        const response = await fetch(url + "/ops", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ operationId, expectedRevision: production.revision, ops: [{
                type: "replace_director_clip_storyboard", segmentId: "seg-1", canvasEdit: f.address(),
                segment, shots: production.draft.director.source.shots, shotInputs: { S1: { keyframePolicy: "none", assetIds: [] } },
                removedStoryboardBindingIds: [removed.id],
            }] }),
        });
        return { status: response.status, body: await response.json() };
    };
    const before = await read();
    const readSegment = before.draft.director.source.segments[0];
    assert.ok(readSegment.state.references.some((ref: { assetId?: string }) => ref.assetId === assetId));
    assert.ok(readSegment.state.references.some((ref: { assetId?: string }) => ref.assetId === removed.assetId));
    // Older clients sent the entire GET segment alongside the explicit removal.
    const result = await post("unlink-storyboard-ref", before, readSegment);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(f.revision(), before.revision + 1);
    assert.deepEqual(f.clip().referenceBindings, retained);
    assert.deepEqual(f.clip().storyboardShots.map((shot: { id: string }) => shot.id), ["S1"]);
    assert.equal(f.clip().prompt, "Keep the wide shot.");
    assert.equal(f.clip().resultStorageKey, "video:prior");
    assert.equal(Object.hasOwn((f.service.get("episode").draft.director!.source.segments as object[])[0], "state"), false);
    const after = await read(), afterSegment = after.draft.director.source.segments[0];
    assert.ok(afterSegment.state.references.some((ref: { assetId?: string }) => ref.assetId === assetId));
    assert.ok(!afterSegment.state.references.some((ref: { assetId?: string }) => ref.assetId === removed.assetId));

    const rejected = await post("bad-clip-summary", after, { ...afterSegment, summary: `Begin with ${assetId}.` });
    assert.equal(rejected.status, 400, JSON.stringify(rejected.body));
    assert.deepEqual(rejected.body.diagnostics.map(({ code, path, matchedText }: { code: string; path: string; matchedText: string }) =>
        [code, path, matchedText]), [["INTERNAL_ID_IN_PROMPT", "director.source.segments.0.summary", assetId]]);
    assert.equal(f.revision(), after.revision);
});

test("Studio, legacy prepare and H3 preserve authored Picture identities in a single revision", async t => {
    const prompt = "left <Picture 1>, right <picture  2>, again <Picture 1>. <Audio 1> <Subject 1>";
    const swapped = "left <Picture 2>, right <picture  1>, again <Picture 2>. <Audio 1> <Subject 1>";
    const f = await boundClip(t, prompt);
    const history = f.clip().results;
    const assertClip = (text: string, images: string[]) => {
        const clip = f.clip();
        assert.equal(clip.prompt, text);
        assert.equal(clip.promptSourceHash, HASH);
        assert.equal(clip.inputOutdated, true);
        assert.deepEqual(clip.results, history);
        assert.deepEqual(compileReferenceSubmission(f.project(), clip).references.filter(r => r.mediaType === "image").map(r => r.id), images);
    };
    const rev = f.address().expectedCanvasRevision;
    const request = f.request("studio-swap", { canvasEdit: f.address() });
    await f.service.edit("episode", request);
    assertClip(swapped, ["b", "a"]);
    assert.equal(f.address().expectedCanvasRevision, rev + 1);
    await f.service.edit("episode", request);
    assert.equal(f.address().expectedCanvasRevision, rev + 1, "replay never swaps twice");
    await f.prepare("refresh");
    assertClip(swapped, ["b", "a"]);
    await f.service.edit("episode", f.request("legacy", { order: ["a", "voice", "off", "b"] }));
    assertClip(prompt, ["a", "b"]);
    await f.prepare("legacy-prepare");
    assertClip(prompt, ["a", "b"]);
    await f.service.edit("episode", f.request("h3", { canvasEdit: f.address(), additionsMode: "replace", additions: f.clip().referenceBindings }));
    assertClip(swapped, ["b", "a"]);
});

test("removing an identity thumbnail drops its generated legend slot and preserves the grouped image", async t => {
    const f = await boundClip(t, "Original.");
    const outfit = { id: "day", pictureBindingId: "look:day", name: "常服", role: "character_turnaround", storageKey: "image:day", url: "/media/image%3Aday", enabled: true };
    const group = { id: "g", characterNodeId: "hero", characterAssetId: "actor", characterName: "陆沉", outfits: [outfit], outfitEnabled: true };
    const look = characterGroupBindings(group)[0].id;
    const duplicate = { ...slot("copied-identity", "image", "identity"), assetId: "actor", pictureBindingId: "identity:day", subjectId: "hero", storageKey: outfit.storageKey };
    const scene = slot("river", "image", "scene");
    const body = "The camera follows the movement past <Picture 3>.";
    const patch = { referenceBindings: [duplicate, scene], referenceOrder: [look, duplicate.id, scene.id], h3CharacterGroups: { g: group } };
    const oldSlots = compileReferenceSubmission(f.project(), { ...f.clip(), ...patch, prompt: "" }).references;
    assert.deepEqual(oldSlots.map(ref => ref.id), [look, duplicate.id, scene.id]);
    f.db.applyCanvasProjectOperations("canvas", f.address().expectedCanvasRevision, [
        { type: "add_node", id: "hero", nodeType: "character", position: { x: 0, y: 0 }, width: 250, height: 300, title: "陆沉",
            metadata: { characterAssetId: "actor", characterImages: [outfit] } },
        { type: "update_h3_segment", nodeId: f.address().nodeId, segmentId: f.address().segmentId,
            patch: { ...patch, prompt: ensurePictureTagsForBindings(body, oldSlots) } },
    ], { operationId: "same-image-two-slots", runtimeWrite: true });
    const history = structuredClone(f.clip().results);
    const request = f.request("remove-identity-thumbnail", {
        canvasEdit: f.address(), order: [look, scene.id], disabled: [], additionsMode: "replace", additions: [scene], excluded: [duplicate],
    });
    const check = () => {
        const clip = f.clip();
        const remaining = compileReferenceSubmission(f.project(), clip).references;
        assert.deepEqual(clip.referenceBindings.map((ref: { id: string }) => ref.id), [scene.id]);
        assert.deepEqual(remaining.map(ref => ref.id), [look, scene.id]);
        assert.equal(clip.h3CharacterGroups.g.outfits[0].storageKey, outfit.storageKey);
        assert.equal(clip.prompt, ensurePictureTagsForBindings(body.replace("Picture 3", "Picture 2"), remaining));
        assert.deepEqual(clip.results, history);
        assert.equal(clip.inputOutdated, true);
    };
    await f.service.edit("episode", request);
    check();
    await f.service.edit("episode", request);
    check();
    await f.prepare("refresh-after-removing-identity");
    check();
});

test("old clients still reject stale cursors; disabling a cited Picture saves and moves the error to generation", async t => {
    const f = await boundClip(t, "keep <Picture 1>");
    const before = f.project(), original = f.service.get("episode");
    const rejected = async (request: ReturnType<typeof f.request>, pattern: RegExp) => {
        await assert.rejects(async () => f.service.edit("episode", request), pattern);
        assert.deepEqual(f.project(), before);
        assert.deepEqual(f.service.get("episode").draft, original.draft);
        assert.equal(f.revision(), original.revision);
    };
    await rejected(f.request("canvas-revision", { canvasEdit: { ...f.address(), expectedCanvasRevision: 0 } }), /画布版本/);
    await rejected({ ...f.request("draft-revision", { canvasEdit: f.address() }), expectedRevision: 0 }, /版本|revision/i);
    const token = "keep <Picture 1>", order = ["a", "voice", "off", "b"];
    await f.service.edit("episode", f.request("disable-cited", { canvasEdit: f.address(), order, disabled: ["off", "a"] }));
    assert.equal(f.clip().prompt, token);
    const preflight = () => compileH3Submission(f.project(), f.clip(), "ref2va").compilation;
    assert.deepEqual(preflight().references.filter(r => r.mediaType === "image").map(r => r.id), ["b"]);
    assert.ok(preflight().issues.some(i => i.code === "prompt_reference_identity_changed"));
    await f.prepare("cited-still-disabled");
    assert.ok(preflight().issues.some(i => i.code === "prompt_reference_identity_changed"));
    await f.service.edit("episode", f.request("restore-cited", { canvasEdit: f.address(), order, disabled: ["off"] }));
    assert.equal(f.clip().prompt, token);
    assert.deepEqual(preflight().references.filter(r => r.mediaType === "image").map(r => r.id), ["a", "b"]);
    assert.ok(!preflight().issues.some(i => i.code === "prompt_reference_identity_changed"));
    assert.deepEqual(createStores(f.db).tasks.list(), []);

});

test("Studio preserves alias slots until dispatch and never renumbers Picture for non-image moves", async t => {
    const f = await boundClip(t, "<Picture 1> A; <Picture 2> B");
    await f.service.edit("episode", f.request("only-inactive", { canvasEdit: f.address(), order: ["off", "voice", "a", "b"] }));
    assert.equal(f.clip().prompt, "<Picture 1> A; <Picture 2> B");
    const bindings = [slot("a", "image", "scene"), slot("b", "image", "scene"), slot("prop")];
    f.db.applyCanvasProjectOperations("canvas", f.address().expectedCanvasRevision, [{
        type: "update_h3_segment", nodeId: f.address().nodeId, segmentId: f.address().segmentId,
        patch: { prompt: "A <Picture 1> B <Picture 2> C <Picture 3>", referenceBindings: bindings, referenceOrder: ["a", "b", "prop"] },
    }], { operationId: "scene-setup", runtimeWrite: true });
    await f.service.edit("episode", f.request("swap-scenes", { canvasEdit: f.address(), order: ["b", "prop", "a"], disabled: [] }));
    assert.equal(f.clip().prompt, "A <Picture 3> B <Picture 1> C <Picture 2>");
    const payload = compileReferenceSubmission(f.project(), f.clip(), { collapseSceneSlots: true, sceneDigest: () => HASH });
    assert.deepEqual(payload.references.map(r => r.id), ["b", "prop"]);
    assert.equal(payload.sceneReferenceAliases?.a, "b");
    assert.equal(payload.compiledPrompt, "A <Picture 1> B <Picture 1> C <Picture 2>");
    assert.equal(f.clip().prompt, "A <Picture 3> B <Picture 1> C <Picture 2>");
});

test("H3 and Studio persist live outfit slots through prepare without copying them into ordinary bindings", async t => {
    const f = await boundClip(t, "hero <Picture 1> scene <Picture 2> prop <Picture 3>");
    const outfit = { id: "day", name: "常服", role: "character_turnaround", storageKey: "image:day", url: "/media/image%3Aday", enabled: true };
    const hero = { id: "g", characterNodeId: "hero", characterAssetId: "actor", characterName: "主角", outfits: [outfit], outfitEnabled: true };
    const look = characterGroupBindings(hero)[0].id;
    f.db.applyCanvasProjectOperations("canvas", f.address().expectedCanvasRevision, [
        { type: "add_node", id: "hero", nodeType: "character", position: { x: 0, y: 0 }, width: 250, height: 300, title: "主角",
            metadata: { characterAssetId: "actor", characterImages: [outfit] } },
        { type: "update_h3_segment", nodeId: f.address().nodeId, segmentId: f.address().segmentId,
            patch: { referenceBindings: [slot("a"), slot("b")], referenceOrder: [look, "a", "b"], h3CharacterGroups: { g: hero } } },
    ], { operationId: "live-look", runtimeWrite: true });
    const check = (order: string[], prompt: string) => {
        assert.deepEqual(f.clip().referenceOrder, order);
        assert.deepEqual(f.clip().referenceBindings.map((item: any) => item.id), order.filter(id => id !== look));
        assert.deepEqual(compileReferenceSubmission(f.project(), f.clip()).references.map(r => r.id), order);
        assert.equal(f.clip().prompt, prompt);
    };
    const h3Order = ["b", look, "a"], studioOrder = ["a", look, "b"];
    const h3Prompt = "hero <Picture 2> scene <Picture 3> prop <Picture 1>";
    const studioPrompt = "hero <Picture 2> scene <Picture 1> prop <Picture 3>";
    await f.service.edit("episode", f.request("h3-move", { canvasEdit: f.address(), order: [...h3Order, "unknown"], disabled: [],
        additionsMode: "replace", additions: f.clip().referenceBindings }));
    check(h3Order, h3Prompt);
    await f.prepare("h3-reproject");
    check(h3Order, h3Prompt);
    await f.service.edit("episode", f.request("studio-move", { canvasEdit: f.address(), order: studioOrder, disabled: [] }));
    check(studioOrder, studioPrompt);
    await f.prepare("studio-reproject");
    check(studioOrder, studioPrompt);
});

test("H3 scene and tail-frame uses of one image survive a Studio edit and re-projection", async t => {
    const f = await boundClip(t, "Scene <Picture 1>; tail <Picture 2>.");
    const scene = slot("a", "image", "scene");
    const tail = { ...slot("b", "image", "scene"), storageKey: scene.storageKey, usage: "last_frame" };
    const archived = t.mock.method(f.db, "getMediaFile", (key: string) => key === scene.storageKey ? { storageKey: key } : undefined);
    await f.service.edit("episode", f.request("h3-replace-with-same-image-different-usage", {
        canvasEdit: f.address(), order: ["a", "b", "voice", "off"], additionsMode: "replace",
        additions: [scene, tail, slot("voice", "audio"), slot("off", "image", "other", false)],
        excluded: [slot("b")],
    }));
    assert.ok(archived.mock.calls.length);
    const check = () => {
        const clip = f.clip();
        const compiled = compileReferenceSubmission(f.project(), clip, { collapseSceneSlots: true });
        assert.deepEqual(compiled.references.filter(r => r.mediaType === "image").map(r => [r.id, r.storageKey, r.role, r.usage, r.ordinal]),
            [["a", scene.storageKey, "scene", "reference", 1], ["b", scene.storageKey, "scene", "last_frame", 2]]);
        assert.equal(compiled.compiledPrompt, "Scene <Picture 1>; tail <Picture 2>.");
    };
    check();

    // Legacy callers send the same policy as Studio sans an explicit canvas address.
    // This still writes the current Clip and must not rewrite the authored additions.
    await f.service.edit("episode", f.request("studio-reorder-non-image", { order: ["voice", "a", "b", "off"] }));
    const policy = (f.service.get("episode").draft.director!.source.segments as any[])[0].referenceOverrides;
    assert.deepEqual(policy.additions.filter((r: any) => r.storageKey === scene.storageKey).map((r: any) => r.id), ["a", "b"]);
    await f.prepare("same-media-reproject");
    check();
});

test("source-only re-projection distinguishes semantic uses, and deletion excludes only the removed use", () => {
    const scene = slot("scene", "image", "scene");
    const tail = { ...scene, id: "tail", usage: "last_frame" };
    const composition = { ...scene, id: "composition", role: "blocking" };
    const make = (referenceBindings: any[], additions: any[] = [], excluded: any[] = []) =>
        applySegmentReferenceOverrides({ referenceBindings }, [{ id: "seg", referenceOverrides: {
            mode: "manual", order: ["tail", "scene", "composition"], additions, excluded,
        } }], "seg").referenceBindings.map((r: any) => r.id);
    assert.deepEqual(make([], [scene, tail, composition]), ["tail", "scene", "composition"]);
    assert.deepEqual(make([scene], [tail, composition]), ["tail", "scene", "composition"]);
    assert.deepEqual(make([scene, tail, composition], [composition], [tail]), ["scene", "composition"]);
    assert.deepEqual(make([scene, tail, composition], [], [{ ...tail, id: "old-tail-id" }]),
        ["scene", "composition"], "persisted exclusion survives rederived binding IDs without deleting another use");
});

test("reprojection prefers a saved replacement over an older canvas row with the same ID", () => {
    const previous = { ...slot("a"), sourceNodeId: "old-link", resultSelectionPolicy: { mode: "node_selection" } };
    const replacement = { ...slot("a"), storageKey: "image:new", mediaBinding: "fixed_archive" };
    const neighbor = slot("b");
    const source = [{ id: "seg", referenceOverrides: { mode: "manual", additions: [replacement], order: ["a", "b"] } }];
    for (const baseline of [[previous, neighbor], [neighbor, previous], [neighbor]]) {
        const projected = applySegmentReferenceOverrides({ referenceBindings: baseline }, source, "seg");
        assert.deepEqual(projected.referenceBindings, [replacement, neighbor]);
        assert.deepEqual(projected.referenceOrder, ["a", "b"]);
    }
});

test("writing a fixed H3 replacement clears the former live source without changing other bindings", async t => {
    const f = await boundClip(t, "Linked <Picture 1>; neighbor <Picture 2>.");
    const image = (storageKey: string) => ({ storageKey, content: "/media/" + encodeURIComponent(storageKey) });
    const linked = { ...slot("a", "image", "blocking"), sourceNodeId: "fixture-source", resultSelectionPolicy: { mode: "node_selection" } };
    f.db.applyCanvasProjectOperations("canvas", f.address().expectedCanvasRevision, [
        { type: "add_node", id: "fixture-source", nodeType: "image", title: "fixture image",
            position: { x: 0, y: 0 }, width: 160, height: 160, metadata: image("image:a") },
        { type: "update_h3_segment", nodeId: f.address().nodeId, segmentId: f.address().segmentId,
            patch: { referenceBindings: [linked, slot("b")], referenceOrder: ["a", "b"] } },
    ], { operationId: "create-live-ref-source", runtimeWrite: true });
    t.mock.method(f.db, "getMediaFile", (key: string) => ({ storageKey: key }));
    const selected = { ...slot("a", "image", "blocking"), storageKey: "image:pinned", assetId: "asset-fixed", mediaBinding: "fixed_archive" };
    await f.service.edit("episode", f.request("replace-with-fixed-image", {
        canvasEdit: f.address(), order: ["a", "b"], disabled: [], additionsMode: "replace",
        additions: [selected], excluded: [linked],
    }));
    const assertPinned = () => {
        const current = f.clip();
        const authored = current.referenceBindings.find((ref: any) => ref.id === "a");
        assert.equal(authored.sourceNodeId, undefined);
        assert.equal(authored.resultSelectionPolicy, undefined);
        assert.equal(authored.mediaBinding, "fixed_archive");
        assert.deepEqual(compileReferenceSubmission(f.project(), current).references.map(ref => [ref.id, ref.storageKey]),
            [["a", "image:pinned"], ["b", "image:b"]]);
        assert.equal(current.prompt, "Linked <Picture 1>; neighbor <Picture 2>.");
    };
    assertPinned();
    const authored = (f.service.get("episode").draft.director!.source.segments as any[])[0].referenceOverrides.additions;
    assert.deepEqual(authored.map((row: any) => [row.id, row.storageKey, row.sourceNodeId, row.resultSelectionPolicy]),
        [["a", "image:pinned", undefined, undefined]]);
    f.db.applyCanvasProjectOperations("canvas", f.address().expectedCanvasRevision, [{
        type: "update_node", id: "fixture-source", metadata: image("image:changed"),
    }], { operationId: "replace-source-in-place", runtimeWrite: true });
    await f.prepare("reproject-fixed-image");
    assertPinned();
});

test("removing an authored addition does not copy or remove an untouched canvas binding", async t => {
    const f = await boundClip(t, "Keep the camera fixed.");
    const added = slot("new", "image", "blocking");
    t.mock.method(f.db, "getMediaFile", (key: string) => key === added.storageKey ? { storageKey: key } : undefined);
    await f.service.edit("episode", f.request("add-new-reference", {
        canvasEdit: f.address(), order: ["a", "new", "b"], additionsMode: "replace", additions: [added],
    }));
    assert.ok(f.clip().referenceBindings.some((ref: any) => ref.id === "new"));
    await f.service.edit("episode", f.request("remove-last-authored-reference", {
        canvasEdit: f.address(), order: ["a", "b"], additionsMode: "replace", additions: [],
    }));
    const check = () => {
        const rows = f.clip().referenceBindings;
        assert.equal(rows.some((ref: any) => ref.id === "new"), false);
        assert.ok(rows.some((ref: any) => ref.id === "b"));
        const policy = (f.service.get("episode").draft.director!.source.segments as any[])[0].referenceOverrides;
        assert.deepEqual(policy.additions || [], []);
    };
    check();
    await f.prepare("reproject-removed-authored-reference");
    check();
});

test("a Clip reference replacement cannot silently transfer an authored outfit to the other actor", async t => {
    const prompt = "subject_definitions:\n<Subject 1> is Alice, face <Picture 1>, outfit <Picture 3>.\n<Subject 2> is Bob in <Picture 2>.\nsummary:\n<Subject 1> turns.";
    const f = await boundClip(t, prompt);
    const refs = [
        { ...slot("alice", "image", "character_identity"), subjectId: "wearer-a", label: "Alice" },
        { ...slot("bob", "image", "character_identity"), subjectId: "wearer-b", label: "Bob" },
        { ...slot("look", "image", "character_turnaround"), subjectId: "wearer-a", label: "Borrowed coat" },
    ];
    f.db.applyCanvasProjectOperations("canvas", f.address().expectedCanvasRevision, [{
        type: "update_h3_segment", nodeId: f.address().nodeId, segmentId: f.address().segmentId,
        patch: { referenceBindings: refs, referenceOrder: refs.map(r => r.id) },
    }], { operationId: "two-actors", runtimeWrite: true });
    const replace = (op: string, add: typeof refs[number], order = refs.map(r => r.id)) => f.request(op, {
        canvasEdit: f.address(), order, disabled: [], additionsMode: "replace", additions: [refs[0], refs[1], add],
    });
    const history = structuredClone(f.clip().results);
    for (const order of [["alice", "bob", "look"], ["alice", "look", "bob"]]) {
        await f.service.edit("episode", replace("reassign-" + order[1], { ...refs[2], subjectId: "wearer-b" }, order));
        assert.equal(f.clip().referenceBindings.find((r: any) => r.id === "look").subjectId, "wearer-b");
        assert.equal(f.clip().prompt, prompt);
        assert.ok(compileReferenceSubmission(f.project(), f.clip()).issues.some(i => i.code === "prompt_reference_identity_changed"));
        assert.deepEqual(f.clip().results, history);
    }
    t.mock.method(f.db, "getMediaFile", (key: string) => key === "image:replacement" ? { storageKey: key } : undefined);
    await f.service.edit("episode", replace("replace-media", { ...refs[2], assetId: "borrowed-from-bob", storageKey: "image:replacement" }));
    assert.equal(f.clip().prompt, prompt);
    assert.equal(f.clip().referenceBindings.find((ref: any) => ref.id === "look").storageKey, "image:replacement");
    const compiled = compileReferenceSubmission(f.project(), f.clip(), { strictAuthoredReferences: true });
    assert.deepEqual(compiled.subjectMap.map(row => [row.id, row.pictures]), [["wearer-a", [1, 3]], ["wearer-b", [2]]]);
    assert.ok(!compiled.issues.some(issue => issue.code === "prompt_subject_reference_conflict"));
});

const wallPrompt = (description: string) => [
    "subject_definitions:\n画面以镜墙与门框为主。",
    "summary:\n镜头沿厅内平移。",
    "retention_analysis:\n保持光向与空间关系。",
    "detailed_description:\n[Shot 1] " + description,
    "overall_soundscape:\n轻微脚步声。",
    "non_diegetic_music:\nN/A",
].join("\n\n");

test("an authorized prose repair releases a stale picture citation without automatically recreating it", async t => {
    const priorBody = wallPrompt("沿着 <Picture 1> 的镜墙平移。");
    // Simulate an old generated catalog whose label no longer matches the current
    // thumbnail, before the user removes that reference from the editable prose.
    const f = await boundClip(t, "参考图对应：<Picture 1> 旧镜墙图。\n" + priorBody);
    const previousResult = structuredClone(f.clip().results);
    const removeWall = (operationId: string) => f.service.edit("episode", f.request(operationId, {
        canvasEdit: f.address(), order: ["b", "voice", "off"], additionsMode: "replace", additions: [], excluded: [slot("a")],
    }));
    await removeWall("unlink-cited-wall");
    assert.ok(!f.clip().referenceBindings.some((ref: any) => ref.id === "a"));
    assert.ok(compileReferenceSubmission(f.project(), f.clip()).issues.some(i => i.code === "prompt_reference_identity_changed"));

    const body = wallPrompt("镜头沿墙边平移。");
    await f.service.edit("episode", { operationId: "repair-body", expectedRevision: f.revision(), ops: [{
        type: "set_director_clip_prompt", nodeId: f.address().nodeId, segmentId: f.address().segmentId,
        expectedRevision: f.address().expectedCanvasRevision, confirmed: true, allowDirectClipEdit: true,
        reason: "明确移除正文里的镜墙参考引用",
        replacements: [
            { oldText: "参考图对应：<Picture 1> 旧镜墙图。\n", newText: "" },
            { oldText: "沿着 <Picture 1> 的镜墙平移。", newText: "镜头沿墙边平移。" },
        ],
    }] });
    assert.equal(f.clip().prompt, body, "a missing Picture label is not an instruction to put it back");
    assert.ok(!compileReferenceSubmission(f.project(), f.clip()).issues.some(i => i.code === "prompt_reference_identity_changed"));
    await f.prepare("prepare-with-wall-detached");
    const clip = f.clip();
    const { compilation: compiled } = compileH3Submission(f.project(), clip, "ref2va");
    assert.equal(clip.prompt, body);
    assert.deepEqual(compiled.references.filter(r => r.mediaType === "image").map(r => [r.id, r.ordinal]), [["b", 1]]);
    assert.doesNotMatch(compiled.compiledPrompt, /Picture|旧镜墙图/);
    assert.deepEqual(clip.results, previousResult);
});

test("saving punctuation changes does not retarget a displaced Picture at H3 preflight", async t => {
    const original = wallPrompt("她进入房间，沿着 <Picture 1> 的镜墙平移。");
    const f = await boundClip(t, original);
    const stores = createStores(f.db);
    await f.service.edit("episode", f.request("disable-wall", {
        canvasEdit: f.address(), order: ["a", "voice", "off", "b"], disabled: ["off", "a"],
    }));
    const preview = () => {
        const { projectId, nodeId, segmentId } = f.address();
        return new H3RunPlanner(stores).preview({ projectId, nodeId, segmentId });
    };
    const identityErrors = () => preview().diagnostics.filter(issue => issue.code === "prompt_reference_identity_changed");
    const before = identityErrors();
    assert.equal(before.length, 1);
    const punctuationOnly = original.replace("房间，", "房间。");
    const save = (operationId: string, from: string, to: string) => f.service.edit("episode", {
        operationId, expectedRevision: f.revision(), ops: [{
            type: "set_director_clip_prompt", nodeId: f.address().nodeId, segmentId: f.address().segmentId,
            expectedRevision: f.address().expectedCanvasRevision, confirmed: true, allowDirectClipEdit: true,
            reason: "复查镜头描述与参考图引用", replacements: [{ oldText: from, newText: to }],
        }],
    });
    await save("copy-edit", "房间，", "房间。");
    assert.equal(f.clip().prompt, punctuationOnly);
    assert.deepEqual(identityErrors(), before);
    assert.equal(preview().ready, false);
    await save("drop-citation", "沿着 <Picture 1> 的镜墙平移。", "镜头沿墙边平移。");
    assert.deepEqual(identityErrors(), []);
    assert.deepEqual(stores.tasks.list(), []);
});

test("a handwritten first line is a real citation and never retargets when a different image takes its number", async t => {
    const body = "参考图对应：沿 <Picture 1> 里手绘的边界移动，不能换成门框。\n" + wallPrompt("镜头慢慢前移。");
    const f = await boundClip(t, "已保存的提示词。");
    await f.service.edit("episode", { operationId: "write-handwritten-first-line", expectedRevision: f.revision(), ops: [{
        type: "set_director_clip_prompt", nodeId: f.address().nodeId, segmentId: f.address().segmentId,
        confirmed: true, allowDirectClipEdit: true, reason: "保留用户正文开头手写的构图说明", prompt: body,
    }] });
    assert.equal(f.clip().prompt, body);
    const wrong = { ...slot("b"), id: "wrong-slot", storageKey: "image:alternate" };
    t.mock.method(f.db, "getMediaFile", (key: string) => key === wrong.storageKey ? { storageKey: key } : undefined);
    await f.service.edit("episode", f.request("different-identity-same-ordinal", {
        canvasEdit: f.address(), order: ["wrong-slot", "b", "voice", "off"], additionsMode: "replace", additions: [wrong], excluded: [slot("a")],
    }));
    assert.equal(f.clip().prompt, body);
    assert.ok(compileReferenceSubmission(f.project(), f.clip()).issues.some(i => i.code === "prompt_reference_identity_changed"));

    // The intentional replacement may preserve the same logical binding ID.
    const requested = { ...slot("a"), assetId: "wall-fixed", storageKey: wrong.storageKey, mediaBinding: "fixed_archive" };
    await f.service.edit("episode", f.request("explicit-same-slot-replacement", {
        canvasEdit: f.address(), order: ["a", "b", "voice", "off"], additionsMode: "replace", additions: [requested], excluded: [slot("a")],
    }));
    assert.equal(f.clip().prompt, body);
    const compiled = compileReferenceSubmission(f.project(), f.clip(), { strictAuthoredReferences: true });
    assert.deepEqual(compiled.references.filter(r => r.mediaType === "image").map(r => [r.id, r.storageKey, r.ordinal]),
        [["a", "image:alternate", 1], ["b", "image:b", 2]]);
});

test("standalone reference CAS accepts unrelated canvas and production writes but rejects changed slots, hidden source policy and wrong address", async t => {
    const f = await boundClip(t, "No citations.");
    const src = () => (f.service.get("episode").draft.director!.source.segments as any[])[0];
    const capture = (id: string) => f.request(id, { canvasEdit: f.address(), referenceBaseline: clipReferencePolicyBaseline(f.clip(), src()) });
    const independentBaseline = clipReferencePolicyBaseline(f.clip(), src());
    const independent = capture("reference-after-unrelated");
    await f.service.edit("episode", { expectedRevision: f.revision(), operationId: "unrelated-production", ops: [{ type: "set_settings", patch: { imageQuota: 12 } }] });
    const addr = f.address();
    f.db.applyCanvasProjectOperations("canvas", addr.expectedCanvasRevision, [{ type: "update_h3_segment", nodeId: addr.nodeId, segmentId: addr.segmentId,
        patch: { steps: 39 } }], { operationId: "independent-steps", runtimeWrite: true });
    assert.equal(clipReferencePolicyBaseline(f.clip(), src()), independentBaseline);
    await f.service.edit("episode", independent);
    assert.equal(f.service.get("episode").draft.settings.imageQuota, 12);
    assert.equal(f.clip().steps, 39);
    assert.deepEqual(f.clip().referenceOrder, independent.ops[0].order);
    const stale = capture("never-overwrite-changed-source");
    await f.service.edit("episode", f.request("new-hidden-exclusion", { canvasEdit: f.address(), additionsMode: "replace", additions: [], excluded: [slot("not-currently-attached")] }));
    const fail = async (request: unknown, reason: RegExp) => {
        const before = structuredClone(f.project()), revision = f.revision();
        await assert.rejects(async () => f.service.edit("episode", request), reason);
        assert.deepEqual(f.project(), before); assert.equal(f.revision(), revision);
    };
    await fail(stale, /参考顺序、素材或来源策略已变化/);
    const changed = capture("never-overwrite-changed-slot");
    f.db.applyCanvasProjectOperations("canvas", f.address().expectedCanvasRevision, [{ type: "update_h3_segment", nodeId: addr.nodeId, segmentId: addr.segmentId,
        patch: { referenceOrder: ["a", "off", "voice", "b"] } }], { operationId: "someone-else-reordered", runtimeWrite: true });
    await fail(changed, /参考顺序、素材或来源策略已变化/);
    await fail(f.request("future-canvas", { canvasEdit: { ...f.address(), expectedCanvasRevision: f.address().expectedCanvasRevision + 1 },
        referenceBaseline: clipReferencePolicyBaseline(f.clip(), src()) }), /画布版本/);
    await fail(f.request("other-target", { canvasEdit: { ...f.address(), nodeId: "foreign-node" },
        referenceBaseline: clipReferencePolicyBaseline(f.clip(), src()) }), /归属不一致/);
    await fail(f.request("missing-file", { canvasEdit: f.address(), additionsMode: "replace", additions: [slot("not-archived")],
        referenceBaseline: clipReferencePolicyBaseline(f.clip(), src()) }), /CLIP_REFERENCE_MEDIA_MISSING/);
});

test("an obsolete character-group media snapshot cannot veto an independent ordinary reference edit", async t => {
    const f = await boundClip(t, "No citations.");
    const src = () => (f.service.get("episode").draft.director!.source.segments as any[])[0];
    const g = { id: "g", characterNodeId: "hero", characterName: "Actor", outfitEnabled: true,
        outfits: [{ id: "day", name: "day", storageKey: "image:live", enabled: true }] };
    const live = characterGroupBindings(g)[0];
    const set = (id: string, patch: Record<string, unknown>) => {
        const addr = f.address();
        f.db.applyCanvasProjectOperations("canvas", addr.expectedCanvasRevision, [{ type: "update_h3_segment", nodeId: addr.nodeId,
            segmentId: addr.segmentId, patch }], { operationId: id, runtimeWrite: true });
    };
    const ordinary = [slot("a"), slot("b")], order = ["a", live.id, "b"];
    const retained = { ...live, assetId: "legacy-group-slot", storageKey: "image:stale" };
    set("initial-group-snapshot", { h3CharacterGroups: { g }, referenceBindings: [...ordinary, retained], referenceOrder: order });
    const stale = f.request("ordinary-after-cache-refresh", { canvasEdit: f.address(), order: ["b", live.id, "a"],
        referenceBaseline: clipReferencePolicyBaseline(f.clip(), src()) });
    set("refresh-only-the-snapshot", { referenceBindings: [...ordinary, { ...retained, storageKey: "image:refreshed" }] });
    await f.service.edit("episode", stale);
    assert.deepEqual(f.clip().referenceOrder, ["b", live.id, "a"]);
    assert.deepEqual(f.clip().h3CharacterGroups.g, g);
    assert.equal(f.clip().referenceBindings.find((r: any) => r.groupId === "g")?.storageKey, "image:refreshed");
    const beforeMembershipChange = f.request("ordinary-before-new-live-slot", { canvasEdit: f.address(), order,
        referenceBaseline: clipReferencePolicyBaseline(f.clip(), src()) });
    set("change-live-group-membership", { h3CharacterGroups: { g: { ...g, outfits: [...g.outfits, { id: "night", storageKey: "image:night" }] } } });
    await assert.rejects(async () => f.service.edit("episode", beforeMembershipChange), /参考顺序、素材或来源策略已变化/);
});

test("Studio canvas ops persist exact unfinished prompt text while H3 preflight still refuses missing Picture or model length", async t => {
    const f = await boundClip(t, wallPrompt("抬头。"));
    const stores = createStores(f.db);
    const aiConfig = { videoModel: "engine-local::fixture", channels: [{ id: "engine-local", models: [
        { name: "fixture", capability: "video", promptMaxChars: 300 },
    ] }] };
    stores.settings.set("ai.config", aiConfig);
    const write = (operationId: string, prompt: string) => {
        const { projectId, nodeId, segmentId, expectedCanvasRevision } = f.address();
        f.db.applyCanvasProjectOperations(projectId, expectedCanvasRevision, [{ type: "update_h3_segment", nodeId, segmentId,
            patch: { prompt, promptCustom: true, selectedVideoModelEnabled: true, selectedVideoModel: aiConfig.videoModel } }],
            { operationId, strictRevision: true });
        assert.equal(f.clip().prompt, prompt);
        return new H3RunPlanner(stores).preview({ projectId, nodeId, segmentId });
    };
    const missing = write("save-draft-before-binding", wallPrompt("参考 <Picture 9>。"));
    assert.equal(missing.ready, false);
    assert.match(missing.diagnostics.map(d => d.message).join(" "), /Picture 9/);
    const long = write("save-long-draft", wallPrompt("镜头转向水面。".repeat(60)));
    assert.equal(long.ready, false);
    assert.match(long.diagnostics.map(d => d.message).join(" "), /300/);
    const fixed = write("save-short-repair", wallPrompt("抬头。"));
    assert.ok(!fixed.diagnostics.some(d => /Picture 9|300/.test(d.message)));
    assert.deepEqual(stores.tasks.list(), []);
});

test("an addressed addition appends under the existing policy and restores automatic policy without losing the archived selection", async t => {
    const f = await boundClip(t, "No citations.");
    const src = () => (f.service.get("episode").draft.director!.source.segments as any[])[0];
    const append = (id: string) => f.service.edit("episode", { operationId: "append-" + id, expectedRevision: f.revision(), ops: [{
        type: "set_segment_reference_policy", segmentId: "seg-1", canvasEdit: f.address(), referenceBaseline: clipReferencePolicyBaseline(f.clip(), src()),
        additionsMode: "append", additions: [slot(id)],
    }] });
    t.mock.method(f.db, "getMediaFile", (key: string) => key.startsWith("image:new") ? { storageKey: key } : undefined);
    await append("new-auto");
    assert.equal(src().referenceOverrides.mode, "auto");
    assert.ok(f.clip().referenceBindings.some((r: any) => r.id === "new-auto"));
    await f.service.edit("episode", f.request("manual-order", { canvasEdit: f.address(), disabled: ["new-auto", "a"] }));
    const { order, disabled } = structuredClone(src().referenceOverrides);
    await append("new-manual");
    assert.deepEqual(src().referenceOverrides.order, order); assert.deepEqual(src().referenceOverrides.disabled, disabled);
    assert.ok(f.clip().referenceBindings.some((r: any) => r.id === "new-manual"));
    await f.service.edit("episode", { operationId: "restore", expectedRevision: f.revision(), ops: [{
        type: "set_segment_reference_policy", segmentId: "seg-1", canvasEdit: f.address(), referenceBaseline: clipReferencePolicyBaseline(f.clip(), src()), mode: "auto",
    }] });
    assert.equal(src().referenceOverrides.mode, "auto");
    assert.deepEqual(src().referenceOverrides.additions.map((r: any) => r.id), ["new-auto", "new-manual"]);
    assert.ok(f.clip().referenceBindings.find((r: any) => r.id === "new-auto").enabled);
    assert.ok(f.clip().referenceBindings.find((r: any) => r.id === "a").enabled);
    assert.ok(f.clip().referenceBindings.some((r: any) => r.id === "new-manual"));
});

test("an explicit save of an already restored formal reference list reconciles its prior witness", async t => {
    const body = wallPrompt("沿着 <Picture 1> 的镜墙平移。");
    const f = await boundClip(t, body);
    const original = structuredClone(f.clip());
    await f.service.edit("episode", f.request("witness-disable", {
        canvasEdit: f.address(), order: original.referenceOrder, disabled: ["off", "a"],
    }));
    assert.ok(f.clip().productionClipProjection.referencePromptBaseline);
    assert.ok(compileReferenceSubmission(f.project(), f.clip()).issues.some(issue => issue.code === "prompt_reference_identity_changed"));

    // Simulate an older projection that restored the original reference list,
    // but left the pending witness in the Clip metadata.
    const { nodeId, segmentId, expectedCanvasRevision } = f.address();
    f.db.applyCanvasProjectOperations("canvas", expectedCanvasRevision, [{ type: "update_h3_segment", nodeId, segmentId,
        patch: { referenceBindings: original.referenceBindings, referenceOrder: original.referenceOrder, inputOutdated: false },
    }], { operationId: "historical-reference-restore", runtimeWrite: true });
    const before = structuredClone(f.clip());
    assert.ok(before.productionClipProjection.referencePromptBaseline);
    await f.service.edit("episode", f.request("save-restored-reference", {
        canvasEdit: f.address(), order: original.referenceOrder, disabled: ["off"],
    }));
    const after = f.clip();
    assert.deepEqual(after.referenceBindings, before.referenceBindings);
    assert.deepEqual(after.referenceOrder, before.referenceOrder);
    assert.equal(after.prompt, body);
    assert.equal(after.inputOutdated, false);
    assert.deepEqual(after.results, before.results);
    assert.ok(!after.productionClipProjection.referencePromptBaseline);
});

test("direct canvas edits on a bound Clip persist warnings atomically and allow an explicit combined repair", async t => {
    const body = wallPrompt("沿着 <Picture 1> 的镜墙平移。");
    const f = await boundClip(t, body);
    const { projectId, nodeId, segmentId } = f.address();
    const projectRevision = () => Number(f.db.getCanvasProjectRevision(projectId));
    const stores = createStores(f.db);
    const identityDiagnostics = () => new H3RunPlanner(stores).preview({ projectId, nodeId, segmentId }).diagnostics
        .filter(issue => issue.code === "prompt_reference_identity_changed");
    const refs = f.clip().referenceBindings.filter((r: any) => r.id !== "a");
    const remove = [{ type: "update_h3_segment", nodeId, segmentId, patch: { referenceBindings: refs, referenceOrder: ["b", "voice", "off"] } }];
    const initialRev = projectRevision();
    f.db.applyCanvasProjectOperations(projectId, initialRev, remove, { operationId: "canvas-ref-drop" });
    assert.equal(projectRevision(), initialRev + 1, "the witness is saved in the same revision as the reference edit");
    assert.equal(f.clip().prompt, body);
    assert.ok(f.clip().productionClipProjection.referencePromptBaseline);
    assert.equal(identityDiagnostics().length, 1);
    f.db.applyCanvasProjectOperations(projectId, initialRev, remove, { operationId: "canvas-ref-drop" });
    assert.equal(projectRevision(), initialRev + 1, "receipt replay makes no second edit");
    const actualPrompt = wallPrompt("镜头改为展示 <Picture 1> 的门框内侧。");
    f.db.applyCanvasProjectOperations(projectId, projectRevision(), [{
        type: "replace_h3_segments", nodeId, segments: [{ id: segmentId, prompt: actualPrompt, referenceBindings: refs, referenceOrder: ["b", "off", "voice"] }],
    }], { operationId: "canvas-combined-reference-repair" });
    assert.equal(f.clip().prompt, actualPrompt);
    assert.deepEqual(identityDiagnostics(), []);
    assert.ok(!f.clip().productionClipProjection.referencePromptBaseline);
});

test("free H3 storyboard edits synchronize the SQLite Clip and its already-open text document", t => {
    const { db } = fixture(t);
    const id = "free-canvas", nodeId = "free-h3", segmentId = "free-clip", target = { nodeId, segmentId, field: "prompt" };
    const body = "Opening composition.";
    db.createCanvasProject({ id, revision: 0, nodes: [{ id: nodeId, type: "minimax-h3:video", metadata: {
        segments: [{ id: segmentId, duration: 4, prompt: body, storyboardShots: [{ id: "shot-A" }] }],
    } }], connections: [] });
    const read = () => (db.getCanvasProject(id)!.nodes as any[])[0].metadata.segments[0];
    const initialDoc = db.getCanvasText(id, target);
    const set = (patch: Record<string, unknown>) => db.applyCanvasProjectOperations(id, db.getCanvasProjectRevision(id)!, [
        { type: "update_h3_segment", nodeId, segmentId, patch },
    ]);
    const panel = { id: "panel", assetId: "board", mediaType: "image", role: "storyboard", storageKey: "image:board", enabled: true };
    set({ referenceBindings: [panel], storyboardShots: [{ id: "shot-A", referenceBindingId: "panel" }] });
    const expected = body + "\nUse <Picture 1> as the composition reference for shot 1.";
    assert.equal(read().prompt, expected);
    assert.equal(db.getCanvasText(id, target).documentId, initialDoc.documentId);
    assert.equal(db.getCanvasText(id, target).text, expected);
    assert.equal(compileReferenceSubmission({}, read()).compiledPrompt, expected);
    // A pre-upgrade client sends the entire segment without the server's private ownership field.
    const { storyboardPromptCues: _, ...olderSnapshot } = read();
    db.applyCanvasProjectOperations(id, db.getCanvasProjectRevision(id)!, [{ type: "replace_h3_segments", nodeId, segments: [olderSnapshot] }]);
    assert.equal(read().storyboardPromptCues[0].shotId, "shot-A");
    set({ referenceBindings: [], storyboardShots: [{ id: "shot-A" }] });
    assert.equal(db.getCanvasText(id, target).text, body);
    assert.equal(read().prompt, body);
    assert.deepEqual(read().storyboardPromptCues, []);
});

test("one official MCP batch can bind the frame and author its final shot body without losing or duplicating the persisted cue", async t => {
    const f = await boundClip(t, wallPrompt("Track the door."));
    const address = f.address(), { nodeId, segmentId } = address, assetId = "storyboard:panel";
    const text = wallPrompt("Hold the wide shot.");
    const operation = { operationId: "atomic-panel-with-body", expectedRevision: f.revision(), ops: [
        { type: "replace_director_clip_storyboard", segmentId: "seg-1", canvasEdit: address, patch: true,
            shots: [{ id: "S1", keyframes: [{ id: "KF:S1:opening", assetId, anchor: "opening", selection: { mode: "selected_result", resultId: "image:panel" },
                subjectIds: [], retain: [], exclude: [], requiredForSubmission: true }] }],
            shotInputs: { S1: { keyframePolicy: "reuse", keyframeAssetId: assetId, assetIds: [assetId] } },
            keyframeBindings: [{ shotId: "S1", bindingId: "panel", assetId, storageKey: "image:panel" }] },
        { type: "set_director_clip_prompt", nodeId, segmentId, prompt: text, confirmed: true, expectedRevision: address.expectedCanvasRevision, allowDirectClipEdit: true, reason: "Review the actual new storyboard composition." },
    ] };
    await f.service.edit("episode", operation);
    const clip = f.clip();
    assert.equal(clip.storyboardPromptCues.length, 1);
    const actual = compileReferenceSubmission(f.project(), clip);
    const frame = actual.references.find(r => r.id === clip.storyboardShots[0].referenceBindingId)!;
    const sentence = "Use <Picture " + frame.ordinal + "> as the composition reference for shot 1.";
    assert.ok(clip.prompt.includes("Hold the wide shot.\n" + sentence), clip.prompt);
    assert.ok(actual.compiledPrompt.includes(sentence), actual.compiledPrompt);
    await f.service.edit("episode", operation);
    assert.equal(f.clip().prompt, clip.prompt);
    await f.service.edit("episode", { operationId: "atomic-panel-detach", expectedRevision: f.revision(), ops: [{
        type: "replace_director_clip_storyboard", segmentId: "seg-1", canvasEdit: f.address(), patch: true,
        shots: [{ id: "S1", keyframes: [] }], shotInputs: { S1: { keyframePolicy: "none", assetIds: [] } },
        removedStoryboardBindingIds: ["panel"],
    }] });
    assert.ok(f.clip().prompt.includes("Hold the wide shot."));
    assert.ok(!f.clip().prompt.includes(sentence));
});

test("explicit scene replacement preserves occurrence, other shots, manual references and historical output", async t => {
    const { db, service, dir } = fixture(t);
    const director = seededDirector(), source = director.source as Record<string, any>;
    source.scene_registry = [{ id:"SC_A",name:"旧房间" },{ id:"SC_B",name:"新庭院" }];
    source.asset_plan = ["A","B"].map(s=>({ id:"asset-"+s,kind:"scene",asset_name:s==="A"?"旧房间":"新庭院",entity_id:"SC_"+s,version:"v1",depends_on:[] }));
    source.subject_registry = ["A","B"].map(s=>({
        id:"sub-"+s,kind:"scene",entityRef:{ownerKind:"episode",ownerId:"episode",kind:"scene",id:"SC_"+s},
        pictureBindings:[{id:"pic-"+s,assetId:"asset-"+s,sourceNode:{projectId:"canvas",nodeId:"node-"+s},selection:{mode:"node_selection"},provides:["environment"],retain:[],exclude:[],applicableState:{},defaultFor:["environment"]}],
    }));
    const usage = {subjectId:"sub-A",presentation:"state_context",referencePurpose:["environment"],pictureBindingMode:"explicit",pictureBindingIds:["pic-A"],continuityFactIds:[],stateRequirements:[]};
    source.shots[0] = {...source.shots[0], source_scene_id:"SC_A", dialogues:[{speaker:"甲",text:"原对白"}],subject_usages:[usage]};
    source.shots.push({...structuredClone(source.shots[0]),id:"S2",story_order:1});
    source.shots.push({...structuredClone(source.shots[0]),id:"S3",story_order:2});
    source.segments[0].shot_ids=["S1","S2"];
    source.segments.push({id:"seg-2",mode:"Ref2VA",shot_ids:["S3"]});
    director.shotInputs={S1:{keyframePolicy:"none",assetIds:[],sceneAssetId:"asset-A"},S2:{keyframePolicy:"none",assetIds:[],sceneAssetId:"asset-A"},S3:{keyframePolicy:"none",assetIds:[],sceneAssetId:"asset-A"}};
    for (const name of ["A","B"]) {
        const storageKey="image:scene-"+name;
        const filePath=join(dir,name+".png"), bytes=Buffer.from("fixture-"+name);
        writeFileSync(filePath,bytes);
        db.upsertMediaFile({storageKey,filePath,mimeType:"image/png",bytes:bytes.length,width:8,height:8,durationMs:null,createdAt:new Date().toISOString()});
        db.applyCanvasProjectOperations("canvas", undefined,[{type:"add_node",id:"node-"+name,nodeType:"scene",title:name,metadata:{productionEntity:{ownerKind:"episode",ownerId:"episode",kind:"scene",entityId:"SC_"+name},productionAssetId:"asset-"+name,sceneImage:{storageKey,url:"/media/"+name},storageKey}}],{runtimeWrite:true});
    }
    const seeded=await service.edit("episode",{operationId:"seed-scenes",expectedRevision:0,ops:[{type:"set_director_production", director}]});
    let current=service.get("episode");
    const target=current.draft.clipGroups.find(g=>g.id==="seg-1")!;
    assert.ok(target.nodeId && target.segmentId,JSON.stringify(current.draft.clipGroups));
    const scene = (db.getCanvasProject("canvas")!.nodes as any[]).find(n=>n.id==="node-A");
    assert.ok(scene);
    const oldBinding={id:"legacy-scene",assetId:"asset-A",sourceNodeId:"node-A",storageKey:"image:scene-A",mediaType:"image",role:"scene",enabled:true,usage:"reference",label:"<Picture 1>"};
    const other={id:"manual-prop",storageKey:"image:prop",mediaType:"image",role:"prop",enabled:true,usage:"reference",label:"<Picture 2>"};
    const anchor={id:"tail",storageKey:"image:scene-A",mediaType:"image",role:"scene",enabled:true,usage:"last_frame",label:"tail"};
    db.applyCanvasProjectOperations("canvas",undefined,[{type:"update_h3_segment",nodeId:target.nodeId!,segmentId:target.segmentId!,patch:{referenceBindings:[oldBinding,other,anchor],referenceOrder:[oldBinding.id,other.id,anchor.id],prompt:"场景 <Picture 1>，道具 <Picture 2>。",resultStorageKey:"video:keep",status:"success",results:[{storageKey:"video:keep"}]}}],{runtimeWrite:true});
    const clip=()=>((db.getCanvasProject("canvas")!.nodes as any[]).find(n=>n.id===target.nodeId).metadata.segments as any[]).find(s=>s.id===target.segmentId);
    const op={type:"set_segment_scene_reference",segmentId:"seg-1",shotIds:["S1"],assetId:"asset-B",pictureBindingId:"pic-B"};
    const saved=await service.edit("episode",{operationId:"switch-one",expectedRevision:current.revision,ops:[op]});
    const after=saved.draft.director!;
    assert.deepEqual((after.source.shots as any[])[0].dialogues,source.shots[0].dialogues);
    assert.equal((after.source.shots as any[])[0].source_scene_id,"SC_A");
    assert.equal(after.shotInputs.S1.sceneAssetId,"asset-B");
    assert.equal(after.shotInputs.S2.sceneAssetId,"asset-A");
    assert.equal(after.shotInputs.S3.sceneAssetId,"asset-A");
    assert.deepEqual((after.source.shots as any[])[0].subject_usages.map((u:any)=>u.subjectId),["sub-B"]);
    assert.deepEqual(clip().referenceBindings.filter((r:any)=>r.role==="scene" && r.usage==="reference").map((r:any)=>r.assetId).sort(),["asset-A","asset-B"]);
    await assert.rejects(async()=>await service.edit("episode",{operationId:"stale-scene",expectedRevision:current.revision,ops:[op]}),/revision|版本|冲突/i);
    current=service.get("episode");
    const all=await service.edit("episode",{operationId:"switch-entire-clip",expectedRevision:current.revision,ops:[{...op,shotIds:["S1","S2"]}]});
    assert.equal(all.draft.director!.shotInputs.S2.sceneAssetId,"asset-B");
    assert.equal(all.draft.director!.shotInputs.S3.sceneAssetId,"asset-A");
    assert.deepEqual(clip().referenceBindings.filter((r:any)=>r.role==="scene" && r.usage==="reference").map((r:any)=>r.assetId),["asset-B"]);
    assert.ok(clip().referenceBindings.some((r:any)=>r.id==="manual-prop"));
    assert.ok(clip().referenceBindings.some((r:any)=>r.id==="tail"));
    assert.equal(clip().resultStorageKey,"video:keep");
    assert.equal(clip().inputOutdated,true);
    assert.match(clip().prompt,/场景/);
    assert.ok(clip().productionClipProjection.referencePromptBaseline,"旧场景引用需要确认，不能移花接木");
    assert.equal(db.getDramaEpisode("episode")?.canvasId,"canvas");
    await assert.rejects(async()=>await service.edit("episode",{operationId:"scope-mismatch",expectedRevision:all.revision,ops:[{...op,shotIds:["S3"]}]}),/SCENE_REFERENCE_SCOPE/);
    assert.equal(service.get("episode").revision,all.revision);
    const runner = new EpisodeProductionRunner(service, createStores(db), {} as CanvasGenerationService);
    await runner.prepareTargets("episode", all.revision, ["segment:seg-1"], "prepare-changed-scene", undefined, {directClipSync:true});
    assert.deepEqual(clip().referenceBindings.filter((r:any)=>r.role==="scene" && r.usage==="reference").map((r:any)=>r.assetId),["asset-B"],"preparing must not restore the prior environment");
    assert.equal(clip().resultStorageKey,"video:keep");
});

test("scoped batch replaces 23 complete formal scene targets in one canvas command and one idempotent SQLite transaction", async t => {
    const { db, service, dir } = fixture(t), director=seededDirector(),source=director.source as Record<string,any>;
    source.scene_registry=[{id:"SC_A",name:"Old room"},{id:"SC_B",name:"New courtyard"}];
    source.asset_plan=["A","B"].map(s=>({id:"asset-"+s,kind:"scene",asset_name:s,entity_id:"SC_"+s,version:"v1",depends_on:[]}));
    source.subject_registry=["A","B"].map(s=>({id:"sub-"+s,kind:"scene",entityRef:{ownerKind:"episode",ownerId:"episode",kind:"scene",id:"SC_"+s},
        pictureBindings:[{id:"pic-"+s,assetId:"asset-"+s,sourceNode:{projectId:"canvas",nodeId:"node-"+s},selection:{mode:"node_selection"},provides:["environment"],retain:[],exclude:[],applicableState:{},defaultFor:["environment"]}]}));
    const usage={subjectId:"sub-A",presentation:"state_context",referencePurpose:["environment"],pictureBindingMode:"explicit",pictureBindingIds:["pic-A"],continuityFactIds:[],stateRequirements:[]};
    source.shots=Array.from({length:26},(_,i)=>({...structuredClone(source.shots[0]),id:"S"+(i+1),story_order:i,source_scene_id:"SC_A",dialogues:[{speaker:"甲",text:"原对白 "+(i+1)}],subject_usages:[usage]}));
    source.segments=source.shots.map((s:any,i:number)=>({id:"seg-"+(i+1),mode:"Ref2VA",shot_ids:[s.id]}));
    director.shotInputs=Object.fromEntries(source.shots.map((s:any)=>[s.id,{keyframePolicy:"none",assetIds:[],sceneAssetId:"asset-A"}]));
    for(const name of ["A","B","prop","actor","keep"]){
        const storageKey=name==="keep"?"video:keep":"image:"+name,filePath=join(dir,name+".bin"),bytes=Buffer.from("archive-"+name);
        writeFileSync(filePath,bytes);
        db.upsertMediaFile({storageKey,filePath,mimeType:name==="keep"?"video/mp4":"image/png",bytes:bytes.length,width:8,height:8,durationMs:null,createdAt:new Date().toISOString()});
        if(name==="A"||name==="B")db.applyCanvasProjectOperations("canvas",undefined,[{type:"add_node",id:"node-"+name,nodeType:"scene",title:name,metadata:{productionEntity:{ownerKind:"episode",ownerId:"episode",kind:"scene",entityId:"SC_"+name},productionAssetId:"asset-"+name,sceneImage:{storageKey,url:"/media/"+name},storageKey}}],{runtimeWrite:true});
    }
    await service.edit("episode",{operationId:"seed-26-scenes",expectedRevision:0,ops:[{type:"set_director_production",director}]});
    const current=service.get("episode");
    const refs=[
        {id:"scene",assetId:"asset-A",sourceNodeId:"node-A",subjectId:"sub-A",pictureBindingId:"pic-A",picturePurpose:["environment"],storageKey:"image:A",mediaType:"image",role:"scene",enabled:true,usage:"reference",label:"<Picture 1>"},
        {id:"actor",storageKey:"image:actor",mediaType:"image",role:"character_identity",enabled:true,usage:"reference",label:"<Picture 2>"},
        {id:"prop",storageKey:"image:prop",mediaType:"image",role:"prop",enabled:true,usage:"reference",label:"<Picture 3>"}
    ];
    const prompt="环境 <Picture 1> 人物 <Picture 2> 道具 <Picture 3>，原对白不变。";
    db.applyCanvasProjectOperations("canvas",undefined,current.draft.clipGroups.map(group=>({type:"update_h3_segment",nodeId:group.nodeId!,segmentId:group.segmentId!,patch:{
        referenceBindings:refs,referenceOrder:refs.map(r=>r.id),prompt,resultStorageKey:"video:keep",status:"success",results:[{storageKey:"video:keep"}]
    }})),{runtimeWrite:true});
    const {previewSceneReferenceBatch}=await import("./scene-reference-batch.js");
    const {segmentExecutionIndex}=await import("./segment-execution.js");
    const {canonicalProduction}=await import("@basketikun/canvas-agent/drama/production-contract");
    const {registerDramaProductionRoutes}=await import("../server/drama-production-routes.js");
    const express=(await import("express")).default;
    const app=express();app.use(express.json());registerDramaProductionRoutes(app,service);
    const server=app.listen(0,"127.0.0.1");
    await new Promise<void>(resolve=>server.once("listening",resolve));t.after(()=>{server.closeAllConnections();server.close();});
    const base="http://127.0.0.1:"+(server.address() as any).port+"/drama/episodes/episode/production";
    const post=async(route:string,body:unknown)=>{const response=await fetch(base+route,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});return{status:response.status,data:await response.json() as any};};
    const chosen=source.segments.slice(0,23).map((s:any)=>s.id);
    const snapshot=()=>({record:service.getForRead("episode"),canvas:db.getCanvasProject("canvas"),tasks:db.listTasks(),takes:db.db.prepare("SELECT * FROM clip_video_versions").all(),logs:db.db.prepare("SELECT * FROM generation_logs").all()});
    const before=snapshot();
    const start=performance.now(),p=await post("/scene-reference-batch/preview",{assetId:"asset-B",targetIds:chosen});
    assert.equal(p.status,200,JSON.stringify(p.data));assert.equal(p.data.ops.length,23);assert.equal(p.data.bases.length,23);
    assert.deepEqual(snapshot(),before);
    assert.equal((await post("/scene-reference-batch/preview",{assetId:"asset-missing",targetIds:chosen})).status,400);
    assert.equal((await post("/scene-reference-batch/preview",{assetId:"asset-B",targetIds:["unknown"]})).status,404);
    const input={operationId:"scene-refs-"+p.data.planId,expectedRevision:p.data.revision,editOnly:true,ops:p.data.ops,workspaceClipBases:p.data.bases};
    // Destination bytes and current target scope are independently protected.
    writeFileSync(join(dir,"B.bin"),Buffer.from("different-image"));
    assert.notEqual((await post("/ops",input)).status,200);
    assert.deepEqual(snapshot(),before);
    writeFileSync(join(dir,"B.bin"),Buffer.from("archive-B"));
    const bad={...input,operationId:"scene-partial",ops:[...input.ops.slice(0,22),{...input.ops[22],shotIds:["S26"]}]};
    assert.notEqual((await post("/ops",bad)).status,200);
    assert.deepEqual(snapshot(),before);
    // Unrelated Clip creative update is permitted by the scoped, exact CAS.
    const beforeIndex=segmentExecutionIndex(before.canvas!.nodes,{kind:"episode",id:"episode"}).byTarget;
    const untouched=beforeIndex.get("seg-26")!;
    db.applyCanvasProjectOperations("canvas",undefined,[{type:"update_h3_segment",nodeId:untouched.nodeId,segmentId:untouched.segmentId,patch:{prompt:"independent outside edit"}}],{runtimeWrite:true});
    const outside=await service.edit("episode",{operationId:"outside-source-edit",expectedRevision:p.data.revision,editOnly:true,
        ops:[{type:"patch_director_source",entity:"shot",id:"S26",patch:{visual:"unrelated formal visual edit"}}]});
    const canvasBeforeApply=Number(db.getCanvasProject("canvas")!.revision);
    const saved=await post("/ops",input);
    assert.equal(saved.status,200,JSON.stringify(saved.data));assert.equal(saved.data.mediaAuthorized,false);assert.equal(saved.data.mediaSubmitted,false);
    const receipt=saved.data.production.sceneBatchReceipt;
    assert.equal(receipt.changed,23);assert.equal(receipt.revalidated,23);assert.equal(receipt.needsAuthorReview,23);
    assert.ok(receipt.clips.every((r:any)=>r.promptValidation==="needs_author_review"&&r.selectedMediaRetained));
    assert.equal(saved.data.production.revision,outside.revision+1);
    assert.equal(Number(db.getCanvasProject("canvas")!.revision),canvasBeforeApply+1);
    const after=snapshot(),afterIndex=segmentExecutionIndex(after.canvas!.nodes,{kind:"episode",id:"episode"}).byTarget;
    for(let i=1;i<=26;i++){
        const target=afterIndex.get("seg-"+i)!.clip;
        assert.equal(target.resultStorageKey,"video:keep");assert.deepEqual(target.results,[{storageKey:"video:keep"}]);
        assert.equal(after.record.draft.director!.shotInputs["S"+i].sceneAssetId,i<=23?"asset-B":"asset-A");
        if(i<=23){
            assert.equal(target.prompt,prompt);assert.equal(target.inputOutdated,true);
            assert.deepEqual((target.referenceBindings as any[]).filter(r=>r.role!=="scene"),refs.slice(1));
            assert.deepEqual((target.referenceBindings as any[]).filter(r=>r.role==="scene").map(r=>r.storageKey),["image:B"]);
            assert.deepEqual((after.record.draft.director!.source.shots as any[])[i-1].dialogues,source.shots[i-1].dialogues);
        }
        if(i===26)assert.equal(target.prompt,"independent outside edit");
    }
    assert.deepEqual(after.tasks,before.tasks);assert.deepEqual(after.takes,before.takes);assert.deepEqual(after.logs,before.logs);
    const replay=await post("/ops",input);assert.equal(replay.status,200);assert.equal(replay.data.production.replayed,true);
    assert.equal(canonicalProduction(replay.data.production.sceneBatchReceipt),canonicalProduction(receipt));
    assert.deepEqual(snapshot(),after);
    const stable=previewSceneReferenceBatch(service,"episode",{assetId:"asset-B",targetIds:chosen});
    assert.equal(stable.ops.length,0);assert.equal(stable.matched,23);
    // Shot input mismatch is diagnosable even though the current Picture slot
    // remains correct. Simulate a historical inconsistent source projection.
    const corrupt=service.getForRead("episode"),stored=JSON.parse(String((db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get("episode") as any).draft_json));
    stored.director.shotInputs.S1.sceneAssetId="asset-A";
    db.db.prepare("UPDATE episode_productions SET draft_json=?,revision=revision+1 WHERE episode_id=?").run(JSON.stringify(stored),"episode");
    const repair=previewSceneReferenceBatch(service,"episode",{assetId:"asset-B",targetIds:chosen});
    assert.deepEqual(repair.affectedClips,["seg-1"]);
    const repaired=await post("/ops",{operationId:"scene-repair-"+repair.planId,editOnly:true,expectedRevision:repair.revision,ops:repair.ops,workspaceClipBases:repair.bases});
    assert.equal(repaired.status,200,JSON.stringify(repaired.data));assert.equal(repaired.data.production.sceneBatchReceipt.changed,1);
    assert.equal(service.getForRead("episode").draft.director!.shotInputs.S1.sceneAssetId,"asset-B");
    // A structurally verified same-scene repair must preserve previously
    // current text, but cannot promote a stale/unknown authored body.
    const currentOne=segmentExecutionIndex(db.getCanvasProject("canvas")!.nodes,{kind:"episode",id:"episode"}).byTarget.get("seg-1")!;
    const projection={...currentOne.clip.productionClipProjection};delete projection.referencePromptBaseline;
    db.applyCanvasProjectOperations("canvas",undefined,[{type:"update_h3_segment",nodeId:currentOne.nodeId,segmentId:currentOne.segmentId,
        patch:{productionClipProjection:projection,prompt:"环境 <Picture 1>。"}}],{runtimeWrite:true});
    const {completeAuthorizedPromptWrite}=await import("../segment-prompt-events.js");
    completeAuthorizedPromptWrite(db.db,"episode","seg-1");
    const readyRow=()=>db.db.prepare("SELECT prompt_status,prompt_revision FROM episode_segment_prompt_states WHERE episode_id=? AND segment_id=?").get("episode","seg-1") as any;
    const ready=readyRow();assert.equal(ready.prompt_status,"ready");
    const drift=JSON.parse(String((db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get("episode") as any).draft_json));
    drift.director.shotInputs.S1.sceneAssetId="asset-A";
    db.db.prepare("UPDATE episode_productions SET draft_json=?,revision=revision+1 WHERE episode_id=?").run(JSON.stringify(drift),"episode");
    const again=previewSceneReferenceBatch(service,"episode",{assetId:"asset-B",targetIds:["seg-1"]});
    const same=await post("/ops",{operationId:"verified-same-scene-"+again.planId,editOnly:true,expectedRevision:again.revision,ops:again.ops,workspaceClipBases:again.bases});
    assert.equal(same.status,200,JSON.stringify(same.data));
    assert.equal(same.data.production.sceneBatchReceipt.needsAuthorReview,0,JSON.stringify(compileReferenceSubmission(db.getCanvasProject("canvas")!,segmentExecutionIndex(db.getCanvasProject("canvas")!.nodes,{kind:"episode",id:"episode"}).byTarget.get("seg-1")!.clip).issues));
    assert.equal(readyRow().prompt_status,"ready");
    assert.equal(readyRow().prompt_revision,ready.prompt_revision+1);
    assert.equal(db.listTasks().length,before.tasks.length);
    // Reuse real service/transaction and inject only a delay in its validator.
    // An independent source save while that validator is waiting must merge
    // without the caller sleeping or resubmitting any Prompt.
    const plan=previewSceneReferenceBatch(service,"episode",{assetId:"asset-B",targetIds:["seg-24"]});
    const real=new EpisodeProductionService(db,undefined,dir);
    let validations=0,signal!:()=>void,unblock!:()=>void;
    const entered=new Promise<void>(resolve=>{signal=resolve;});
    const gate=new Promise<void>(resolve=>{unblock=resolve;});
    (real as any).sourceDiagnostics=async(_director:any,_stage:string,scope:any)=>{
        assert.deepEqual(scope.shotIds,["S24"]);
        assert.equal(db.db.isTransaction,false);
        if(++validations===1){signal();await gate;}
        return [];
    };
    const pending=real.edit("episode",{operationId:"scene-rebase-"+plan.planId,editOnly:true,expectedRevision:plan.revision,ops:plan.ops,workspaceClipBases:plan.bases});
    await entered;
    try{
        await service.edit("episode",{operationId:"independent-during-validation",editOnly:true,ops:[{type:"patch_director_source",entity:"shot",id:"S26",patch:{visual:"new independent visual"}}]});
    }finally{unblock();}
    const done=await pending;
    assert.equal(validations,2);
    assert.equal(done.draft.director!.shotInputs.S24.sceneAssetId,"asset-B");
    assert.equal((done.draft.director!.source.shots as any[]).find(s=>s.id==="S26").visual,"new independent visual");
    assert.equal(done.sceneBatchReceipt?.projectionVerified,true);
    const cp=await import("node:child_process"),util=await import("node:util"),path=await import("node:path");
    const cli=path.resolve(import.meta.dirname,"../../../canvas-agent/dist/canvas-cli.js");
    const run=(args:string[])=>util.promisify(cp.execFile)(process.execPath,[cli,...args],{env:{...process.env,INFINITE_CANVAS_BACKEND_URL:base.split("/drama/")[0],INFINITE_CANVAS_BACKEND_TOKEN:"test"}});
    const cliPreview=JSON.parse((await run(["refs","episode-scene-preview","--episode","episode","--asset","asset-B","--clips","seg-25"])).stdout);
    const planPath=join(dir,"scene-plan.json");writeFileSync(planPath,JSON.stringify(cliPreview));
    const cliReceipt=JSON.parse((await run(["refs","episode-scene-apply","--plan",planPath,"--edit-only"])).stdout);
    assert.equal(cliReceipt.sceneBatchReceipt.projectionVerified,true);
    assert.equal(cliReceipt.sceneBatchReceipt.changed,1);
    const audited=JSON.parse((await run(["refs","audit","--episode","episode","--clips","seg-25"])).stdout);
    assert.equal(audited.summary.formalClips,1);
    assert.equal(audited.mediaSubmitted,false);
    assert.equal(service.getForRead("episode").draft.director!.shotInputs.S25.sceneAssetId,"asset-B");

    assert.equal(db.listTasks().length,before.tasks.length);
    console.log("scene batch rehearsal elapsed ms:",Math.round(performance.now()-start));
});
