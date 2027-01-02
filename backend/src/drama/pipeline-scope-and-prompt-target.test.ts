import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { DRAMA_PIPELINE_DDL } from "../database-schema.js";
import { DramaPipeline } from "./pipeline.js";
import { PipelineStore, type JobRow } from "./pipeline-store.js";
import { executeClaim } from "./pipeline/execution.js";

const dramaId = "drama";
const H3_PROMPT = "subject_definitions:\nA woman stands in the rain.\nsummary:\nA quiet night.\nretention_analysis:\nNo references.\ndetailed_description:\n[Shot 1] 00:00-00:02 A quiet night.\noverall_soundscape:\nrain\nnon_diegetic_music:\nN/A\n";

type Internals = {
    request(method: string, url: string, body?: any): Promise<any>;
    generateText(prompt: string): Promise<string>;
    plan(dramaId: string): Promise<void>;
    execute(job: JobRow): Promise<Record<string, unknown>>;
    runTokens: Map<string, string>;
};

function fixture(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), "pipeline-exact-target-"));
    const file = join(dir, "runtime.sqlite");
    const db = new DatabaseSync(file);
    db.exec(DRAMA_PIPELINE_DDL);
    db.exec("CREATE TABLE test_settings (id TEXT PRIMARY KEY, value TEXT)");
    const store = new PipelineStore(file);
    const pipelines: DramaPipeline[] = [];
    t.after(() => {
        for (const pipeline of pipelines) pipeline.stop();
        store.close();
        db.close();
        rmSync(dir, { recursive: true, force: true });
    });
    const create = () => {
        const pipeline = new DramaPipeline({ store, token: "t", resolveTextModel: () => "stub", resolveImageModel: () => "stub",
            settings: {
                get: id => JSON.parse(String((db.prepare("SELECT value FROM test_settings WHERE id=?").get(id) as { value?: string } | undefined)?.value ?? "null")),
                set: (id, value) => db.prepare("INSERT OR REPLACE INTO test_settings VALUES(?,?)").run(id, JSON.stringify(value)),
            },
        });
        pipelines.push(pipeline);
        return { pipeline, internals: pipeline as unknown as Internals };
    };
    const enqueue = (stage: string, episodeId?: string, payload: Record<string, unknown> = {}, id = `${dramaId}:${episodeId ?? ""}:${stage}`) => {
        store.enqueue({ id, dramaId, ...(episodeId ? { episodeId } : {}), stage, kind: stage, dedupeKey: id, payload });
        return id;
    };
    return { create, store, enqueue };
}

test("normal and explicit planning survive restart without reopening migrated or archived episodes", async t => {
    const { create, store, enqueue } = fixture(t);
    const planned = ["new", "explicit", "imported", "archived"];
    const row = store.upsert({ dramaId, status: "running" });
    assert.equal(row.status, "running");
    for (const stage of ["bible", "plan"]) store.succeed(enqueue(stage), {});
    store.succeed(enqueue("script", "new"), {});
    store.succeed(enqueue("script", "archived"), {});
    // Migrated episodes may have prior child activity but no script-stage receipt.
    store.succeed(enqueue("segment_prompt", "imported", { segmentId: "old" }), {});
    let afterScript = false;
    const request: Internals["request"] = async (_method, route) => route.endsWith("/episodes") ? {
        episodes: planned.map((id, index) => ({ id, episodeNumber: index + 1 })),
        productions: { new: { shots: afterScript ? 3 : 0 }, explicit: { shots: 5 },
            imported: { shots: 5 }, archived: { shots: 3, archived: true } },
    } : {};
    const first = create();
    first.internals.request = request;
    // Persist explicit admission even if the process exits before the first scheduler pass.
    t.mock.method(first.internals, "plan", async () => {});
    await first.pipeline.start(dramaId, { reviewMode: "auto", mediaMode: "auto", episodes: ["explicit", "archived"] });
    first.pipeline.stop();
    afterScript = true;
    const restarted = create();
    restarted.internals.request = request;
    await restarted.internals.plan(dramaId);
    const jobs = store.listJobs(dramaId);
    assert.ok(jobs.some(job => job.episode_id === "new" && job.stage === "assets"));
    assert.ok(jobs.some(job => job.episode_id === "explicit" && job.stage === "script"));
    assert.ok(!jobs.some(job => job.episode_id === "imported" && job.stage === "script"));
    assert.ok(!jobs.some(job => job.episode_id === "archived" && job.stage === "assets"));
});

