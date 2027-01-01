import assert from "node:assert/strict";
import test from "node:test";
import type {FolderSnapshot} from "@/services/folder-project-api";
import {folderAuthoringTask} from "./folder-authoring-task";
const snapshot={directory:"F:\\影视 项目\\工程",revision:"rev-a",project:{id:"show",title:"作品",episodes:["episode-A","episode-B"]},
    episodes:{"episode-A":{title:"甲",scenes:["s"],sceneRecords:{s:{clips:[{id:"c1"},{id:"c2"}]}}},"episode-B":{title:"乙",scenes:["s"],sceneRecords:{s:{clips:[{id:"c3"}]}}}}} as unknown as FolderSnapshot;
test("file authoring handoffs retain exact directory and stable targets without claiming model execution",()=>{
    const before=structuredClone(snapshot);
    const task=folderAuthoringTask(snapshot,{action:"prompt",episodeId:"episode-A",clipIds:["c2","c1","c2"]});
    assert.ok(task.text.includes(JSON.stringify(snapshot.directory)));
    assert.match(task.text,/"episodeId":"episode-A","episodeTitle":"甲","clipIds":\["c2","c1"\]/);
    assert.ok(task.text.includes(' --clips "c2,c1"'));
    assert.match(task.text,/--edit-only/);
    assert.match(task.text,/不提交生成/);
    assert.deepEqual(snapshot,before);
    assert.throws(()=>folderAuthoringTask(snapshot,{action:"prompt",episodeId:"episode-A",clipIds:["c3"]}),/段落已变化/);
    assert.throws(()=>folderAuthoringTask(snapshot,{action:"adapt",episodeId:"gone"}),/分集已不在/);
});
test("asset extraction is limited to chosen episode or explicit current project",()=>{
    const episode=folderAuthoringTask(snapshot,{action:"assets",episodeId:"episode-B"});
    assert.match(episode.text,/"episodeId":"episode-B"/);
    assert.doesNotMatch(episode.text,/episode-A/);
    const project=folderAuthoringTask(snapshot,{action:"assets"});
    assert.match(project.text,/"episodeIds":\["episode-A","episode-B"\]/);
    assert.match(project.text,/不生成图片/);
});
