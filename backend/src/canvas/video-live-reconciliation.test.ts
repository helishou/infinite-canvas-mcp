import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BackendDatabase } from "../db.js";
import { BackendEventBus } from "../events.js";
import { createStores } from "../stores/index.js";
import { CanvasH3Runner } from "./h3-runner.js";
import { CanvasVideoDispatcher } from "./video-dispatcher.js";
import { VIDEO_RECEIPT_ARCHIVED_PHASE, videoSubmissionNeedsReconciliation } from "./video-submission-recovery.js";

const revision = "v1:" + "5".repeat(64);
const mp4 = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean) {
    for (let i = 0; i < 500; i++) { if (check()) return; await pause(10); }
    assert.fail("timed out waiting for expected receipt state");
}

for (const mode of ["late-success", "not-submitted", "unverifiable", "running", "foreign-job", "gateway-archived", "parked-gateway-archived"] as const) {
    test(`live receipt sweep: ${mode} without restart or duplicate POST`, async t => {
        const data = mkdtempSync(join(tmpdir(), "h3-live-"));
        const db = new BackendDatabase(join(data, "tasks.sqlite")), stores = createStores(db);
        let requestId = "", outcome = "pending", jobState = "completed", base = "", jobs = 0;
        const calls: string[] = [];
        const gate = createServer((req, res) => {
            const url = req.url!;
            calls.push(req.method + " " + url);
            const json = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
            if (url.startsWith("/v1/models/")) return json({ id: "custom/video.json", workflow_revision: revision });
            if (req.method === "POST" && url === "/v1/videos/pinned") {
                req.resume(); jobs++;
                requestId = String(req.headers["x-canvas-video-request-id"]);
                if (mode === "gateway-archived") { jobState = "gateway-archived"; return json({ id: "original", workflow_revision: revision }, 202); }
                return json({ error: "lost response" }, 503);
            }
            if (url === "/v1/video-submissions/" + requestId) return json({ object: "canvas.video_submission.v1", request_id: requestId,
                model: "custom/video.json", workflow_revision: revision, outcome,
                ...(outcome === "accepted" ? { task_id: "original" } : {}) });
            if (url === "/v1/videos/original" && jobState === "gateway-archived") return json({ id: "original", status: "failed", error: { code: "tela_observation_archived", message: "operator offline" } });
            if (url === "/v1/videos/original") return json({ id: jobState === "foreign" ? "different-job" : "original", status: jobState === "foreign" ? "completed" : jobState,
                media: [{ url: base + "/media.mp4", mime_type: "video/mp4" }] });
            if (url === "/media.mp4") { res.writeHead(200, { "content-type": "video/mp4" }); return res.end(mp4); }
            return json({ error: "unexpected" }, 404);
        });
        gate.listen(0, "127.0.0.1"); await once(gate, "listening");
        base = "http://127.0.0.1:" + (gate.address() as { port: number }).port;
        let stop: (() => void) | undefined;
        t.after(async () => { stop?.(); gate.closeAllConnections(); await new Promise<void>(r => gate.close(() => r())); db.close(); rmSync(data, { recursive: true, force: true }); });
        const dispatcher = new CanvasVideoDispatcher(stores, {} as never, {} as never);
        const runner = new CanvasH3Runner(stores, new BackendEventBus(), dispatcher);
        const parent = () => stores.tasks.get("parent")!;
        const child = () => stores.tasks.get(String(parent().result?.currentChildTaskId))!;
        const clip = () => (stores.projects.get("p")!.nodes[0].metadata as { segments: Array<Record<string, unknown>> }).segments[0];
        stores.settings.set("ai.config", { channels: [{ id: "test", kind: "api", baseUrl: base }] });
        stores.settings.set("plugin:minimax-h3:defaults:v1", { selectedVideoModel: "test::custom/video.json", selectedVideoModelEnabled: true });
        db.createCanvasProject({ id: "p", nodes: [{ id: "n", type: "minimax-h3", metadata: { segments: [{ id: "s", mode: "t2v", prompt: "bell in wind", duration: 4 }] } }], connections: [] });
        runner.start({ projectId: "p", nodeId: "n", segmentId: "s" }, "parent");
        if (mode === "gateway-archived") {
            await until(() => parent().result?.phase === VIDEO_RECEIPT_ARCHIVED_PHASE);
            assert.equal(clip().runtimeTaskId, "");
            assert.equal(child().result?.submissionReviewDisposition, "archived_unverified");
            const events = stores.tasks.events(child().id);
            assert.equal(events.some(e => e.type === "submission_not_submitted" || e.type === "engine_terminal_observed"), false);
            assert.ok(events.some(e => e.type === "submission_review_archived" && e.payload.engineTaskId === "original" && e.payload.code === "tela_observation_archived"));
            assert.deepEqual(calls.filter(c => c.startsWith("POST ")), ["POST /api/local-engines/calls/batch-hold", "POST /v1/videos/pinned"]);
            assert.equal(jobs, 1);
            return;
        }
        await until(() => parent().result?.phase === "awaiting_submission_reconciliation");
        const before = calls.length;
        if (mode === "foreign-job") { outcome = "accepted"; jobState = "foreign"; }
        stop = runner.startOrphanSweep(25);
        await until(() => Number(child().result?.submissionReviewAttempts) >= 1);
        if (mode === "late-success" || mode === "running") outcome = "accepted";
        if (mode === "running") {
            jobState = "in_progress";
            await until(() => child().status === "running");
            await pause(180); // many sweep ticks, exact live job must not consume the miss budget
            assert.equal(child().status, "running");
            assert.ok(!child().result?.submissionReviewAttempts);
            jobState = "completed";
        }
        if (mode === "parked-gateway-archived") {
            outcome = "accepted"; jobState = "gateway-archived";
            await until(() => parent().result?.phase === VIDEO_RECEIPT_ARCHIVED_PHASE);
            assert.equal(clip().runtimeTaskId, "");
            assert.ok(stores.tasks.events(child().id).some(e => e.type === "submission_review_archived" && e.payload.code === "tela_observation_archived"));
            assert.equal(stores.tasks.events(child().id).some(e => e.type === "engine_terminal_observed"), false);
            assert.equal(jobs, 1);
            return;
        }
        if (mode === "not-submitted") outcome = "not_submitted";
        if (mode === "unverifiable" || mode === "foreign-job") {
            await until(() => parent().result?.phase === VIDEO_RECEIPT_ARCHIVED_PHASE);
            assert.equal(child().result?.submissionReviewAttempts, 3);
            assert.equal(child().result?.submissionReviewDisposition, "archived_unverified");
            assert.equal(parent().result?.archivedSubmissionChildTaskId, child().id);
            assert.deepEqual(parent().result?.submissionReviewArchivedClip, { nodeId: "n", segmentId: "s" });
            assert.equal(stores.tasks.events(child().id).some(e => e.type === "submission_not_submitted"), false);
            assert.equal(videoSubmissionNeedsReconciliation(child(), stores.tasks.events(child().id)), false);
            assert.equal(clip().runtimeTaskId, "");
            const count = calls.length; await pause(100); assert.equal(calls.length, count);
            assert.equal(calls.filter(c => c === "GET /media.mp4").length, 0);
            // An intentional history recovery after a different take was selected
            // may recover the old file and log only; it must not reselect it.
            stores.projects.applyOperations("p", undefined, [{ type: "update_h3_segment", nodeId: "n", segmentId: "s",
                patch: { result: "new-take", resultStorageKey: "new-selection", status: "success" } }], { runtimeWrite: true });
            const selected = structuredClone(clip());
            outcome = "accepted"; jobState = "completed";
            await runner.reclaim("parent");
            await until(() => child().status === "succeeded");
            assert.equal(parent().result?.phase, VIDEO_RECEIPT_ARCHIVED_PHASE);
            assert.deepEqual(clip(), selected);
            const key = String((child().result!.media as Array<{ storageKey: string }>)[0].storageKey);
            assert.ok(stores.media.meta(key));
            assert.equal(stores.logs.list({ runtimeTaskId: child().id })[0]?.outputs?.[0]?.storageKey, key);
        } else if (mode === "not-submitted") {
            await until(() => parent().result?.phase === "submission_not_submitted");
            assert.equal(child().status, "failed"); assert.equal(clip().runtimeTaskId, "");
            assert.ok(stores.tasks.events(child().id).some(e => e.type === "submission_not_submitted"));
        } else {
            await until(() => parent().status === "succeeded");
            assert.equal(child().status, "succeeded"); assert.equal(clip().status, "success");
            assert.ok(stores.media.meta(String(clip().resultStorageKey)));
        }
        assert.ok(calls.slice(before).every(c => c.startsWith("GET ")));
        assert.equal(jobs, 1);
        assert.equal(db.listTasks({ kind: "canvas-video" }).length, 1);
    });
}

