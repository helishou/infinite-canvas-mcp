import assert from "node:assert/strict";
import test from "node:test";
import { waitForCompilation } from "../../tests/compilation.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { BackendDatabase } from "../db.js";
import { EpisodeProductionService, ProductionConflictError } from "./production.js";
import { ProductionCompilationService } from "./compilation.js";
import { directorHash, promptHash } from "./director.js";
import { ProductionContinuityReports } from "./continuity-reports.js";
import type { DirectorProduction } from "@basketikun/canvas-agent/drama/production-contract";
import { compilationScopeInput, currentCompilationArtifact } from "@basketikun/canvas-agent/drama/compilation-scope";

const externalBlock = { code: "PROMPT_EXTERNAL_CONTEXT", path: "director.source.shots.SH1.visual", targetId: "SEG1", shotId: "SH1", origin: "source" as const, matchedText: "preceding segment", blocksCompilation: true, message: "Prompt depends on external prose: preceding segment", severity: "error" as const };
test("a separate compiler-origin no-output error is not hidden by a located source blocker", async t => {
    const { root, service } = fixture(t);
    let calls = 0;
    const compiler = (input: DirectorProduction) => { calls++; return { director: input, exitCode: 2, diagnostics: [externalBlock, { code: "COMPILER_EXITED_WITHOUT_OUTPUT", path: "compile.output", origin: "compiler" as const, severity: "error" as const, blocksCompilation: true, message: "Independent compiler failure" }], audit: {}, sourceAdjustments: [], acceptance: {} }; };
    const jobs = new ProductionCompilationService(service, root, compiler);
    jobs.enqueue("episode", "episode", "mixed-one", 1); await done(jobs, "mixed-one");
    jobs.enqueue("episode", "episode", "mixed-two", 1); await done(jobs, "mixed-two");
    assert.equal(calls, 2);
});
function done(compilations: ProductionCompilationService, operationId: string) {
    return waitForCompilation(compilations, "episode", "episode", operationId);
}

test("located hard blockers reuse across IDs and restart without recompiling or editing production", async t => {
    const { root, service, director, db } = fixture(t);
    let calls = 0;
    const compiler = (input: DirectorProduction) => { calls++; return { director: input, exitCode: 2, diagnostics: [externalBlock], audit: {}, sourceAdjustments: [], acceptance: {} }; };
    const jobs = new ProductionCompilationService(service, root, compiler);
    const before = JSON.stringify(service.get("episode"));
    jobs.enqueue("episode", "episode", "blocked-original", 1);
    const first = await done(jobs, "blocked-original");
    assert.equal(first.status, "blocked", "targetId cannot downgrade a hard error to a draft");
    assert.equal(first.blockingDiagnostic?.path, externalBlock.path);
    assert.equal(first.blockingDiagnostic?.shotId, "SH1");
    assert.ok(first.compilerInputFingerprint);
    const replay = jobs.enqueue("episode", "episode", "blocked-original", 1);
    assert.equal("replayed" in replay && replay.replayed, true);
    const directories = fs.readdirSync(root).sort();
    const alias = jobs.enqueue("episode", "episode", "blocked-alias", 1);
    assert.ok(["queued", "running"].includes(alias.status));
    const aliasResult = await done(jobs, "blocked-alias");
    assert.equal(aliasResult.reused, true);
    assert.equal(aliasResult.reusedFromOperationId, "blocked-original");
    assert.equal(aliasResult.operationId, "blocked-alias");
    assert.deepEqual(fs.readdirSync(root).sort(), directories);
    assert.equal(calls, 1);
    const restored = new ProductionCompilationService(service, root, compiler);
    assert.equal(restored.getCompilation("episode", "episode", "blocked-alias").reusedFromOperationId, "blocked-original");
    const page = restored.getCompilation("episode", "episode", "blocked-alias", "diagnostics", 0, 1);
    assert.ok("items" in page);
    assert.equal(page.items[0].code, externalBlock.code);
    const staleBase = restored.enqueue("episode", "episode", "stale", 0);
    assert.equal(staleBase.expectedRevision, service.get("episode").revision, "a stale global cursor compiles the current saved input");
    assert.equal((await done(restored, "stale")).status, "blocked");
    assert.equal(calls, 1, "a reused blocked input does not re-run the compiler");
    assert.throws(() => restored.enqueue("episode", "episode", "blocked-alias", 1, director), /IDEMPOTENCY_CONFLICT/);
    assert.throws(() => restored.getCompilation("another", "episode", "blocked-alias"), /不属于/);
    assert.equal(JSON.stringify(service.get("episode")), before);
    assert.equal(db.listTasks().length, 0);
    assert.ok(Buffer.byteLength(JSON.stringify(alias)) < 2500);
});

test("a compile blocker without targetId is retained as a diagnostic, not promoted to a global block", async t => {
    const { root, service, director, db } = fixture(t);
    const prompt = "The authored image prompt";
    const unscopedBlocker = { code: "UNSCOPED_QUALITY_DIAGNOSTIC", path: "compile.quality", message: "Review this prompt", severity: "error" as const, blockingActions: ["compile"] };
    const compiler = (input: DirectorProduction) => ({
        director: { ...input, artifacts: [{ id: "image-STYLE", targetId: "STYLE", kind: "image" as const, prompt, sha256: promptHash(prompt), sourceHash: input.sourceHash,
            status: "ready" as const, references: [], receipt: { sourceHash: input.sourceHash, promptHash: promptHash(prompt), engineRuntimeId: input.engine.runtimeId, validator: "fixture" } }] },
        exitCode: 0, diagnostics: [unscopedBlocker], audit: {}, sourceAdjustments: [], acceptance: {},
    });
    const compilations = new ProductionCompilationService(service, path.join(root, "unscoped-diagnostic"), compiler);
    const started = compilations.enqueue("episode", "episode", "unscoped-diagnostic", 1);
    const job = await done(compilations, started.operationId);
    assert.equal(job.status, "succeeded", JSON.stringify(compilations.getCompilation("episode", "episode", started.operationId, "diagnostics", 0, 10)));
    assert.equal(job.verdict, "passed_with_warnings");
    assert.equal(job.blockingDiagnostic?.code, unscopedBlocker.code, "the diagnostic stays visible without making the job globally blocked");
    const diagnostics = compilations.getCompilation("episode", "episode", started.operationId, "diagnostics", 0, 10);
    assert.ok(diagnostics.items.some((item: any) => item.code === unscopedBlocker.code));
    const applied = await compilations.apply("episode", "episode", job.preparedId!);
    assert.equal(applied.mediaSubmitted, false);
    assert.equal(service.get("episode").draft.director?.artifacts.some(item => item.targetId === "STYLE" && item.status === "ready"), true);
});

test("fingerprint changes for input, scope, engine and reference bytes; workflow-only updates reuse", async t => {
    const { root, service, director, db } = fixture(t);
    const media = path.join(root, "ref.png"); fs.writeFileSync(media, "first");
    const registerMedia = (bytes: Buffer) => db.upsertMediaFile({ storageKey: "image:fixture", filePath: media, mimeType: "image/png", bytes: bytes.length, width: 1, height: 1, durationMs: null, createdAt: new Date().toISOString(), sha256: promptHash(bytes) });
    registerMedia(fs.readFileSync(media));
    service.compilationReferenceFiles = () => ({ "STYLE\0asset": media });
    director.source.asset_plan = [{ id: "STYLE", kind: "prop", depends_on: [] }];
    director.assets.STYLE = { version: "v1", status: "approved", storageKey: "image:fixture" };
    director.source.asset_cards = [{ id: "STYLE", prompt: "Keep the same axis as the preceding segment." }];
    let calls = 0;
    const compiler = (input: DirectorProduction) => { calls++; return { director: input, exitCode: 2, diagnostics: [externalBlock], audit: {}, sourceAdjustments: [], acceptance: {} }; };
    const jobs = new ProductionCompilationService(service, root, compiler);
    const run = async (id: string, candidate = director, scope?: { targetIds: string[] }) => {
        const receipt = jobs.enqueue("episode", "episode", id, 1, candidate, scope);
        return done(jobs, receipt.operationId);
    };
    const first = await run("first");
    const workflow = structuredClone(director); workflow.workflow = { agentThreadId: "different-thread" };
    assert.equal((await run("workflow", workflow)).reused, true);
    fs.writeFileSync(media, "second");
    registerMedia(fs.readFileSync(media));
    assert.notEqual((await run("reference")).compilerInputFingerprint, first.compilerInputFingerprint);
    const engine = structuredClone(director); engine.engine.runtimeId = "other-runtime";
    assert.equal((await run("engine", engine)).reused, undefined);
    assert.equal((await run("scope", director, { targetIds: ["STYLE"] })).reused, undefined);
    const authored = structuredClone(director); (authored.source.asset_cards as any[])[0].prompt = "Use an eye-level view.";
    assert.equal((await run("source", authored)).reused, undefined);
    assert.equal(calls, 5);
});

