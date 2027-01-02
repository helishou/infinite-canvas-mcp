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
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"folder-take-")),root=path.join(dir,"万妖 工程 [试验]");t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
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

test("copied archive uses a writable flush handle and failed flush keeps the original selection and history",t=>{
    const f=fixture(t),p=f.read(),oldFile=path.join(f.root,"media/videos/old.mp4");
    const expected=hashFolderFile(f.root,"media/videos/old.mp4"),originalOpen=fs.openSync.bind(fs);
    const opened:string[]=[];
    let targetFd:number|undefined;
    const open=t.mock.method(fs,"openSync",((file:any,flags:any,mode?:number)=>{
        const fd=originalOpen(file,flags,mode);
        if(typeof file==="string"&&file.endsWith(".tmp")&&file.includes("videos")){
            opened.push(String(flags));
            if(flags==="r+")targetFd=fd;
        }
        return fd;
    }) as typeof fs.openSync);
    const originalFlush=fs.fsyncSync.bind(fs);
    const flush=t.mock.method(fs,"fsyncSync",(fd:number)=>{
        if(fd===targetFd)throw Object.assign(new Error("Simulated Windows flush failure"),{code:"EPERM"});
        originalFlush(fd);
    });
    assert.throws(()=>importFolderVideo(f.root,oldFile,expected,"mp4"),/Simulated Windows flush failure/);
    assert.ok(opened.includes("r+"));
    assert.equal(fs.existsSync(path.join(f.root,"media/videos",expected+".mp4")),false);
    assert.equal(fs.readFileSync(oldFile,"utf8"),"old bytes");
    assert.equal(readFolderHistory(p,"ep","clip").takes.length,0);
    open.mock.restore();flush.mock.restore();
    const next=preserveFolderSelection(p,"ep","clip")!;
    assert.equal(hashFolderFile(f.root,next.file),expected);
    assert.equal(readFolderHistory(p,"ep","clip").takes.length,1);
});

test("an interrupted archive journal cannot become an adopted take or start another attempt",t=>{
    const f=fixture(t),p=f.read(),known=preserveFolderSelection(p,"ep","clip")!;
    f.put(".canvas/history/ep/clip/.interrupted.tmp","{incomplete");
    f.put("media/videos/.interrupted.tmp","partial media");
    assert.deepEqual(readFolderHistory(p,"ep","clip").takes.map(take=>take.id),[known.id]);
    assert.equal(preserveFolderSelection(p,"ep","clip")?.id,known.id);
    assert.equal(f.read().episodes.ep.selections.clip.file,"media/videos/old.mp4");
});

test("folder canvas layout is excluded from frozen execution input and selected history",t=>{
    const f=fixture(t);
    const before=f.read(),input=folderExecutionHash(folderClipInput(before,"ep","clip"));
    const manifest={id:"ep",title:"Ep",scenes:["scene"]};
    f.put("episodes/ep/episode.json",{...manifest,canvasLayout:{version:1,positions:{'["clip","clip"]':{x:10,y:50}}}});
    const after=f.read();
    assert.equal(folderExecutionHash(folderClipInput(after,"ep","clip")),input);
    assert.deepEqual(after.episodes.ep.selections,before.episodes.ep.selections);
    assert.deepEqual(readFolderHistory(after,"ep","clip"),readFolderHistory(before,"ep","clip"));
});

test("split descendants expose pinned original execution takes as historical, never new attempts",t=>{
    const f=fixture(t);const p=f.read(),attemptId=randomUUID(),sha=hashFolderFile(f.root,"media/videos/old.mp4");
    const scope="a".repeat(64),taskId="folder-video-"+"b".repeat(64);
    const input={clip:folderClipInput(p,"ep","clip"),model:"fixture",workflowRevision:"v1:"+"1".repeat(64),engineModel:"fixture",channelId:"fixture",routeHash:"c".repeat(64)};
    const attempt={version:1 as const,kind:"attempt" as const,id:attemptId,projectId:"show",scope,taskId,createdAt:new Date().toISOString(),input,inputHash:folderExecutionHash(input)};
    appendFolderHistory(p,attempt);
    const take={version:1 as const,kind:"take" as const,id:attemptId,projectId:"show",episodeId:"ep",clipId:"clip",createdAt:attempt.createdAt,file:"media/videos/old.mp4",sha256:sha,source:"execution" as const,attemptId,taskId,inputHash:attempt.inputHash,engineTaskId:"engine-old",requestId:"original",actualReferences:[]};
    appendFolderHistory(p,take);
    const rawBefore=fs.readFileSync(path.join(f.root,".canvas/history/ep/clip/attempt-"+attemptId+".json"),"utf8");
    // This fixture models the exact durable split mapping, not a new task.
    f.put("project.json",{...p.project,episodes:["child"]});
    f.put("episodes/child/episode.json",{id:"child",title:"Child",scenes:["scene"],splitHistory:{clip:{episodeId:"ep",records:{["attempt-"+attemptId]:folderExecutionHash(attempt),["take-"+attemptId]:folderExecutionHash(take)}}}});
    f.put("episodes/child/script.md","Story");f.put("episodes/child/scenes/scene.json",p.episodes.ep.sceneRecords.scene);f.put("episodes/child/prompts/clip.md","Original");
    f.put("episodes/child/selections.json",{clip:{file:take.file,sha256:take.sha256,takeId:take.id}});
    const child=f.read(),history=readFolderHistory(child,"child","clip");
    assert.equal(history.attempts.length,0);assert.equal(history.takes.length,1);
    assert.equal(history.takes[0].source,"local");assert.equal(history.takes[0].inherited?.taskId,taskId);assert.equal(history.takes[0].inherited?.attemptId,attemptId);
    assert.equal(history.takes[0].inputHash,undefined);assert.equal(history.takes[0].attemptId,undefined);
    assert.throws(()=>appendFolderHistory(child,history.takes[0]),/project mismatch/);
    assert.equal(fs.readFileSync(path.join(f.root,".canvas/history/ep/clip/attempt-"+attemptId+".json"),"utf8"),rawBefore);
    f.put(".canvas/history/ep/clip/take-"+attemptId+".json",{...take,requestId:"changed"});
    assert.throws(()=>readFolderHistory(child,"child","clip"),/receipts changed/);
});
