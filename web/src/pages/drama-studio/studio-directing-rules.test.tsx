import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { FolderSnapshot } from "@/services/folder-project-api";
import { folderRulesBasis, folderRulesDraft, StudioDirectingRules } from "./studio-directing-rules";

const project = { id:"p", title:"剧", episodes:["ep"], customMetadata:{keep:true}, directingRules:{ pacing:"fast" } };
const episode = { id:"ep", title:"集", scenes:["scene"], other:{keep:true} };
const snapshot={files:[
    {file:"project.json",text:JSON.stringify(project),sha256:"project-base"},
    {file:"episodes/ep/episode.json",text:JSON.stringify(episode),sha256:"episode-base"},
]} as FolderSnapshot;

test("folder formal rules preserve all unrelated metadata and original source CAS baseline",()=>{
    const basis=folderRulesBasis(snapshot,"project","ep");
    assert.deepEqual(basis.rules,{pacing:"fast"});
    const draft=folderRulesDraft(basis,{pacing:"slow",segmentRange:{min:6,max:15}});
    assert.equal(draft.baselineHash,"project-base");
    assert.equal(draft.baseline,JSON.stringify(project));
    assert.deepEqual(JSON.parse(draft.text),{...project,directingRules:{pacing:"slow",segmentRange:{min:6,max:15}}});
    const cleared=folderRulesDraft(basis,{});
    const {directingRules:_discarded,...remaining}=project;
    assert.deepEqual(JSON.parse(cleared.text),remaining);
});

test("episode override is independent, an absent historical rule is never auto-filled",()=>{
    const basis=folderRulesBasis(snapshot,"episode","ep");
    assert.deepEqual(basis.rules,{});
    const draft=folderRulesDraft(basis,{dialogueDensity:"sparse"});
    assert.equal(draft.file,"episodes/ep/episode.json");
    assert.equal(draft.baselineHash,"episode-base");
    assert.deepEqual(JSON.parse(draft.text),{...episode,directingRules:{dialogueDensity:"sparse"}});
    assert.throws(()=>folderRulesDraft(basis,{segmentRange:{min:16,max:10}}));
    assert.throws(()=>folderRulesBasis(snapshot,"episode","other"),/正式规则文件不存在/);
});

test("Studio initially exposes formal source and historical unknown, no saving before read",()=>{
    const html=renderToStaticMarkup(createElement(StudioDirectingRules,{dramaId:"p",episodeId:"ep"}));
    assert.match(html,/正式导演规则/);
    assert.match(html,/历史创作规则：未知/);
    assert.match(html,/读取正式规则/);
    assert.doesNotMatch(html,/保存正式规则/);
});