test("Subject picture binding asset IDs never replace stable Segment compilation targets", async t => {
    const { root, service, director } = fixture(t);
    const candidate = structuredClone(director);
    candidate.source = {
        version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1,
        script_scenes: [{ id: "SCENE", scene_id: "ROOM", scene_name: "厨房", text: "", beat_ids: ["BEAT"] }],
        scene_registry: [{ id: "ROOM", name: "厨房" }], subject_registry: [], asset_plan: [], asset_cards: [],
        shots: [{ id: "SHOT", scene_id: "ROOM", timeline_id: "main", story_order: 0, duration_frames: 96,
            visual: "固定镜头拍厨房门口。", story_beat_ids: ["BEAT"], subject_usages: [], keyframes: [], camera: { framing: "MS", attention_subject_ids: [], editorial_reason: "Hold the doorway." } }],
        segments: [{ id: "CLIP", asset_id: "picture:SUBJECT:canvas:image-node", shot_ids: ["SHOT"], mode: "T2VA" }],
        ledger: { contract_version: 2, facts: [], timelines: [{ id: "main" }], initial: [], events: [], requirements: [], coverage: [] },
    };
    candidate.sourceHash = directorHash(candidate.source);
    let compiledTargets: string[] = [];
    const compilations = new ProductionCompilationService(service, root, input => {
        compiledTargets = ((input.source.segments || []) as Array<Record<string, unknown>>).map(segment => String(segment.id || ""));
        const prompt = "A valid compiled Clip prompt";
        return { director: { ...input, artifacts: compiledTargets.map(targetId => ({ id: `h3-${targetId}`, targetId, kind: "h3" as const, prompt, sha256: promptHash(prompt), sourceHash: input.sourceHash,
            status: "ready" as const, references: [], receipt: { sourceHash: input.sourceHash, promptHash: promptHash(prompt), engineRuntimeId: input.engine.runtimeId, validator: "fixture" } })) },
            exitCode: 0, diagnostics: [], audit: {}, sourceAdjustments: [], acceptance: {} };
    });
    const settled = new Promise<void>(resolve => { compilations.onSettled = () => resolve(); });
    const started = compilations.enqueue("episode", "episode", "stable-segment-scope", service.get("episode").revision, candidate);
    assert.ok(["queued", "running"].includes(started.status));
    await settled;
    const completed = compilations.getCompilation("episode", "episode", "stable-segment-scope");
    assert.equal(completed.status, "succeeded", JSON.stringify(completed));
    assert.deepEqual(compiledTargets, ["CLIP"], "the stable Segment.id, never asset_id, is the compiler target");
});

test("unknown and compiler-origin failures, running jobs and legacy records never reuse", async t => {
    const { root, service, db } = fixture(t);
    let calls = 0;
    let diagnostic = { ...externalBlock, origin: "compiler" as "source" | "compiler" };
    const compiler = (input: DirectorProduction) => { calls++; return { director: input, exitCode: 2, diagnostics: [diagnostic], audit: {}, sourceAdjustments: [], acceptance: {} }; };
    const jobs = new ProductionCompilationService(service, root, compiler);
    for (const id of ["one", "two"]) { jobs.enqueue("episode", "episode", id, 1); await done(jobs, id); }
    assert.equal(calls, 2);
    diagnostic = { ...diagnostic, code: "NETWORK_FAILED", origin: "source" };
    for (const id of ["three", "four"]) { jobs.enqueue("episode", "episode", id, 1); await done(jobs, id); }
    assert.equal(calls, 4);
    diagnostic = { ...externalBlock };
    jobs.enqueue("episode", "episode", "running-one", 1); jobs.enqueue("episode", "episode", "running-two", 1);
    await done(jobs, "running-one"); await done(jobs, "running-two");
    assert.equal(calls, 6);
    for (const row of db.db.prepare("SELECT owner,operation_id,job_gzip FROM production_compilation_jobs").all() as Array<{ owner: string; operation_id: string; job_gzip: Uint8Array }>) {
        const saved = JSON.parse(gunzipSync(Buffer.from(row.job_gzip)).toString("utf8"));
        delete saved.compilerInputFingerprint;
        db.db.prepare("UPDATE production_compilation_jobs SET job_gzip=? WHERE owner=? AND operation_id=?").run(gzipSync(Buffer.from(JSON.stringify(saved))), row.owner, row.operation_id);
    }
    assert.equal(jobs.enqueue("episode", "episode", "legacy", 1).reused, undefined);
    await done(jobs, "legacy");
    assert.equal(calls, 7);
});

test("compilation reads registered MediaStore files without creating a duplicate material pool", async t => {
    const { root, service, director, db } = fixture(t);
    const legacy = path.join(root, "legacy"); fs.mkdirSync(legacy, { recursive: true });
    const style = path.join(legacy, "style-approved.png"), segRef = path.join(legacy, "seg01-ref.png");
    fs.writeFileSync(style, "style bytes");
    fs.writeFileSync(segRef, "segment reference bytes");
    for (const [storageKey, filePath] of [["image:style-fixture", style], ["image:segment-fixture", segRef]]) {
        const bytes = fs.readFileSync(filePath);
        db.upsertMediaFile({ storageKey, filePath, mimeType: "image/png", bytes: bytes.length, width: 1, height: 1, durationMs: null, createdAt: new Date().toISOString(), sha256: promptHash(bytes) });
    }
    service.compilationReferenceFiles = () => ({ "STYLE\0asset": style, "PROP\0asset": segRef });
    director.source.asset_plan = [{ id: "STYLE", kind: "style", depends_on: [], approved_file: "gone-style.png" }, { id: "PROP", kind: "prop", depends_on: [] }];
    director.assets = { STYLE: { version: "v1", status: "approved", storageKey: "image:style-fixture" } as any, PROP: { version: "v1", status: "approved", storageKey: "image:segment-fixture" } as any };
    director.sourceHash = directorHash(director.source);
    service.edit("episode", { operationId: "pool-seed", expectedRevision: 1, ops: [{ type: "set_director_production", director }] });
    const resolved: string[] = [];
    // Mirrors acheng.ts: approved_file (130-133) and segments[].references[].file (154) are rewritten to the resolver path.
    const compiler = (input: DirectorProduction, _directory: string, resolve: (targetId: string, label: string) => string | undefined) => {
        const next = structuredClone(input);
        const styleFile = resolve("STYLE", "asset"), refFile = resolve("PROP", "asset");
        assert.ok(styleFile && refFile);
        (next.source.asset_plan as any[])[0].approved_file = styleFile;
        (next.source.asset_plan as any[])[1].approved_file = refFile;
        resolved.push(styleFile, refFile);
        next.sourceHash = directorHash(next.source);
        return { director: next, exitCode: 0, diagnostics: [], audit: { status: "PASS" }, sourceAdjustments: [], acceptance: {} };
    };
    const jobs = new ProductionCompilationService(service, root, compiler);
    const revision = service.get("episode").revision;
    const run = async (operationId: string) => {
        jobs.enqueue("episode", "episode", operationId, revision);
        return done(jobs, operationId);
    };
    const first = await run("pool-1");
    const second = await run("pool-2");
    assert.equal(first.status, "succeeded");
    assert.equal(second.status, "succeeded");
    assert.ok(first.sourceHash && first.sourceHash === second.sourceHash, "identical inputs must compile to an identical sourceHash");
    assert.deepEqual(resolved, [style, segRef, style, segRef], "the compiler receives the stable indexed MediaStore paths directly");
    assert.equal(fs.existsSync(path.join(root, "inputs")), false, "compilation does not create a duplicate material pool");
    assert.equal(fs.existsSync(path.join(root, first.preparedId!)), false, "terminal compiler working files are cleaned");
    const intactBytes = fs.readFileSync(style, "utf8");
    const third = await run("pool-3");
    assert.equal(third.status, "succeeded");
    assert.equal(third.sourceHash, first.sourceHash, "the stable media identity keeps sourceHash unchanged");
    assert.equal(fs.readFileSync(style, "utf8"), intactBytes, "compiler reads do not mutate MediaStore bytes");
});

