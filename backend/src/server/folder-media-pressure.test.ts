import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {once} from "node:events";
import express from "express";
import {initFolderProject} from "@basketikun/canvas-agent/drama/folder-project";
import {registerFolderProjectRoutes} from "./folder-project-routes.js";

test("100-segment media routes read only admitted target across repeat ranges, refuse unrelated and changed bytes",{timeout:30000},async t=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-media-pressure-")),root=path.join(tmp,"project");
    t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
    initFolderProject(root,{id:"pressure",title:"Pressure"});
    const put=(relative:string,value:unknown)=>{
        const dest=path.join(root,relative);fs.mkdirSync(path.dirname(dest),{recursive:true});
        fs.writeFileSync(dest,typeof value==="string"?value:JSON.stringify(value));
    };
    const ids=Array.from({length:100},(_,i)=>"clip-"+(i+1));
    put("project.json",{formatVersion:1,id:"pressure",title:"Pressure",episodes:["ep"]});
    put("episodes/ep/episode.json",{id:"ep",title:"Episode",scenes:["sc"]});
    put("episodes/ep/script.md","Story");
    put("episodes/ep/scenes/sc.json",{id:"sc",shots:ids.map(id=>({id:"shot-"+id,duration:5,characters:[]})),clips:ids.map(id=>({id,shotIds:["shot-"+id]}))});
    const selections=Object.fromEntries(ids.map(id=>[id,{file:"media/videos/"+id+".mp4"}]));
    for(const id of ids){
        put("episodes/ep/prompts/"+id+".md","Prompt "+id);
        put("media/videos/"+id+".mp4","Fixture bytes "+id);
    }
    put("episodes/ep/selections.json",selections);
    put("media/videos/unregistered.mp4","Unregistered privacy fixture");
    const app=express();app.use(express.json());registerFolderProjectRoutes(app,{token:"fixture-token"});
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");
    t.after(()=>{server.closeAllConnections();server.close();});
    const url="http://127.0.0.1:"+(server.address() as any).port+"/folder-projects";
    let promptReads=0,manifestReads=0,mediaHashOpenReads=0;
    const originalRead=fs.readFileSync,originalOpen=fs.openSync;
    const readMock=t.mock.method(fs,"readFileSync",(...args:any[])=>{
        const target=String(args[0]);if(target.startsWith(root)){
            if(target.includes(path.sep+"prompts"+path.sep))promptReads++;
            if(target===path.join(root,"project.json"))manifestReads++;
        }
        return (originalRead as any)(...args);
    });
    const openMock=t.mock.method(fs,"openSync",(...args:any[])=>{
        if(String(args[0]).startsWith(path.join(root,"media/videos")+path.sep))mediaHashOpenReads++;
        return (originalOpen as any)(...args);
    });
    try{
        const opened=await fetch(url+"/open",{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer fixture-token"},body:JSON.stringify({directory:root})});
        const data:any=await opened.json();
        assert.equal(opened.status,200,JSON.stringify(data));assert.equal(data.media.length,100);
        const openingPromptReads=promptReads;
        assert.ok(openingPromptReads>=100);
        const row=data.media.find((r:any)=>r.file==="media/videos/clip-1.mp4");
        const mediaUrl=(file=row.file,sha256=row.sha256)=>url+"/"+data.sessionId+"/media?"+new URLSearchParams({file,sha256,token:"fixture-token"});
        promptReads=0;manifestReads=0;mediaHashOpenReads=0;
        for(let i=0;i<30;i++){
            const range=await fetch(mediaUrl(),{headers:{range:"bytes=0-6"}});
            assert.equal(range.status,206);assert.equal(range.headers.get("content-range"),"bytes 0-6/20");
            assert.equal(await range.text(),"Fixture");
        }
        assert.equal(promptReads,0,"no unrelated authoring source reparse");
        assert.equal(manifestReads,30);
        assert.equal(mediaHashOpenReads,31,"30 descriptor opens + one initial target digest read, no repeated hashing");
        t.diagnostic("100 clips: initial prompt reads "+openingPromptReads+", repeat range count 30, unrelated prompt reads "+promptReads+", target synchronous descriptor/hash opens "+mediaHashOpenReads);
        // An invalid unrelated source still cannot prevent reading the already
        // admitted bytes, but a changed target must immediately fail digest.
        put("episodes/ep/prompts/clip-100.md","Other authoring text");
        const unrelated=await fetch(mediaUrl("media/videos/unregistered.mp4"));
        assert.equal(unrelated.status,404);await unrelated.text();
        const badToken=await fetch(mediaUrl().replace("fixture-token","incorrect"));
        assert.equal(badToken.status,403);await badToken.text();
        put(row.file,"Changed fixture bytes");
        const changed=await fetch(mediaUrl());
        assert.equal(changed.status,404);await changed.text();
        assert.equal(mediaHashOpenReads,32); // one hash verification, no stream descriptor
        const existing=await fetch(mediaUrl("media/videos/clip-2.mp4",data.media.find((r:any)=>r.file==="media/videos/clip-2.mp4").sha256));
        assert.equal(existing.status,200);assert.equal(await existing.text(),"Fixture bytes clip-2");
    }finally{readMock.mock.restore();openMock.mock.restore();}
});