test("legacy missing receipt and old cancelled jobs release without reopening or posting", async t => {
    const db = new BackendDatabase(":memory:"); t.after(() => db.close());
    const stores = createStores(db), dispatcher = new CanvasVideoDispatcher(stores, {} as never, {} as never);
    const runner = new CanvasH3Runner(stores, new BackendEventBus(), dispatcher);
    const base = "https://test.invalid", model = "channel::custom/video.json";
    stores.settings.set("ai.config", { channels: [{ id: "channel", kind: "api", baseUrl: base }] });
    for (const id of ["no-identity", "stopped-unprovable", "stopped-completed", "stopped-active"]) {
        db.createTask(id, "canvas-video", { model }, {});
        const cancelled = id.startsWith("stopped");
        db.updateTask(id, { status: cancelled ? "cancelled" : "failed", error: "ENGINE_VIDEO_STATUS_UNVERIFIED: old stop" });
        if (cancelled) db.addTaskEvent(id, "engine_submitted", { baseUrl: base, model, engineTaskId: id });
        db.db.prepare("UPDATE tasks SET updated_at = '2020-01-01T00:00:00Z' WHERE id=?").run(id);
    }
    const calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname, id = path.split("/").pop()!;
        calls.push((init?.method || "GET") + " " + path);
        if (id === "stopped-unprovable") return Response.json({ error: "missing" }, { status: 404 });
        return Response.json({ id, status: id === "stopped-active" ? "in_progress" : "completed" });
    });
    const stop = runner.startOrphanSweep(15); t.after(stop);
    await until(() => stores.tasks.get("stopped-unprovable")!.result?.submissionReviewDisposition === "archived_unverified");
    assert.equal(stores.tasks.get("no-identity")?.result?.submissionReviewDisposition, "archived_unverified");
    assert.equal(stores.tasks.get("stopped-completed")?.result?.originalEngineStatus, "succeeded");
    for (const id of ["stopped-unprovable", "stopped-completed", "stopped-active"]) {
        const row = stores.tasks.get(id)!;
        assert.equal(row.status, "cancelled");
        assert.equal(videoSubmissionNeedsReconciliation(row, stores.tasks.events(id)), id === "stopped-active");
        assert.equal(stores.tasks.events(id).some(e => e.type === "status:running"), false);
    }
    assert.ok(calls.length && calls.every(c => c.startsWith("GET /v1/videos/stopped-")));
});

