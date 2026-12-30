import assert from "node:assert/strict";
import { statSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import type { GenerationLog } from "../engine-contract/contracts.js";
import { BackendDatabase } from "../db.js";
import { FinalComposer, collectFinalVideos, isFinalStale, renderReadiness, type RecomposeDeps } from "./final-composer.js";

const FINAL_AT = "2026-01-01T00:00:00Z";
const NOW = "2026-01-02T00:00:00Z";

function canvas(generatedAt: string, inputOutdated = false) {
    return {
        nodes: [{
            id: "h3",
            type: "minimax-h3",
            metadata: { segments: [{
                id: "seg1",
                resultStorageKey: "video:seg-new",
                inputOutdated,
                results: [{ storageKey: "video:seg-new", generationLogId: "log1" }],
            }] },
        }],
        generatedAt,
    };
}

type Fixture = {
    deps: RecomposeDeps;
    state: {
        final: Record<string, unknown> | undefined;
        revision: number;
        logs: Record<string, GenerationLog>;
        runCalls: Array<{ videos: string[]; clientTaskId?: string; durations?: number[] }>;
        edits: Array<Record<string, any>>;
        events: Array<Record<string, any>>;
        tasks: Record<string, any>;
    };
    release?: (value?: unknown) => void;
};

function fixture(t: TestContext, options: { noFinal?: boolean; generatedAt?: string; inputOutdated?: boolean; holdRun?: boolean; failRun?: boolean; graph?: Record<string, unknown>; groups?: Array<Record<string, unknown>>; sources?: Array<Record<string, unknown>>; draftGroups?: Array<Record<string, unknown>>; draftSources?: Array<Record<string, unknown>> } = {}): Fixture {
    const generatedAt = options.generatedAt ?? "2026-01-01T00:10:00Z";
    const graph = options.graph ?? canvas(generatedAt, options.inputOutdated ?? false);
    // Fixture-generated outputs have unique selected receipt identities unless
    // a test supplies its own history to exercise ambiguities.
    for (const node of graph.nodes as any[]) for (const clip of node.metadata.segments) {
        if (clip.resultStorageKey && !clip.results) clip.results = [{ storageKey: clip.resultStorageKey, generationLogId: "log-" + clip.id }];
    }
    const final = options.noFinal
        ? undefined
        : { storageKey: "video:old-final", at: FINAL_AT, stale: false };
    const state: Fixture["state"] = {
        final, revision: 7,
        logs: {},
        runCalls: [], edits: [], events: {}, tasks: {},
    } as Fixture["state"];
    state.events = [];
    const persisted = new BackendDatabase(":memory:");
    t.after(() => persisted.close());
    persisted.upsertCanvasFolder({ id: "d", name: "Draft", isDrama: true, createdAt: NOW });
    persisted.createCanvasProject({ id: "canvas", nodes: [], connections: [] });
    persisted.upsertDramaEpisode({ id: "ep", dramaId: "d", episodeNumber: 1, title: "Episode", synopsis: "", canvasId: "canvas" });
    if (final) persisted.setEpisodeFinalResource("ep", { storageKey: String(final.storageKey) });
    const filePath = fileURLToPath(import.meta.url);
    persisted.upsertMediaFile({ storageKey: "video:new-final", filePath, bytes: statSync(filePath).size, mimeType: "video/mp4",
        width: 0, height: 0, durationMs: 0, createdAt: NOW });
    for (const node of graph.nodes as any[]) for (const clip of node.metadata.segments) {
        for (const take of clip.results ?? []) {
            if (!take.generationLogId) continue;
            state.logs[take.generationLogId] = {id:take.generationLogId,projectId:"canvas",nodeId:node.id,segmentId:clip.id,
                status:"success",platform:"fixture",references:[],inputCounts:{}, startedAt:generatedAt,finishedAt:generatedAt,
                durationMs:1000,outputs:[{storageKey:take.storageKey}],params:{},createdAt:generatedAt,updatedAt:generatedAt};
        }
        if (clip.resultStorageKey) persisted.upsertMediaFile({ storageKey: clip.resultStorageKey, filePath, bytes: statSync(filePath).size,
            mimeType: "video/mp4", width: 16, height: 9, durationMs: 3000, createdAt: NOW });
    }
    const productionSnapshot = () => ({ revision: state.revision, draft: { clipGroups: options.draftGroups, director: { source: { segments: options.draftSources }, workflow: { finalResource: state.final } } },
        ...(options.groups ? { published: { clipGroups: options.groups, director: { source: { segments: options.sources } } } } : {}) });
    const deps: RecomposeDeps = {
        db: {
            db: persisted.db, getDramaEpisode: persisted.getDramaEpisode.bind(persisted),
            getMediaFile: persisted.getMediaFile.bind(persisted), setEpisodeFinalResource: persisted.setEpisodeFinalResource.bind(persisted),
            getCanvasProject: (id) => id === "canvas" ? { ...graph, id } : null,
            getGenerationLog: (id) => state.logs[id] || null, getTask: persisted.getTask.bind(persisted),
        },
        planner: { selectedOutputStates: project => (project.nodes as any[]).flatMap(node => node.metadata.segments.map((clip: any) => ({
            nodeId: node.id, segmentId: clip.id, state: clip.inputOutdated ? "outdated" : "current",
        }))) },
        production: {
            get: productionSnapshot,
            edit: (_id, raw, _prepare, _scene, beforeCommit) => {
                const body = raw as Record<string, any>;
                const old = productionSnapshot();
                const finalResource = body.ops[0].patch.finalResource;
                beforeCommit?.({ ...old, revision: old.revision + 1, draft: { director: { workflow: { finalResource } } } }, old);
                state.edits.push(body);
                state.revision += 1;
                state.final = finalResource;
                return { revision: state.revision };
            },
        },
        videoConcat: {
            run: async (videos, _output, _longEdge, clientTaskId, _parentTaskId, _layout, durations) => {
                state.runCalls.push({ videos: [...videos], clientTaskId, durations });
                const task = { id: "concat-1", kind: "video-concat", params: { layout: "sequence" }, input: { videos, durations }, status: "running", result: null, error: null };
                state.tasks["concat-1"] = task;
                const settle = () => {
                    if (options.failRun) {
                        task.status = "failed";
                        task.error = "FFMPEG_FAILED";
                    } else {
                        task.status = "succeeded";
                        task.result = { media: { storageKey: "video:new-final" } };
                    }
                };
                if (options.holdRun) return new Promise<any>((resolve) => { (f as Fixture).release = () => { settle(); resolve(task); }; });
                settle();
                return task as any;
            },
        },
        tasks: { get: (id) => state.tasks[id] || null },
        events: { publish: (event) => { state.events.push(event); return event; } },
        now: () => NOW,
        pollMs: 1,
        timeoutMs: 500,
    };
    const f: Fixture = { deps, state };
    return f;
}

test("isFinalStale：无成片 / stale 字段都不算过期", () => {
    assert.equal(isFinalStale(undefined, [{ inputOutdated: true }]), false);
    assert.equal(isFinalStale({ storageKey: "video:f", stale: true }, [{}]), false);
});

test("isFinalStale：inputOutdated 不单独判过期，段视频晚于合成时间才过期（含 1s 容差）", () => {
    const final = { storageKey: "video:f", at: FINAL_AT };
    assert.equal(isFinalStale(final, [{ inputOutdated: true }]), false);
    assert.equal(isFinalStale(final, [{ inputOutdated: true, generatedAt: "2026-01-01T00:10:00Z" }]), true);
    assert.equal(isFinalStale(final, [{ generatedAt: "2026-01-01T00:10:00Z" }]), true);
    assert.equal(isFinalStale(final, [{ generatedAt: "2025-12-31T23:00:00Z" }]), false);
    assert.equal(isFinalStale(final, [{ generatedAt: "2026-01-01T00:00:00.500Z" }]), false);
    assert.equal(isFinalStale(final, [{ generatedAt: "not-a-date" }]), false);
});

test("collectFinalVideos：每段只取当前有效产物，results[] 历史不参与拼接", () => {
    const c = { nodes: [{ metadata: { segments: [
        { resultStorageKey: "video:a", results: [{ storageKey: "video:b" }, { storageKey: "video:a" }] },
        { resultStorageKey: "video:c", results: [] },
        { results: [{ storageKey: "video:old" }, { storageKey: "video:latest" }] },
    ] } }] };
    assert.deepEqual(collectFinalVideos(c), ["video:a", "video:c", "video:latest"]);
    assert.deepEqual(collectFinalVideos(null), []);
});

test("没有正式分组的旧画布首次不自动合成", async t => {
    const f = fixture(t, { noFinal: true });
    const result = await new FinalComposer(f.deps).recomposeIfStale("ep");
    assert.deepEqual(result, { status: "skipped", episodeId: "ep", reason: "no-final" });
    assert.equal(f.state.runCalls.length, 0);
});

test("成片未过期时不重复合成", async t => {
    const f = fixture(t, { generatedAt: "2025-12-31T23:00:00Z" });
    const result = await new FinalComposer(f.deps).recomposeIfStale("ep");
    assert.deepEqual(result, { status: "skipped", episodeId: "ep", reason: "not-stale" });
    assert.equal(f.state.runCalls.length, 0);
});

test("段视频在成片后重新生成 → 自动重合成并写真实 finalResource", async t => {
    const f = fixture(t);
    const composer = new FinalComposer(f.deps);
    const result = await composer.recomposeIfStale("ep");
    assert.deepEqual(result, { status: "composed", episodeId: "ep", storageKey: "video:new-final", at: NOW, videos: 1 });
    assert.deepEqual(f.state.runCalls[0].videos, ["video:seg-new"]);
    assert.match(String(f.state.runCalls[0].clientTaskId), /^final-recompose-ep-/);
    assert.equal(f.state.edits.length, 1);
    assert.deepEqual(f.state.edits[0].ops[0].patch.finalResource, { storageKey: "video:new-final", taskId: "concat-1", at: NOW, stale: false, subtitleSrt: "", clipManifest: { version: 1, clips: [
        { targetId: "", nodeId: "h3", segmentId: "seg1", storageKey: "video:seg-new", duration: 3, generationLogId: "log1" },
    ] } });
    assert.equal(f.state.final?.storageKey, "video:new-final");
    assert.equal(f.state.events[0]?.type, "final-recomposed");
    // 幂等：合成后 at 刷新，再触发不再过期。
    assert.deepEqual(await composer.recomposeIfStale("ep"), { status: "skipped", episodeId: "ep", reason: "not-stale" });
    assert.equal(f.state.runCalls.length, 1);
});

test("首轮正式分段全部出片，输入未核实也自动合成一次", async t => {
    const group = { id: "clip-a", nodeId: "h3", segmentId: "seg1" };
    const f = fixture(t, { noFinal: true, draftGroups: [group], draftSources: [group], inputOutdated: true });
    const composer = new FinalComposer(f.deps);
    assert.equal((await composer.recomposeIfStale("ep")).status, "composed");
    assert.deepEqual(await composer.recomposeIfStale("ep"), { status: "skipped", episodeId: "ep", reason: "not-stale" });
    assert.equal(f.state.runCalls.length, 1);
});

test("输入失效不等于已选视频变化；新选视频则正常重合成", async t => {
    const onlyFlag = fixture(t, { generatedAt: "2025-12-31T00:00:00Z", inputOutdated: true });
    assert.deepEqual(await new FinalComposer(onlyFlag.deps).recomposeIfStale("ep"), { status: "skipped", episodeId: "ep", reason: "not-stale" });
    assert.equal(onlyFlag.state.runCalls.length, 0);
    const lateVideo = fixture(t, { generatedAt: "2026-01-01T00:10:00Z", inputOutdated: true });
    assert.equal((await new FinalComposer(lateVideo.deps).recomposeIfStale("ep")).status, "composed");
    assert.equal(lateVideo.state.runCalls.length, 1);
});

test("合成中重复触发返回 busy，不重复发起拼接；结束后解锁", async t => {
    const f = fixture(t, { holdRun: true });
    const composer = new FinalComposer(f.deps);
    const first = composer.recomposeIfStale("ep");
    // 等第一次进入 composing 后再发第二次。
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(composer.isComposing("ep"), true);
    assert.deepEqual(await composer.recomposeIfStale("ep"), { status: "busy", episodeId: "ep" });
    f.release?.();
    assert.equal((await first).status, "composed");
    assert.equal(composer.isComposing("ep"), false);
    assert.equal(f.state.runCalls.length, 1);
});

test("拼接失败返回 failed 并释放锁，不写 finalResource", async t => {
    const f = fixture(t, { failRun: true });
    const composer = new FinalComposer(f.deps);
    const result = await composer.recomposeIfStale("ep");
    assert.equal(result.status, "failed");
    assert.match(String((result as { error: string }).error), /FFMPEG_FAILED/);
    assert.equal(composer.isComposing("ep"), false);
    assert.equal(f.state.edits.length, 0);
});

test("force=true 可跳过 stale 判定显式重合成", async t => {
    const f = fixture(t, { generatedAt: "2025-12-31T00:00:00Z" });
    const result = await new FinalComposer(f.deps).recomposeIfStale("ep", { force: true });
    assert.equal(result.status, "composed");
});

test("render 准入：未出片/过期的段不允许合成，锁定段跳过", () => {
    const groups = [
        { id: "clip-a", nodeId: "h3", segmentId: "seg-a" },
        { id: "clip-b", nodeId: "h3", segmentId: "seg-b" },
        { id: "clip-locked", nodeId: "h3", segmentId: "seg-locked" },
    ];
    const segments = [
        { id: "seg-a", resultStorageKey: "video:a" },
        { id: "seg-b", resultStorageKey: "video:b", inputOutdated: true },
        { id: "seg-locked", resultStorageKey: "" },
    ];
    const source = [{ id: "clip-locked", locked: true }];
    const ready = renderReadiness({ nodes: [{ id: "h3", metadata: { segments } }] }, groups, source);
    assert.deepEqual(ready, { total: 2, missing: 0, stale: 1 }, "锁定段不计入；过期段只计数不挡合成（missing=0 才放行）");

    const halfDone = renderReadiness({ nodes: [{ id: "h3", metadata: { segments: [segments[0], { id: "seg-b", resultStorageKey: "" }] } }] }, groups, source);
    assert.deepEqual(halfDone, { total: 2, missing: 1, stale: 0 }, "只出一段视频不能合成整集");
});

test("automatic composition follows the current ordered Clip bindings instead of canvas node order", async t => {
    const groups = [
        { id: "clip-first", nodeId: "h3-b", segmentId: "b" },
        { id: "clip-second", nodeId: "h3-a", segmentId: "a" },
        { id: "clip-reuse", nodeId: "h3-b", segmentId: "reuse" },
        { id: "clip-locked", nodeId: "h3-a", segmentId: "locked" },
    ];
    const f = fixture(t, {
        groups,
        sources: groups.map(({ id }) => ({ id, locked: id === "clip-locked" })),
        graph: { nodes: [
            { id: "h3-a", type: "minimax-h3", metadata: { segments: [
                { id: "a", resultStorageKey: "video:a", duration: 3 },
                { id: "locked", resultStorageKey: "video:locked", duration: 4 },
            ] } },
            { id: "h3-b", type: "minimax-h3", metadata: { segments: [
                { id: "reuse", resultStorageKey: "video:b", duration: 2 },
                { id: "b", resultStorageKey: "video:b", duration: 6, results: [{ storageKey: "video:b", generationLogId: "log1" }] },
                { id: "orphan", resultStorageKey: "video:orphan", duration: 9 },
            ] } },
        ] },
    });
    assert.equal((await new FinalComposer(f.deps).recomposeIfStale("ep")).status, "composed");
    assert.deepEqual(f.state.runCalls[0].videos, ["video:b", "video:a", "video:b", "video:locked"]);
    assert.deepEqual(f.state.runCalls[0].durations, [3, 3, 3, 3], "即便不同分镜复用同一条视频，也按选中媒体的真实时长拼接");
});

test("automatic composition follows draft source order, not the older published order or group array", async t => {
    const a = { id: "a", nodeId: "h3", segmentId: "a" }, b = { id: "b", nodeId: "h3", segmentId: "b" };
    const f = fixture(t, {
        groups: [a, b], sources: [a, b], draftGroups: [a, b], draftSources: [b, a],
        graph: { nodes: [{ id: "h3", type: "minimax-h3", metadata: { segments: [
            { id: "a", resultStorageKey: "video:a" }, { id: "b", resultStorageKey: "video:b" },
        ] } }] },
    });
    assert.equal((await new FinalComposer(f.deps).recomposeIfStale("ep", { force: true })).status, "composed");
    assert.deepEqual(f.state.runCalls[0]?.videos, ["video:b", "video:a"]);
});

test("automatic composition does not omit a formal draft segment merely because its group is missing", async t => {
    const group = { id: "seg1", nodeId: "h3", segmentId: "seg1" };
    const f = fixture(t, { groups: [group], sources: [group], draftGroups: [group], draftSources: [group, { id: "unsynced" }] });
    assert.deepEqual(await new FinalComposer(f.deps).recomposeIfStale("ep", { force: true }),
        { status: "skipped", episodeId: "ep", reason: "missing-clips" });
    assert.equal(f.state.runCalls.length, 0);
});

test("locked selected video with two matching takes cannot be silently omitted or picked", async t => {
    const groups = [{ id: "a", nodeId: "h3", segmentId: "a" }, { id: "locked", nodeId: "h3", segmentId: "locked" }];
    const f = fixture(t, { draftGroups: groups, draftSources: [{ id: "a" }, { id: "locked", locked: true }],
        graph: { nodes: [{ id: "h3", type: "minimax-h3", metadata: { segments: [
            { id: "a", resultStorageKey: "video:a" }, { id: "locked", resultStorageKey: "video:b",
                results: [{ storageKey: "video:b", generationLogId: "1" }, { storageKey: "video:b", generationLogId: "2" }] },
        ] } }] } });
    const result = await new FinalComposer(f.deps).recomposeIfStale("ep", { force: true });
    assert.equal(result.status,"skipped");
    assert.equal(result.status==="skipped" && result.reason,"clips-unverified");
    assert.equal(result.status==="skipped" && result.diagnostics?.find(row=>row.targetId==="locked")?.reason, "ambiguous_selection");
    assert.equal(f.state.runCalls.length, 0);
});

test("missing current Clip keeps the previous final even when an unrelated canvas video is ready", async t => {
    const f = fixture(t, { groups: [
        { id: "rendered", nodeId: "h3", segmentId: "seg1" },
        { id: "unrendered", nodeId: "h3", segmentId: "seg2" },
    ] });
    assert.deepEqual(await new FinalComposer(f.deps).recomposeIfStale("ep", { force: true }),
        { status: "skipped", episodeId: "ep", reason: "missing-clips" });
    assert.deepEqual(f.state.runCalls, []);
    assert.equal(f.state.final?.storageKey, "video:old-final");
});

test("an empty formal sequence does not fall back to older canvas videos", async t => {
    const f = fixture(t, { groups: [] });
    assert.deepEqual(await new FinalComposer(f.deps).recomposeIfStale("ep", { force: true }),
        { status: "skipped", episodeId: "ep", reason: "no-videos" });
    assert.deepEqual(f.state.runCalls, []);
});


test("automatic composition rejects a same-size substituted final before recording it", async t => {
    const f = fixture(t, { groups: [{ id:"seg1",nodeId:"h3",segmentId:"seg1" }], sources: [{ id:"seg1" }] });
    const dir=mkdtempSync(join(tmpdir(),"auto-final-digest-"));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    const file=join(dir,"final.mp4"), bytes=Buffer.from("original");
    const sha256=createHash("sha256").update(bytes).digest("hex");
    writeFileSync(file,"replaced"); // exact same byte count, different content
    const get=f.deps.db.getMediaFile.bind(f.deps.db);
    f.deps.db.getMediaFile=key=>key==="video:new-final"?{...get(key)!,filePath:file,bytes:bytes.length,sha256}:get(key);
    const result=await new FinalComposer(f.deps).recomposeIfStale("ep",{force:true});
    assert.equal(result.status,"failed");
    assert.match(result.status==="failed"?result.error:"",/成片归档内容已变化/);
    assert.equal(f.state.final?.storageKey,"video:old-final");
    assert.equal(f.state.edits.length,0);
});

test("CLI render reuses the same manual selected-media compositor; no forced recomposition",async t=>{
    const f=fixture(t);
    const composer=new FinalComposer(f.deps);
    const express=(await import("express")).default;
    const {registerDramaFinalComposeRoutes}=await import("../server/drama-final-compose-routes.js");
    const {once}=await import("node:events");
    const {execFile}=await import("node:child_process");
    const {promisify}=await import("node:util");
    const app=express();app.use(express.json());
    let pipelinePending=true;
    registerDramaFinalComposeRoutes(app,{episodeRenderPending:()=>pipelinePending},composer);
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");
    t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
    const cli=fileURLToPath(new URL("../../../canvas-agent/dist/canvas-cli.js",import.meta.url));
    const invoke=async()=>JSON.parse((await promisify(execFile)(process.execPath,[cli,"episode","render","--episode","ep"],{env:{...process.env,INFINITE_CANVAS_BACKEND_URL:"http://127.0.0.1:"+(server.address() as any).port,INFINITE_CANVAS_BACKEND_TOKEN:"fixture"}})).stdout);
    await assert.rejects(invoke,/本集已在流水线排队合成/);assert.equal(f.state.runCalls.length,0);
    pipelinePending=false;
    assert.equal((await invoke()).status,"composed");
    assert.deepEqual(f.state.runCalls[0].videos,["video:seg-new"]);
    assert.equal((await invoke()).reason,"not-stale");
    assert.equal(f.state.runCalls.length,1);
});
