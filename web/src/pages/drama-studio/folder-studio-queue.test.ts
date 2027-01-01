import test from "node:test";
import assert from "node:assert/strict";
import type {FolderSnapshot,FolderQueueSnapshot,FolderQueueTask} from "@/services/folder-project-api";
import {folderCurrentQueue,folderInboxItems,folderEpisodeQueueStatuses} from "./folder-studio-queue";
import {groupInboxFailures} from "./studio-inbox-failures";

const fixture={project:{episodes:["ep"]},episodes:{ep:{scenes:["sc"],sceneRecords:{sc:{clips:[{id:"a"},{id:"b"},{id:"c"}]}},selections:{c:{takeId:"selected"}}}}} as unknown as FolderSnapshot;
const task=(id:string,clipId:string,state:string,createdAt?:string,episodeId="ep"):FolderQueueTask=>({episodeId,clipId,attemptId:id,taskId:"task-"+id,state,createdAt,progress:0});
const older="2027-01-01T00:00:00Z",newer="2027-01-01T00:10:00Z";
test("Inbox hides only superseded definite failures; keeps exact unresolved receipts",()=>{
    const q:FolderQueueSnapshot={runs:[],tasks:[
        task("old-failed","a","failed",older),task("old-unknown","a","reconciling",older),
        task("new-success","a","completed",newer),task("new-registered","b","registered",newer),
        task("legacy-unknown-date","b","failed"),task("selected","c","selection-skipped",older),
        task("retired","a","failed",newer,"retired"),task("deleted","gone","failed",newer)]};
    const result=folderInboxItems(fixture,q);
    assert.deepEqual(result.map(r=>[r.id,r.folderState,r.severity]),[
        ["folder:old-unknown","reconciling","warning"],["folder:new-registered","registered","warning"],["folder:legacy-unknown-date","failed","error"]]);
    assert.ok(result.every(r=>r.jobId===undefined&&r.retryBlocked));
    assert.equal(result[0].runtimeTaskId,"task-old-unknown");
    const groups=groupInboxFailures(result);
    assert.equal(groups.find(g=>g.items[0].folderState==="reconciling")?.severity,"warning");
});
test("Preflight blockers do not erase real failures; same Clip IDs in distinct episodes never combine",()=>{
    const q:FolderQueueSnapshot={tasks:[task("failed","a","failed",older),task("running","b","running",newer)],runs:[{
        planId:"p",state:"running",createdAt:newer,counts:{blocked:1},
        rows:[{episodeId:"ep",clipId:"a",model:"m",creativeInputHash:"h",selectionVersion:"s",disposition:"blocked",attemptId:"block",ordinal:0,state:"blocked",reason:"reference missing"}]
    }]};
    assert.deepEqual(folderInboxItems(fixture,q).map(r=>r.id),["folder:block","folder:failed"]);
    assert.equal(folderEpisodeQueueStatuses(fixture,q).get("ep")?.tone,"working");
    q.tasks[1].state="completed";
    assert.equal(folderEpisodeQueueStatuses(fixture,q).get("ep")?.tone,"failed");
    assert.equal(folderCurrentQueue(fixture,q).rows.length,2);
});