test("a missing or foreign child releases only its parked parent and never issues HTTP", async t => {
    const db = new BackendDatabase(":memory:"); t.after(() => db.close());
    const stores = createStores(db), dispatcher = new CanvasVideoDispatcher(stores, {} as never, {} as never);
    const runner = new CanvasH3Runner(stores, new BackendEventBus(), dispatcher);
    let http = 0;
    t.mock.method(globalThis, "fetch", async () => { http++; throw Error("must not contact an unbound engine"); });
    const foreign = db.createTask("foreign", "canvas-video", {}, { parentTaskId: "someone-else" });
    for (const pointer of ["missing", "foreign"]) {
        const id = "parent-" + pointer;
        db.createTask(id, "canvas-h3-run", { projectId: "p", nodeId: "n" }, {});
        db.updateTask(id, { status: "failed", result: { submissionReviewChildTaskId: pointer, phase: "awaiting_submission_reconciliation" } });
        db.addTaskEvent(id, "child_intent", { childTaskId: pointer, nodeId: "n", segmentId: "s" });
    }
    const stop = runner.startOrphanSweep(15); t.after(stop);
    await until(() => ["missing", "foreign"].every(p => db.getTask("parent-" + p)?.result?.phase === VIDEO_RECEIPT_ARCHIVED_PHASE));
    assert.equal(http, 0); assert.deepEqual(db.getTask("foreign"), foreign);
    assert.deepEqual(db.getTask("parent-missing")?.result?.submissionReviewArchivedClip, { nodeId: "n", segmentId: "s" });
});

