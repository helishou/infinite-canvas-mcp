import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { EpisodeProductionService } from "./production.js";
import { EpisodeProductionRunner } from "./production-runner.js";
import type { HostedExecutionPorts } from "./hosted-episode-execution.js";
import { emptyEpisodeProduction } from "@basketikun/canvas-agent/drama/production-contract";
import { directorHash, projectDirector, withoutDirectorProjection } from "./director.js";
import { h3Prompt } from "../../tests/h3-prompt.js";

function fixture(t: test.TestContext, count = 14, motionAt = -1) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hosted-episode-"));
    const file = path.join(dir, "db.sqlite");
    const opened: BackendDatabase[] = [];
    const open = () => {
        const db = new BackendDatabase(file);
        opened.push(db);
        return {
            db,
            stores: createStores(db),
            service: new EpisodeProductionService(db, undefined, undefined, false, () => {}),
        };
    };
    const f = open();
    t.after(() => {
        for (const db of opened) db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const ids = Array.from({ length: count }, (_, i) => "G" + i);
    f.db.upsertCanvasFolder({ id: "D", name: "D", isDrama: true, createdAt: new Date().toISOString() });
    const clips = ids.map((targetId, i) => ({
        id: "C" + i,
        prompt: h3Prompt("Clip " + i),
        duration: 5,
        taskMode: "t2v",
        motionContextEnabled: i === motionAt,
        selectedVideoModel: "frozen-model",
        aspectRatio: "16:9",
        productionClipProjection: { targetId, sourceHash: "s" },
        resultStorageKey: "old-" + i,
        result: "/media/old-" + i,
    }));
    f.db.createCanvasProject({
        id: "canvas",
        nodes: [
            {
                id: "H",
                type: "minimax-h3",
                metadata: { productionOwnerKind: "episode", productionOwnerId: "ep", segments: clips },
            },
        ],
        connections: [],
    });
    f.db.upsertDramaEpisode({ id: "ep", dramaId: "D", episodeNumber: 1, title: "E", synopsis: "", canvasId: "canvas" });
    const data = emptyEpisodeProduction();
    const source = {
        version: 2,
        prompt_assembly: { version: 2 },
        fps_num: 24,
        fps_den: 1,
        ledger: {
            contract_version: 2,
            facts: [],
            timelines: [{ id: "main", start_frame: 0 }],
            initial: [],
            events: [],
            requirements: [],
            coverage: [],
        },
        character_registry: [],
        subject_registry: [],
        scene_registry: [{ id: "room", name: "room" }],
        script_scenes: [{ id: "scene", scene_id: "room", scene_name: "room", text: "test", beat_ids: ["beat"] }],
        asset_plan: [],
        shots: ids.map((_, i) => ({
            id: "S" + i,
            source_scene_id: "scene",
            scene_id: "room",
            story_beat_ids: ["beat"],
            timeline_id: "main",
            story_order: i,
            duration_frames: 120,
            visual: "Shot " + i,
            camera: { framing: "MS", attention_subject_ids: [] },
            subject_usages: [],
            utterance_refs: [],
        })),
        segments: ids.map((id, i) => ({ id, timeline_id: "main", shot_ids: ["S" + i], mode: "T2VA" })),
    };
    data.director = {
        schemaVersion: 1,
        engine: { commit: "a".repeat(40), patchVersion: "test", runtimeId: "test", version: "test" },
        source,
        executionAuthorized: false,
        sourceHash: directorHash(source),
        artifacts: [],
        modules: {},
        unresolved: [],
        workflow: {},
        boundaries: ids
            .slice(1)
            .map((to, i) => ({
                from: ids[i],
                to,
                tailFrame: i === 0 || i === 3,
                motionContext: false,
                reason: "continuity",
            })),
        assets: {},
        shotInputs: {},
    };
    projectDirector(data);
    f.db.db
        .prepare(
            "INSERT INTO episode_productions(episode_id,revision,draft_json,published_json,published_version,updated_at) VALUES ('ep',0,?,NULL,0,?)",
        )
        .run(JSON.stringify(withoutDirectorProjection(data)), new Date().toISOString());
    const input = {
        scope: "episode_clips",
        inputBasis: "canvas",
        targets: [],
        expectedRevision: 0,
        version: 0,
        runId: "run",
        idempotencyKey: "key",
        forceRegenerate: true,
        autoRender: true,
    };
    return { ...f, dir, file, ids, open, input };
}
function adapters(f: ReturnType<typeof fixture>, upon?: (seg: string, tid: string) => void) {
    const launched: string[] = [],
        deps = new Map<string, unknown>(),
        freezes: string[] = [],
        render: string[][] = [];
    const ports: HostedExecutionPorts = {
        delay: async () => {},
        freeze: async (_, { segmentIds, forceRegenerate }) => {
            assert.equal(forceRegenerate, true);
            freezes.push(...segmentIds);
            return {
                targetMetadata: segmentIds.map((segmentId) => ({
                    segmentId,
                    model: "frozen-model",
                    width: 1920,
                    height: 1088,
                    finalWidth: 1920,
                    finalHeight: 1080,
                })),
                version: 1,
            } as any;
        },
        launch: async (_, plan, taskId, prev) => {
            assert.equal(freezes.length, f.ids.length, "freeze all before first paid call");
            const seg = plan.targetMetadata[0].segmentId;
            launched.push(seg);
            deps.set(seg, prev);
            f.stores.tasks.create(taskId, "canvas-h3-run", { projectId: "canvas", nodeId: "H", segmentId: seg }, {});
            if (upon) upon(seg, taskId);
            else succeed(seg, taskId);
            return { taskId };
        },
        scheduleHostedRender: async (_id, _run, clips, format) => {
            assert.deepEqual(format, { width: 1920, height: 1080 });
            render.push(clips.map((c) => c.targetId));
            return { status: "completed", jobId: "render", storageKey: "end.mp4" };
        },
    };
    function succeed(seg: string, tid: string) {
        const key = "video:" + seg,
            child = tid + ":child:" + seg,
            file = path.join(f.dir, seg + ".mp4");
        fs.writeFileSync(file, "test");
        f.db.upsertMediaFile({
            storageKey: key,
            mimeType: "video/mp4",
            bytes: 4,
            filePath: file,
            width: 1920,
            height: 1088,
            durationMs: 5000,
            createdAt: new Date().toISOString(),
        });
        f.stores.tasks.create(
            child,
            "canvas-video",
            { projectId: "canvas", nodeId: "H", segmentId: seg },
            { parentTaskId: tid },
        );
        f.stores.tasks.update(child, { status: "succeeded", model: "receipt-model" });
        f.stores.tasks.addEvent(child, "engine_video_request", {
            requestId: "request",
            model: "receipt-model",
            effectiveSize: { width: 1920, height: 1088, size: "1920x1088" },
        });
        f.stores.tasks.addEvent(child, "engine_submitted", {
            requestId: "request",
            model: "channel:model",
            engineTaskId: "mock:" + tid,
        });
        f.stores.tasks.addEvent(tid, "clip_completed", {
            nodeId: "H",
            segmentId: seg,
            childTaskId: child,
            output: { storageKey: key, durationMs: 5000 },
        });
        f.stores.tasks.update(tid, { status: "succeeded", result: { media: [{ storageKey: key }] } });
    }
    return { ports, launched, deps, freezes, render, succeed };
}
test("14 stable Clips: actual batch entry, exact in-run tail, single force, persisted completion and composition", async (t) => {
    const f = fixture(t),
        a = adapters(f);
    const batch = await f.service.startBatch("ep", f.input);
    assert.deepEqual(
        batch.targets,
        f.ids.map((id) => "segment:" + id),
    );
    assert.equal(batch.hosted?.clips.length, 14);
    assert.deepEqual((await f.service.startBatch("ep", f.input)).runId, batch.runId);
    await assert.rejects(async () => f.service.startBatch("ep", { ...f.input, forceRegenerate: false }), /idempotency/);
    await new EpisodeProductionRunner(f.service, f.stores, {} as any, a.ports).runBatch("ep", "run");
    const final = f.service.getBatch("ep", "run")!;
    assert.equal(final.status, "succeeded", JSON.stringify(final.hosted));
    assert.deepEqual(a.render, [f.ids]);
    assert.equal(a.launched.length, 14);
    assert.equal(new Set(a.launched).size, 14);
    assert.deepEqual(a.deps.get("C1"), {
        taskId: final.hosted!.clips[0].taskId,
        nodeId: "H",
        segmentId: "C0",
        storageKey: "video:C0",
    });
    assert.equal(final.hosted!.clips[0].actualModel, "receipt-model");
    assert.deepEqual(final.hosted!.clips[0].actualRequestSize, { width: 1920, height: 1088, size: "1920x1088" });
    assert.equal(final.hosted!.clips[0].targetMetadata?.model, "frozen-model");
    const next = f.open();
    await new EpisodeProductionRunner(next.service, next.stores, {} as any, a.ports).runBatch("ep", "run");
    assert.equal(a.launched.length, 14);
    assert.equal(next.service.getBatch("ep", "run")!.hosted?.clips.filter((c) => c.status === "succeeded").length, 14);
});
test("failed branch blocks only its dependent; one explicit retry releases that tail without repeating siblings", async (t) => {
    const f = fixture(t, 6);
    let fail = true;
    const a = adapters(f, (seg, tid) => {
        if (seg === "C3" && fail) {
            fail = false;
            f.stores.tasks.update(tid, { status: "failed", error: "provider-rejected" });
        } else a.succeed(seg, tid);
    });
    await f.service.startBatch("ep", f.input);
    const runner = new EpisodeProductionRunner(f.service, f.stores, {} as any, a.ports);
    await runner.runBatch("ep", "run");
    const old = f.service.getBatch("ep", "run")!;
    assert.equal(old.status, "failed");
    assert.equal(old.hosted!.clips[3].retryable, true);
    assert.equal(old.hosted!.clips[4].status, "blocked");
    assert.equal(old.hosted!.clips[5].status, "succeeded");
    f.service.retryHostedClip("ep", "run", "G3", "retry1");
    f.service.retryHostedClip("ep", "run", "G3", "retry1");
    await runner.runBatch("ep", "run");
    assert.equal(f.service.getBatch("ep", "run")?.status, "succeeded");
    assert.equal(a.launched.filter((s) => s === "C3").length, 2);
    assert.equal(a.launched.filter((s) => s === "C5").length, 1);
});
test("pausing before claim survives SQLite reopen; cancelling the remainder submits nothing", async (t) => {
    const f = fixture(t, 4),
        a = adapters(f);
    await f.service.startBatch("ep", f.input);
    assert.equal(f.service.pauseBatch("ep", "run").status, "paused");
    const next = f.open(),
        runner = new EpisodeProductionRunner(next.service, next.stores, {} as any, a.ports);
    await runner.runBatch("ep", "run");
    assert.equal(a.launched.length, 0);
    assert.equal(next.service.resumeBatch("ep", "run").status, "pending");
    assert.equal(next.service.cancelBatch("ep", "run").status, "cancelled");
    await runner.resumePending();
    assert.equal(a.launched.length, 0);
    assert.ok(next.service.getBatch("ep", "run")?.hosted!.clips.every((c) => c.status === "cancelled"));
});

test("a new runner on the same SQLite file reattaches the live original and unblocks only its exact tail", async (t) => {
    const f = fixture(t, 6);
    let enter!: () => void;
    const paused = new Promise<void>((ok) => {
        enter = ok;
    });
    let parent = "";
    const a = adapters(f, (seg, tid) => {
        if (seg === "C0") parent = tid;
        else a.succeed(seg, tid);
    });
    a.ports.delay = async () => {
        enter();
        await new Promise<void>(() => {});
    };
    await f.service.startBatch("ep", f.input);
    void new EpisodeProductionRunner(f.service, f.stores, {} as any, a.ports).runBatch("ep", "run");
    await paused;
    assert.ok(parent);
    assert.ok(!a.launched.includes("C1"));
    assert.ok(a.launched.includes("C5"));
    a.succeed("C0", parent);
    const next = f.open();
    await new EpisodeProductionRunner(next.service, next.stores, {} as any, { ...a.ports, delay: async () => {} }).runBatch(
        "ep",
        "run",
    );
    assert.equal(next.service.getBatch("ep", "run")!.status, "succeeded");
    assert.equal(a.launched.filter((c) => c === "C0").length, 1);
    assert.equal((a.deps.get("C1") as any).taskId, parent);
    assert.equal(next.service.hostedRunNotices("ep", "run", 0).events.filter((e) => e.type === "completed").length, 1);
});
test("native Motion Context is one H3 command, with a different child/receipt for each segment", async (t) => {
    const f = fixture(t, 4, 1),
        a = adapters(f);
    const commands: string[][] = [];
    a.ports.launch = async (_, frozen, tid, previous) => {
        const ids = frozen.targetMetadata.map((m) => m.segmentId);
        commands.push(ids);
        const head = ids[0];
        f.stores.tasks.create(tid, "canvas-h3-run", { projectId: "canvas", nodeId: "H", segmentId: head }, {});
        if (head === "C1") assert.equal(previous?.storageKey, "video:C0");
        for (const seg of ids) a.succeed(seg, tid);
        return { taskId: tid };
    };
    await f.service.startBatch("ep", f.input);
    await new EpisodeProductionRunner(f.service, f.stores, {} as any, a.ports).runBatch("ep", "run");
    const b = f.service.getBatch("ep", "run")!;
    assert.equal(b.status, "succeeded", JSON.stringify(b.hosted));
    assert.ok(commands.some((ids) => JSON.stringify(ids) === '["C1","C2"]'));
    assert.equal(b.hosted!.clips[1].taskId, b.hosted!.clips[2].taskId);
    assert.notEqual(b.hosted!.clips[1].childTaskId, b.hosted!.clips[2].childTaskId);
});
test("retrying failed post-production restarts only composition and persists its operation ID", async (t) => {
    const f = fixture(t, 3),
        a = adapters(f);
    let calls = 0;
    a.ports.scheduleHostedRender = async (_, run, clips, format, retry) => {
        calls++;
        assert.equal(clips.length, 3);
        assert.equal(clips[0].nativeHeight, 1088);
        assert.equal(format?.height, 1080);
        return retry
            ? { status: "completed", jobId: "j", taskId: "t", storageKey: "final" }
            : { status: "failed", jobId: "j", error: "decoder failed" };
    };
    await f.service.startBatch("ep", f.input);
    const r = new EpisodeProductionRunner(f.service, f.stores, {} as any, a.ports);
    await r.runBatch("ep", "run");
    assert.equal(f.service.getBatch("ep", "run")?.status, "failed");
    f.service.retryHostedRender("ep", "run", "retry");
    f.service.retryHostedRender("ep", "run", "retry");
    await r.runBatch("ep", "run");
    assert.equal(calls, 2);
    assert.equal(a.launched.length, 3);
    assert.equal(f.service.getBatch("ep", "run")?.status, "succeeded");
});

test("backend re-open during composition only observes the original composition, never resubmits Clips", async (t) => {
    const f = fixture(t, 3),
        a = adapters(f);
    let mark!: () => void;
    const composing = new Promise<void>((resolve) => (mark = resolve));
    a.ports.scheduleHostedRender = async () => ({ status: "composing", jobId: "job", taskId: "concat" });
    a.ports.delay = async () => {
        mark();
        await new Promise<void>(() => {});
    };
    await f.service.startBatch("ep", f.input);
    void new EpisodeProductionRunner(f.service, f.stores, {} as any, a.ports).runBatch("ep", "run");
    await composing;
    const next = f.open();
    const active = next.service.getBatch("ep", "run")!;
    assert.equal(active.status, "running");
    assert.equal(active.hosted?.composition?.taskId, "concat");
    const original = active.hosted!.clips.map((c) => c.taskId);
    await new EpisodeProductionRunner(next.service, next.stores, {} as any, {
        ...a.ports,
        delay: async () => {},
        scheduleHostedRender: async (_, run, clips) => {
            assert.deepEqual(
                clips.map((c) => c.sourceTaskId),
                original,
            );
            return { status: "completed", jobId: "job", taskId: "concat", storageKey: "final" };
        },
    }).runBatch("ep", "run");
    assert.equal(next.service.getBatch("ep", "run")!.status, "succeeded");
    assert.equal(a.launched.length, 3);
});

test("public MCP hosts 14 Clips through H3, a loopback engine and real FFmpeg with exact 1080p final", {timeout:180_000}, async t=>{
    const [{default:http},{once},{execFileSync},{default:express},{Client},{StreamableHTTPClientTransport},{BackendEventBus},{registerBackendMcpHttpRoutes},{registerDramaProductionRoutes},{CanvasGenerationService},{CanvasVideoDispatcher},{CanvasH3Runner},{VideoConcatBackend},{PipelineStore},{createHostedRender}] = await Promise.all([
        import("node:http"),import("node:events"),import("node:child_process"),import("express"),import("@modelcontextprotocol/sdk/client/index.js"),import("@modelcontextprotocol/sdk/client/streamableHttp.js"),import("../events.js"),import("../mcp.js"),import("../server/drama-production-routes.js"),import("../canvas/generation-service.js"),import("../canvas/video-dispatcher.js"),import("../canvas/h3-runner.js"),import("../engine-contract/video-concat.js"),import("./pipeline-store.js"),import("./pipeline/hosted-render.js")]);
    const f=fixture(t),bus=new BackendEventBus(),requests:Record<string,any>[]=[],revision="v1:"+"a".repeat(64);
    const sources=f.ids.map((_,i)=>{
        const shade=(16+i*16).toString(16).padStart(2,"0"), sample=path.join(f.dir,"source-"+i+".mp4");
        execFileSync("ffmpeg",["-nostdin","-v","error","-f","lavfi","-i","color=c=0x"+shade.repeat(3)+":s=1920x1088:r=2:d=5","-c:v","libx264","-pix_fmt","yuv420p","-preset","ultrafast","-threads","1","-y",sample]);
        return fs.readFileSync(sample);
    });
    let base="";
    const engine=http.createServer(async(req,res)=>{
        res.setHeader("Content-Type","application/json");
        if(req.url?.startsWith("/v1/models/shot?"))return res.end(JSON.stringify({id:"shot",workflow_revision:revision,run_target:"local",fields:[{id:"w",input:"width",type:"number"},{id:"h",input:"height",type:"number"},{id:"mp",input:"megapixels",type:"number"},{id:"txt",isPrompt:true,type:"text"},{id:"picture",type:"image"}],media_inputs:{images:["picture"],audios:[],videos:[]}}));
        if(req.method==="POST"&&req.url==="/v1/videos/pinned"){let body="";for await(const chunk of req)body+=chunk;const job=JSON.parse(body);if(!/Clip (\d+)/.test(job.prompt)){res.statusCode=422;return res.end(JSON.stringify({error:{message:"missing test Clip marker"}}));}requests.push({...job,request_id:req.headers["x-canvas-video-request-id"]});res.statusCode=202;return res.end(JSON.stringify({id:"engine-"+requests.length,workflow_revision:revision}));}
        const id=req.url?.match(/^\/v1\/videos\/(engine-\d+)$/)?.[1];
        if(id)return res.end(JSON.stringify({id,status:"succeeded",media:[{url:base+"/media/"+id+".mp4",mime_type:"video/mp4",filename:id+".mp4"}]}));
        const videoKey=req.url?.match(/^\/media\/engine-(\d+)\.mp4$/)?.[1];
        if(videoKey){const sourceIndex=Number(requests[Number(videoKey)-1]?.prompt?.match(/Clip (\d+)/)?.[1]);if(sources[sourceIndex]){res.setHeader("Content-Type","video/mp4");return res.end(sources[sourceIndex]);}}
        res.statusCode=404;res.end("{}");
    });
    await new Promise<void>(r=>engine.listen(0,"127.0.0.1",r));base="http://127.0.0.1:"+(engine.address() as {port:number}).port;
    t.after(()=>{engine.closeAllConnections();engine.close();});
    f.stores.settings.set("ai.config",{channels:[{id:"ch",kind:"api",baseUrl:base,models:[{name:"shot"}]}]});
    let switched=false, signal!:()=>void;
    const switching=new Promise<void>(resolve=>{signal=resolve;});
    const makeRunner=(f2:ReturnType<typeof f.open>,pauseHere:boolean)=>{
        const pipeline=new PipelineStore(f.file);t.after(()=>pipeline.close());
        const video=new CanvasVideoDispatcher(f2.stores,{getConfig:()=>null} as never,{} as never);
        const generation=new CanvasGenerationService({} as never,f2.stores,bus,undefined,video,new CanvasH3Runner(f2.stores,bus,video));
        const concat=new VideoConcatBackend(f2.stores.tasks,"ffmpeg",undefined,f2.stores.media);
        return new EpisodeProductionRunner(f2.service,f2.stores,generation,{
            delay:async(ms:number)=>{
                if(pauseHere&&!switched&&(f2.service.getBatch("ep","run")?.hosted?.clips.filter(c=>c.status==="succeeded").length||0)>=2){
                    switched=true;signal();await new Promise<void>(()=>{});
                }
                await new Promise(r=>setTimeout(r,ms));
            },
            scheduleHostedRender:createHostedRender(f2.db,f2.service,pipeline,concat)
        });
    };
    const runner=makeRunner(f,true);
    const app=express();app.use(express.json());app.get("/plugins/mcp",(_,res)=>res.json({ok:true,declarations:[]}));app.post("/mcp/observability/events",(_,res)=>res.json({ok:true}));
    registerDramaProductionRoutes(app,f.service,runner,undefined,bus);
    const api=app.listen(0,"127.0.0.1");await once(api,"listening");const port=(api.address() as {port:number}).port,url="http://127.0.0.1:"+port;
    const routes=registerBackendMcpHttpRoutes(app,{url,token:"test",port,origins:[]}), client=new Client({name:"hosted-program",version:"1"});
    t.after(async()=>{await client.close();await routes.closeAll();api.closeAllConnections();await new Promise<void>(resolve=>api.close(()=>resolve()));});
    await client.connect(new StreamableHTTPClientTransport(new URL(url+"/mcp?profile=production")));
    const call=async(name:string,args:Record<string,unknown>)=>{const out=await client.callTool({name,arguments:args});assert.ok(!out.isError,JSON.stringify(out.content).slice(0,1000));return JSON.parse((out.content as {text:string}[])[0].text);};
    const input={...f.input,kind:"episode",id:"ep",videoSettings:{model:"ch::shot",resolution:"1080p",aspectRatio:"16:9"}};
    const started=await call("production_start_run",input);assert.equal(started.run.hosted.clips.length,14);assert.equal((await call("production_start_run",input)).run.runId,"run");
    await switching;
    const reopened=f.open(), previous=reopened.service.getBatch("ep","run")!.hosted!.clips.filter(c=>c.status==="succeeded").map(c=>[c.targetId,c.taskId]);
    assert.ok(previous.length>=2&&previous.length<14);
    const recovering=makeRunner(reopened,false);recovering.resumePending();
    let batch=f.service.getBatch("ep","run")!;
    for(let i=0;i<900&&!["succeeded","failed","cancelled"].includes(batch.status);i++){await new Promise(r=>setTimeout(r,150));batch=f.service.getBatch("ep","run")!;}
    assert.equal(batch.status,"succeeded",JSON.stringify({error:batch.error,clips:batch.hosted!.clips.map(c=>[c.targetId,c.status,c.reason]),composition:batch.hosted!.composition,requests:requests.length}));
    for(const [targetId,taskId] of previous)assert.equal(batch.hosted!.clips.find(c=>c.targetId===targetId)?.taskId,taskId);
    assert.equal(requests.length,14);assert.equal(new Set(requests.map(q=>q.request_id)).size,14);for(const q of requests){assert.equal(typeof q.request_id,"string");assert.ok(q.request_id);assert.equal(q.expected_workflow_revision,revision);assert.equal(q.model,"shot");assert.equal(q.size,"1920x1088");assert.equal(q.fields.w,1920);assert.equal(q.fields.h,1088);}
    const done=await call("production_get_batch",{kind:"episode",id:"ep",runId:"run",afterEvent:0});assert.equal(done.run.status,"succeeded");assert.equal(done.noticePage.events.filter((e:any)=>e.type==="completed").length,1);
    assert.deepEqual(batch.hosted!.clips.map(c=>c.targetId),f.ids);assert.ok(batch.hosted!.clips.every(c=>c.actualModel==="shot"&&c.actualRequestSize?.height===1088&&c.status==="succeeded"));
    const media=f.db.getMediaFile(batch.hosted!.composition!.storageKey!)!,probe=JSON.parse(execFileSync("ffprobe",["-v","error","-select_streams","v:0","-show_entries","stream=width,height,duration","-of","json",media.filePath],{encoding:"utf8"})).streams[0];
    assert.deepEqual([probe.width,probe.height],[1920,1080]);assert.ok(Math.abs(Number(probe.duration)-70)<1);
    const pixels=execFileSync("ffmpeg",["-hide_banner","-loglevel","error","-i",media.filePath,"-vf","fps=1/5,scale=1:1,format=gray","-f","rawvideo","pipe:1"]);
    const sourcePixels=f.ids.map((_,i)=>execFileSync("ffmpeg",["-loglevel","error","-ss","1","-i",path.join(f.dir,"source-"+i+".mp4"),"-threads","1","-vf","scale=1:1,format=gray","-frames:v","1","-f","rawvideo","pipe:1"])[0]);
    assert.equal(new Set(sourcePixels).size,14);
    assert.equal(pixels.length,14);for(let i=0;i<pixels.length;i++)assert.ok(Math.abs(pixels[i]-sourcePixels[i])<=2,"wrong visual order at Clip "+i+": "+pixels[i]+" vs "+sourcePixels[i]);
    t.diagnostic(JSON.stringify({submitted:requests.length,uniqueRequestIds:new Set(requests.map(q=>q.request_id)).size,preservedTasks:previous.length,final:{width:probe.width,height:probe.height,duration:probe.duration},sourceOrder:sourcePixels,decodedOrder:[...pixels]}));

});
