import test from "node:test";
import assert from "node:assert/strict";
import {folderQueueRows,folderQueueCounts,queueException} from "./queue-model";
import type {FolderQueueSnapshot,FolderQueueTask,FolderProductionTarget} from "@/services/folder-project-api";
const target:FolderProductionTarget={episodeId:"ep",clipId:"c",model:"fixture",creativeInputHash:"a",selectionVersion:"b",disposition:"generate"};
const task=(id:string,state:string,clipId="c"):FolderQueueTask=>({episodeId:"ep",clipId,attemptId:id,taskId:"task-"+id,state,model:"fixture",progress:0.5});
test("plan and real admission deduplicate by exact attempt, never by mutable segment number",()=>{
    const snapshot:FolderQueueSnapshot={tasks:[task("a","running"),task("b","reconciling","c"),task("old","completed","c"),task("skip","selection-skipped","other")],runs:[{planId:"p",state:"running",counts:{pending:1,running:1},rows:[{...target,ordinal:0,attemptId:"a",taskId:"task-a",state:"running"},{...target,clipId:"next",ordinal:1,attemptId:"next",state:"waiting-tailframe"}]}]};
    const rows=folderQueueRows(snapshot);assert.deepEqual(rows.map(r=>[r.attemptId,r.state]),[["a","running"],["next","waiting-tailframe"],["b","reconciling"],["old","completed"],["skip","selection-skipped"]]);
    assert.deepEqual(folderQueueCounts(rows),{running:1,waiting:1,done:1,exceptions:2});
});
test("a captured result does not bypass a failed adoption or falsely complete the plan",()=>{
    const rows=folderQueueRows({tasks:[task("a","completed"),task("b","capturing")],runs:[{planId:"p",state:"running",counts:{},rows:[{...target,ordinal:0,attemptId:"a",taskId:"task-a",state:"blocked",reason:"changed selection"},{...target,ordinal:1,attemptId:"b",taskId:"task-b",state:"running"}]}]});
    assert.equal(rows[0].state,"blocked");assert.equal(rows[0].reason,"changed selection");assert.equal(rows[1].state,"capturing");assert.ok(queueException(rows[0].state));
});

test("completed attempts hide obsolete failure reasons, failed plan retains exact task reason",()=>{
    const rows=folderQueueRows({tasks:[{...task("a","failed"),reason:"full engine error"},{...task("b","completed"),reason:"old failure"}],runs:[{planId:"p",state:"completed",counts:{},rows:[{...target,ordinal:0,attemptId:"a",taskId:"task-a",state:"failed" }]}]});
    assert.equal(rows[0].reason,"full engine error");
    assert.equal(rows[1].reason,undefined);
});