test("successful upstream media receipt survives import failure and later engine archival across SQLite restart", async t => {
    const data = mkdtempSync(join(tmpdir(), "h3-import-restart-"));
    const path = join(data, "tasks.sqlite");
    let db = new BackendDatabase(path), stores = createStores(db);
    let downloads = 0, posts = 0, polls = 0, archived = false, base = "";
    const gate = createServer((req, res) => {
        const json = (body: unknown, status = 200) => { res.writeHead(status, {"content-type":"application/json"}); res.end(JSON.stringify(body)); };
        if (req.method === "POST") { posts++; return json({error:"unexpected submission"},500); }
        if (req.url === "/v1/videos/original") {
            polls++;
            return archived ? json({id:"original",status:"failed",error:{code:"tela_observation_archived"}})
                : json({id:"original",status:"completed",media:[{url:base+"/media.mp4",mime_type:"video/mp4"}]});
        }
        if (req.url === "/media.mp4") {
            downloads++;
            if (downloads === 1) return json({error:"temporary storage outage"},503);
            res.writeHead(200,{"content-type":"video/mp4"}); return res.end(mp4);
        }
        return json({error:"unexpected"},404);
    });
    gate.listen(0,"127.0.0.1"); await once(gate,"listening");
    base = "http://127.0.0.1:"+(gate.address() as {port:number}).port;
    t.after(async () => { gate.closeAllConnections(); await new Promise<void>(r=>gate.close(()=>r())); db.close(); rmSync(data,{recursive:true,force:true}); });
    const model = "test::custom/video.json";
    stores.settings.set("ai.config",{channels:[{id:"test",kind:"api",baseUrl:base}]});
    stores.tasks.create("original-local","canvas-video",{model,prompt:"test"},{});
    stores.tasks.update("original-local",{status:"running"});
    stores.tasks.addEvent("original-local","engine_submitted",{model,baseUrl:base,channelId:"test",engineTaskId:"original"});
    let dispatcher = new CanvasVideoDispatcher(stores,{} as never,{} as never);
    dispatcher.resume(stores.tasks.get("original-local")!);
    await until(()=>stores.tasks.get("original-local")?.status==="failed");
    const old = stores.tasks.get("original-local")!;
    assert.match(old.error||"",/原引擎视频已完成/);
    assert.ok(videoSubmissionNeedsReconciliation(old,stores.tasks.events(old.id)));
    assert.throws(()=>dispatcher.retry(old), /原执行引擎/);
    assert.equal(downloads,1);
    const terminal = stores.tasks.events(old.id).findLast(e=>e.type==="engine_terminal_observed");
    assert.deepEqual(terminal?.payload.media,[{url:base+"/media.mp4",mime_type:"video/mp4"}]);
    await pause(20); // allow observer-finally cleanup before closing SQLite
    db.close(); db = new BackendDatabase(path); stores = createStores(db);
    dispatcher = new CanvasVideoDispatcher(stores,{} as never,{} as never);
    archived = true;
    await dispatcher.restoreParked(stores.tasks.get(old.id)!,true);
    await until(()=>stores.tasks.get(old.id)?.status==="succeeded");
    assert.equal(posts,0);
    assert.equal(polls,1,"persisted success descriptor avoids expired observer");
    assert.equal(downloads,2);
    const media = stores.tasks.get(old.id)?.result?.media as Array<{storageKey:string}>;
    assert.ok(stores.media.meta(media[0].storageKey));
});

test("legacy matching success without a saved artifact URL is never demoted by later gateway archival or a restart gap", async t => {
    const db = new BackendDatabase(":memory:"); t.after(()=>db.close());
    const stores=createStores(db), dispatcher=new CanvasVideoDispatcher(stores,{} as never,{} as never);
    const model="test::custom/video.json", base="https://original.invalid";
    stores.settings.set("ai.config",{channels:[{id:"test",kind:"api",baseUrl:base}]});
    stores.tasks.create("old","canvas-video",{model},{});
    stores.tasks.update("old",{status:"failed"});
    stores.tasks.addEvent("old","engine_submitted",{model,baseUrl:base,engineTaskId:"original"});
    stores.tasks.addEvent("old","engine_terminal_observed",{engineTaskId:"original",status:"succeeded"});
    t.mock.method(globalThis,"fetch",async (url:string,init?:RequestInit)=>{
        assert.equal(url,base+"/v1/videos/original"); assert.equal(init?.method||"GET","GET");
        return Response.json({id:"original",status:"failed",error:{code:"tela_observation_archived"}});
    });
    for(let i=0;i<5;i++) await dispatcher.restoreParked(stores.tasks.get("old")!,true);
    assert.ok(videoSubmissionNeedsReconciliation(stores.tasks.get("old")!,stores.tasks.events("old")));
    assert.equal(stores.tasks.get("old")?.result?.submissionReviewDisposition,undefined);
    assert.equal(stores.tasks.get("old")?.result?.submissionReviewAttempts,undefined);
    assert.throws(()=>dispatcher.retry(stores.tasks.get("old")!),/不会重新提交/);
});