test("prepare and enqueue resolve references to the same indexed MediaStore path and hash", async t => {
    const { root, service, director, db } = fixture(t);
    const legacy = path.join(root, "legacy"); fs.mkdirSync(legacy, { recursive: true });
    const style = path.join(legacy, "style-approved.png");
    fs.writeFileSync(style, "style bytes");
    const styleBytes = fs.readFileSync(style);
    db.upsertMediaFile({ storageKey: "image:style-approved", filePath: style, mimeType: "image/png", bytes: styleBytes.length, width: 1, height: 1, durationMs: null, createdAt: new Date().toISOString(), sha256: promptHash(styleBytes) });
    service.compilationReferenceFiles = () => ({ "STYLE\0asset": style });
    director.source.asset_plan = [{ id: "STYLE", kind: "style", depends_on: [], approved_file: "gone-style.png" }];
    director.assets.STYLE = { version: "v1", status: "approved", storageKey: "image:style-approved" } as any;
    director.sourceHash = directorHash(director.source);
    service.edit("episode", { operationId: "pool-seed-t2", expectedRevision: 1, ops: [{ type: "set_director_production", director }] });
    const compiler = (input: DirectorProduction, _directory: string, resolve: (targetId: string, label: string) => string | undefined) => {
        const next = structuredClone(input);
        (next.source.asset_plan as any[])[0].approved_file = resolve("STYLE", "asset");
        next.sourceHash = directorHash(next.source);
        return { director: next, exitCode: 0, diagnostics: [], audit: { status: "PASS" }, sourceAdjustments: [], acceptance: {} };
    };
    const jobs = new ProductionCompilationService(service, root, compiler);
    const revision = service.get("episode").revision;
    jobs.enqueue("episode", "episode", "pool-enqueue", revision);
    const enqueued = await done(jobs, "pool-enqueue");
    const prepared = await jobs.prepare("episode", "episode", revision);
    assert.equal(prepared.sourceHash, enqueued.sourceHash, "both entry points must converge on one hash");
    assert.equal(prepared.audit.status, "PASS");
    const persisted = db.db.prepare("SELECT job_gzip,packet_gzip FROM production_compilation_jobs WHERE operation_id='pool-enqueue'").get() as any;
    const persistedText = gunzipSync(Buffer.from(persisted.job_gzip)).toString("utf8");
    const persistedPacket = gunzipSync(Buffer.from(persisted.packet_gzip)).toString("utf8");
    assert.ok(!persistedText.includes(style) && !persistedPacket.includes(style), "SQLite stores media identity instead of the machine path");
    assert.ok(persistedPacket.includes("storage-key://image:style-approved"));
});

test("unindexed compiler media is rejected without creating a duplicate source", async t => {
    const { root, service, director } = fixture(t);
    const legacy = path.join(root, "legacy"); fs.mkdirSync(legacy, { recursive: true });
    const segRef = path.join(legacy, "seg01-ref.png");
    fs.writeFileSync(segRef, "segment reference bytes");
    service.compilationReferenceFiles = () => ({ "STYLE\0asset": segRef });
    director.source.asset_plan = [{ id: "STYLE", kind: "style", depends_on: [], approved_file: "unregistered-style.png" }];
    director.assets.STYLE = { version: "v1", status: "approved", storageKey: "image:not-indexed" } as any;
    director.sourceHash = directorHash(director.source);
    service.edit("episode", { operationId: "unindexed-media", expectedRevision: 1, ops: [{ type: "set_director_production", director }] });
    const jobs = new ProductionCompilationService(service, root, input => ({ director: input, exitCode: 0, diagnostics: [], audit: {}, sourceAdjustments: [], acceptance: {} }));
    assert.throws(() => jobs.enqueue("episode", "episode", "unindexed-media-compile", 2), /尚未归档到 Backend MediaStore/);
    assert.equal(fs.existsSync(path.join(root, "inputs")), false);
});

function fixture(t: test.TestContext) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "production-compile-"));
    const db = new BackendDatabase(path.join(root, "test.sqlite"));
    db.upsertCanvasFolder({ id: "drama", name: "Drama", isDrama: true, createdAt: new Date().toISOString() });
    db.createCanvasProject({ id: "canvas", title: "Canvas", nodes: [], connections: [] });
    db.upsertDramaEpisode({ id: "episode", dramaId: "drama", episodeNumber: 1, title: "Episode", synopsis: "", fullPlot: "", canvasId: "canvas" });
    const service = new EpisodeProductionService(db, undefined, root, false, () => {});
    const source = { version: 2, prompt_assembly: { version: 2 }, brief: "Preserve the sample", fps_num: 24, fps_den: 1, subject_registry: [], character_registry: [], scene_registry: [], shots: [], segments: [], utterances: [], asset_plan: [], asset_cards: [{ id: "STYLE", prompt: "The authored image prompt" }], ledger: { contract_version: 2, facts: [], timelines: [], initial: [], events: [], requirements: [], coverage: [] } };
    const director: DirectorProduction = { schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "fixture", runtimeId: "fixture", version: "fixture" }, source, sourceHash: directorHash(source), modules: {}, artifacts: [], assets: {}, shotInputs: {}, boundaries: [], executionAuthorized: false, unresolved: [], workflow: {} };
    service.edit("episode", { operationId: "seed", expectedRevision: 0, ops: [{ type: "set_director_production", director }] });
    const compiler = (input: DirectorProduction) => ({ director: input, exitCode: 0, diagnostics: [], audit: { status: "PASS" }, sourceAdjustments: [], acceptance: {} });
    const compilations = new ProductionCompilationService(service, root, compiler);
    t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
    return { root, db, service, compilations, director };
}

