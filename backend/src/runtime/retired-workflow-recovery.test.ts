import assert from "node:assert/strict";
import test from "node:test";
import { BackendDatabase } from "../db.js";
import { archiveRetiredWithoutReceipt } from "./retired-workflow-recovery.js";
import { nonvideoStartupBacklog } from "./nonvideo-startup-backlog.js";

test("retired observer only detaches when original IDs, output and checkpoints are absent",async t => {
    const db = new BackendDatabase(":memory:"); t.after(()=>db.close());
    for (const id of ["lost","queued","with-id","checkpoint","output","accepted","live","event-result","nested-id","logged"]) {
        db.createTask(id,id === "live" ? "canvas-video" : id === "lost" ? "runninghub:workflow" : "comfyui:workflow",{},id === "checkpoint" ? {mediaRecovery:{stage:"archive"}} : id === "nested-id" ? {provider:{prompt_id:"prior"}} : {});
        if (id!=="queued") db.updateTask(id,{status:"running"});
    }
    db.addTaskEvent("lost","h3_dispatching",{});
    db.addTaskEvent("with-id","submitted",{promptId:"original"});
    db.addTaskEvent("event-result","result",{media:[{storageKey:"saved"}]});
    db.updateTask("accepted",{result:{submission:{version:1,provider:"local",outcome:"accepted",retryClass:"recover_result",providerRequestId:"original",intentAt:1}}});
    db.updateTask("output",{result:{media:[{storageKey:"retained"}]}});
    db.createGenerationLog({projectId:"p",status:"running",platform:"fixture",model:"m",prompt:"",runtimeTaskId:"logged",references:[],inputCounts:{},startedAt:new Date().toISOString(),durationMs:0,outputs:[{storageKey:"saved"}],params:{}} as never);
    const backlog = nonvideoStartupBacklog(db,new Set());
    await backlog.run(task=>{archiveRetiredWithoutReceipt(db,task.id)},(_id,err)=>{throw err});
    assert.equal(db.getTask("lost")?.status,"failed");assert.equal(db.getTask("queued")?.status,"failed");
    assert.deepEqual(db.getTask("lost")?.result?.retirement,{localObserver:"retired",remoteOutcome:"unknown"});
    for(const id of ["with-id","checkpoint","output","accepted","live","event-result","nested-id","logged"]) assert.equal(db.getTask(id)?.status,"running",id);
    assert.equal(archiveRetiredWithoutReceipt(db,"lost"),false);
    assert.equal(db.listTaskEvents("lost").filter(e=>e.type==="local_observer_retired").length,1);
});
