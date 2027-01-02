import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {once} from "node:events";
import {randomUUID} from "node:crypto";
import express from "express";
import {initFolderProject,readFolderProject,hashFolderFile} from "@basketikun/canvas-agent/drama/folder-project";
import {appendFolderHistory,folderClipInput,folderExecutionHash} from "@basketikun/canvas-agent/drama/folder-execution";
import {resolveFolderReferences} from "@basketikun/canvas-agent/drama/folder-references";
import {registerFolderProjectRoutes} from "./folder-project-routes.js";

test("392 selected clips: repeated polling hashes and compiles changed sources only", {timeout:180000},async t=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-staleness-")),root=path.join(tmp,"project");
    t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
    initFolderProject(root,{id:"pressure",title:"Pressure"});
    const put=(relative:string,value:unknown)=>{
        const dest=path.join(root,relative);fs.mkdirSync(path.dirname(dest),{recursive:true});
        fs.writeFileSync(dest,typeof value==="string"?value:JSON.stringify(value));
    };
    const ids=Array.from({length:392},(_,i)=>"clip-"+(i+1)),media="media/videos/shared.mp4";
    const asset="assets/characters/hero";
    put("project.json",{formatVersion:1,id:"pressure",title:"Pressure",episodes:["ep"]});
    put(asset+"/asset.json",{id:"hero",kind:"character",name:"Hero",defaultLook:"a",looks:{a:{portrait:"a.png"},b:{portrait:"b.png"}}});
    put(asset+"/a.png","A picture");put(asset+"/b.png","B picture");
    put("episodes/ep/episode.json",{id:"ep",title:"Episode",scenes:["sc"]});
    put("episodes/ep/script.md","Story");
    const scene={id:"sc",shots:ids.map((id,i)=>({id:"shot-"+id,duration:5,characters:i<2?[{assetId:"hero",presentation:"visible"}]:[]})),clips:ids.map(id=>({id,shotIds:["shot-"+id]}))};
    put("episodes/ep/scenes/sc.json",scene);
    put(media,"Archived fixture bytes");
    const sha256=hashFolderFile(root,media);
    const selection=Object.fromEntries(ids.map(id=>[id,{file:media,sha256,takeId:randomUUID()}]));
    for(const id of ids)put("episodes/ep/prompts/"+id+".md","Prompt "+id);
    put("episodes/ep/selections.json",selection);
    const initial=readFolderProject(root),resolved=resolveFolderReferences(initial);
    for(const id of ids)appendFolderHistory(initial,{version:1,kind:"take",id:selection[id].takeId,projectId:"pressure",episodeId:"ep",clipId:id,
        createdAt:"2026-01-01",file:media,sha256,source:"local",legacy:{type:"selected",folderBasis:folderExecutionHash(folderClipInput(initial,"ep",id,resolved))}});
    const app=express();app.use(express.json());
    // No execution or engine invocation; this enables only the actual
    // read-only input-outdated route's registration in the test server.
    registerFolderProjectRoutes(app,{token:"fixture-token"},{queue:()=>[]} as any);
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");
    t.after(()=>{server.closeAllConnections();server.close();});
    const url="http://127.0.0.1:"+(server.address() as any).port+"/folder-projects";
    const headers={authorization:"Bearer fixture-token","content-type":"application/json"};
    const open=await fetch(url+"/open",{method:"POST",headers,body:JSON.stringify({directory:root})});
    assert.equal(open.status,200);const opened:any=await open.json();
    let sourceReads=0;
    const original=fs.readFileSync,readMock=t.mock.method(fs,"readFileSync",(...args:any[])=>{
        const file=String(args[0]);
        if(file.startsWith(root)&&!file.includes(path.sep+".canvas"+path.sep))sourceReads++;
        return (original as any)(...args);
    });
    const poll=async()=>{
        const res=await fetch(url+"/"+opened.sessionId+"/input-outdated?episodeId=ep",{headers});
        const data:any=await res.json();assert.equal(res.status,200,JSON.stringify(data));return data;
    };
    try{
        const start=await poll();
        assert.equal(start.diagnostics.compiledClips,392);
        assert.deepEqual(start.outdated,{});
        const warmSourceReads=sourceReads;assert.ok(warmSourceReads>=392);
        sourceReads=0;
        const unchanged=await poll();assert.equal(unchanged.diagnostics.compiledClips,0);
        assert.equal(sourceReads,0);
        // Archive only changes visibility, not the selected media or compiled input.
        const archive=await fetch(url+"/"+opened.sessionId+"/segment-archive",{method:"POST",headers,
            body:JSON.stringify({episodeId:"ep",segmentIds:["clip-1","clip-2"],archived:true,expected:{"clip-1":false,"clip-2":false}})});
        assert.equal(archive.status,200,await archive.text());
        const afterArchive=await poll();assert.equal(afterArchive.diagnostics.compiledClips,0);assert.deepEqual(afterArchive.outdated,{});
        // Keep the flags in later fixture edits.
        Object.assign(scene.clips[0],{archived:true});Object.assign(scene.clips[1],{archived:true});
        const flags=(route:string,body:unknown)=>fetch(url+"/"+opened.sessionId+"/"+route,{method:"POST",headers,body:JSON.stringify(body)});
        const unarchive=await flags("segment-archive",{episodeId:"ep",segmentIds:["clip-1","clip-2"],archived:false,expected:{"clip-1":true,"clip-2":true}});
        assert.equal(unarchive.status,200,await unarchive.text());
        const lock=await flags("segment-input-lock",{episodeId:"ep",segmentIds:["clip-1","clip-2"],inputLocked:true,expected:{"clip-1":false,"clip-2":false}});
        assert.equal(lock.status,200,await lock.text());
        const rearchive=await flags("segment-archive",{episodeId:"ep",segmentIds:["clip-1","clip-2"],archived:true,expected:{"clip-1":false,"clip-2":false}});
        assert.equal(rearchive.status,200,await rearchive.text());
        const afterLock=await poll();assert.equal(afterLock.diagnostics.compiledClips,0);assert.deepEqual(afterLock.outdated,{});
        Object.assign(scene.clips[0],{inputLocked:true});Object.assign(scene.clips[1],{inputLocked:true});
        // Same file size, restore old mtime. ctimeNs must invalidate.
        const prompt="episodes/ep/prompts/clip-20.md",abs=path.join(root,prompt),st=fs.statSync(abs);
        put(prompt,"Edited clip-20");fs.utimesSync(abs,st.atime,st.mtime);
        sourceReads=0;
        const edited=await poll();assert.equal(edited.diagnostics.compiledClips,1);
        assert.equal(sourceReads,1);assert.deepEqual(edited.outdated,{"clip-20":true});
        // Shared referenced asset bytes change for the two clips actually
        // using it; no blanket invalidation for other clips.
        put(asset+"/a.png","C picture");sourceReads=0;
        const refChanged=await poll();assert.equal(refChanged.diagnostics.compiledClips,2);
        assert.deepEqual(refChanged.outdated,{"clip-1":true,"clip-2":true,"clip-20":true});
        assert.equal(sourceReads,0);
        // Replace one scene file, affecting one shot only.
        scene.shots[99].duration=6;put("episodes/ep/scenes/sc.json",scene);sourceReads=0;
        const shotChanged=await poll();assert.equal(shotChanged.diagnostics.compiledClips,1);
        assert.equal(sourceReads,1);assert.equal(shotChanged.outdated["clip-100"],true);
        // A project default is part of each inheriting Clip's frozen input,
        // but a per-Clip explicit override is unaffected by changing it.
        (scene.clips[0] as typeof scene.clips[number] & {videoSize?:string}).videoSize="864x480";
        put("episodes/ep/scenes/sc.json",scene);
        await poll();
        put("project.json",{formatVersion:1,id:"pressure",title:"Pressure",episodes:["ep"],videoSize:"480x864"});
        const defaultsChanged=await poll();
        assert.equal(defaultsChanged.diagnostics.compiledClips,391);
        assert.equal(Object.keys(defaultsChanged.outdated).length,392);
        assert.equal((await poll()).diagnostics.compiledClips,0);
        t.diagnostic("392 clips: initial source reads "+warmSourceReads+", unchanged reads/compiles 0/0, one prompt 1/1, shared reference compiles 2, one shot 1/1");
    }finally{readMock.mock.restore();}
});