for (const scoped of [true, false]) test(`unchanged full compilation reuses artifacts and a ${scoped ? "scoped" : "full"} edit compiles only its invalid target`, async t => {
    const { root, service, director, db } = fixture(t);
    director.source.asset_plan = ["A", "B"].map(id => ({ id, kind: "prop", depends_on: [] }));
    director.source.asset_cards = ["A", "B"].map(id => ({ id, prompt: `authored ${id}` }));
    director.sourceHash = directorHash(director.source);
    service.edit("episode", { operationId: "two-targets", expectedRevision: 1, ops: [{ type: "set_director_production", director }] });
    const calls: string[][] = [];
    const compiler = (input: DirectorProduction) => {
        const cards = input.source.asset_cards as Array<{ id: string; prompt: string }>;
        calls.push(cards.map(card => card.id));
        return { director: { ...input, artifacts: cards.map(card => ({ id: `image-${card.id}`, targetId: card.id, kind: "image" as const,
            prompt: card.prompt, sha256: promptHash(card.prompt), sourceHash: input.sourceHash, status: "ready" as const, references: [],
            receipt: { sourceHash: input.sourceHash, promptHash: promptHash(card.prompt), engineRuntimeId: input.engine.runtimeId, validator: "fixture" } })) },
            exitCode: 0, diagnostics: [], audit: {}, sourceAdjustments: [], acceptance: {} };
    };
    const jobs = new ProductionCompilationService(service, path.join(root, "packets"), compiler);
    const run = async (operationId: string, scope?: { targetIds: string[] }) => {
        jobs.enqueue("episode", "episode", operationId, service.get("episode").revision, undefined, scope);
        const job = await done(jobs, operationId);
        assert.equal(job.status, "succeeded");
        await jobs.apply("episode", "episode", job.preparedId!);
        return job;
    };
    await run("initial", scoped ? { targetIds: ["A", "B"] } : undefined);
    await run("unchanged-full");
    assert.deepEqual(calls, [["A", "B"]], "an unscoped unchanged request must not invoke the compiler again");
    const current = service.get("episode"), originalA = structuredClone(current.draft.director!.artifacts.find(item => item.targetId === "A"));
    await service.edit("episode", { operationId: "change-B", expectedRevision: current.revision, ops: [{ type: "patch_director_source", entity: "asset_card", id: "B", patch: { prompt: "revised B" } }] });
    await run("partial", scoped ? { targetIds: ["A", "B"] } : undefined);
    assert.deepEqual(calls, [["A", "B"], ["B"]]);
    const after = service.get("episode").draft.director!;
    assert.deepEqual(after.artifacts.find(item => item.targetId === "A"), originalA, "reuse retains the actual original receipt and bytes");
    assert.equal(after.artifacts.find(item => item.targetId === "B")!.prompt, "revised B");
    assert.ok(after.artifacts.every(item => currentCompilationArtifact(after, item)));
    const prepared = await jobs.prepare("episode", "episode", service.get("episode").revision);
    assert.equal(prepared.audit.status, "REUSED");
    assert.equal(calls.length, 2, "synchronous preparation uses the same reuse rules");
});

test("a camera edit in a full Clip compile preserves the other Clip and owner source", async t => {
    const { root, service, director } = fixture(t);
    director.source.asset_cards = [];
    director.source.scene_registry = [{ id: "ROOM", name: "Room" }];
    director.source.script_scenes = [{ id: "SCENE", scene_id: "ROOM", text: "Doorway", beat_ids: ["BEAT"] }];
    director.source.shots = ["A", "B"].map(id => ({ id: `SHOT-${id}`, duration_frames: 96,
        scene_id: "ROOM", story_beat_ids: ["BEAT"], timeline_id: "main", story_order: id === "A" ? 0 : 1, subject_usages: [],
        camera: { framing: "MS", movement: "locked" }, visual: `Doorway ${id}` }));
    director.source.segments = ["A", "B"].map(id => ({ id, shot_ids: [`SHOT-${id}`], mode: "T2VA" }));
    director.sourceHash = directorHash(director.source);
    service.edit("episode", { operationId: "seed-clips", expectedRevision: 1, ops: [{ type: "set_director_production", director }] });
    const calls: string[][] = [];
    const jobs = new ProductionCompilationService(service, root, input => {
        const segments = input.source.segments as Array<{ id: string }>;
        calls.push(segments.map(item => item.id));
        return { director: { ...input, artifacts: segments.map(({ id }) => {
            const prompt = JSON.stringify((input.source.shots as any[]).find(shot => shot.id === `SHOT-${id}`).camera);
            return { id: `h3-${id}`, targetId: id, kind: "h3" as const, prompt, sha256: promptHash(prompt), sourceHash: input.sourceHash,
                status: "ready" as const, references: [], receipt: { sourceHash: input.sourceHash, promptHash: promptHash(prompt), engineRuntimeId: input.engine.runtimeId, validator: "fixture" } };
        }) }, exitCode: 0, diagnostics: [], audit: {}, sourceAdjustments: [], acceptance: {} };
    });
    const run = async (operationId: string) => {
        jobs.enqueue("episode", "episode", operationId, service.get("episode").revision);
        const job = await done(jobs, operationId);
        assert.equal(job.status, "succeeded", JSON.stringify(job));
        await jobs.apply("episode", "episode", job.preparedId!);
    };
    await run("clips-initial");
    const before = service.get("episode");
    service.edit("episode", { operationId: "camera-B", expectedRevision: before.revision,
        ops: [{ type: "patch_director_source", entity: "shot", id: "SHOT-B", patch: { camera: { framing: "CU", movement: "locked" } } }] });
    const originalA = service.get("episode").draft.director!.artifacts.find(item => item.targetId === "A");
    await run("clips-camera-edit");
    assert.deepEqual(calls, [["A", "B"], ["B"]]);
    const after = service.get("episode").draft.director!;
    assert.deepEqual(after.artifacts.find(item => item.targetId === "A"), originalA);
    assert.equal((after.source.shots as any[]).length, 2);
    assert.equal((after.source.segments as any[]).length, 2);
    assert.ok(after.artifacts.every(item => currentCompilationArtifact(after, item)));
    await run("clips-unchanged");
    assert.equal(calls.length, 2);
});

test("prompt bytes and receipt hashes must match before a ready artifact is reused", async t => {
    const { root, service, director } = fixture(t);
    director.source.asset_plan = [{ id: "STYLE", kind: "style" }];
    director.sourceHash = directorHash(director.source);
    const prompt = "original prompt";
    director.artifacts = [{ id: "style", targetId: "STYLE", kind: "image", prompt: "tampered prompt", sha256: promptHash(prompt), sourceHash: director.sourceHash,
        status: "ready", references: [], receipt: { sourceHash: director.sourceHash, promptHash: promptHash(prompt), engineRuntimeId: director.engine.runtimeId, validator: "fixture" } }];
    let calls = 0;
    const jobs = new ProductionCompilationService(service, root, input => {
        calls++;
        const next = structuredClone(input);
        next.artifacts[0].prompt = prompt;
        return { director: next, exitCode: 0, diagnostics: [], audit: {}, sourceAdjustments: [], acceptance: {} };
    });
    jobs.enqueue("episode", "episode", "tampered", 1, director, { targetIds: ["STYLE"] });
    const tampered = await done(jobs, "tampered");
    assert.equal(tampered.status, "succeeded", JSON.stringify(tampered));
    assert.equal(calls, 1);
    const targets: any = jobs.getCompilation("episode", "episode", "tampered", "targets", 0, 10);
    assert.equal(targets.items[0].sha256, promptHash(prompt));
});

test("repeated media bindings read bytes once per verification and still reject each mismatched binding", t => {
    const { root, db, service, director } = fixture(t);
    const filePath = path.join(root, "reference.png"), storageKey = "reference.png", bytes = "verified reference bytes";
    fs.writeFileSync(filePath, bytes);
    db.upsertMediaFile({ storageKey, filePath, mimeType: "image/png", bytes: Buffer.byteLength(bytes), width: 1, height: 1, durationMs: null, createdAt: new Date().toISOString() });
    db.applyCanvasProjectOperations("canvas", undefined, [{ type: "add_node", id: "reference", nodeType: "image", position: { x: 0, y: 0 }, metadata: { storageKey } }]);
    director.assets = Object.fromEntries(["A", "B"].map(id => [id, { nodeId: "reference", version: "v1", status: "approved", storageKey, sha256: promptHash(bytes), evidence: "verified" }]));
    const read = fs.readFileSync;
    let reads = 0;
    fs.readFileSync = ((file: any, ...args: any[]) => {
        if (file === filePath) reads++;
        return (read as any)(file, ...args);
    }) as typeof read;
    try { service.verifyCompilationBindings("episode", director); }
    finally { fs.readFileSync = read; }
    assert.equal(reads, 1);
    director.assets.B.sha256 = "0".repeat(64);
    assert.throws(() => service.verifyCompilationBindings("episode", director), /reference bytes changed|内容已发生变化/);
    director.assets.B.sha256 = promptHash(bytes);
    director.assets.B.nodeId = "missing-node";
    assert.throws(() => service.verifyCompilationBindings("episode", director), /不在制作画布/);
    assert.doesNotThrow(() => service.verifyCompilationBindings("episode", director, { allowUnreferencedAssetNodes: true }), "unreferenced cached asset metadata must not block a current compile after its source binding moves");
    const prompt = "A current compiled prompt";
    const digest = promptHash(prompt);
    director.artifacts = [{ id: "h3-A", kind: "h3", targetId: "A", prompt, sha256: digest, sourceHash: director.sourceHash, status: "ready",
        references: [{ label: "<Picture 1>", nodeId: "missing-node", storageKey, sha256: promptHash(bytes), role: "environment" }],
        receipt: { sourceHash: director.sourceHash, promptHash: digest, engineRuntimeId: director.engine.runtimeId, validator: "fixture" } }];
    assert.throws(() => service.verifyCompilationBindings("episode", director, { allowUnreferencedAssetNodes: true }), /not bound|不在制作画布/,
        "a current compiled reference must still belong to its recorded canvas node");
});

