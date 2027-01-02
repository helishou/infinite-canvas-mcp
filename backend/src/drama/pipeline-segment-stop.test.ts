import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { BackendDatabase } from "../db.js";
import { DramaPipeline } from "./pipeline.js";
import { PipelineStore } from "./pipeline-store.js";
import { segmentStopVersion, StaleSegmentStop } from "./pipeline/segment-stop.js";

const command = { operation: "h3-run", mode: "video", idempotencyKey: "h3-original", projectId: "project", nodeId: "node", segmentId: "clip", segmentIds: ["clip"] };
const snap = { targetId: "s", command, requestedMs: 5000, storageKey: "" };
const video = { id: command.idempotencyKey, kind: "canvas-h3-run", status: "running", input: command };
async function fixture(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), "exact-segment-stop-"));
    const file = join(dir, "db.sqlite"), db = new BackendDatabase(file), store = new PipelineStore(file);
    db.upsertCanvasFolder({ id: "drama", name: "剧", isDrama: true, createdAt: new Date().toISOString() });
    db.createCanvasProject({ id: "project", nodes: [], edges: [] });
    db.upsertDramaEpisode({ id: "episode", dramaId: "drama", episodeNumber: 1, title: "集", synopsis: "", canvasId: "project" });
    store.upsert({ dramaId: "drama", status: "paused", reviewMode: "auto", mediaMode: "auto" });
    const calls: Array<{method: string; url: string; body?: unknown}> = [], tasks = new Map<string,unknown>();
    const server = createServer(async (req, res) => {
        let body = ""; for await (const chunk of req) body += chunk;
        const url = req.url!, method=req.method!;
        calls.push({method,url,...(body?{body:JSON.parse(body)}:{})});
        const id = url.split("/")[2];
        if (!tasks.has(id)) res.statusCode=404;
        res.setHeader("content-type","application/json");
        res.end(JSON.stringify({ok:tasks.has(id), task:tasks.get(id) || null}));
    });
    server.listen(0,"127.0.0.1"); await once(server,"listening");
    const pipeline = new DramaPipeline({ store, token: "test", baseUrl: `http://127.0.0.1:${(server.address() as {port:number}).port}` });
    t.after(async () => { pipeline.stop(); server.closeAllConnections(); await new Promise<void>(r=>server.close(()=>r()));store.close();db.close();rmSync(dir,{recursive:true,force:true}); });
    const add = (id="job", kind="segment_video", segmentId="s") => store.enqueue({ id, dramaId:"drama",episodeId:"episode",stage:kind,kind,dedupeKey:id,payload:{ episodeId:"episode",segmentId,canvasSegmentId:"clip",runId:"run-1"} });
    function version(id="job") { const row=store.job(id)!; return segmentStopVersion(row,store.jobPayload(row))!; }
    function attach() { store.claimById("job"); store.setJobRecovery("job",{videoSubmission:snap});store.markRunning("job","h3-original"); tasks.set("h3-original",video); }
    return { db,store,pipeline, add,version,attach,tasks,calls };
}
test("the live version follows a single claim: stopping from the queued detail cancels only its owned original H3 run", async t => {
    const f=await fixture(t); f.add();f.add("other","segment_video","other"); const v=f.version();f.attach();
    assert.equal(f.version(),v);
    const receipt=await f.pipeline.stopSegmentJob("drama","job",v); assert.equal(receipt.canceled,true);
    assert.equal(f.store.job("job")?.status,"canceled");assert.equal(f.store.job("other")?.status,"queued");
    for(let n=0;n<100 && f.calls.length<2;n++) await wait(10);
    assert.deepEqual(f.calls,[{method:"GET",url:"/tasks/h3-original"},{method:"POST",url:"/tasks/h3-original/cancel",body:{binding:{ projectId:"project",nodeId:"node",segmentId:"clip",childTaskId:"" }}}]);
    await assert.rejects(f.pipeline.stopSegmentJob("drama","job",v),StaleSegmentStop);
    const row=f.store.job("job")!;
    assert.equal(f.store.jobPayload(row).videoSubmission,undefined);assert.equal(JSON.parse(row.attempts_json)[0].stoppedTaskId,"h3-original");
});
test("queued without submission is immediately stopped with zero task requests", async t=>{
    const f=await fixture(t);f.add();await f.pipeline.stopSegmentJob("drama","job",f.version());assert.deepEqual(f.calls,[]);
});
for(const mode of ["run","target","requeue","takeover","peer","wrong-drama"]) test("stale detail does not stop a replacement: "+mode,async t=>{
    const f=await fixture(t);f.add();const v=f.version();
    if(mode==="run")f.store.setJobRecovery("job",{runId:"run-2"});
    if(mode==="target")f.store.setJobRecovery("job",{segmentId:"other"});
    if(mode==="requeue"){f.store.claimById("job");f.store.appendAttemptRecord("job",{at:"now",status:"failed"});f.store.requeueForRetry("job");}
    if(mode==="takeover")f.store.setJobRecovery("job",{directWrite:true});
    if(mode==="peer"){await wait(10);f.add("replacement");}
    await assert.rejects(f.pipeline.stopSegmentJob(mode==="wrong-drama"?"other":"drama","job",v),StaleSegmentStop);
    assert.equal(f.store.job("job")?.status,"queued");assert.deepEqual(f.calls,[]);
});
test("shared H3 group is not stopped from either its first Clip or the waiting sibling",async t=>{
    const f=await fixture(t);f.add();f.add("other","segment_video","s2");f.attach(); f.store.setJobRecovery("job",{videoSubmission:{...snap, command:{...command,segmentIds:["clip","clip2"]},groupMembers:[{targetId:"s",canvasSegmentId:"clip"},{targetId:"s2",canvasSegmentId:"clip2"}]}});
    for(const id of ["job","other"])await assert.rejects(f.pipeline.stopSegmentJob("drama",id,f.version(id)),/多个 Clip/);
    assert.equal(f.store.job("job")?.status,"running");assert.equal(f.store.job("other")?.status,"queued");assert.deepEqual(f.calls,[]);
});
for (const change of [{projectId:"foreign"},{segmentId:"other"},{nodeId:"other"},{segmentIds:["clip","other"]},{runFromCurrent:true},{runPlan:{plans:[{nodeId:"node",segmentId:"other"}]}}]) test("changed or shared runtime scope is never cancelled: "+JSON.stringify(change),async t=>{
    const f=await fixture(t);f.add();f.attach();f.tasks.set("h3-original",{...video,input:{...command,...change}});
    assert.equal((await f.pipeline.stopSegmentJob("drama","job",f.version())).canceled,true);
    for(let n=0;n<100&&!f.calls.length;n++) await wait(10);
    await wait(20);assert.deepEqual(f.calls,[{method:"GET",url:"/tasks/h3-original"}]);
});
for (const matching of [true,false]) test("direct prompt only contacts its current task and project: "+matching,async t=>{
    const f=await fixture(t); f.db.ensureSegmentPromptJobRow({id:"episode",dramaId:"drama",episodeNumber:1},"s","old");
    let job=f.store.listJobs("drama")[0]; const old=f.version(job.id);
    f.db.ensureSegmentPromptJobRow({id:"episode",dramaId:"drama",episodeNumber:1},"s","current");
    job=f.store.job(job.id)!;assert.notEqual(f.version(job.id),old);
    f.tasks.set("current",{id:"current",status:"running",kind:"canvas-text",projectId:matching?"project":"foreign",segmentId:"s"});
    await assert.rejects(f.pipeline.stopSegmentJob("drama",job.id,old),StaleSegmentStop);
    assert.equal((await f.pipeline.stopSegmentJob("drama",job.id,f.version(job.id))).canceled,true);
    for(let n=0;n<100&&f.calls.length<(matching?2:1);n++) await wait(10);
    await wait(20);assert.deepEqual(f.calls.map(x=>x.method+" "+x.url),matching?["GET /tasks/current","POST /tasks/current/cancel"]:["GET /tasks/current"]);
});
test("a video row with an unowned historical task ID does not even query it", async t => {
    const f = await fixture(t); f.add(); f.store.claimById("job"); f.store.markRunning("job", "old-log-id");
    assert.throws(() => f.pipeline.cancelJobManually("drama", "job"), StaleSegmentStop);
    await f.pipeline.stopSegmentJob("drama", "job", f.version());
    await wait(20); assert.deepEqual(f.calls, []);
});
for (const kind of ["segment_prompt","segment_video"]) test(kind + ": stop while the only generation POST is in flight discards its late receipt and cancels only the returned task", async t => {
    const f = await fixture(t); f.add("job",kind); f.store.claimById("job");
    if (kind === "segment_video") f.store.setJobRecovery("job", { videoSubmission:snap });
    const id = kind === "segment_video" ? video.id : "text-original";
    const row = f.store.job("job")!, p = f.pipeline as any, calls: string[] = [];
    const sent = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>();
    let accepted = false;
    p.assertNotPaused = async () => {};
    p.currentVideoTarget = async () => ({canvas:{id:"project"}, h3Node:{id:"node",metadata:{segments:[{id:"clip"}]}}, canvasSegment:{id:"clip"}});
    p.request = async (method: string, path: string) => {
        calls.push(method+" "+path);
        if (method === "GET" && path === "/tasks/"+id) {
            if (!accepted) throw new Error("HTTP 404 original receipt has not arrived");
            return {task: kind === "segment_video" ? video : {id,kind:"canvas-text",status:"running"}};
        }
        if (method === "POST" && path === "/canvas/generation") {
            sent.resolve(); await reply.promise; accepted = true; return {taskId:id};
        }
        if (method === "POST" && path === "/tasks/"+id+"/cancel") return {ok:true};
        throw new Error("unexpected simulated request: "+method+" "+path);
    };
    p.runTokens.set("job","original");
    const attempt = kind === "segment_video" ? p.runSegmentVideo("episode",row)
        : p.promptClaim.run(row, () => p.generateText("prompt",{model:"test"},"drama","job"));
    await Promise.race([sent.promise, attempt]);
    assert.equal((await p.stopSegmentJob("drama","job",f.version())).canceled,true);
    assert.equal(f.store.job("job")!.status,"canceled"); reply.resolve();
    await assert.rejects(attempt);
    for (let i=0;i<50&&!calls.includes("POST /tasks/"+id+"/cancel");i++) await wait(10);
    assert.deepEqual(calls.filter(c=>c.startsWith("POST")),["POST /canvas/generation","POST /tasks/"+id+"/cancel"]);
    assert.equal(f.store.job("job")!.status,"canceled");assert.ok(!f.store.job("job")!.task_id);
});
