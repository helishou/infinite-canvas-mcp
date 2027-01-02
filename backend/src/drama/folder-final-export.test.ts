import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {randomUUID,createHash} from "node:crypto";
import {once} from "node:events";
import express from "express";
import {initFolderProject,readFolderProject} from "@basketikun/canvas-agent/drama/folder-project";

test("explicit folder final export uses the measured selected order, survives reopening, protects source bytes and does not repeat the original concat",async t=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-final-test-")),root=path.join(tmp,"作品"),mediaDir=path.join(tmp,"backend-media");
    process.env.INFINITE_CANVAS_DATA_DIR=path.join(tmp,"backend-data");
    process.env.INFINITE_CANVAS_MEDIA_DIR=mediaDir;
    const [{BackendDatabase},{createStores},{VideoConcatBackend},{registerFolderProjectRoutes}]=await Promise.all([
        import("../db.js"),import("../stores/index.js"),import("../engine-contract/video-concat.js"),import("../server/folder-project-routes.js")]);
    const db=new BackendDatabase(path.join(tmp,"test.sqlite")),stores=createStores(db),concat=new VideoConcatBackend(stores.tasks,undefined,undefined,stores.media);
    let server:ReturnType<express.Express["listen"]>|undefined;
    t.after(()=>{server?.closeAllConnections();server?.close();db.close();fs.rmSync(tmp,{recursive:true,force:true});});
    const availability=await concat.status();if(!availability.available){t.skip("ffmpeg unavailable");return;}
    initFolderProject(root,{id:"show",title:"Show"});
    const put=(relative:string,value:unknown)=>{
        const absolute=path.join(root,relative);fs.mkdirSync(path.dirname(absolute),{recursive:true});
        fs.writeFileSync(absolute,Buffer.isBuffer(value)||typeof value==="string"?value:JSON.stringify(value));
    };
    const first=Buffer.from(fs.readFileSync(new URL("../../../web/tests/folder-project-video.webm.base64",import.meta.url),"utf8"),"base64");
    const second=Buffer.from(fs.readFileSync(new URL("../../../web/tests/folder-project-review.webm.base64",import.meta.url),"utf8"),"base64");
    const hash=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
    put("project.json",{formatVersion:1,id:"show",title:"Show",episodes:["ep"]});
    put("episodes/ep/episode.json",{id:"ep",title:"Episode",scenes:["sc"]});
    put("episodes/ep/script.md","original");
    put("episodes/ep/scenes/sc.json",{id:"sc",shots:[{id:"s1",duration:4,characters:[]},{id:"s2",duration:5,characters:[]}],clips:[{id:"b",shotIds:["s1"]},{id:"a",shotIds:["s2"]}]});
    put("episodes/ep/prompts/a.md","A");put("episodes/ep/prompts/b.md","B");
    put("media/videos/a.webm",first);put("media/videos/b.webm",second);
    const selections={a:{file:"media/videos/a.webm",sha256:hash(first)},b:{file:"media/videos/b.webm",sha256:hash(second)}};
    put("episodes/ep/selections.json",selections);
    const original=readFolderProject(root,{includeSourceFiles:true}).inputHashes;
    const app=express();app.use(express.json());registerFolderProjectRoutes(app,{token:"test"},undefined,undefined,undefined,undefined,stores,concat);
    server=app.listen(0,"127.0.0.1");await once(server,"listening");
    const url="http://127.0.0.1:"+(server.address() as any).port+"/folder-projects";
    const call=async(route:string,body?:unknown,token="test")=>{
        const res=await fetch(url+route+(route.includes("?")?"&":"?")+"token="+token,{method:body===undefined?"GET":"POST",headers:{"Content-Type":"application/json"},body:body===undefined?undefined:JSON.stringify(body)});
        return {status:res.status,data:await res.json()};
    };
    const open=await call("/open",{directory:root});assert.equal(open.status,200,JSON.stringify(open.data));
    const api="/"+open.data.sessionId;
    const preview=await call(api+"/delivery-preview",{episodeId:"ep"});assert.equal(preview.status,200,JSON.stringify(preview.data));
    if(preview.data.preview.missingSegments){t.skip("ffprobe unavailable");return;}
    // Direct native delivery uses the very same selected files, without
    // composing an MP4 or rewriting source selections.
    const draftRoot=path.join(tmp,"剪映草稿"),oldFolder=path.join(draftRoot,"旧精剪");
    fs.mkdirSync(oldFolder,{recursive:true});fs.writeFileSync(path.join(oldFolder,"draft_content.json"),"existing cut");
    const oldEntry={draft_name:"旧精剪",draft_id:"OLD-DRAFT",draft_fold_path:oldFolder};
    const indexFile=path.join(draftRoot,"root_meta_info.json");
    fs.writeFileSync(indexFile,JSON.stringify({all_draft_store:[oldEntry],fixture:1}));
    const draftPreview=await call(api+"/delivery-preview",{episodeId:"ep",draftRoot});
    assert.equal(draftPreview.status,200);
    const localRequest={episodeId:"ep",draftRoot,revision:draftPreview.data.preview.revision,allowHistorical:true};
    assert.equal((await call(api+"/delivery-import",localRequest,"bad")).status,403);
    assert.equal((await call(api+"/delivery-import",{...localRequest,revision:preview.data.preview.revision})).status,400);
    assert.equal((await call(api+"/delivery-import",{...localRequest,allowHistorical:false})).status,400);
    assert.equal((await call(api+"/delivery-import",{...localRequest,draftRoot:root})).status,400);
    assert.deepEqual(JSON.parse(fs.readFileSync(indexFile,"utf8")).all_draft_store,[oldEntry]);
    const firstDelivery=await call(api+"/delivery-import",localRequest);
    assert.equal(firstDelivery.status,200,JSON.stringify(firstDelivery.data));
    const importReceipt=firstDelivery.data.result;
    assert.equal(importReceipt.registered,true);assert.equal(importReceipt.deliveryVersion,1);assert.equal(importReceipt.clips,2);
    const content=JSON.parse(fs.readFileSync(path.join(importReceipt.folder,"draft_content.json"),"utf8"));
    assert.deepEqual(content.materials.videos.map((v:any)=>hash(fs.readFileSync(v.path))),[hash(second),hash(first)]);
    const deliveryEvidence=JSON.parse(fs.readFileSync(path.join(importReceipt.folder,"delivery-manifest.json"),"utf8"));
    assert.deepEqual(deliveryEvidence.media.map((v:any)=>[v.clipId,v.sha256]),[["b",hash(second)],["a",hash(first)]]);
    assert.deepEqual(deliveryEvidence.evidence.inputEvidence.map((v:any)=>v.inputOutdated),[null,null]);
    assert.equal(fs.existsSync(path.join(importReceipt.folder,"subtitles","report.json")),true);
    const originalImported=fs.readFileSync(path.join(importReceipt.folder,"draft_content.json"));
    const secondDelivery=await call(api+"/delivery-import",localRequest);
    assert.equal(secondDelivery.status,200,JSON.stringify(secondDelivery.data));
    assert.equal(secondDelivery.data.result.deliveryVersion,2);
    assert.notEqual(secondDelivery.data.result.draftId,importReceipt.draftId);
    assert.deepEqual(JSON.parse(fs.readFileSync(indexFile,"utf8")).all_draft_store.at(-1),oldEntry);
    assert.equal(fs.readFileSync(path.join(oldFolder,"draft_content.json"),"utf8"),"existing cut");
    assert.deepEqual(fs.readFileSync(path.join(importReceipt.folder,"draft_content.json")),originalImported);
    assert.deepEqual(readFolderProject(root,{includeSourceFiles:true}).inputHashes,original);
    assert.equal(stores.tasks.list({kind:"video-concat"}).length,0);
    const request={episodeId:"ep",revision:preview.data.preview.revision,attemptId:randomUUID()};
    assert.equal((await call(api+"/final-export",{...request,allowHistorical:false})).status,400);
    assert.equal((await call(api+"/final-export",{...request,revision:"a".repeat(64),allowHistorical:true})).status,400);
    assert.equal(stores.tasks.list({kind:"video-concat"}).length,0);
    // A portable filesystem may not support hard links. This must fail
    // before creating a task or copying any source archive.
    const link=fs.linkSync;
    const unsupported=()=>{throw Object.assign(new Error("simulated unsupported hard links"),{code:"ENOTSUP"});};
    const probeFailure=t.mock.method(fs,"linkSync",unsupported);
    try{
        const blocked=await call(api+"/final-export",{...request,allowHistorical:true});
        assert.equal(blocked.status,400);assert.match(blocked.data.error,/hard links/);
        assert.equal(stores.tasks.list({kind:"video-concat"}).length,0);
        assert.equal(stores.media.list().length,0);
        assert.deepEqual(fs.readdirSync(path.join(root,"exports")),[]);
    }finally{probeFailure.mock.restore();}
    const [launched,duplicate]=await Promise.all([call(api+"/final-export",{...request,allowHistorical:true}),call(api+"/final-export",{...request,allowHistorical:true})]);
    assert.equal(launched.status,200,JSON.stringify(launched.data));assert.equal(duplicate.status,200,JSON.stringify(duplicate.data));
    const id=launched.data.taskId;assert.equal(duplicate.data.taskId,id);
    for(let i=0;i<400&&["queued","running"].includes(stores.tasks.get(id)!.status);i++)await new Promise(r=>setTimeout(r,50));
    const task=stores.tasks.get(id)!;assert.equal(task.status,"succeeded",task.error??"");
    assert.deepEqual((task.params.folderFinalBasis as any).sources.map((s:any)=>[s.clipId,s.sha256]),[["b",hash(second)],["a",hash(first)]]);
    assert.deepEqual(readFolderProject(root,{includeSourceFiles:true}).inputHashes,original);
    // Later edits affect the next export, not the frozen original attempt.
    put("episodes/ep/prompts/a.md","changed");
    const reopened=await call("/open",{directory:root});assert.equal(reopened.status,200);
    const api2="/"+reopened.data.sessionId;
    // Encoding succeeded, but the destination loses publication capability
    // before status capture. Preserve the archive and recover that exact ID.
    const publicationFailure=t.mock.method(fs,"linkSync",(source:fs.PathLike,dest:fs.PathLike)=>{
        if(String(dest).endsWith(".json"))return unsupported();
        return link(source,dest);
    });
    try{
        const incomplete=await call(api2+"/final-export-status",request);
        assert.equal(incomplete.status,400);
        assert.equal(stores.tasks.get(id)?.status,"succeeded");
        assert.equal(stores.tasks.list({kind:"video-concat"}).length,1);
        assert.deepEqual(fs.readdirSync(path.join(root,"exports")),[id+".mp4"]);
    }finally{publicationFailure.mock.restore();}
    const published=fs.statSync(path.join(root,"exports",id+".mp4"));
    const status=await call(api2+"/final-export-status",request);assert.equal(status.status,200,JSON.stringify(status.data));
    const recovered=fs.statSync(path.join(root,"exports",id+".mp4"));
    assert.equal(recovered.ino,published.ino);assert.equal(recovered.mtimeMs,published.mtimeMs);
    assert.equal(status.data.status,"succeeded");assert.equal(status.data.receipt.basis.revision,request.revision);
    const receipt=status.data.receipt;
    assert.equal(receipt.durationMs,(task.result!.technicalVerification as any).durationMs);
    assert.ok(Math.abs(receipt.durationMs-preview.data.preview.durationMs)<=36);
    assert.equal(hash(fs.readFileSync(path.join(root,receipt.file))),receipt.sha256);
    assert.equal((await call(api2+"/final-export-status",request)).data.receipt.sha256,receipt.sha256);
    const download=await fetch(url+api2+"/final-export-download?"+new URLSearchParams({...request,token:"test"}));
    assert.equal(download.status,200);assert.equal(hash(Buffer.from(await download.arrayBuffer())),receipt.sha256);
    const bad=await call(api2+"/final-export-status",{...request,attemptId:randomUUID()});assert.equal(bad.data.status,"not_submitted");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,"episodes/ep/selections.json"),"utf8")),selections);
    assert.equal(fs.readFileSync(path.join(root,"episodes/ep/prompts/a.md"),"utf8"),"changed");
    assert.equal(stores.tasks.list({kind:"video-concat"}).length,1);
    assert.equal(stores.tasks.list({kind:"canvas-video"}).length,0);
    fs.writeFileSync(path.join(root,receipt.file),Buffer.alloc(receipt.bytes,0));
    const rejected=await fetch(url+api2+"/final-export-download?"+new URLSearchParams({...request,token:"test"}));
    assert.equal(rejected.status,400);
    assert.equal(stores.tasks.list({kind:"video-concat"}).length,1);
});