test("scoped asset-only compilation applies with ledger v2 before video continuity is authored", async t => {
    const { root, service, director } = fixture(t);
    director.source.asset_plan = [{ id: "STYLE", kind: "style", version: "v1", purpose: "Lock the film rendering language.", status: "planned", depends_on: [] }];
    director.source.ledger = { contract_version: 2, facts: [], timelines: [], initial: [], events: [], requirements: [], coverage: [] };
    director.sourceHash = directorHash(director.source);
    service.edit("episode", { operationId: "asset-ledger", expectedRevision: 1, ops: [{ type: "set_director_production", director }] });
    const jobs = new ProductionCompilationService(service, root, ((input: DirectorProduction) => {
        const prompt = "The complete authored style image", sha256 = promptHash(prompt);
        return { director: { ...input, artifacts: [{ id: "image-STYLE", kind: "image", targetId: "STYLE", prompt, sha256, sourceHash: input.sourceHash,
            status: "ready", references: [], receipt: { sourceHash: input.sourceHash, promptHash: sha256, engineRuntimeId: input.engine.runtimeId, validator: "fixture" } }] },
            exitCode: 0, diagnostics: [], audit: {}, sourceAdjustments: [], acceptance: {} };
    }) as any);
    jobs.enqueue("episode", "episode", "asset-only", 2, undefined, { targetIds: ["STYLE"] });
    const job = await done(jobs, "asset-only");
    assert.equal(job.status, "succeeded");
    await jobs.apply("episode", "episode", job.preparedId!);
    assert.equal(service.get("episode").draft.director!.artifacts[0].status, "ready");
    assert.equal((await jobs.apply("episode", "episode", job.preparedId!)).replayed, true);
});

test("three scoped compiler jobs overlap and merge disjoint results without overwriting revisions", { timeout: 30_000 }, async t => {
    const { root, service, director } = fixture(t);
    director.source = { ...director.source, script_scenes: ["A", "B", "C"].map(id => ({ id, scene_id: id, text: "confirmed" })),
        shots: ["A", "B", "C"].map(id => ({ id: `S${id}`, source_scene_id: id, scene_id: id, timeline_id: id, story_order: 0, visual: id, duration_frames: 120, subject_usages: [] })),
        segments: ["A", "B", "C"].map(id => ({ id: `CLIP${id}`, shot_ids: [`S${id}`] })),
        asset_plan: ["A", "B", "C"].map(id => ({ id: `K${id}`, kind: "keyframe", canvas_scope: "episode", shot_ids: [`S${id}`] })),
        asset_cards: ["A", "B", "C"].map(id => ({ id: `K${id}`, prompt: "authored image" })) };
    director.shotInputs = Object.fromEntries(["A", "B", "C"].map(id => [`S${id}`, { assetIds: [], keyframePolicy: "new", keyframeAssetId: `K${id}` }]));
    director.sourceHash = directorHash(director.source);
    service.edit("episode", { operationId: "scenes", expectedRevision: 1, ops: [{ type: "set_director_production", director }] });
    // Hold the first two compiler calls until the third enters, regardless of worker startup time.
    let release!: () => void;
    const allEntered = new Promise<void>(resolve => { release = resolve; });
    t.after(release);
    let calls = 0, concurrent = 0, peak = 0;
    const compiler = async (input: DirectorProduction) => {
        calls++;
        concurrent++;
        peak = Math.max(peak, concurrent);
        if (concurrent === 3) release();
        await allEntered;
        concurrent--;
        const targetId = String((input.source.asset_plan as any[])[0]?.id || `K${(input.source.shots as any[])[0]?.source_scene_id}`), prompt = `compiled ${targetId}`;
        const scope = (input.source as any)._canvas_compilation_scope.scope;
        const current = service.get("episode").draft.director!;
        const inputHash = compilationScopeInput({ ...current, engine: input.engine }, scope).inputHash;
        return { director: { ...input, artifacts: [{ id: `image-${targetId}`, kind: "image" as const, targetId, prompt, sha256: promptHash(prompt), sourceHash: input.sourceHash, status: "ready" as const, references: [], receipt: { sourceHash: input.sourceHash, promptHash: promptHash(prompt), engineRuntimeId: input.engine.runtimeId, engine: input.engine, compilationScope: { scope, inputHash, engine: input.engine }, validator: "fixture" } }] }, exitCode: 0, diagnostics: [], audit: {}, sourceAdjustments: [], acceptance: {} };
    };
    const jobs = new ProductionCompilationService(service, root, compiler as any);
    for (const sceneId of ["A", "B", "C"]) jobs.enqueue("episode", "episode", `compile-${sceneId}`, 2, undefined, { targetIds: [`K${sceneId}`] });
    for (const sceneId of ["A", "B", "C"]) await done(jobs, `compile-${sceneId}`);
    assert.equal(calls, 3);
    assert.equal(peak, 3);
    for (const sceneId of ["A", "B", "C"]) {
        const job = jobs.getCompilation("episode", "episode", `compile-${sceneId}`);
        assert.equal(job.status, "succeeded", JSON.stringify(job)); await jobs.apply("episode", "episode", job.preparedId!);
    }
    const current = service.get("episode");
    assert.equal(current.draft.director!.artifacts.length, 3);
    assert.deepEqual(current.draft.director!.artifacts.map(item => item.targetId).sort(), ["KA", "KB", "KC"]);
    const job = jobs.getCompilation("episode", "episode", "compile-A");
    assert.equal((await jobs.apply("episode", "episode", job.preparedId!)).replayed, true);
    const b = current.draft.director!.artifacts.find(item => item.targetId === "KB")!;
    const originalHash = b.sourceHash;
    const next = structuredClone(current.draft.director!);
    next.engine = { commit: "b".repeat(40), patchVersion: "next", runtimeId: "next", version: "next" };
    jobs.enqueue("episode", "episode", "compile-A-new-engine", current.revision, next, { targetIds: ["KA"] });
    const newer = await done(jobs, "compile-A-new-engine");
    assert.equal(calls, 4, "same-source artifacts from an older compiler must not skip the requested new compilation");
    assert.equal(newer.status, "blocked", "a candidate compiled with an engine not present in the current target manifest must not be applied");
    const mixed = service.get("episode");
    assert.equal(mixed.draft.director!.engine.runtimeId, "fixture");
    assert.equal(mixed.draft.director!.artifacts.find(item => item.targetId === "KA")!.receipt.engineRuntimeId, "fixture");
    const preservedB = mixed.draft.director!.artifacts.find(item => item.targetId === "KB")!;
    assert.equal(preservedB.prompt, b.prompt);
    assert.equal(preservedB.receipt.engineRuntimeId, b.receipt.engineRuntimeId);
    assert.equal(currentCompilationArtifact(mixed.draft.director!, preservedB), true);
    service.edit("episode", { operationId: "change-A", expectedRevision: mixed.revision, ops: [{ type: "patch_director_source", entity: "shot", id: "SA", patch: { visual: "changed A" } }] });
    const changed = service.get("episode").draft.director!;
    assert.equal(currentCompilationArtifact(changed, preservedB), true); assert.equal(preservedB.sourceHash, originalHash);
    await assert.rejects(() => jobs.apply("episode", "other", job.preparedId!), /different production/);
    assert.deepEqual(compilationScopeInput(changed, { sceneId: "B" }).targetIds, ["CLIPB"]);
});