test("gateway confirmed archive-pending receipt parks the Clip and never authorizes another generation", async t=>{
    const db=new BackendDatabase(":memory:");t.after(()=>db.close());
    const stores=createStores(db), dispatcher=new CanvasVideoDispatcher(stores,{} as never,{} as never);
    const base="https://gateway.invalid", model="test::custom/video.json";
    stores.settings.set("ai.config",{channels:[{id:"test",kind:"api",baseUrl:base}]});
    stores.tasks.create("await-archive","canvas-video",{model,prompt:"fixture"},{});
    stores.tasks.update("await-archive",{status:"running"});
    stores.tasks.addEvent("await-archive","engine_submitted",{model,baseUrl:base,channelId:"test",engineTaskId:"remote"});
    let state="generation_archive_pending", posts=0;
    t.mock.method(globalThis,"fetch",async (url:string,init?:RequestInit)=>{
        if(init?.method==="POST"){posts++;assert.equal(url,base+"/api/tasks/remote/reclaim");state="success";return Response.json({id:"remote",status:"failed",error:"原视频已完成，正在取回成片",reclaim:{status:"running",remoteTaskId:"tela-original"}});}
        if(url===base+"/v1/videos/remote")return Response.json(state==="success"?{id:"remote",status:"completed",media:[{url:base+"/media.mp4",mime_type:"video/mp4"}]}:{id:"remote",status:"failed",error:{code:state}});
        assert.equal(url,base+"/media.mp4");return new Response(mp4,{headers:{"content-type":"video/mp4"}});
    });
    dispatcher.resume(stores.tasks.get("await-archive")!);
    await until(()=>stores.tasks.get("await-archive")?.status==="failed");
    let old=stores.tasks.get("await-archive")!;
    assert.ok(videoSubmissionNeedsReconciliation(old,stores.tasks.events(old.id)));
    assert.throws(()=>dispatcher.retry(old),/不会重新提交/);
    state="tela_observation_archived";
    for(let i=0;i<5;i++)await dispatcher.restoreParked(stores.tasks.get(old.id)!,true);
    assert.equal(stores.tasks.get(old.id)?.result?.submissionReviewDisposition,undefined);
    assert.equal(posts,0);
    await dispatcher.reclaim(old.id);
    await until(()=>stores.tasks.get(old.id)?.status==="succeeded");
    assert.equal(posts,1,"only explicit original archive reclaim");
});

