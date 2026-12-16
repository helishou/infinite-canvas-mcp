// Run in backend: node --import tsx src/maintenance/pipeline-status-benchmark.ts [--with-history]
// Local HTTP and a disposable database. No scheduler, generation or provider requests.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { emptyEpisodeProduction } from "@basketikun/canvas-agent/drama/production-contract";

async function run() {
    const dir = mkdtempSync(join(tmpdir(), "studio-status-"));
    process.env.INFINITE_CANVAS_DATA_DIR = dir;
    const { BackendDatabase } = await import("../db.js");
    const { startServer } = await import("../server.js");
    const { EpisodeProductionService } = await import("../drama/production.js");
    const { DramaPipeline } = await import("../drama/pipeline.js");
    const { PipelineStore } = await import("../drama/pipeline-store.js");
    const { registerDramaPipelineRoutes } = await import("../server/drama-pipeline-routes.js");
    const { studioSegmentQueueReader } = await import("../server/drama-production-routes.js");
    const db = new BackendDatabase(join(dir, "bench.sqlite"));
    const store = new PipelineStore(join(dir, "bench.sqlite"));
    const { app } = startServer(db, { url: "http://127.0.0.1", token: "bench", port: 0, origins: [] });
    const reader = studioSegmentQueueReader(new EpisodeProductionService(db, undefined, dir));
    const settings = { get: (key: string) => { settingsReads++; return db.getSetting(key); }, set: () => assert.fail("write") };
    let settingsReads = 0, scans = 0;
    const list = store.listJobs.bind(store);
    store.listJobs = (...args) => { scans++; return list(...args); };
    const pipeline = new DramaPipeline({ store, token: "bench", settings, segmentQueueReader: reader });
    registerDramaPipelineRoutes(app, pipeline, db);
    const server = app.listen(0, "127.0.0.1");
    try {
        await once(server, "listening");
        const episodes = 24, clips = 12, now = "2026-01-01T00:00:00.000Z";
        const shots = Array.from({ length: clips * 3 }, (_, i) => ({
            id: "s" + i, visual: "沿青石小路向前推镜，人物自画面右侧走进。".repeat(60),
        }));
        const segments = Array.from({ length: clips }, (_, i) => ({
            id: "clip" + i, mode: "Ref2VA", shot_ids: shots.slice(3 * i, 3 * i + 3).map(s => s.id),
        }));
        const draft = JSON.stringify({ ...emptyEpisodeProduction(), director: {
            schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "p", runtimeId: "r", version: "4.3.9" },
            source: { version: 2, prompt_assembly: { version: 2 }, ledger: { contract_version: 2 }, shots, segments },
            sourceHash: "f".repeat(64), artifacts: [], assets: {}, modules: {}, boundaries: [], shotInputs: {},
            executionAuthorized: false, unresolved: [], workflow: {},
        } });
        db.upsertCanvasFolder({ id: "show", name: "Demo", createdAt: now, isDrama: true });
        store.upsert({ dramaId: "show", status: "running", reviewMode: "auto", mediaMode: "auto" });
        for (let n = 1; n <= episodes; n++) {
            const episodeId = "ep" + n;
            db.upsertDramaEpisode({ id: episodeId, dramaId: "show", episodeNumber: n, title: episodeId, synopsis: "" });
            db.db.prepare("INSERT INTO episode_productions(episode_id,draft_json,updated_at,archived_at) VALUES (?,?,?,?)")
                .run(episodeId, draft, now, n === episodes ? now : null);
            const kinds = ["script", "assets", "prompts", "cast_image", "video", "render"];
            [...kinds, ...segments.map(() => "segment_video")].forEach((kind, i) => {
                const index = i - kinds.length;
                const id = ["show", episodeId, kind, index].join(":");
                store.enqueue({ id, dramaId: "show", episodeId, kind, stage: kind, dedupeKey: id,
                    payload: { episodeId, episodeNumber: n, ...(index >= 0 && { segmentIndex: index, segmentId: segments[index].id }) } });
                if (index < 0 && kind !== "render") store.succeed(id, {});
            });
        }
        db.db.exec("UPDATE drama_pipelines SET created_at='2026-01-01',updated_at='2026-01-01'; UPDATE drama_pipeline_jobs SET created_at='2026-01-01', updated_at='2026-01-01', finished_at=CASE WHEN status='succeeded' THEN '2026-01-02' END, attempts_json='[]'");
        assert.equal(reader.readEpisode("ep1").segments.length, clips);
        const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/drama/show/pipeline`;
        const paths = process.argv.includes("--with-history") ? ["/status", "?history=1"] : ["/status"];
        const get = async (path: string) => {
            const response = await fetch(base + path, { headers: { Authorization: "Bearer bench" } });
            assert.equal(response.status, 200);
            return response.text();
        };
        async function poll(cold: boolean) {
            scans = settingsReads = 0;
            const start = performance.now(), cpu = process.cpuUsage();
            const [body, history] = await Promise.all(paths.map(get));
            if (cold) await pipeline.segmentQueue("show"); // include completion of the background projection
            const cost = process.cpuUsage(cpu);
            const result = { elapsedMs: performance.now() - start, cpuMs: (cost.user + cost.system) / 1000,
                requests: paths.length, statusSha256: createHash("sha256").update(body).digest("hex"),
                bytes: Buffer.byteLength(body) + Buffer.byteLength(history ?? ""), scans, settingsReads };
            const status = JSON.parse(body);
            assert.equal(status.jobCounts.queued, (episodes - 1) * (clips + 1));
            if (history) assert.deepEqual(JSON.parse(history).jobs, status.jobs.slice(-120));
            return result;
        }
        const cold = await poll(true);
        const warm: Array<typeof cold> = [];
        for (let i = 0; i < 17; i++) {
            const result = await poll(false);
            if (i >= 2) warm.push(result);
        }
        const median = (key: "elapsedMs" | "cpuMs") => warm.map(r => r[key]).sort((a, b) => a - b)[Math.floor(warm.length / 2)];
        console.log(JSON.stringify({ episodes, clips, draftBytes: Buffer.byteLength(draft) * episodes, cold,
            warm: { ...warm[0], samples: warm.length, elapsedMs: median("elapsedMs"), cpuMs: median("cpuMs") } }));
    } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        pipeline.stop(); store.close(); db.close();
        rmSync(dir, { recursive: true, force: true });
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await run();
