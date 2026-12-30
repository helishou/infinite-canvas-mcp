import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {initFolderProject,readFolderProject,hashFolderFile} from "./folder-project.js";
import {folderClipInput,folderExecutionHash,readFolderHistory,appendFolderHistory,preserveFolderSelection,importFolderVideo,type FolderAttempt} from "./folder-execution.js";
import {selectFolderVideo} from "./folder-transactions.js";

function fixture(t:import("node:test").TestContext){
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"folder-take-")),root=path.join(dir,"show");t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    initFolderProject(root,{title:"Test",id:"show"});const put=(name:string,value:unknown)=>{const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,typeof value==="string"?value:JSON.stringify(value));};
    put("project.json",{formatVersion:1,id:"show",title:"Test",episodes:["ep"]});
    put("episodes/ep/episode.json",{id:"ep",title:"Ep",scenes:["scene"]});put("episodes/ep/script.md","Story");
    put("episodes/ep/scenes/scene.json",{id:"scene",shots:[{id:"shot",duration:3,characters:[]}],clips:[{id:"clip",shotIds:["shot"]}]});put("episodes/ep/prompts/clip.md","Original");
    put("media/videos/old.mp4","old bytes");put("episodes/ep/selections.json",{clip:{file:"media/videos/old.mp4"}});
    return {root,put,read:()=>readFolderProject(root)};
}
test("portable history protects prior selection bytes and rejects changes to immutable receipts",t=>{
    const f=fixture(t);const p=f.read();const old=preserveFolderSelection(p,"ep","clip")!;
    assert.equal(old.source,"local");assert.equal(preserveFolderSelection(p,"ep","clip")?.id,old.id);
    f.put("media/videos/old.mp4","new unrelated bytes");assert.equal(fs.readFileSync(path.join(f.root,old.file),"utf8"),"old bytes");
    assert.throws(()=>appendFolderHistory(p,{...old,createdAt:"different"}),/identity already used/);
    assert.throws(()=>appendFolderHistory(p,{...old,taskId:"forged"}),/Local media cannot claim/);
    const current=f.read();const second=preserveFolderSelection(current,"ep","clip")!;
    assert.notEqual(second.id,old.id);
    assert.equal(selectFolderVideo(f.root,"ep","clip",{file:old.file,sha256:old.sha256,takeId:old.id},current.inputHashes["episodes/ep/selections.json"],"show").writes,1);
    assert.equal(f.read().episodes.ep.selections.clip.takeId,old.id);
    assert.equal(selectFolderVideo(f.root,"ep","clip",{file:old.file,sha256:old.sha256,takeId:old.id},current.inputHashes["episodes/ep/selections.json"],"show").writes,0);
    assert.throws(()=>selectFolderVideo(f.root,"ep","clip",{file:second.file,sha256:second.sha256,takeId:second.id},current.inputHashes["episodes/ep/selections.json"],"show"),/inputs changed/);
    assert.equal(readFolderHistory(f.read(),"ep","clip").takes.length,2);
    f.put(old.file,"tampered");assert.throws(()=>importFolderVideo(f.root,path.join(f.root,"media/videos/old.mp4"),old.sha256,"mp4"),/digest mismatch/);
});
test("freeze exact prompt, per-shot basis and ordered references; reject absent numeric Picture and corrupted history",t=>{
    const f=fixture(t),p=f.read(),clip=folderClipInput(p,"ep","clip");
    const input={clip,model:"ch::fixed",engineModel:"fixed",channelId:"ch",routeHash:"9".repeat(64),workflowRevision:"v1:"+"a".repeat(64)},id=randomUUID();
    const attempt:FolderAttempt={version:1,kind:"attempt",id,projectId:"show",scope:"a".repeat(64),taskId:"folder-video-"+"b".repeat(64),createdAt:"2026-01-01T00:00:00Z",inputHash:folderExecutionHash(input),input};
    appendFolderHistory(p,attempt);appendFolderHistory(p,attempt);
    f.put("episodes/ep/prompts/clip.md","New");
    assert.notEqual(folderExecutionHash(folderClipInput(f.read(),"ep","clip")),folderExecutionHash(clip));
    assert.equal(readFolderHistory(f.read(),"ep","clip").attempts[0].input.clip.compiledPrompt,"Original");
    f.put("episodes/ep/prompts/clip.md","<Picture 1> is not present");assert.throws(()=>folderClipInput(f.read(),"ep","clip"),/absent Picture/);
    f.put(".canvas/history/ep/clip/attempt-"+id+".json",{...attempt,input:{...input,clip:{...clip,sourcePrompt:"tampered"}}});
    assert.throws(()=>readFolderHistory(f.read(),"ep","clip"),/digest mismatch/);
});
