import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import { BackendDatabase } from "../db.js";
import { EpisodeProductionService } from "../drama/production.js";
import { PipelineStore } from "../drama/pipeline-store.js";
import { createStores } from "../stores/index.js";
import { resolveWhisperRuntime } from "../runtime/subtitle-transcribe.js";
import { compressStoredJsonText } from "../json-storage.js";
import { registerDramaPipelineRoutes } from "./drama-pipeline-routes.js";
import type { DramaPipeline } from "../drama/pipeline.js";
import { registerClipDialogueAuditRoutes } from "./clip-dialogue-audit-routes.js";

const fixtureSha = createHash("sha256").update("fixture").digest("hex");

test("explicit Clip audit scopes canonical source, archived take and transcript; polling never starts any job", async t => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "clip-audit-fixture-"));
    const now = new Date().toISOString(), db = new BackendDatabase(path.join(dir, "test.db")), stores = createStores(db);
    const mediaKey = "video:adopted";
    db.upsertCanvasFolder({ id: "drama", name: "Drama", isDrama: true, createdAt: now });
    const node = (id: string, owner: string) => ({ id, type: "minimax-h3:video",
        metadata: { productionOwnerKind: "episode", productionOwnerId: owner,
            segments: [{ id: "physical", productionClipProjection: { targetId: "clip" }, resultStorageKey: mediaKey }] } });
    db.createCanvasProject({ id: "canvas", connections: [], nodes: [node("h3", "ep"), node("other-h3", "foreign")] });
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "Episode", synopsis: "", canvasId: "canvas" });
    const video = path.join(dir, "mock.mp4"); writeFileSync(video, "fixture");
    db.upsertMediaFile({ storageKey: mediaKey, filePath: video, mimeType: "video/mp4", bytes: 7, width: null, height: null,
        durationMs: 2000, createdAt: now, sha256: fixtureSha });
    const source = { shots: [{ id: "s", duration_frames: 48 }], segments: [{ id: "clip", shot_ids: ["s"] }],
        utterances: [{ id: "u", text: "出发", start: { shotId: "s", localFrame: 0 }, end: { shotId: "s", localFrame: 36 } }] };
    const draft = JSON.stringify({ director: { sourceHash: "draft-A", source } });
    db.db.prepare("INSERT INTO episode_productions (episode_id, draft_json, updated_at) VALUES ('ep',?,?)").run(draft, now);
    const app = express(); app.use(express.json());
    let installed = false, workerId = "";
    let invocations = 0;
    registerClipDialogueAuditRoutes(app, new EpisodeProductionService(db, undefined, dir), {
        isExecuting(id) { return id === workerId; },
        start(input, taskId) {
            workerId = taskId; invocations++;
            assert.equal(input.model, path.join(dir, "fixture.pt"), "only pass a local checkpoint path, never request a model by name");
            return stores.tasks.get(taskId) ?? stores.tasks.create(taskId, "subtitle-transcribe", input, {});
        },
    }, () => ({ ok: true, engine: "local-whisper", available: installed, model: "fixture", pythonPath: "", ffmpeg: "", fp16: false,
        maxBytes: 0, maxSeconds: 0, modelPath: installed ? path.join(dir, "fixture.pt") : undefined }));
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    t.after(async () => { await new Promise<void>(r => server.close(() => r())); db.close(); rmSync(dir, { force: true, recursive: true }); });
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/drama/episodes/ep/clips/clip/dialogue-audit`;
    const post = (key: string) => fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ storageKey: key }) });
    const get = (id: string, generationLogId?: string) => fetch(base + "?" + new URLSearchParams({ taskId: id, storageKey: mediaKey, ...(generationLogId === undefined ? {} : { generationLogId }) }));
    const count = () => Number(db.db.prepare("SELECT count(*) n FROM tasks").get()!.n);
    // Pre-alignment transcripts may have dropped the opening silence; they remain historical only.
    const oldDigest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
    const oldId = `clip-audit-v2-${oldDigest(["ep", "clip", mediaKey, fixtureSha])}-${oldDigest(resolveWhisperRuntime())}-${randomUUID()}`;
    stores.tasks.create(oldId, "subtitle-transcribe", { storageKeys: [mediaKey] }, {});
    stores.tasks.update(oldId, { status: "succeeded", result: { transcripts: [{ storageKey: mediaKey, words: [] }] } });
    assert.equal((await get(oldId)).status, 409, "do not report old track-relative timestamps on the Clip clock");
    assert.equal((await post("video:other")).status, 409);
    assert.equal((await get("somebody-elses-task")).status, 409);
    const unavailable = await (await post(mediaKey)).json();
    assert.equal(unavailable.state, "unavailable");
    assert.equal(unavailable.sourceHash, "draft-A");
    assert.equal(unavailable.storageKey, mediaKey);
    assert.deepEqual(unavailable.plan, [{ id: "u", shotId: "s", text: "出发", expectedStart: 0, expectedEnd: 1.5,
        shotStart: 0, shotEnd: 2, crossBoundary: false }], "formal lines remain reviewable without the local model");
    assert.equal(count(), 1);
    installed = true;
    const pending = await (await post(mediaKey)).json();
    assert.equal(pending.state, "pending", JSON.stringify(pending));
    assert.deepEqual(pending.plan, unavailable.plan, "no need to wait for the worker to listen");
    assert.equal((await (await post(mediaKey)).json()).taskId, pending.taskId);
    assert.equal((await (await get(pending.taskId)).json()).state, "pending");
    assert.equal(invocations, 1, "reopening the review must not start another local process");
    workerId = ""; // Simulate a server restart with the durable task still queued.
    assert.equal((await (await get(pending.taskId)).json()).state, "unavailable");
    assert.equal((await (await post(mediaKey)).json()).taskId, pending.taskId);
    stores.tasks.update(pending.taskId, { status: "failed", error: "fixture ASR unavailable" });
    workerId = "";
    assert.equal((await (await get(pending.taskId)).json()).message, "fixture ASR unavailable");
    assert.equal(count(), 2);
    const next = await (await post(mediaKey)).json();
    assert.notEqual(next.taskId, pending.taskId, "only an explicit request may retry failed local transcription");
    const transcript = { storageKey: mediaKey, mediaSha256: fixtureSha, durationSeconds: 2, words: [{ word: "出发", start: 0.1, end: 1, probability: 0.99 }], noSpeechProbability: 0.02 };
    stores.tasks.update(next.taskId, { status: "succeeded", result: { transcripts: [transcript] } });
    const result = await (await get(next.taskId)).json();
    assert.equal(result.revision, 0, "the receipt identifies even a stored draft with revision zero");
    assert.equal(result.sourceHash, "draft-A");
    assert.equal(result.report.status, "matched");
    assert.equal(result.report.lines[0].id, "u");
    assert.equal(result.verifiedSha256,fixtureSha);
    assert.equal(result.taskId,next.taskId);
    assert.match(result.reviewBasis,/^[a-f0-9]{64}$/);
    assert.equal(result.report.assessment.humanListening,false);
    installed = false;
    assert.equal((await (await post(mediaKey)).json()).state, "ready", "reuse an existing successful local transcript without probing Whisper");
    writeFileSync(video, "replace"); // equal byte length, unchanged DB metadata
    const replaced = await (await get(next.taskId)).json();
    assert.equal(replaced.state, "unavailable");
    assert.equal(replaced.reason, "archive_changed");
    assert.match(replaced.message, /归档字节/);
    assert.equal((await (await post(mediaKey)).json()).state, "unavailable");
    writeFileSync(video, "fixture");
    assert.equal((await (await get(next.taskId)).json()).report.status, "matched");
    assert.equal(count(), 3);
    const updatedSource = { ...source, utterances: [{ ...source.utterances[0], text: "等等" }] };
    db.db.prepare("UPDATE episode_productions SET revision=revision+1, draft_json=? WHERE episode_id='ep'")
        .run(JSON.stringify({ director: { sourceHash: "draft-B", source: updatedSource } }));
    const changed = await (await get(next.taskId)).json();
    assert.equal(changed.sourceHash, "draft-B");
    assert.equal(changed.report.lines[0].status, "suspected_omission");
    assert.equal(changed.revision, 1);
    const beforeReopen = invocations;
    const reopened = await (await post(mediaKey)).json();
    assert.equal(reopened.report.lines[0].text, "等等", "reopening the same archived take compares the current formal draft");
    assert.equal(reopened.revision, changed.revision);
    assert.equal(invocations, beforeReopen);
    db.db.prepare("UPDATE episode_productions SET revision=revision+1, draft_json=? WHERE episode_id='ep'")
        .run(JSON.stringify({ director: { source: updatedSource } }));
    const legacy = await (await get(next.taskId)).json();
    assert.equal(legacy.sourceHash ?? null, null);
    assert.equal(legacy.revision, 2, "a hashless draft can still bind evidence to the same stored revision");
    db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id='ep'").run(draft);
    db.db.prepare("UPDATE canvas_nodes SET node_json=json_set(node_json,'$.metadata.segments[0].generationLogId','new-take-same-media') WHERE node_id='h3'").run();
    assert.equal((await get(next.taskId, "")).status, 409, "same media key cannot make the previous take current");
    assert.equal((await (await get(next.taskId, "new-take-same-media")).json()).generationLogId, "new-take-same-media");
    assert.equal(count(), 3, "the same audio bytes still reuse the existing transcript");
    // The same reviewed audio must be reconsidered against an edited silent plan;
    // absence of planned dialogue can no longer bypass the transcript.
    db.db.prepare("UPDATE episode_productions SET revision=revision+1, draft_json=? WHERE episode_id='ep'")
        .run(JSON.stringify({ director: { sourceHash:"draft-silent", source: {...source, utterances: []} } }));
    const unexpected = await (await post(mediaKey)).json();
    assert.equal(unexpected.state, "ready");
    assert.equal(unexpected.report.status, "review");
    assert.equal(unexpected.report.lines.length, 0);
    assert.deepEqual(unexpected.report.unmatchedSpeech, [{start:0.1,end:1,text:"出发"}]);
    assert.equal(invocations, beforeReopen);
    const humanReview=(body:unknown)=>fetch(base+"/review",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
    const decision={taskId:unexpected.taskId,reviewBasis:unexpected.reviewBasis,issueId:unexpected.report.issues[0].id,decision:"confirmed",operationId:"listen-single"};
    assert.equal((await humanReview({...decision,reviewBasis:result.reviewBasis})).status,409);
    const saved=await (await humanReview(decision)).json();
    assert.equal(saved.receipt.source,"human_listening_review");
    const reviewed=await (await post(mediaKey)).json();
    assert.equal(reviewed.report.issues[0].certainty,"suspected","ASR certainty stays separate from the operator's decision");
    assert.equal(reviewed.report.issues[0].reviewed.decision,"confirmed");
    assert.equal(reviewed.report.assessment.humanListening,true);
    assert.equal(reviewed.report.assessment.listenedIssueCount,1);
    assert.equal(reviewed.report.assessment.allIssuesReviewed,true);
    assert.equal((await (await humanReview(decision)).json()).replayed,true);
    assert.equal((await humanReview({...decision,decision:"false_positive"})).status,409);
    assert.equal(invocations,beforeReopen,"human listening cannot create another ASR job");
    db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id='ep'").run(draft);
    assert.equal((await humanReview(decision)).status,409,"old review cannot attach to changed formal words");
    db.db.prepare("UPDATE canvas_nodes SET node_json=json_set(node_json,'$.metadata.segments[0].resultStorageKey','video:replacement') WHERE node_id='h3'").run();
    assert.equal((await get(next.taskId)).status, 409, "a late result must never appear against another selected take");
    assert.equal(db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id='ep'").get()?.draft_json, draft);
    assert.equal(db.db.prepare("SELECT COUNT(*) n FROM tasks WHERE kind<>'subtitle-transcribe'").get()?.n, 0);
});

test("episode dialogue audit starts one batch transcription for all archived takes and returns per-clip reports", async t => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "episode-audit-fixture-"));
    const now = new Date().toISOString(), db = new BackendDatabase(path.join(dir, "test.db")), stores = createStores(db);
    const keys = ["video:clip-1", "video:clip-2"];
    db.upsertCanvasFolder({ id: "drama", name: "Drama", isDrama: true, createdAt: now });
    const node = { id: "h3", type: "minimax-h3:video", metadata: { productionOwnerKind: "episode", productionOwnerId: "ep",
        segments: keys.map((storageKey, index) => ({ id: `clip-${index + 1}`, productionClipProjection: { targetId: `clip-${index + 1}` }, duration: 2, resultStorageKey: storageKey })) } };
    db.createCanvasProject({ id: "canvas", connections: [], nodes: [node] });
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "Episode", synopsis: "", canvasId: "canvas" });
    for (const [index, storageKey] of keys.entries()) {
        const video = path.join(dir, `mock-${index}.mp4`); writeFileSync(video, "fixture");
        db.upsertMediaFile({ storageKey, filePath: video, mimeType: "video/mp4", bytes: 7, width: null, height: null,
            durationMs: 2000, createdAt: now, sha256: fixtureSha });
    }
    const source = { shots: [{ id: "s1", duration_frames: 48 }, { id: "s2", duration_frames: 48 }],
        segments: [{ id: "clip-1", shot_ids: ["s1"] }, { id: "clip-2", shot_ids: ["s2"] }],
        utterances: [
            { id: "u1", text: "出发", start: { shotId: "s1", localFrame: 0 }, end: { shotId: "s1", localFrame: 36 } },
            { id: "u2", text: "等等", start: { shotId: "s2", localFrame: 0 }, end: { shotId: "s2", localFrame: 36 } },
        ] };
    db.db.prepare("INSERT INTO episode_productions (episode_id, draft_json, updated_at) VALUES ('ep',?,?)")
        .run(JSON.stringify({ director: { sourceHash: "draft-A", source } }), now);
    const app = express(); app.use(express.json());
    let workerId = "", invocations = 0, submittedKeys: string[] = [];
    registerClipDialogueAuditRoutes(app, new EpisodeProductionService(db, undefined, dir), {
        isExecuting(id) { return id === workerId; },
        start(input, taskId) {
            workerId = taskId; invocations++; submittedKeys = [...input.storageKeys];
            assert.equal(input.model, path.join(dir, "fixture.pt"));
            return stores.tasks.get(taskId) ?? stores.tasks.create(taskId, "subtitle-transcribe", input, {});
        },
    }, () => ({ ok: true, engine: "local-whisper", available: true, model: "fixture", pythonPath: "", ffmpeg: "", fp16: false,
        maxBytes: 0, maxSeconds: 0, modelPath: path.join(dir, "fixture.pt") }));
    const repairs: string[][] = [];
    let onPreflight: (()=>void) | undefined;
    registerDramaPipelineRoutes(app,{async generateSegments(dramaId:string,episodeId:string,ids:string[],delivery:unknown,guard?:()=>void) {
        assert.equal(dramaId,"drama"); assert.equal(episodeId,"ep"); assert.equal(delivery,undefined);
        onPreflight?.(); guard?.(); repairs.push(ids); return {requested:ids.length,created:1,reused:0};
    }} as unknown as DramaPipeline,db);
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    t.after(async () => { await new Promise<void>(r => server.close(() => r())); db.close(); rmSync(dir, { force: true, recursive: true }); });
    const root = `http://127.0.0.1:${(server.address() as {port:number}).port}`;
    const base = root + "/drama/episodes/ep/dialogue-audit";
    const post = (body: unknown = {}) => fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const get = (taskId: string) => fetch(base + "?" + new URLSearchParams({ taskId }));
    writeFileSync(path.join(dir, "mock-0.mp4"), "replace");
    const corruptStart = await (await post()).json();
    assert.equal(corruptStart.state, "unavailable");
    assert.equal(corruptStart.segments[0].reason, "archive_changed");
    assert.equal(invocations, 0);
    writeFileSync(path.join(dir, "mock-0.mp4"), "fixture");
    const [pending, duplicate] = await Promise.all([post().then(r=>r.json()),post().then(r=>r.json())]);
    assert.equal(duplicate.taskId, pending.taskId);
    assert.equal(pending.state, "pending");
    assert.equal(pending.total, 2);
    assert.deepEqual(submittedKeys, keys, "all takes share a single batch transcription");
    assert.equal(invocations, 1);
    assert.equal((await (await get(pending.taskId)).json()).state, "pending");
    assert.equal(invocations, 1, "polling never starts another task");
    assert.equal((await (await fetch(base + "?taskId=" + pending.taskId.replace("clip-audit-episode-v3", "forged"))).json()).ok, false);
    stores.tasks.update(pending.taskId, { status: "succeeded", progress: 1, result: { transcripts: [
        { storageKey: keys[0], mediaSha256: fixtureSha, durationSeconds: 2, words: [{ word: "出发", start: 0.1, end: 1, probability: 0.99 }], noSpeechProbability: 0.02 },
        { storageKey: keys[1], mediaSha256: fixtureSha, durationSeconds: 2, words: [], noSpeechProbability: 0.9 },
    ] } });
    const done = await (await get(pending.taskId)).json();
    assert.equal(done.state, "ready");
    assert.equal(done.segments.length, 2);
    assert.equal(done.segments[0].report.status, "matched");
    assert.equal(done.segments[0].verifiedSha256,fixtureSha);
    assert.match(done.segments[0].reviewBasis,/^[0-9a-f]{64}$/);
    assert.equal(done.segments[0].report.assessment.state,"asr_matched");
    assert.equal(done.segments[1].report.status, "inconclusive", "no-speech clips stay inconclusive instead of accusing an omission");
    assert.equal(done.segments[0].repairEvidence,undefined);
    assert.equal(done.segments[1].repairEvidence,undefined,"inconclusive alone cannot authorize paid generation");
    stores.tasks.update(pending.taskId,{result:{transcripts:[
        {storageKey:keys[0],mediaSha256:fixtureSha,durationSeconds:2,words:[{word:"出发",start:0.1,end:1,probability:0.99}],noSpeechProbability:0.02},
        {storageKey:keys[1],mediaSha256:fixtureSha,durationSeconds:2,words:[{word:"完全错词",start:0.1,end:1,probability:0.99}],noSpeechProbability:0.02}
    ]}});
    const issue=await (await get(pending.taskId)).json();
    const evidence=issue.segments[1].repairEvidence;
    assert.ok(evidence,JSON.stringify(issue));
    const repair=(segmentIds:string[]=["clip-2"],dialogueRepair=evidence,dramaId="drama")=>fetch(root+"/drama/"+dramaId+"/pipeline/segments/generate",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({episodeId:"ep",segmentIds,dialogueRepair})});
    assert.equal((await repair(["clip-1","clip-2"])).status,400);
    assert.equal((await repair(["clip-1"])).status,400);
    assert.equal((await repair(["clip-2"],evidence,"foreign")).status,400);
    const originalDraft=db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id='ep'").get()!.draft_json;
    onPreflight=()=>{db.db.prepare("UPDATE episode_productions SET revision=revision+1 WHERE episode_id='ep'").run()};
    assert.equal((await repair()).status,400);
    assert.equal(repairs.length,0);
    db.db.prepare("UPDATE episode_productions SET revision=0 WHERE episode_id='ep'").run();
    onPreflight=undefined;
    writeFileSync(path.join(dir,"mock-1.mp4"),"replace");
    assert.equal((await repair()).status,400);
    writeFileSync(path.join(dir,"mock-1.mp4"),"fixture");
    assert.equal((await repair()).status,200);
    assert.deepEqual(repairs,[["clip-2"]],"only the selected formal Clip is submitted");
    assert.equal(db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id='ep'").get()!.draft_json,originalDraft);
    assert.equal(invocations,1,"repair does not re-run ASR");
    const mark=(body:unknown)=>fetch(root+"/drama/episodes/ep/clips/clip-2/dialogue-audit/review",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
    const segment=issue.segments[1];
    const decisions=segment.report.issues.filter((item:any)=>item.certainty!=="insufficient").map((item:any,i:number)=>({
        taskId:pending.taskId,reviewBasis:segment.reviewBasis,issueId:item.id,decision:"false_positive",operationId:"listen-episode-"+i,
    }));
    assert.ok(decisions.length);
    assert.equal((await mark({...decisions[0],issueId:"0".repeat(32)})).status,409);
    writeFileSync(path.join(dir,"mock-1.mp4"),"replace");
    assert.equal((await mark(decisions[0])).status,409);
    writeFileSync(path.join(dir,"mock-1.mp4"),"fixture");
    // A same target/media from another episode scope is not a valid transcript receipt.
    const foreignId=pending.taskId.replace(/(clip-audit-episode-v3-)[a-f0-9]{32}/,"$1"+"f".repeat(32));
    const task=stores.tasks.get(pending.taskId)!;
    stores.tasks.create(foreignId,"subtitle-transcribe",task.input,task.params);
    stores.tasks.update(foreignId,{status:"succeeded",result:task.result});
    assert.equal((await mark({...decisions[0],taskId:foreignId})).status,409);
    for(const decision of decisions)assert.equal((await mark(decision)).status,200);
    const listened=await (await get(pending.taskId)).json();
    assert.equal(listened.segments[1].report.assessment.humanListening,true);
    assert.equal(listened.segments[1].report.assessment.listenedIssueCount,decisions.length);
    assert.equal(listened.segments[1].repairEvidence,undefined,"false positives do not grant repair evidence");
    assert.equal((await repair()).status,400,"a previous paid repair token cannot survive the newly recorded listening decisions");
    assert.deepEqual(repairs,[["clip-2"]],"recording a listening decision is never a paid repair operation");
    assert.equal(invocations,1);
    stores.tasks.update(pending.taskId,{result:{transcripts:[
        {storageKey:keys[0],mediaSha256:fixtureSha,durationSeconds:2,words:[{word:"出发",start:0.1,end:1,probability:0.99}],noSpeechProbability:0.02},
        {storageKey:keys[1],mediaSha256:fixtureSha,durationSeconds:2,words:[],noSpeechProbability:0.9}
    ]}});

    writeFileSync(path.join(dir,"mock-0.mp4"),"replace");
    const corrupt = await (await get(pending.taskId)).json();
    assert.equal(corrupt.segments[0].reason, "archive_changed");
    assert.equal(corrupt.segments[0].report, undefined);
    assert.equal(corrupt.segments[0].verifiedSha256,undefined);
    assert.equal(corrupt.segments[1].report.assessment.humanListening,false,"changed transcript cannot inherit old decisions");
    assert.equal(corrupt.segments[1].report.status, "inconclusive");
    assert.equal(corrupt.completed, 1);
    writeFileSync(path.join(dir,"mock-0.mp4"),"fixture");
    assert.equal((await (await post()).json()).state, "ready", "reopening reuses the completed batch");
    assert.equal(invocations, 1);
    const subset = await (await post({ entries: [{ targetId: "clip-1", storageKey: keys[0], generationLogId: "" }] })).json();
    assert.deepEqual(submittedKeys, [keys[0]]);
    stores.tasks.update(subset.taskId, { status: "running", progress: 0.9 });
    const polled = await (await get(subset.taskId)).json();
    assert.equal(polled.total, 2);
    assert.equal(polled.eligible, 1);
    assert.equal(polled.completed, 0);
    assert.equal(polled.segments[1].reason, "not_requested");
    stores.tasks.update(subset.taskId, { status: "succeeded", result: { transcripts: [] } });
    const incomplete = await (await get(subset.taskId)).json();
    assert.equal(incomplete.completed, 0);
    assert.equal(incomplete.segments[0].reason, "missing_transcript");
    assert.equal((await post({ entries: [{ targetId: "clip-1", storageKey: keys[1] }] })).status, 409);
    // Separate final MP4 receipt; timestamps of the second line must be on its final-video clock.
    const finalKey = "video:final", finalFile = path.join(dir, "final.mp4");
    writeFileSync(finalFile, "fixture");
    db.upsertMediaFile({ storageKey: finalKey, filePath: finalFile, mimeType: "video/mp4", bytes: 7, width: 640, height: 480,
        durationMs: 4000, createdAt: now, sha256: fixtureSha });
    stores.tasks.create("concat-final", "video-concat", { videos: keys, durations: [2, 2] }, { layout: "sequence" });
    stores.tasks.update("concat-final", { status: "succeeded", result: { media: { storageKey: finalKey } } });
    const finalResource = { storageKey: finalKey, taskId: "concat-final", clipManifest: { version: 1, clips: keys.map((storageKey, i) => ({
        targetId: "clip-" + (i + 1), nodeId: "h3", segmentId: "clip-" + (i + 1), storageKey, duration: 2, generationLogId: "",
    })) } };
    db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id='ep'")
        .run(JSON.stringify({ director: { sourceHash: "draft-A", source, workflow: { finalResource } } }));
    db.setEpisodeFinalResource("ep", { storageKey: finalKey, stale: false });
    const finalBase = base.replace("/dialogue-audit", "/final-dialogue-audit");
    stores.tasks.update("concat-final",{result:{media:{storageKey:finalKey},technicalVerification:{hasAudio:true,durationMs:4000,sha256:fixtureSha,width:640,height:480,videoDurationMs:4000,audioDurationMs:4000}}});
    const technicalOnly=await (await fetch(finalBase+"?storageKey="+encodeURIComponent(finalKey))).json();
    assert.equal(technicalOnly.technical.state,"verified");
    assert.equal(technicalOnly.canStart,true,"technical proof does not require ASR");
    stores.tasks.update("concat-final",{result:{media:{storageKey:finalKey}}});
    const finalPending = await (await fetch(finalBase, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ storageKey: finalKey }) })).json();
    assert.equal(finalPending.state, "pending", JSON.stringify(finalPending));
    assert.deepEqual(submittedKeys, [finalKey]);
    assert.notEqual(finalPending.taskId, pending.taskId);
    stores.tasks.update(finalPending.taskId, { status: "succeeded", result: { transcripts: [{ storageKey: finalKey, mediaSha256: fixtureSha, durationSeconds: 4,
        words: [{ word: "出发", start: 0.1, end: 1, probability: 0.99 }, { word: "等等", start: 2.1, end: 3, probability: 0.99 }], noSpeechProbability: 0.02 }] } });
    const finalReport = await (await fetch(finalBase + "?taskId=" + finalPending.taskId)).json();
    assert.equal(finalReport.technical.state,"legacy");
    stores.tasks.update("concat-final",{result:{media:{storageKey:finalKey},technicalVerification:{hasAudio:true,durationMs:4000,sha256:fixtureSha,width:640,height:480,videoDurationMs:4000,audioDurationMs:4000}}});
    const measured=await (await fetch(finalBase+"?taskId="+finalPending.taskId)).json();
    assert.equal(measured.technical.state,"verified");
    assert.equal(measured.segments[0].repairEvidence,undefined,"final-only evidence cannot authorize rerender");
    stores.tasks.update("concat-final",{result:{media:{storageKey:finalKey},technicalVerification:{hasAudio:true,durationMs:4000,sha256:"changed",width:640,height:480,videoDurationMs:4000,audioDurationMs:4000}}});
    assert.equal((await (await fetch(finalBase+"?taskId="+finalPending.taskId)).json()).technical.state,"inconsistent");
    stores.tasks.update("concat-final",{result:{media:{storageKey:finalKey}}});
    assert.equal(finalReport.segments[0].report.lines[1].heardStart, 2.1);
    assert.equal(finalReport.segments[0].report.lines[1].expectedStart, 2);
    writeFileSync(finalFile, "replace");
    const replacedFinal = await (await fetch(finalBase + "?taskId=" + finalPending.taskId)).json();
    assert.equal(replacedFinal.completed, 0);
    assert.equal(replacedFinal.segments[0].reason, "archive_changed");
    assert.equal(replacedFinal.segments[0].report, undefined);
    writeFileSync(finalFile, "fixture");
    assert.equal((await get(finalPending.taskId)).status, 409, "final receipt cannot masquerade as batch coverage");
    // The real selected first clip is three seconds, although its authored window is two.
    // Do not reject its final receipt or reuse the wrong plan clock for the second line.
    db.upsertMediaFile({...db.getMediaFile(keys[0])!, durationMs:3000});
    db.upsertMediaFile({...db.getMediaFile(finalKey)!, durationMs:5000});
    const actualFinal = structuredClone(finalResource);
    actualFinal.taskId = "concat-actual";
    actualFinal.clipManifest.clips[0].duration = 3;
    stores.tasks.create("concat-actual", "video-concat", {videos:keys,durations:[3,2]}, {layout:"sequence"});
    stores.tasks.update("concat-actual", {status:"succeeded",result:{media:{storageKey:finalKey}}});
    db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id='ep'")
        .run(compressStoredJsonText(JSON.stringify({director:{sourceHash:"draft-actual",source,workflow:{finalResource:actualFinal}}})));
    const actualPending = await (await fetch(finalBase, { method:"POST", headers:{"content-type":"application/json"},body:JSON.stringify({storageKey:finalKey})})).json();
    assert.equal(actualPending.state,"pending",JSON.stringify(actualPending));
    stores.tasks.update(actualPending.taskId,{status:"succeeded", result:{transcripts:[{storageKey:finalKey,mediaSha256:fixtureSha,durationSeconds:5,
        words:[{word:"出发",start:0.1,end:1,probability:0.99},{word:"等等",start:3.1,end:4,probability:0.99}],noSpeechProbability:0.02}]}});
    const actualReport = await (await fetch(finalBase+"?taskId="+actualPending.taskId)).json();
    assert.equal(actualReport.segments[0].report.lines[1].expectedStart,3);
    assert.equal(actualReport.segments[0].report.lines[1].status,"matched");
    assert.equal(actualReport.segments[0].report.status,"review");
    assert.match(actualReport.segments[0].report.note,/1 段合成时长与分镜计划不一致/);
    assert.equal((await (await fetch(base+"?taskId="+pending.taskId)).json()).state,"ready", "compressed draft works for per-clip audit too");
    db.upsertMediaFile({...db.getMediaFile(keys[0])!, durationMs:2000});
    db.upsertMediaFile({...db.getMediaFile(finalKey)!, durationMs:4000});
    // The automated composer may produce a sequence concat receipt even for one segment.
    const singleSource = { ...source, shots: [source.shots[0]], segments: [source.segments[0]], utterances: [source.utterances[0]] };
    stores.tasks.create("concat-single", "video-concat", { videos: [keys[0]], durations: [2] }, { layout: "sequence" });
    stores.tasks.update("concat-single", { status: "succeeded", result: { media: { storageKey: finalKey } } });
    const singleFinal = { ...finalResource, taskId: "concat-single", clipManifest: { version: 1, clips: [finalResource.clipManifest.clips[0]] } };
    db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id='ep'")
        .run(JSON.stringify({ director: { sourceHash: "draft-single", source: singleSource, workflow: { finalResource: singleFinal } } }));
    const singlePending = await (await fetch(finalBase, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ storageKey: finalKey }) })).json();
    assert.equal(singlePending.state, "pending", JSON.stringify(singlePending));
    stores.tasks.update(singlePending.taskId, { status: "succeeded", result: { transcripts: [{ storageKey: finalKey, mediaSha256: fixtureSha, durationSeconds: 4,
        words: [{ word: "出发", start: 0.1, end: 1, probability: 0.99 }], noSpeechProbability: 0.02 }] } });
    const durationMismatch = await (await fetch(finalBase + "?taskId=" + singlePending.taskId)).json();
    assert.equal(durationMismatch.segments[0].report.status, "review", "actual duration mismatch cannot be a timing pass");
    assert.match(durationMismatch.segments[0].report.note, /实际时长与记录或计划不符/);
    // A plan without lines must still have a current actual transcription when
    // checking either an entire episode or its final MP4.
    const silentSource = { ...source, utterances: [] };
    db.db.prepare("UPDATE episode_productions SET revision=revision+1,draft_json=? WHERE episode_id='ep'")
        .run(JSON.stringify({director:{sourceHash:"draft-silent",source:silentSource,workflow:{finalResource}}}));
    const silentBatch = await (await post()).json();
    assert.equal(silentBatch.state,"ready",JSON.stringify(silentBatch));
    assert.equal(silentBatch.eligible,2);
    assert.equal(silentBatch.completed,2);
    assert.equal(silentBatch.segments[0].report.status,"review");
    assert.equal(silentBatch.segments[1].report.status,"no_dialogue");
    const silentFinal = await (await fetch(finalBase,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({storageKey:finalKey})})).json();
    assert.equal(silentFinal.state,"ready",JSON.stringify(silentFinal));
    assert.equal(silentFinal.segments[0].report.status,"review");
    assert.ok(silentFinal.segments[0].report.unmatchedSpeech.length > 0);
    // Automatic review requires the originating successful render, its exact
    // selected MP4 and the same running pipeline revision. Do not turn a
    // previously failed ASR receipt into an automatic retry.
    const prevAuto = process.env.WHISPER_AUTO_AUDIT, prevDevice = process.env.WHISPER_DEVICE;
    t.after(() => {
        if (prevAuto === undefined) delete process.env.WHISPER_AUTO_AUDIT; else process.env.WHISPER_AUTO_AUDIT=prevAuto;
        if (prevDevice === undefined) delete process.env.WHISPER_DEVICE; else process.env.WHISPER_DEVICE=prevDevice;
    });
    process.env.WHISPER_AUTO_AUDIT="1"; process.env.WHISPER_DEVICE="cpu";
    const pipeline = new PipelineStore(path.join(dir,"test.db"));
    t.after(()=>pipeline.close());
    pipeline.upsert({dramaId:"drama",status:"running"});
    const revision=pipeline.get("drama")!.revision;
    pipeline.enqueue({id:"render-auto",dramaId:"drama",episodeId:"ep",kind:"render",stage:"render",dedupeKey:"render-auto",payload:{autoDialogueAuditRevision:revision}});
    pipeline.claimById("render-auto");
    pipeline.markRunning("render-auto","concat-final");
    pipeline.succeed("render-auto",{taskId:"concat-final",storageKey:finalKey,videos:2});
    const autoBody={ storageKey:finalKey,automaticRender:{jobId:"render-auto",renderTaskId:"concat-final",storageKey:finalKey,pipelineRevision:revision}};
    const autoPost = (body: unknown=autoBody) => fetch(finalBase,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
    const beforeAuto=invocations;
    delete process.env.WHISPER_AUTO_AUDIT;
    assert.equal((await autoPost()).status,409);
    process.env.WHISPER_AUTO_AUDIT="1";
    assert.equal((await autoPost({...autoBody,automaticRender:{...autoBody.automaticRender,renderTaskId:"wrong"}})).status,409);
    assert.equal(invocations,beforeAuto);
    const [auto, duplicateAuto] = await Promise.all([autoPost().then(r=>r.json()),autoPost().then(r=>r.json())]);
    assert.equal(auto.state,"pending",JSON.stringify(auto));
    assert.equal(auto.taskId,duplicateAuto.taskId);
    assert.equal(invocations,beforeAuto+1);
    assert.equal(stores.tasks.get(auto.taskId)?.input.device,"cpu");
    const read = await (await fetch(finalBase+"?storageKey="+encodeURIComponent(finalKey))).json();
    assert.equal(read.taskId,auto.taskId);
    assert.equal(read.state,"pending");
    assert.equal(invocations,beforeAuto+1);
    stores.tasks.update(auto.taskId,{status:"failed",error:"fixture local ASR failure"});
    workerId="";
    const retry = await (await autoPost()).json();
    assert.equal(retry.state,"unavailable");
    assert.equal(retry.taskId,auto.taskId);
    assert.equal(invocations,beforeAuto+1);
    pipeline.setStatus("drama","paused","manual");
    assert.equal((await autoPost()).status,409);
    assert.equal(invocations,beforeAuto+1);
    assert.equal(pipeline.job("render-auto")?.status,"succeeded");


});