test("prepare is read-only; frozen apply is atomic and idempotent", async t => {
    const { db, service, compilations } = fixture(t);
    const before = service.get("episode");
    const prepared = await compilations.prepare("episode", "episode", 1);
    assert.deepEqual(service.get("episode"), before);
    const storedPacket = db.db.prepare("SELECT packet_gzip,packet_hash,source_hash FROM production_compilation_jobs WHERE prepared_id=?").get(prepared.preparedId) as any;
    assert.ok(storedPacket?.packet_gzip);
    assert.equal(storedPacket.source_hash, prepared.sourceHash);
    assert.equal(db.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='runtime_tasks'").get()?.n, 0);
    const applied = await compilations.apply("episode", "episode", prepared.preparedId);
    assert.equal(applied.revision, 2);
    assert.equal(applied.mediaSubmitted, false);
    assert.equal((await compilations.apply("episode", "episode", prepared.preparedId)).replayed, true);
    assert.equal((db.db.prepare("SELECT packet_gzip FROM production_compilation_jobs WHERE prepared_id=?").get(prepared.preparedId) as any)?.packet_gzip, null,
        "an applied packet is compacted after the production operation receipt is available");
    assert.equal(service.get("episode").revision, 2);
});

test("unrelated revision growth does not block compilation, but changed compile input does", async t => {
    const { service, compilations, director } = fixture(t);
    const originalBrief = service.get("episode").draft.director?.source.brief;
    const prepared = await compilations.prepare("episode", "episode", 1);
    assert.ok((await compilations.prepare("episode", "episode", 0)).preparedId, "a stale global cursor can compile the current saved input");
    await assert.rejects(() => compilations.prepare("episode", "episode", 1, { ...director, engine: { ...director.engine, runtimeId: "other" } }), ProductionConflictError,
        "the compiler runtime is part of the frozen target manifest");
    await assert.rejects(() => compilations.apply("episode", "canvas", prepared.preparedId), /different production/);
    service.edit("episode", { operationId: "concurrent", expectedRevision: 1, ops: [{ type: "set_director_brief", brief: "Another window's edit" }] });
    await assert.rejects(() => compilations.apply("episode", "episode", prepared.preparedId), ProductionConflictError);
    assert.equal(service.get("episode").draft.director?.source.brief, "Another window's edit", "a changed target input blocks the stale prepared packet");
    assert.notEqual(service.get("episode").draft.director?.source.brief, originalBrief);
});

test("tampered compiler packet is rejected without a revision change", async t => {
    const { service, compilations, db } = fixture(t);
    const prepared = await compilations.prepare("episode", "episode", 1);
    db.db.prepare("UPDATE production_compilation_jobs SET packet_gzip=? WHERE prepared_id=?").run(Buffer.from("tampered"), prepared.preparedId);
    await assert.rejects(() => compilations.apply("episode", "episode", prepared.preparedId), /bytes changed/);
    assert.equal(service.get("episode").revision, 1);
});

test("continuity issues remain target-level warnings while H3 prompts apply and publish", async t => {
    const { root, service, director, db } = fixture(t);
    director.source = { ...director.source, ledger: { contract_version: 2 }, script_scenes: [{ id: "SCENE", scene_id: "ROOM", scene_name: "Room", text: "", beat_ids: [] }], shots: [{ id: "SH1", scene_id: "ROOM", timeline_id: "main", story_order: 0, duration_frames: 120 }, { id: "SH2", scene_id: "ROOM", timeline_id: "main", story_order: 1, duration_frames: 120 }], segments: [{ id: "SEG01", shot_ids: ["SH1"], mode: "T2VA" }, { id: "SEG02", shot_ids: ["SH2"], mode: "T2VA" }] };
    // The persisted report must cover this exact H3 mode projection.
    for (const segment of director.source.segments as Record<string, unknown>[]) {
        segment.mode_lock = segment.mode;
        segment.mode_selection_reason = "Synchronized from the authoritative H3 Clip taskMode.";
    }
    director.sourceHash = directorHash(director.source);
    service.edit("episode", { operationId: "ledger-v2", expectedRevision: 1, ops: [{ type: "set_director_production", director }] });
    const savedSourceHash = service.get("episode").draft.director!.sourceHash;
    const owner = { kind: "episode", id: "episode" };
    new ProductionContinuityReports(db).persist(owner, "check-partial", "check-request", {
        owner, snapshot: "draft", snapshotVersion: 0, sourceHash: savedSourceHash, runtimeId: director.engine.runtimeId, revision: 2,
        verdict: "blocked", selectedTargets: ["SEG01", "SEG02"], checkedAt: "2026-10-06T00:00:00.000Z",
        diagnostics: [{ code: "CONTINUITY_COVERAGE_MISSING", message: "SEG02 is missing coverage", severity: "error", affectedTargets: ["SEG02"] }],
    });
    const prompt = "compiled H3 prompt";
    const compiler = (input: DirectorProduction) => ({
        director: { ...structuredClone(input), artifacts: ["SEG01", "SEG02"].map(targetId => ({ id: `h3-${targetId}`, kind: "h3" as const, targetId, prompt, sha256: promptHash(prompt), sourceHash: input.sourceHash, status: "ready" as const, references: [], receipt: { sourceHash: input.sourceHash, promptHash: promptHash(prompt), engineRuntimeId: input.engine.runtimeId, validator: "fixture" } })) },
        exitCode: 0, diagnostics: [], audit: { status: "PASS" }, sourceAdjustments: [], acceptance: {},
    });
    const compilations = new ProductionCompilationService(service, path.join(root, "packets"), compiler);
    const preflight = await service.preflight("episode", { action: "compile", request: { expectedRevision: 2 } });
    assert.equal(preflight.valid, true);
    assert.ok(preflight.diagnostics.some(item => item.targetId === "SEG02" && item.code === "CONTINUITY_BLOCKED"));
    const prepared = await compilations.prepare("episode", "episode", 2);
    assert.deepEqual(prepared.targets.map(item => [item.targetId, item.status]), [["SEG01", "ready"], ["SEG02", "ready"]]);
    assert.ok(prepared.diagnostics.some(item => item.targetId === "SEG02" && item.code === "CONTINUITY_BLOCKED"));
    assert.ok(prepared.diagnostics.filter(item => item.targetId === "SEG02" && item.code === "CONTINUITY_BLOCKED").every(item => item.severity === "warning"));
    const applied = await compilations.apply("episode", "episode", prepared.preparedId);
    assert.equal(applied.mediaSubmitted, false);
    const current = service.get("episode");
    assert.equal(current.draft.director?.artifacts.find(item => item.targetId === "SEG01")?.status, "ready");
    assert.equal(current.draft.director?.artifacts.find(item => item.targetId === "SEG02")?.status, "ready");
    const published = service.publish("episode", { operationId: "publish-partial-continuity", expectedRevision: current.revision, stage: "director" });
    assert.equal(published.published?.director?.artifacts.find(item => item.targetId === "SEG01")?.status, "ready");
    assert.equal(published.published?.director?.artifacts.find(item => item.targetId === "SEG02")?.status, "ready");
});

test("binding diagnostics expose source, draft and published versions separately", t => {
    const { service, director } = fixture(t);
    director.source.asset_plan = [{ id: "character", version: "v2", status: "approved" }];
    director.sourceHash = directorHash(director.source);
    director.assets.character = { version: "v1", status: "generated", nodeId: "missing" };
    service.edit("episode", { operationId: "bindings", expectedRevision: 1, ops: [{ type: "set_director_production", director }] });
    const result = service.diagnoseBindings("episode");
    assert.equal(result.revision, 2);
    assert.equal(result.publishedVersion, 0);
    assert.equal(result.assets[0].sourceVersion, "v2");
    assert.equal(result.assets[0].draftBinding?.version, "v1");
    assert.ok(result.assets[0].issues.includes("SOURCE_BINDING_VERSION_MISMATCH"));
    assert.ok(result.assets[0].issues.includes("MISSING_NODE"));
    assert.equal(service.get("episode").revision, 2);
});

test("story-only compile is blocked before a compiler packet or task is created", async t => {
    const { root, service, director, db } = fixture(t);
    director.source.asset_cards = [];
    director.sourceHash = directorHash(director.source);
    service.edit("episode", { operationId: "story-only", expectedRevision: 1, ops: [{ type: "set_director_production", director }] });
    let compilerCalls = 0;
    const compiler = (input: DirectorProduction) => { compilerCalls++; return { director: input, exitCode: 0, diagnostics: [], audit: {}, sourceAdjustments: [], acceptance: {} }; };
    const packets = path.join(root, "packets");
    const compilations = new ProductionCompilationService(service, packets, compiler);
    const before = service.get("episode");
    const checked = await service.preflight("episode", { action: "compile", request: { expectedRevision: 2 } });
    assert.equal(checked.valid, false); assert.equal(checked.compileReady, false);
    assert.equal(checked.diagnostics[0].code, "COMPILE_STAGE_NOT_READY");
    await assert.rejects(() => compilations.prepare("episode", "episode", 2), (error: any) => error.diagnostics?.some((item: any) => item.code === "COMPILE_STAGE_NOT_READY"));
    assert.equal(compilerCalls, 0);
    assert.equal(fs.existsSync(packets), false);
    assert.deepEqual(service.get("episode"), before);
    assert.equal(db.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='runtime_tasks'").get()?.n, 0);
});

test("missing identity media leaves a draft prompt unapplied and generation unavailable", async t => {
    const { root, service, director } = fixture(t);
    director.source = {
        version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1,
        character_registry: [{ id: "P", name: "Person" }], scene_registry: [{ id: "SCENE", name: "Room" }],
        script_scenes: [{ id: "SCENE", scene_id: "SCENE", scene_name: "Room", text: "", beat_ids: [] }],
        subject_registry: [{ id: "P", kind: "character", entityRef: { ownerKind: "episode", ownerId: "episode", kind: "character", id: "P" }, pictureBindings: [] }],
        asset_plan: [{ id: "A1", kind: "character", shot_ids: ["S1"] }], asset_cards: [],
        shots: [{ id: "S1", scene_id: "SCENE", timeline_id: "main", story_order: 0, duration_frames: 96, visual: "The illustrator hears the feeder and turns toward the kitchen.",
            camera: { framing: "MS", attention_subject_ids: ["P"], editorial_reason: "Keep the reaction to the feeder audible and readable." },
            subject_usages: [{ subjectId: "P", presentation: "visible", pictureBindingIds: [], referencePurpose: ["identity"], continuityFactIds: [], stateRequirements: [] }],
            keyframes: [], utterance_refs: [] }],
        segments: [{ id: "C1", shot_ids: ["S1"], mode: "Ref2VA", mode_lock: "Ref2VA", mode_selection_reason: "Preserve the visible Subject identity when its image is available." }],
        utterances: [], ledger: { contract_version: 2, facts: [], timelines: [{ id: "main" }], initial: [], events: [], requirements: [], coverage: [] },
    };
    director.sourceHash = directorHash(director.source);
    service.edit("episode", { operationId: "missing-image-source", expectedRevision: 1, ops: [{ type: "set_director_production", director }] });
    const revision = service.get("episode").revision;
    const prompt = "<Subject 1> The character hears the cat feeder.";
    const compiler = (input: DirectorProduction) => ({
        director: { ...input, artifacts: [{ id: "h3-C1", kind: "h3" as const, targetId: "C1", prompt, sha256: promptHash(prompt), sourceHash: input.sourceHash,
            status: "draft" as const, references: [], receipt: { sourceHash: input.sourceHash, promptHash: promptHash(prompt), engineRuntimeId: input.engine.runtimeId, validator: "fixture",
                diagnostics: { formatPass: "NOT_ACCEPTED", blockers: ["reference mode has no media bindings"] } } }] },
        exitCode: 0, diagnostics: [], audit: {}, sourceAdjustments: [], acceptance: {},
    });
    const compilations = new ProductionCompilationService(service, path.join(root, "draft-packets"), compiler);
    const started = compilations.enqueue("episode", "episode", "missing-image-draft", revision);
    const job = await done(compilations, started.operationId);
    assert.equal(job.status, "blocked", JSON.stringify(job));
    const targetPage = compilations.getCompilation("episode", "episode", started.operationId, "targets", 0, 10);
    assert.equal(targetPage.items[0]?.status, "draft");
    assert.equal(service.get("episode").draft.director!.artifacts.some(item => item.targetId === "C1"), false, "a packet without any ready scoped output is not applicable");
    const stored = service.get("episode").draft.director!;
    assert.equal(stored.sourceHash, director.sourceHash);
    assert.equal(stored.artifacts.find(item => item.targetId === "C1")?.status, undefined);
});

for (const stale of [false, true]) test(`a ${stale ? "stale" : "missing"} continuity report does not fabricate warnings or launch an audit`, async t => {
    const { root, db, service, director } = fixture(t);
    director.source = { ...director.source, script_scenes: [{ id: "SCENE", scene_id: "ROOM", scene_name: "Room", text: "", beat_ids: [] }],
        shots: [{ id: "SH1", scene_id: "ROOM", timeline_id: "main", story_order: 0, duration_frames: 120 }],
        segments: [{ id: "SEG01", shot_ids: ["SH1"], mode: "T2VA", mode_lock: "T2VA", mode_selection_reason: "Synchronized from the authoritative H3 Clip taskMode." }] };
    director.sourceHash = directorHash(director.source);
    service.edit("episode", { operationId: "ledger-v2-silent", expectedRevision: 1, ops: [{ type: "set_director_production", director }] });
    if (stale) {
        const owner = { kind: "episode", id: "episode" };
        new ProductionContinuityReports(db).persist(owner, "old", "old-check", {
            owner, snapshot: "draft", sourceHash: "0".repeat(64), runtimeId: director.engine.runtimeId,
            verdict: "blocked", selectedTargets: ["SEG01"], checkedAt: "2026-10-06T00:00:00.000Z",
            diagnostics: [{ code: "CONTINUITY_COVERAGE_MISSING", severity: "error", message: "Old warning", affectedTargets: ["SEG01"] }],
        });
    }
    const reports = () => db.db.prepare("SELECT operation_id,report_gzip FROM production_continuity_reports").all();
    const before = reports();
    const prompt = "compiled H3 prompt";
    const jobs = new ProductionCompilationService(service, root, input => ({
        director: { ...input, artifacts: [{ id: "h3-SEG01", kind: "h3" as const, targetId: "SEG01", prompt, sha256: promptHash(prompt), sourceHash: input.sourceHash,
            status: "ready" as const, references: [], receipt: { sourceHash: input.sourceHash, promptHash: promptHash(prompt), engineRuntimeId: input.engine.runtimeId, validator: "fixture" } }] },
        exitCode: 0, diagnostics: [], audit: {}, sourceAdjustments: [], acceptance: {},
    }));
    jobs.enqueue("episode", "episode", "silent", service.get("episode").revision);
    const job = await done(jobs, "silent");
    assert.equal(job.status, "succeeded");
    assert.equal(job.diagnosticCount, 0);
    await jobs.apply("episode", "episode", job.preparedId!);
    assert.equal(service.get("episode").draft.director!.artifacts[0].status, "ready");
    assert.deepEqual(reports(), before, "compilation must leave retained historical reports intact");
});

test("绑定诊断能发现共享资产副本、同主体重复绑定和片段重复参考", t => {
    const { service } = fixture(t);
    const sharedNode = { id: "entity-muli", type: "character", title: "慕璃", metadata: { sharedAssetReference: { assetId: "AST-CHAR-MULI", sourceNodeId: "library-muli" }, characterImages: [{ storageKey: "image:muli" }] } };
    // 1) 共享资产被复制成本地图片节点
    const copied = service.bindingIntegrityIssues({ source: { asset_plan: [], subject_registry: [] }, assets: {} } as any,
        [sharedNode, { id: "image-copy", type: "image", title: "慕璃 · 副本", metadata: { storageKey: "image:muli" } }]);
    assert.equal(copied.filter(item => item.code === "SHARED_ASSET_COPIED_LOCALLY").length, 1, JSON.stringify(copied));
    // 2) 同一 Subject 两条绑定指向同一张图且用途重叠（服装变体不算）
    const draft = { source: { asset_plan: [], subject_registry: [{ id: "SUBJ-MULI", kind: "character", pictureBindings: [
        { id: "PB-A", storageKey: "image:muli", provides: ["identity"], selection: { mode: "latest_success" } },
        { id: "PB-B", storageKey: "image:muli", provides: ["identity"], selection: { mode: "node_selection" } },
        { id: "PB-COSTUME", storageKey: "image:muli", provides: ["identity"], selection: { mode: "selected_result", resultId: "r1" } },
    ] }] }, assets: {} } as any;
    const duplicated = service.bindingIntegrityIssues(draft, [sharedNode]).filter(item => item.code === "SUBJECT_PICTURE_DUPLICATED");
    assert.equal(duplicated.length, 1, JSON.stringify(duplicated));
    assert.deepEqual(duplicated[0].bindingIds, ["PB-A", "PB-B"]);
    // 3) 同一段 Clip 里同一张图占两个 Picture 槽位
    const segmentNode = { id: "h3-1", type: "minimax-h3", metadata: { segments: [
        { id: "clip-same", referenceBindings: [{ id: "b1", subjectId: "S1", storageKey: "image:x" }, { id: "b2", subjectId: "S1", storageKey: "image:x" }] },
        { id: "clip-cross", referenceBindings: [{ id: "b3", subjectId: "S1", storageKey: "image:y" }, { id: "b4", subjectId: "S2", storageKey: "image:y" }] },
    ] } };
    const reference = service.bindingIntegrityIssues({ source: { asset_plan: [], subject_registry: [] }, assets: {} } as any, [segmentNode]);
    assert.ok(reference.some(item => item.code === "DUPLICATE_REFERENCE_MEDIA" && item.segmentId === "clip-same" && item.severity === "error"));
    assert.ok(reference.some(item => item.code === "DUPLICATE_REFERENCE_MEDIA" && item.segmentId === "clip-cross" && item.severity === "warning"));
    // 资产源头（本集生成共享资产的 config 节点）不算副本
    assert.deepEqual(service.bindingIntegrityIssues({ source: { asset_plan: [], subject_registry: [] }, assets: {} } as any,
        [sharedNode, { id: "config-gen", type: "config", title: "生成共享资产", metadata: { productionAssetId: "AST-CHAR-MULI", storageKey: "image:muli" } }]), []);
    // 干净数据不报
    assert.deepEqual(service.bindingIntegrityIssues({ source: { asset_plan: [], subject_registry: [] }, assets: {} } as any, [sharedNode]), []);
});

test("partial compile and SQLite restart agree on exact target blockers and generation-only diagnostics", async t => {
    const { root, service, director, db } = fixture(t);
    director.source.asset_plan = ["A", "B"].map(id => ({ id, kind: "prop", depends_on: [] }));
    director.source.asset_cards = ["A", "B"].map(id => ({ id, prompt: `authored ${id}` }));
    director.sourceHash = directorHash(director.source);
    service.edit("episode", { operationId: "seed-pair", expectedRevision: 1, ops: [{ type: "set_director_production", director }] });
    const jobs = new ProductionCompilationService(service, root, input => ({
        director: { ...input, artifacts: ["A", "B"].map(targetId => ({
            id: `image-${targetId}`, kind: "image" as const, targetId, prompt: targetId, sha256: promptHash(targetId), sourceHash: input.sourceHash,
            status: "ready" as const, references: [], receipt: { sourceHash: input.sourceHash, promptHash: promptHash(targetId), engineRuntimeId: input.engine.runtimeId, validator: "fixture" },
        })) },
        exitCode: 1, audit: {}, sourceAdjustments: [], acceptance: {},
        diagnostics: [
            { code: "INVALID_SCHEMA", path: "A", targetId: "A", severity: "warning", message: "correct A", blockingActions: ["compile"] },
            { code: "NO_MEDIA", path: "B", targetId: "B", severity: "error", message: "missing B", blockingActions: ["generate"] },
        ],
    }));
    jobs.enqueue("episode", "episode", "partial", 2, undefined, { targetIds: ["A", "B"] });
    const first = await done(jobs, "partial");
    assert.equal(first.status, "succeeded");
    const targets = jobs.getCompilation("episode", "episode", "partial", "targets", 0, 10);
    assert.deepEqual(targets.items.map((item: any) => [item.targetId, item.status]), [["A", "draft"], ["B", "ready"]]);
    const row = db.db.prepare("SELECT job_gzip FROM production_compilation_jobs WHERE operation_id='partial'").get() as { job_gzip: Uint8Array };
    const pending = JSON.parse(gunzipSync(row.job_gzip).toString("utf8"));
    pending.status = "running";
    delete pending.result;
    pending.diagnostics = [];
    db.db.prepare("UPDATE production_compilation_jobs SET status='running',job_gzip=? WHERE operation_id='partial'").run(gzipSync(JSON.stringify(pending)));
    const restored = new ProductionCompilationService(service, root, () => { throw new Error("must not run"); });
    restored.recover("episode");
    assert.deepEqual(restored.getCompilation("episode", "episode", "partial"), first);
    assert.deepEqual(restored.getCompilation("episode", "episode", "partial", "targets", 0, 10), targets);
    await restored.apply("episode", "episode", first.preparedId!);
    const saved = service.get("episode").draft.director!.artifacts;
    assert.ok(saved.some(item => item.targetId === "B" && item.status === "ready"));
    assert.ok(!saved.some(item => item.targetId === "A" && item.status === "ready"));
    assert.equal(db.listTasks().length, 0);
});

test("a scene-only draft cannot borrow a sibling's output or be applied by prepared ID", async t => {
    const { root, service, director, db } = fixture(t);
    director.source = { ...director.source,
        script_scenes: ["A", "B"].map(id => ({ id, scene_id: id, text: "confirmed" })),
        shots: ["A", "B"].map(id => ({ id: `S${id}`, source_scene_id: id, scene_id: id, timeline_id: id, story_order: 0, duration_frames: 120 })),
        segments: ["A", "B"].map(id => ({ id: `CLIP${id}`, shot_ids: [`S${id}`], mode: "T2VA" })) };
    director.sourceHash = directorHash(director.source);
    service.edit("episode", { operationId: "seed-scenes", expectedRevision: 1, ops: [{ type: "set_director_production", director }] });
    const jobs = new ProductionCompilationService(service, root, input => ({
        director: { ...input, artifacts: ["CLIPA", "CLIPB"].map(targetId => ({
            id: targetId, kind: "h3" as const, targetId, prompt: targetId, sha256: promptHash(targetId), sourceHash: input.sourceHash,
            status: "ready" as const, references: [], receipt: { sourceHash: input.sourceHash, promptHash: promptHash(targetId), engineRuntimeId: input.engine.runtimeId, validator: "fixture" },
        })) },
        exitCode: 0, audit: {}, sourceAdjustments: [], acceptance: {},
        diagnostics: [{ code: "REJECTED", path: "CLIPA", targetId: "CLIPA", severity: "error", message: "correct Clip A" }],
    }));
    const before = service.get("episode");
    jobs.enqueue("episode", "episode", "scene-A", before.revision, undefined, { sceneId: "A" }, true);
    const receipt = await done(jobs, "scene-A");
    assert.equal(receipt.status, "blocked");
    assert.equal(receipt.preparedId, undefined);
    assert.equal(receipt.applyStatus, undefined);
    const page = jobs.getCompilation("episode", "episode", "scene-A", "diagnostics", 0, 10);
    assert.ok(page.items.some((item: any) => item.code === "SCOPED_COMPILATION_HAS_NO_READY_OUTPUT" && item.message.includes("correct Clip A")));
    const row = db.db.prepare("SELECT prepared_id FROM production_compilation_jobs WHERE operation_id='scene-A'").get() as { prepared_id: string };
    await assert.rejects(jobs.apply("episode", "episode", row.prepared_id), /没有可用产物/);
    assert.deepEqual(service.get("episode"), before);
});