for (const scenario of ["moved before claim", "changed while writing", "missing before claim"] as const) {
    test(`segment prompt uses its stable Clip target when ${scenario}`, async t => {
        const { create, store, enqueue } = fixture(t);
        const { internals } = create();
        const id = enqueue("segment_prompt", "ep", { episodeId: "ep", segmentIndex: 0, segmentId: "A" }, "legacy-prompt-slot-0");
        const job = store.claimById(id)!;
        internals.runTokens.set(id, "this-claim");
        const a = { id: "A", title: "Rain scene A", shot_ids: ["shot-A"] };
        const b = { id: "B", title: "Scene B", shot_ids: ["shot-B"] };
        const buildSource = () => ({ segments: scenario === "missing before claim" ? [b] : [b, a],
            shots: [{ id: "shot-A", visual: "Rain", duration_frames: 48 }, { id: "shot-B", visual: "Daylight", duration_frames: 48 }],
            utterances: [{ id: "u", text: "Here", speakerName: "Woman", start: { shotId: "shot-A" } }],
        });
        let currentPrompt = "";
        const nodes = () => [
            { id: "h3-A", metadata: { segments: [{ id: "canvas-A", prompt: currentPrompt, productionClipProjection: { targetId: "A" } }] } },
            { id: "h3-B", metadata: { segments: [{ id: "canvas-B", prompt: "", productionClipProjection: { targetId: "B" } }] } },
        ];
        const operations: any[] = [];
        internals.request = async (method, url, body) => {
            if (url === "/drama/episodes/ep") return { episode: { id: "ep", dramaId }, canvas: { id: "canvas", nodes: nodes() } };
            if (url === "/drama/episodes/ep/production") return { production: { draft: { director: { sourceHash: "source-v1", source: buildSource() } } } };
            if (url === "/canvas/projects/canvas") return { project: { id: "canvas", revision: 4, nodes: nodes() } };
            if (method === "POST" && url === "/canvas/projects/canvas/ops") operations.push(...body.operations);
            return {};
        };
        let calls = 0;
        internals.generateText = async text => {
            calls++;
            assert.match(text, /Rain/);
            if (scenario === "changed while writing") currentPrompt = "手工编辑";
            return H3_PROMPT;
        };
        await executeClaim(job, { store, execute: () => internals.execute(job), ownsClaim: () => true, afterCommit() {} });
        if (scenario === "moved before claim") {
            assert.equal(calls, 1);
            assert.equal(operations.length, 1);
            assert.equal(operations[0].nodeId, "h3-A");
            assert.equal(operations[0].segmentId, "canvas-A");
            assert.equal(operations[0].expectedFields.productionClipProjection.targetId, "A");
            assert.equal(store.job(id)?.status, "succeeded");
        } else {
            assert.equal(calls, scenario === "missing before claim" ? 0 : 1);
            assert.deepEqual(operations, []);
            assert.equal(store.job(id)?.status, "failed");
            assert.match(store.job(id)?.error || "", /^SEGMENT_PROMPT_TARGET_MISMATCH:/);
        }
        assert.equal(store.listEpisodeSegmentJobs(dramaId, "ep").length, 1);
    });
}


test("scoped prompt writer compares actual inputs rather than unrelated projection revision", async () => {
    const { samePromptWriteTarget } = await import("./pipeline.js");
    const before = { nodeId: "n", segmentId: "s", prompt: "a", expectedFields: {
        productionClipProjection: { targetId: "t", sourceHash: "old" },
        referenceOrder: ["a", "b"], referenceBindings: [{ id: "a", enabled: true }],
    } };
    const after = { ...before, expectedFields: { ...before.expectedFields,
        productionClipProjection: { sourceHash: "new", targetId: "t" }
    } };
    assert.equal(samePromptWriteTarget(before, after, true), true);
    assert.equal(samePromptWriteTarget(before, after, false), false);
    assert.equal(samePromptWriteTarget(before, { ...after, expectedFields: { ...after.expectedFields, referenceOrder: ["b", "a"] } }, true), false);
    assert.equal(samePromptWriteTarget(before, { ...after, prompt: "user edit" }, true), false);
});