test("real HTTP archive recovery separates historical failure from action receipt and preserves success through active recovery", async t => {
    const db = new BackendDatabase(":memory:"), stores = createStores(db);
    const dispatcher = new CanvasVideoDispatcher(stores, {} as never, {} as never);
    let base = "", state = "pending", posts = 0, downloads = 0;
    const calls: string[] = [];
    const gate = createServer((req, res) => {
        const path = req.url!;
        calls.push(req.method + " " + path);
        const json = (value: unknown, status = 200) => { res.writeHead(status, {"content-type":"application/json"}); res.end(JSON.stringify(value)); };
        if (req.method === "POST" && path === "/api/tasks/remote/reclaim") {
            posts++;
            if (state === "foreign") return json({ id: "other", status: "running", reclaim: { status: "running" }});
            if (state === "action-error") return json({ id: "remote", status: "failed", reclaim: { status: "noop", error: "archive rejected" }});
            state = "recovering";
            return json({ id: "remote", status: "failed", error: "old archive failure", reclaim: { status: "running", remoteTaskId: "original-tela" }});
        }
        if (path === "/v1/videos/remote") {
            if (state === "recovering") return json({id:"remote",status:"in_progress"});
            if (state === "success") return json({id:"remote",status:"completed",media:[{url:base+"/media.mp4",mime_type:"video/mp4"}]});
            return json({id:"remote",status:"failed",error:{code:"generation_archive_pending"}});
        }
        if (path === "/media.mp4") { downloads++; res.writeHead(200,{"content-type":"video/mp4"});return res.end(mp4); }
        return json({error:"unexpected route"},404);
    });
    gate.listen(0,"127.0.0.1"); await once(gate,"listening");
    base="http://127.0.0.1:"+(gate.address() as {port:number}).port;
    t.after(async()=>{gate.closeAllConnections();await new Promise<void>(r=>gate.close(()=>r()));db.close();});
    const model="test::custom/video.json";
    stores.settings.set("ai.config",{channels:[{id:"test",kind:"api",baseUrl:base}]});
    stores.tasks.create("old","canvas-video",{model},{});
    stores.tasks.update("old",{status:"failed",result:{engineSubmissionPending:true}});
    stores.tasks.addEvent("old","engine_submitted",{model,baseUrl:base,channelId:"test",engineTaskId:"remote"});
    // A previously confirmed success did not include a downloadable URL.
    stores.tasks.addEvent("old","engine_terminal_observed",{engineTaskId:"remote",status:"succeeded"});
    await dispatcher.restoreParked(stores.tasks.get("old")!,true);
    assert.ok(stores.tasks.events("old").some(e=>e.type==="engine_archive_pending"));
    assert.equal(posts,0);
    state="foreign";
    await assert.rejects(dispatcher.reclaim("old"),/回捞回执与原任务不符/);
    state="action-error";
    await assert.rejects(dispatcher.reclaim("old"),/archive rejected/);
    assert.equal(stores.tasks.events("old").some(e=>e.type==="engine_reclaim"),false);
    state="pending";
    await dispatcher.reclaim("old");
    const receipt=stores.tasks.events("old").findLast(e=>e.type==="engine_reclaim");
    assert.equal(receipt?.payload.status,"running");
    assert.equal(receipt?.payload.remoteTaskId,"original-tela");
    for(let i=0;i<5;i++)await dispatcher.restoreParked(stores.tasks.get("old")!,true);
    assert.equal(stores.tasks.get("old")?.result?.submissionReviewAttempts,undefined);
    assert.equal(stores.tasks.get("old")?.result?.submissionReviewDisposition,undefined);
    assert.throws(()=>dispatcher.retry(stores.tasks.get("old")!),/不会重新提交/);
    state="success";
    await dispatcher.restoreParked(stores.tasks.get("old")!,true);
    await until(()=>stores.tasks.get("old")?.status==="succeeded");
    assert.equal(posts,3);
    assert.equal(downloads,1);
    assert.ok(calls.filter(c=>c.startsWith("POST ")).every(c=>c==="POST /api/tasks/remote/reclaim"));
});

test("cancellation during archive status lookup cannot resurrect the cancelled task", async t => {
    const db=new BackendDatabase(":memory:");t.after(()=>db.close());
    const stores=createStores(db),dispatcher=new CanvasVideoDispatcher(stores,{} as never,{} as never);
    const base="https://gateway.invalid",model="test::custom/video.json";
    stores.settings.set("ai.config",{channels:[{id:"test",kind:"api",baseUrl:base}]});
    stores.tasks.create("old","canvas-video",{model},{});
    stores.tasks.update("old",{status:"running",error:"waiting",result:{engineSubmissionPending:true}});
    stores.tasks.addEvent("old","engine_submitted",{model,baseUrl:base,channelId:"test",engineTaskId:"remote"});
    let release!:()=>void;
    let started!:()=>void;
    const startedPromise=new Promise<void>(r=>started=r), hold=new Promise<void>(r=>release=r);
    t.mock.method(globalThis,"fetch",async (url:string)=>{
        assert.equal(url,base+"/v1/videos/remote");
        started();await hold;
        return Response.json({id:"remote",status:"failed",error:{code:"generation_archive_pending"}});
    });
    const work=dispatcher.restoreParked(stores.tasks.get("old")!,true);
    await startedPromise;
    stores.tasks.update("old",{status:"cancelled"});
    release();
    await work;
    assert.equal(stores.tasks.get("old")?.status,"cancelled");
    assert.equal(stores.tasks.events("old").some(e=>e.type==="engine_archive_pending"),false);
});
