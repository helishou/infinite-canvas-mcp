import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import express from "express";
import sharp from "sharp";
import {initFolderProject} from "@basketikun/canvas-agent/drama/folder-project";

test("isolated character refinement checks persisted node and bytes, resumes interrupted adoption and restores",async t=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"refinement-"));
    const root=path.join(tmp,"show");
    const prev={...process.env};
    process.env.INFINITE_CANVAS_DATA_DIR=tmp;
    process.env.INFINITE_CANVAS_MEDIA_DIR=path.join(tmp,"media");
    const {BackendDatabase}=await import("../db.js");
    const {createStores}=await import("../stores/index.js");
    const {registerFolderProjectRoutes}=await import("./folder-project-routes.js");
    const db=new BackendDatabase(path.join(tmp,"fixture.sqlite")),stores=createStores(db);
    const app=express();app.use(express.json());
    registerFolderProjectRoutes(app,{token:"test"},undefined,undefined,undefined,undefined,stores);
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");
    t.after(()=>{
        server.close();db.close();fs.rmSync(tmp,{recursive:true,force:true});
        for(const k of ["INFINITE_CANVAS_DATA_DIR","INFINITE_CANVAS_MEDIA_DIR"]){
            if(prev[k])process.env[k]=prev[k];else delete process.env[k];
        }
    });
    const address=server.address();
    assert.ok(address&&typeof address==="object");
    const post=async(route:string,body:unknown,status=200)=>{
        const response=await fetch("http://127.0.0.1:"+address.port+"/folder-projects/"+route,{
            method:"POST",headers:{authorization:"Bearer test","content-type":"application/json"},body:JSON.stringify(body)});
        const json=await response.json() as any;
        assert.equal(response.status,status,JSON.stringify(json));
        return json;
    };
    initFolderProject(root,{id:"show",title:"Fixture"});
    const dir=path.join(root,"assets/characters/hero"),manifest=path.join(dir,"asset.json");
    fs.mkdirSync(dir,{recursive:true});
    const image=(background:string)=>sharp({create:{width:3,height:4,channels:3,background}}).png().toBuffer();
    const original=await image("red"),replacement=await image("blue");
    fs.writeFileSync(path.join(dir,"original.png"),original);
    fs.writeFileSync(manifest,JSON.stringify({id:"hero",name:"Hero",kind:"character",defaultLook:"day",
        looks:{day:{portrait:"original.png"},night:{portrait:"original.png"}}}));
    const before=fs.readFileSync(manifest);
    const base=(await post("open",{directory:root})).sessionId+"/refinement/";
    assert.equal(stores.projects.list().length,0);
    const target={assetId:"hero",lookId:"day"};
    const opened=await post(base+"open",target);
    const scope={...target,workspaceId:opened.workspaceId};
    assert.equal((await post(base+"open",target)).workspaceId,scope.workspaceId);
    assert.equal(stores.projects.get(scope.workspaceId)?.episodeId,undefined);
    assert.deepEqual(await stores.media.read(opened.source.storageKey),original);
    const media=stores.media.store(replacement,{name:"paste.png",mimeType:"image/png",category:"input"});
    const nodeId="paste";
    stores.projects.applyOperations(scope.workspaceId,undefined,[{type:"add_node",id:nodeId,nodeType:"image",
        metadata:{storageKey:media.storageKey,status:"success"}}]);
    const {candidates}=await post(base+"candidates",scope);
    assert.equal(candidates.length,1);
    const binding={projectId:scope.workspaceId,nodeId:"generated"};
    const task=stores.tasks.create("canvas-image",binding,binding);
    stores.projects.applyOperations(scope.workspaceId,undefined,[{type:"add_node",id:binding.nodeId,nodeType:"image",
        metadata:{storageKey:media.storageKey,status:"success",generationTaskId:task.id}}]);
    const outputs=[{storageKey:media.storageKey,mimeType:"image/png"}];
    stores.tasks.update(task.id,{status:"succeeded",progress:1,result:{media:outputs}});
    assert.equal((await post(base+"candidates",scope)).candidates.length,1);
    stores.logs.create({...binding,runtimeTaskId:task.id,platform:"canvas-image",status:"success",
        outputs,references:[],inputCounts:{},params:{},startedAt:new Date().toISOString(),durationMs:1});
    assert.equal((await post(base+"candidates",scope)).candidates.length,2);
    const change={...scope,nodeId,storageKey:media.storageKey,sha256:candidates[0].sha256,
        operationId:randomUUID(),expectedSha256:opened.currentSha256};
    await post(base+"adopt",{...change,lookId:"night"},400);
    await post(base+"adopt",{...change,nodeId:"absent"},400);
    await post(base+"adopt",{...change,sha256:"a".repeat(64)},400);
    await post(base+"adopt",{...change,expectedSha256:"a".repeat(64)},409);
    fs.writeFileSync(media.filePath,original);
    await post(base+"adopt",change,400);
    fs.writeFileSync(media.filePath,replacement);
    assert.deepEqual(fs.readFileSync(manifest),before);
    const rename=fs.renameSync;
    const fail=t.mock.method(fs,"renameSync",(from:fs.PathLike,to:fs.PathLike)=>{
        if(path.basename(String(to)).startsWith("asset-image-")&&JSON.parse(fs.readFileSync(from,"utf8")).committed)
            throw Error("simulated receipt interruption");
        return rename(from,to);
    });
    assert.match((await post(base+"adopt",change,400)).error,/simulated receipt interruption/);
    fail.mock.restore();
    // Recreate the service with no open sessions, exactly as on Backend restart.
    const {FolderRefinement}=await import("./folder-refinement.js");
    const restarted=new FolderRefinement(createStores(db));
    restarted.recover(root);
    restarted.recover(root);
    assert.ok((await post("open",{directory:root})).sessionId);
    const adopted=await post(base+"adopt",change);
    assert.equal(adopted.canRestore,true);
    assert.deepEqual(fs.readFileSync(path.join(root,adopted.receipt.file)),replacement);
    assert.deepEqual((await post(base+"adopt",change)).receipt,adopted.receipt);
    await post(base+"adopt",{...change,nodeId:"other"},409);
    const revert={...scope,expectedSha256:adopted.currentSha256,operationId:randomUUID()};
    const restored=await post(base+"restore",revert);
    assert.deepEqual((await post(base+"restore",revert)).receipt,restored.receipt);
    assert.equal(restored.currentSha256,opened.currentSha256);
    assert.deepEqual(JSON.parse(fs.readFileSync(manifest,"utf8")),JSON.parse(before.toString()));
    assert.deepEqual(fs.readFileSync(path.join(dir,"original.png")),original);
});
