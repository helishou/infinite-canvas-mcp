import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BackendDatabase } from "../db.js";
import { DramaPipeline } from "../drama/pipeline.js";
import { PipelineStore } from "../drama/pipeline-store.js";
import { startServer } from "../server.js";
import { registerDramaPipelineRoutes } from "./drama-pipeline-routes.js";

test("Studio status and history keep one live owner scope across queued, archived and terminal rows", async t => {
    const dir = mkdtempSync(join(tmpdir(), "pipeline-poll-"));
    const file = join(dir, "runtime.sqlite");
    const db = new BackendDatabase(file);
    const store = new PipelineStore(file);
    const { app } = startServer(db, { url: "http://127.0.0.1", token: "test", port: 0, origins: [] });
    const segments = Array.from({ length: 25 }, (_, i) => ({ id: "clip-" + i }));
    const episodes = ["archived", "live"].map((id, i) => ({ id, episodeNumber: i + 1, canvasId: null }));
    const settings = { get: (key: string) => db.getSetting(key), set: () => assert.fail("read-only") };
    const pipeline = new DramaPipeline({
        store, token: "test", settings,
        segmentQueueReader: { listEpisodes: () => episodes, readEpisode: () => ({ segments, canvasSegmentIds: new Map() }) },
    });
    registerDramaPipelineRoutes(app, pipeline, db);
    const server = app.listen(0, "127.0.0.1");
    t.after(async () => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        pipeline.stop(); store.close(); db.close();
        rmSync(dir, { recursive: true, force: true });
    });
    await once(server, "listening");
    const read = async (suffix: string) => {
        const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/drama/show/pipeline${suffix}`,
            { headers: { Authorization: "Bearer test" } });
        assert.equal(response.status, 200);
        return response.json() as Promise<Record<string, any>>;
    };
    const now = new Date().toISOString();
    for (const id of ["show", "other"]) db.upsertCanvasFolder({ id, name: id, createdAt: now, isDrama: true });
    for (const ep of episodes) {
        db.upsertDramaEpisode({ ...ep, dramaId: "show", title: ep.id, synopsis: "" });
        db.db.prepare("INSERT INTO episode_productions(episode_id,draft_json,updated_at,archived_at) VALUES (?,?,?,?)")
            .run(ep.id, "{}", now, ep.id === "archived" ? now : "");
    }
    db.upsertDramaEpisode({ id: "foreign", dramaId: "other", episodeNumber: 1, title: "Elsewhere", synopsis: "" });
    store.upsert({ dramaId: "show", status: "running", reviewMode: "auto", mediaMode: "auto" });
    const add = (id: string, episodeId: string | null, kind: string, i = 0) => {
        store.enqueue({ id, dramaId: "show", episodeId, kind, stage: kind, dedupeKey: id,
            payload: { episodeNumber: episodeId === "archived" ? 1 : 2, segmentIndex: i, segmentId: segments[i].id } });
    };
    for (const id of ["archived", "missing", "foreign"]) {
        add(id, id, "script");
        store.fail(id, "unrelated");
    }
    add("show-plan", null, "plan");
    for (let i = 0; i < 125; i++) {
        add("history-" + i, "live", "script");
        store.succeed("history-" + i, {});
    }
    for (const ep of episodes) segments.forEach((_, i) => add(`show:${ep.id}:segment_video:${i}`, ep.id, "segment_video", i));
    const all = t.mock.method(store, "listJobs");
    const options = t.mock.method(settings, "get");
    const summaries = t.mock.method(db, "listEpisodeProductionSummaries");
    const first = await read("/status");
    await pipeline.segmentQueue("show");
    assert.equal(first.jobs.length, 126);
    assert.equal(first.jobCounts.failed, 0);
    assert.equal(first.jobCounts.queued, 26);
    assert.equal(first.jobCounts.succeeded, 125);
    assert.equal(all.mock.callCount(), 1, "queued Clips must not reload the entire drama per row");
    assert.ok(options.mock.callCount() <= 3 + episodes.length, "missing settings must not produce a query per Clip");
    assert.equal(summaries.mock.callCount(), 0, "status does not need draft JSON or Shot counts");
    const current = await read("/status");
    const history = await read("?history=1");
    assert.deepEqual(history.jobs, current.jobs.slice(-120));
    assert.deepEqual(history.segmentJobs, current.segmentJobs);
    assert.equal(current.segmentJobs.length, segments.length);
    assert.ok(current.segmentJobs.every((row: any) => row.episodeId === "live"));
    const scoped = await read("/status?episodeId=live&segmentJobs=0");
    assert.equal(scoped.segmentJobsSummary.total, segments.length);
    assert.equal(scoped.jobs.length, 125);
    assert.equal(scoped.jobCounts.queued, current.jobCounts.queued, "overall counts retain drama scope");
    const missing = await read("/status?episodeId=foreign");
    assert.deepEqual(missing.jobs, []);
    assert.deepEqual(missing.segmentJobs, []);
    assert.equal(current.segmentJobs.find((row: any) => row.segmentId === "clip-2").waitReason, "无法核对本段当前制作稿与画布，请刷新后重试", "no formal Clip reader was attached");
    const video = "show:live:segment_video:2";
    store.claimById(video);
    store.markRunning(video, "exact-original");
    store.setJobRecovery(video, { awaitingObservationForTaskId: "exact-original" });
    const recent = (await read("/status")).segmentJobs.find((row: any) => row.jobId === video);
    assert.equal(recent.status, "running", "a cached queued row cannot undo the claim");
    assert.equal(recent.waitKind, "verification");
    assert.equal(recent.runtimeTaskId, "exact-original");
    db.setSetting("drama.pipeline.options.show", { acceptingWork: false, sampleMode: true, budgetMicrocredits: 123 });
    db.db.prepare("UPDATE episode_productions SET archived_at=? WHERE episode_id='live'").run(now);
    const archived = await read("/status?segmentJobs=0");
    assert.equal(archived.draining, true);
    assert.equal(archived.budget.limitMicrocredits, 123);
    assert.equal(archived.sampleMode, true);
    assert.equal(archived.segmentJobsSummary.total, 0);
    assert.deepEqual(archived.jobs.map((job: any) => job.id), ["show-plan"]);
    assert.equal(store.listJobs("show").length, 179, "no historical jobs are deleted by polling");
});

test("queued Clip review inputs refresh between episodes, including explicit sample approval", async t => {
    const dir = mkdtempSync(join(tmpdir(), "pipeline-review-"));
    const file = join(dir, "runtime.sqlite");
    const db = new BackendDatabase(file);
    const store = new PipelineStore(file);
    const episodes = [2, 3].map(episodeNumber => ({ id: "ep" + episodeNumber, episodeNumber, canvasId: null }));
    const segments = Array.from({ length: 8 }, (_, i) => ({ id: "seg-" + i }));
    const pipeline = new DramaPipeline({ store, token: "test", segmentQueueReader: {
        listEpisodes: () => episodes,
        readEpisode(id) {
            if (id === "ep3") store.addApproval("show", "approve", "sample");
            return { segments, canvasSegmentIds: new Map(), readPromptInputs: () => new Map(segments.map(s => [s.id,
                { projectId: id, clipId: s.id, issue: null, activeWriter: false }])), readVideoDependencies: () => new Map(segments.map((segment, i) =>
                [segment.id, i === 1 ? { previousSegmentId: segments[3].id, previousCanvasSegmentId: "canvas-3",
                    previousActive: false, previousReady: false } : null] as const)) };
        },
    } });
    t.after(() => { pipeline.stop(); store.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
    store.upsert({ dramaId: "show", status: "running", reviewMode: "sample" });
    store.enqueue({ id: "sample", dramaId: "show", episodeId: "ep1", kind: "render", stage: "render",
        dedupeKey: "sample", payload: { episodeNumber: 1 } });
    store.succeed("sample", {});
    for (const ep of episodes) {
        segments.forEach((segment, i) => {
            const prompt = `show:${ep.id}:segment_prompt:${i}`;
            store.enqueue({ id: prompt, dramaId: "show", episodeId: ep.id, kind: "segment_prompt", stage: "segment_prompt",
                dedupeKey: prompt, payload: { episodeNumber: ep.episodeNumber, segmentIndex: i, segmentId: segment.id } });
            store.succeed(prompt, {});
            const id = `show:${ep.id}:segment_video:${i}`;
            store.enqueue({ id, dramaId: "show", episodeId: ep.id, kind: "segment_video", stage: "segment_video",
                dedupeKey: id, payload: { episodeNumber: ep.episodeNumber, segmentIndex: i, segmentId: segment.id } });
        });
    }
    const approvals = t.mock.method(store, "approvalTargets");
    const jobs = t.mock.method(store, "listJobs");
    const rows = (await pipeline.segmentQueue("show")).filter(row => row.kind === "video");
    assert.equal(rows.length, 2 * segments.length);
    assert.ok(rows.filter(row => row.episodeId === "ep2").every(row => /等待审阅/.test(String(row.waitReason))));
    const next = rows.filter(row => row.episodeId === "ep3");
    assert.equal(next[0].waitReason, null);
    assert.match(String(next[1].waitReason), /等待第 4 段视频完成/);
    assert.equal(next[2].waitReason, null, "independent Clips are not serialized by episode index");
    assert.equal(approvals.mock.callCount(), episodes.length);
    assert.ok(jobs.mock.callCount() <= 1, "the legacy sample may require a scan, not one per Clip");
});

test("archive review evidence does not invent stale rerun jobs but cannot hide a real attempt", async t => {
    const dir = mkdtempSync(join(tmpdir(), "pipeline-archive-review-"));
    const file = join(dir, "runtime.sqlite");
    const db = new BackendDatabase(file);
    const store = new PipelineStore(file);
    const segments = ["unverified", "history_only", "archive_missing", "stale"].map(id => ({ id, state: { videoStatus: id } }));
    const pipeline = new DramaPipeline({ store, token: "test", segmentQueueReader: {
        listEpisodes: () => [{ id: "ep", episodeNumber: 1, canvasId: null }],
        readEpisode: () => ({ segments, canvasSegmentIds: new Map() }),
    } });
    t.after(() => { pipeline.stop(); store.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
    store.upsert({ dramaId: "show", status: "running", reviewMode: "auto" });
    store.enqueue({ id: "real", dramaId: "show", episodeId: "ep", kind: "segment_video", stage: "segment_video", dedupeKey: "real",
        payload: { episodeNumber: 1, segmentIndex: 1, segmentId: "history_only" } });
    const rows = (await pipeline.segmentQueue("show")).filter(row => row.kind === "video");
    assert.deepEqual(rows.map(row => [row.segmentId, row.status]).sort(), [["history_only", "queued"], ["stale", "stale"]]);
});
