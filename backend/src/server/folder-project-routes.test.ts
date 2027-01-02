import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {once} from "node:events";
import express from "express";
import {initFolderProject} from "@basketikun/canvas-agent/drama/folder-project";
import {registerFolderProjectRoutes} from "./folder-project-routes.js";
test("folder project routes open actual files, merge distinct shots, reject conflicts and preserve last valid sources",async t=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-route-")),root=path.join(tmp,"show");
    t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));initFolderProject(root,{id:"show",title:"Fixture"});
    const put=(relative:string,value:unknown)=>{
        const f=path.join(root,relative);fs.mkdirSync(path.dirname(f),{recursive:true});
        fs.writeFileSync(f,typeof value==="string"?value:JSON.stringify(value,null,2)+"\n");
    };
    put("assets/scenes/room/asset.json",{id:"room",name:"Room",kind:"scene",defaultLook:"main",looks:{main:{main:"room.png"}}});
    put("assets/scenes/room/room.png","fixture room");
    put("project.json",{formatVersion:1,id:"show",title:"Fixture",episodes:["ep"]});
    const base="episodes/ep",file=base+"/scenes/sc.json",prompt=base+"/prompts/c.md";
    const scene={id:"sc",shots:[{id:"s1",duration:4,characters:[],visual:"base A"},{id:"s2",duration:4,characters:[],visual:"base B"}],clips:[{id:"c",shotIds:["s1","s2"]}]};
    put(base+"/episode.json",{id:"ep",title:"Episode",scenes:["sc"]});put(base+"/script.md","source");put(file,scene);put(prompt,"old");
    put(base+"/selections.json",{c:{file:"media/videos/old.mp4"}});put("media/videos/old.mp4","dummy video");
    put("story/世界观.md","世界观");put("secret.txt","not referenced");
    const app=express();app.use(express.json());registerFolderProjectRoutes(app,{token:"test"});
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");
    t.after(()=>{server.closeAllConnections();server.close();});
    const url="http://127.0.0.1:"+(server.address() as any).port+"/folder-projects";
    const call=async(route:string,body?:unknown,token="test",headers:Record<string,string>={})=>{
        const response=await fetch(url+route+(route.includes("?")?"&":"?")+"token="+token,{method:body===undefined?"GET":"POST",body:body===undefined?undefined:JSON.stringify(body),headers:{"Content-Type":"application/json",...headers}});
        return {status:response.status,data:await response.json()};
    };
    assert.equal((await call("/open",{directory:root},"bad")).status,403);
    assert.equal((await call("/open",{directory:root},"test",{"x-forwarded-for":"127.0.0.1"})).status,403);
    assert.equal((await call("/open",{directory:root},"test",{"Origin":"https://other.example"})).status,403);
    const expired=await call("/expired");
    assert.equal(expired.status,404);assert.equal(expired.data.code,"FOLDER_SESSION_EXPIRED");
    let opened=await call("/open",{directory:root});assert.equal(opened.status,200,JSON.stringify(opened.data));
    assert.match(opened.data.editCheckpointId,/^[a-f0-9]{64}$/);
    const historyDir=path.join(root,".canvas","history","edits","commits");
    const firstCheckpoint=opened.data.editCheckpointId;
    const repeated=await call("/open",{directory:root});
    assert.equal(repeated.status,200);
    assert.equal(repeated.data.editCheckpointId,firstCheckpoint);
    assert.equal(fs.readdirSync(historyDir).filter(x=>x.endsWith(".json")).length,1);
    const id=opened.data.sessionId,old=opened.data.files.find((x:any)=>x.file===file);
    assert.equal(opened.data.mediaSubmitted,false);assert.equal(opened.data.files.find((r:any)=>r.file==="story/世界观.md").text,"世界观");assert.equal(opened.data.files.some((r:any)=>r.file==="secret.txt"),false);
    assert.equal((await call("/"+id+"?revision="+opened.data.revision)).data.unchanged,true);
    const review=await call("/"+id+"/quality-review?episodeId=ep");assert.equal(review.status,200,JSON.stringify(review.data));
    assert.equal(review.data.automatedReview,false);assert.equal(review.data.rows[0].archiveState,"verified_bytes");assert.equal(review.data.rows[0].inputState,"unverified");
    const reviewRequest={episodeId:"ep",clipId:"c",basis:review.data.rows[0].basis,dimension:"visual",decision:"acceptable",note:"manual observed",operationId:"11111111-1111-4111-8111-111111111111"};
    assert.equal((await call("/"+id+"/quality-review",reviewRequest,"bad")).status,403);
    const recorded=await call("/"+id+"/quality-review",reviewRequest);assert.equal(recorded.status,200,JSON.stringify(recorded.data));assert.equal(recorded.data.mediaSubmitted,false);
    assert.equal((await call("/"+id+"/quality-review",reviewRequest)).data.status,"already-recorded");
    const reviewed=await call("/"+id+"/quality-review?episodeId=ep");assert.equal(reviewed.data.rows[0].visual.state,"manual_observed");assert.equal(reviewed.data.rows[0].audio.state,"not_checked");
    assert.equal(reviewed.data.rows[0].inputState,"unverified");
    // Recovery endpoints are available even when a missing formal prompt makes
    // the ordinary open invalid. They use only reviewed exact identity.
    fs.unlinkSync(path.join(root,prompt));
    assert.equal((await call("/open",{directory:root})).status,422);
    assert.equal((await call("/recovery/history",{directory:root},"bad")).status,403);
    const recovery=await call("/recovery/history",{directory:root});
    assert.equal(recovery.status,200);assert.ok(recovery.data.snapshots.some((r:any)=>r.id===firstCheckpoint));
    const diff=await call("/recovery/diff",{directory:root,snapshotId:firstCheckpoint});
    assert.equal(diff.data.episodes[0].missing,1);assert.equal(diff.data.episodes[0].recoverable,1);
    const scope={directory:root,snapshotId:firstCheckpoint,episodeId:"ep"};
    const restoration=await call("/recovery/preview",scope);assert.equal(restoration.status,200);assert.equal(restoration.data.plan.missing.length,1);
    assert.equal((await call("/recovery/apply",{...scope,planId:"0".repeat(64)})).status,409);
    assert.equal(fs.existsSync(path.join(root,prompt)),false);
    const appliedRecovery=await call("/recovery/apply",{...scope,planId:restoration.data.plan.id});
    assert.equal(appliedRecovery.status,200);assert.equal(appliedRecovery.data.restored,1);assert.equal(appliedRecovery.data.mediaSubmitted,false);
    assert.equal(fs.readFileSync(path.join(root,prompt),"utf8"),"old");
    assert.equal((await call("/recovery/apply",{...scope,planId:restoration.data.plan.id})).status,409);
    assert.equal((await call("/open",{directory:root})).status,200);
    // A file-backed canvas move persists only view metadata in episode.json.
    const manifestFile=base+"/episode.json", manifest=opened.data.files.find((r:any)=>r.file===manifestFile);
    const nodeId=JSON.stringify(["clip","c"]);
    const manifestRaw=JSON.parse(manifest.text);
    const concurrent={...manifestRaw,title:"Episode renamed externally"};put(manifestFile,concurrent);
    const moved=await call("/"+id+"/save",{file:manifestFile,baseline:manifest.text,baselineHash:manifest.sha256,
        text:JSON.stringify({...manifestRaw,canvasLayout:{version:1,positions:{[nodeId]:{x:12,y:34}}}})});
    assert.equal(moved.status,200,JSON.stringify(moved.data));assert.equal(moved.data.receipt.writes,1);
    const movedFile=moved.data.files.find((r:any)=>r.file===manifestFile);
    assert.equal(JSON.parse(movedFile.text).title,"Episode renamed externally");
    assert.deepEqual(JSON.parse(movedFile.text).canvasLayout.positions[nodeId],{x:12,y:34});
    assert.deepEqual(moved.data.episodes.ep.selections,opened.data.episodes.ep.selections);
    assert.deepEqual(moved.data.references,opened.data.references);
    assert.equal(moved.data.mediaSubmitted,false);
    // The original Studio title editor only submits the manifest title. A
    // concurrently moved canvas node must survive; a competing title must not.
    const renameBase=JSON.parse(movedFile.text);
    put(manifestFile,{...renameBase,canvasLayout:{version:1,positions:{[nodeId]:{x:56,y:78}}}});
    const renameDraft={file:manifestFile,baseline:movedFile.text,baselineHash:movedFile.sha256,
        text:JSON.stringify({...renameBase,title:"New title"})};
    const renamed=await call("/"+id+"/save",renameDraft);
    assert.equal(renamed.status,200,JSON.stringify(renamed.data));
    assert.equal(renamed.data.episodes.ep.title,"New title");
    const renamedFile=renamed.data.files.find((r:any)=>r.file===manifestFile);
    assert.deepEqual(JSON.parse(renamedFile.text).canvasLayout.positions[nodeId],{x:56,y:78});
    assert.deepEqual(renamed.data.episodes.ep.selections,opened.data.episodes.ep.selections);
    assert.equal((await call("/"+id+"/save",{...renameDraft,text:JSON.stringify({...renameBase,title:"Competing title"})})).status,409);
    assert.equal((await call("/open",{directory:root})).data.episodes.ep.title,"New title");
    const invalid=await call("/"+id+"/save",{file:manifestFile,baseline:renamedFile.text,baselineHash:renamedFile.sha256,
        text:JSON.stringify({...concurrent,canvasLayout:{version:1,positions:{[nodeId]:{x:1000001,y:0}}}})});
    assert.notEqual(invalid.status,200);
    assert.equal(fs.readFileSync(path.join(root,manifestFile),"utf8"),renamedFile.text);
    const external=structuredClone(scene);external.shots[1].visual="external";put(file,external);
    const refreshed=await call("/"+id+"?revision="+opened.data.revision);
    assert.notEqual(refreshed.data.revision,opened.data.revision);
    const local=structuredClone(scene);local.shots[0].visual="local";
    const changed=await call("/"+id+"/save",{file,baseline:old.text,baselineHash:old.sha256,text:JSON.stringify(local)});
    assert.equal(changed.status,200,JSON.stringify(changed.data));assert.equal(changed.data.merged,true);
    const saved=JSON.parse(fs.readFileSync(path.join(root,file),"utf8"));
    assert.deepEqual(saved.shots.map((s:any)=>s.visual),["local","external"]);
    assert.equal(changed.data.receipt.writes,1);
    const staleReview=await call("/"+id+"/quality-review?episodeId=ep");assert.equal(staleReview.data.rows[0].visual.state,"stale");
    assert.notEqual((await call("/"+id+"/quality-review",reviewRequest)).status,200);
    const conflict=await call("/"+id+"/save",{file,baseline:old.text,baselineHash:old.sha256,text:JSON.stringify({...scene,shots:[{...scene.shots[0],visual:"competing"},scene.shots[1]]})});
    assert.equal(conflict.status,409);assert.equal(conflict.data.code,"FOLDER_MERGE_CONFLICT");assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,file),"utf8")),saved);
    const asset=changed.data.media.find((m:any)=>m.file==="media/videos/old.mp4");
    const media=await fetch(url+"/"+id+"/media?"+new URLSearchParams({file:asset.file,sha256:asset.sha256,token:"test"}),{headers:{range:"bytes=0-4"}});
    assert.equal(media.status,206);assert.equal(await media.text(),"dummy");
    assert.equal((await call("/"+id+"/media?file=secret.txt&sha256="+asset.sha256)).status,404);
    assert.equal((await call("/"+id+"/save",{file:"secret.txt",baseline:"not referenced",baselineHash:old.sha256,text:"overwrite"})).status,400);
    put(file,"invalid json");assert.equal((await call("/"+id)).status,422);
    // A previously admitted media URL still streams with unrelated authoring
    // source invalid. This proves range requests no longer scan the project.
    const mediaUrl=url+"/"+id+"/media?"+new URLSearchParams({file:asset.file,sha256:asset.sha256,token:"test"});
    const range=()=>fetch(mediaUrl,{headers:{range:"bytes=0-4"}});
    const ranged=await range();
    assert.equal(ranged.status,206);
    assert.equal(ranged.headers.get("accept-ranges"),"bytes");
    assert.equal(ranged.headers.get("content-range"),`bytes 0-4/${Buffer.byteLength("dummy video")}`);
    assert.equal(ranged.headers.get("etag"),`"${asset.sha256}"`);
    assert.equal(ranged.headers.get("cache-control"),"private, max-age=86400, immutable");
    assert.equal(await ranged.text(),"dummy");
    const cached=await fetch(mediaUrl,{headers:{"if-none-match":`"${asset.sha256}"`}});
    assert.equal(cached.status,304);
    const full=await fetch(mediaUrl,{headers:{range:"bytes=0-4","if-range":"\"stale\""}});
    assert.equal(full.status,200);assert.equal(await full.text(),"dummy video");
    put(asset.file,"other video");assert.equal((await range()).status,404);
    put(asset.file,"dummy video");
    assert.equal(fs.readFileSync(path.join(root,prompt),"utf8"),"old");assert.equal(fs.readFileSync(path.join(root,asset.file),"utf8"),"dummy video");
    put(file,saved);const reopened=await call("/open",{directory:root});assert.equal(reopened.status,200);
    assert.deepEqual(reopened.data.episodes.ep.sceneRecords.sc.shots.map((s:any)=>s.visual),["local","external"]);
    const archive={episodeId:"ep",segmentIds:["c"],archived:true,expected:{c:false}};
    const beforeArchive=JSON.parse(fs.readFileSync(path.join(root,file),"utf8"));
    const beforeSelections=fs.readFileSync(path.join(root,"episodes/ep/selections.json"),"utf8");
    const badArchive=await call("/"+id+"/segment-archive",{...archive,segmentIds:["c","missing"],expected:{c:false,missing:false}});
    assert.equal(badArchive.status,400);assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,file),"utf8")),beforeArchive);
    const archived=await call("/"+id+"/segment-archive",archive);assert.equal(archived.status,200,JSON.stringify(archived.data));
    assert.equal(archived.data.episodes.ep.sceneRecords.sc.clips[0].archived,true);
    assert.ok(archived.data.episodes.ep.sceneRecords.sc.clips[0].archivedAt);
    assert.equal(archived.data.receipt.writes,1);assert.equal(archived.data.mediaSubmitted,false);
    assert.equal((await call("/"+id+"/segment-archive",archive)).data.receipt.writes,0);
    assert.equal((await call("/open",{directory:root})).data.episodes.ep.sceneRecords.sc.clips[0].archived,true);
    assert.equal(fs.readFileSync(path.join(root,"episodes/ep/selections.json"),"utf8"),beforeSelections);
    assert.deepEqual(archived.data.episodes.ep.sceneRecords.sc.shots,beforeArchive.shots);
    const restoredArchive=await call("/"+id+"/segment-archive",{...archive,archived:false,expected:{c:true}});
    assert.equal(restoredArchive.status,200);assert.equal(restoredArchive.data.episodes.ep.sceneRecords.sc.clips[0].archived,false);
    assert.equal(restoredArchive.data.episodes.ep.sceneRecords.sc.clips[0].archivedAt,undefined);
    assert.equal(fs.readFileSync(path.join(root,"episodes/ep/selections.json"),"utf8"),beforeSelections);
    const request={kind:"scene",episodeId:"ep",sceneId:"sc",assetId:"room",targetIds:["c"]};
    const preview=await call("/"+id+"/reference-preview",request);
    assert.equal(preview.status,200,JSON.stringify(preview.data));assert.equal(preview.data.affected.length,1);
    assert.ok(preview.data.planId);assert.equal(preview.data.mediaSubmitted,false);
    assert.equal((await call("/"+id+"/reference-apply",{request,planId:"0".repeat(64)})).status,409);
    const applied=await call("/"+id+"/reference-apply",{request,planId:preview.data.planId});
    assert.equal(applied.status,200,JSON.stringify(applied.data));assert.equal(applied.data.receipt.writes,1);
    assert.equal(applied.data.mediaSubmitted,false);
    assert.deepEqual(applied.data.episodes.ep.sceneRecords.sc.shots.map((r:any)=>r.scene.assetId),["room","room"]);
    assert.deepEqual(applied.data.episodes.ep.sceneRecords.sc.shots.map((r:any)=>r.visual),["local","external"]);
    assert.equal(fs.readFileSync(path.join(root,prompt),"utf8"),"old");
    assert.equal(fs.readFileSync(path.join(root,asset.file),"utf8"),"dummy video");
    const packed=await call("/"+id+"/director-pack-preview",{episodeIds:["ep"],prompts:true});
    assert.equal(packed.status,200,JSON.stringify(packed.data));assert.equal(packed.data.mediaSubmitted,false);
    assert.equal(packed.data.projectId,"show");assert.equal(packed.data.episodes[0].clips[0].prompt,"old");
    assert.deepEqual(packed.data.episodes[0].clips[0].references.map((r:any)=>[r.picture,r.role,r.file]),[[1,"scene","assets/scenes/room/room.png"]]);
    assert.deepEqual(packed.data.episodes[0].clips[0].shots.map((r:any)=>r.visual),["local","external"]);
    assert.equal((await call("/"+id+"/director-pack-preview",{episodeIds:["ep","other"],prompts:true})).status,400);
    assert.equal((await call("/"+id+"/director-pack-preview",{episodeIds:["ep"],prompts:false})).data.episodes[0].clips[0].prompt,"");
    const lock={episodeId:"ep",segmentIds:["c"],inputLocked:true,expected:{c:false}};
    const flags=await call("/"+id+"/segment-input-lock",lock);assert.equal(flags.status,200,JSON.stringify(flags.data));
    assert.equal(flags.data.episodes.ep.sceneRecords.sc.clips[0].inputLocked,true);
    assert.equal((await call("/"+id+"/segment-input-lock",lock)).data.receipt.writes,0);
    assert.equal((await call("/open",{directory:root})).data.episodes.ep.sceneRecords.sc.clips[0].inputLocked,true);
    const source=flags.data.files.find((row:any)=>row.file===prompt);
    const patch={file:source.file,baseline:source.text,baselineHash:source.sha256,text:"manual new prompt"};
    const denied=await call("/"+id+"/save",patch);assert.equal(denied.status,400);assert.match(denied.data.error,/输入已锁定/);
    assert.equal(fs.readFileSync(path.join(root,prompt),"utf8"),"old");
    const unlockConflict=await call("/"+id+"/save",{...patch,baseline:source.text+" stale",baselineHash:"0".repeat(64),unlockPrompt:true});
    assert.equal(unlockConflict.status,400);assert.equal((await call("/"+id)).data.episodes.ep.sceneRecords.sc.clips[0].inputLocked,true);
    const unlocked=await call("/"+id+"/save",{...patch,unlockPrompt:true});assert.equal(unlocked.status,200,JSON.stringify(unlocked.data));
    assert.equal(unlocked.data.receipt.writes,2);assert.equal(unlocked.data.episodes.ep.prompts.c,patch.text);
    assert.equal(unlocked.data.episodes.ep.sceneRecords.sc.clips[0].inputLocked,false);
    assert.equal(fs.readFileSync(path.join(root,"episodes/ep/selections.json"),"utf8"),beforeSelections);

});


test("folder media serves files when the project root lives under a dot-directory",async t=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-dot-")),root=path.join(tmp,".infinite-canvas","show");
    t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
    fs.mkdirSync(path.dirname(root),{recursive:true});
    initFolderProject(root,{id:"show",title:"Fixture"});
    const put=(relative:string,value:unknown)=>{
        const f=path.join(root,relative);fs.mkdirSync(path.dirname(f),{recursive:true});
        fs.writeFileSync(f,typeof value==="string"?value:JSON.stringify(value,null,2)+"\n");
    };
    put("assets/scenes/room/asset.json",{id:"room",name:"Room",kind:"scene",defaultLook:"main",looks:{main:{main:"room.png"}}});
    put("assets/scenes/room/room.png","fixture room");
    const app=express();app.use(express.json());registerFolderProjectRoutes(app,{token:"test"});
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");
    t.after(()=>{server.closeAllConnections();server.close();});
    const url="http://127.0.0.1:"+(server.address() as any).port+"/folder-projects";
    const opened=await (await fetch(url+"/open?token=test",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({directory:root})})).json();
    assert.equal(opened.ok,true,JSON.stringify(opened));
    const row=opened.media.find((m:any)=>m.file==="assets/scenes/room/room.png");
    assert.ok(row);
    const media=await fetch(url+"/"+opened.sessionId+"/media?"+new URLSearchParams({file:row.file,sha256:row.sha256,token:"test"}));
    assert.equal(media.status,200);assert.equal(await media.text(),"fixture room");
});


test("strict deployed mode continues to reject folder operations, including authenticated direct and managed proxy requests",async t=>{
    const app=express();app.use(express.json());
    registerFolderProjectRoutes(app,{token:"test",requireNetworkToken:true},undefined,undefined,"test-private-proof");
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");
    t.after(()=>{server.closeAllConnections();server.close();});
    const url="http://127.0.0.1:"+(server.address() as any).port+"/folder-projects/open";
    for(const headers of [{},{"x-forwarded-for":"127.0.0.1","x-ic-folder-local-proof":"test-private-proof"}]){
        const r=await fetch(url,{method:"POST",headers:{authorization:"Bearer test","content-type":"application/json",...headers} as Record<string,string>,body:"{}"});
        assert.equal(r.status,403);assert.equal((await r.json()).reason,"deployment_restricted");
    }
});

test("folder Studio append and insert are stable, preserve originals and survive interrupted publication",async t=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-create-")),root=path.join(tmp,"独立工程");
    t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));initFolderProject(root,{id:"show",title:"Fixture"});
    const app=express();app.use(express.json());registerFolderProjectRoutes(app,{token:"test"});
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");t.after(()=>{server.closeAllConnections();server.close();});
    const url="http://127.0.0.1:"+(server.address() as any).port+"/folder-projects";
    const post=async(route:string,body:unknown,token="test")=>{const r=await fetch(url+route,{method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json"},body:JSON.stringify(body)});return {status:r.status,data:await r.json()};};
    const opened=await post("/open",{directory:root});assert.equal(opened.status,200);
    const route="/"+opened.data.sessionId+"/episodes/create";
    const hash=(snapshot:any)=>snapshot.files.find((r:any)=>r.file==="project.json").sha256;
    const first={episodeId:"first",expectedManifestHash:hash(opened.data),title:"旧集",sourceFormat:"novel",sourceText:"原文甲"};
    assert.equal((await post(route,first,"bad")).status,403);
    const appended=await post(route,first);assert.equal(appended.status,200,JSON.stringify(appended.data));
    assert.equal(appended.data.receipt.episodeNumber,1);assert.equal(appended.data.episodes.first.sourceText,"原文甲");
    assert.equal(appended.data.episodes.first.script,"");assert.deepEqual(appended.data.episodes.first.selections,{});
    assert.equal((await post(route,first)).data.receipt.writes,0);
    assert.equal((await post(route,{...first,sourceText:"另一原文"})).status,409);
    const manifest=path.join(root,"episodes","first","episode.json"),old=fs.readFileSync(manifest,"utf8");
    const inserted={episodeId:"new",expectedManifestHash:hash(appended.data),title:"插入",sourceFormat:"storyboard",sourceText:"分镜原文",anchor:{episodeId:"first",position:"before"}};
    const rename=fs.renameSync.bind(fs);
    const hook=t.mock.method(fs,"renameSync",(from:fs.PathLike,to:fs.PathLike)=>{
        if(String(to)===path.join(root,"project.json"))throw Error("Injected manifest publish failure");
        rename(from,to);
    });
    try{assert.equal((await post(route,inserted)).status,400);}finally{hook.mock.restore();}
    const reopened=await post("/open",{directory:root});assert.deepEqual(reopened.data.project.episodes,["first"]);
    const recovered=await post(route,inserted);assert.equal(recovered.status,200,JSON.stringify(recovered.data));
    assert.deepEqual(recovered.data.project.episodes,["new","first"]);assert.equal(recovered.data.receipt.episodeNumber,1);
    assert.equal(recovered.data.episodes.new.sourceText,"分镜原文");assert.equal(recovered.data.episodes.new.sourceFormat,"storyboard");
    assert.equal(fs.readFileSync(manifest,"utf8"),old);assert.equal(recovered.data.mediaSubmitted,false);
    assert.equal((await post(route,inserted)).data.receipt.writes,0);
    assert.equal((await post(route,{...inserted,episodeId:"other"})).status,409);
    assert.deepEqual((await post("/open",{directory:root})).data.project.episodes,["new","first"]);
});

test("folder Studio batch creates stable linked chapters in one publication, refuses stale originals, and resumes interruption",async t=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-batch-create-")),root=path.join(tmp,"show");
    t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));initFolderProject(root,{id:"batch",title:"Fixture"});
    const put=(file:string,text:string)=>{const dest=path.join(root,file);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,text);};
    const a="story/chapters/000001-a.md",b="story/chapters/000002-b.md",c="story/chapters/000004-c.md",ignored="story/notes.md";
    const originals={[a]:"# 第一章\n第一章原文",[b]:"# 第二章\n第二章原文",[c]:"第四章原文",[ignored]:"不属于章节"};
    for(const [file,text] of Object.entries(originals))put(file,text);
    const app=express();app.use(express.json());registerFolderProjectRoutes(app,{token:"test"});
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");t.after(()=>{server.closeAllConnections();server.close();});
    const url="http://127.0.0.1:"+(server.address() as any).port+"/folder-projects";
    const post=async(route:string,body:unknown,token="test")=>{const r=await fetch(url+route,{method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json"},body:JSON.stringify(body)});return {status:r.status,data:await r.json()};};
    const opened=await post("/open",{directory:root});assert.equal(opened.status,200);
    const route="/"+opened.data.sessionId+"/episodes/batch-create";
    const hash=(file:string)=>opened.data.files.find((r:any)=>r.file===file).sha256;
    const request={expectedManifestHash:hash("project.json"),chapters:{[a]:hash(a),[b]:hash(b),[c]:hash(c)},perEpisode:2};
    assert.equal((await post(route,request,"bad")).status,403);
    assert.equal((await post(route,{...request,chapters:{[a]:hash(a)}})).status,409);
    put(b,"外部变化");assert.equal((await post(route,request)).status,409);put(b,originals[b]);
    put("story/chapters/000003-d.md","额外章节");assert.equal((await post(route,request)).status,409);
    fs.unlinkSync(path.join(root,"story/chapters/000003-d.md"));
    assert.deepEqual(fs.readdirSync(path.join(root,"episodes")),[]);
    // Interrupt after staging every episode: no partial episode may be visible.
    const rename=fs.renameSync.bind(fs);
    const hook=t.mock.method(fs,"renameSync",(from:fs.PathLike,to:fs.PathLike)=>{
        if(String(to)===path.join(root,"project.json"))throw Error("Injected batch publication failure");
        rename(from,to);
    });
    try{assert.equal((await post(route,request)).status,400);}finally{hook.mock.restore();}
    assert.deepEqual((await post("/open",{directory:root})).data.project.episodes,[]);
    const staged=fs.readdirSync(path.join(root,"episodes"));assert.equal(staged.length,2);
    const created=await post(route,request);assert.equal(created.status,200,JSON.stringify(created.data));
    const {episodeIds,writes}=created.data.receipt;assert.equal(writes,1);assert.equal(episodeIds.length,2);
    assert.deepEqual(new Set(episodeIds),new Set(staged));
    const [one,two]=episodeIds.map((id:string)=>created.data.episodes[id]);
    assert.deepEqual(one.sourceChapterFiles.map((row:any)=>row.file),[a,b]);assert.deepEqual(two.sourceChapterFiles.map((row:any)=>row.file),[c]);
    assert.deepEqual([one.title,two.title],["第一章 等 2 章","第 4 章"]);
    for(const episode of [one,two]){assert.equal(episode.script,"");assert.deepEqual(episode.selections,{});}
    for(const [file,text] of Object.entries(originals))assert.equal(fs.readFileSync(path.join(root,file),"utf8"),text);
    assert.equal(created.data.mediaSubmitted,false);
    assert.equal((await post(route,request)).data.receipt.writes,0);
    assert.equal((await post(route,{...request,perEpisode:1})).status,409);
    assert.equal((await post(route,{...request,expectedManifestHash:created.data.files.find((row:any)=>row.file==="project.json").sha256})).status,400);
    assert.deepEqual((await post("/open",{directory:root})).data.project.episodes,episodeIds);
});

test("source chapter edit checks exact episode ownership and merges no unrelated writes",async t=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-original-edit-")),root=path.join(tmp,"show");
    t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));initFolderProject(root,{id:"source",title:"Fixture"});
    const put=(file:string,value:unknown)=>{const dest=path.join(root,file);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,typeof value==="string"?value:JSON.stringify(value));};
    const chapter="story/chapters/000005-a.md",other="story/chapters/000002-b.md";
    put(chapter,"原文第五章");put(other,"另一个章节");
    put("project.json",{formatVersion:1,id:"source",title:"Fixture",episodes:["ep","other"]});
    for(const [id,file,no] of [["ep",chapter,5],["other",other,2]] as const){
        put(`episodes/${id}/episode.json`,{id,title:id,scenes:[],sourceChapterFiles:[{file,no,title:id,sourceFormat:"script"}]});
        put(`episodes/${id}/script.md`,"现有制作稿");put(`episodes/${id}/selections.json`,{});
    }
    const app=express();app.use(express.json());registerFolderProjectRoutes(app,{token:"test"});
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");t.after(()=>{server.closeAllConnections();server.close();});
    const base="http://127.0.0.1:"+(server.address() as any).port+"/folder-projects";
    const post=async(route:string,value:unknown)=>{const response=await fetch(base+route+"?token=test",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(value)});return {status:response.status,data:await response.json()};};
    const opened=await post("/open",{directory:root});assert.equal(opened.status,200);
    const draft=opened.data.files.find((f:any)=>f.file===chapter),save="/"+opened.data.sessionId+"/save";
    const payload={file:chapter,baseline:draft.text,baselineHash:draft.sha256,text:"修改第五章"};
    assert.equal((await post(save,{...payload,sourceEpisodeId:"other"})).status,409);
    const saved=await post(save,{...payload,sourceEpisodeId:"ep"});assert.equal(saved.status,200,JSON.stringify(saved.data));
    assert.equal(fs.readFileSync(path.join(root,chapter),"utf8"),"修改第五章");
    assert.equal(fs.readFileSync(path.join(root,other),"utf8"),"另一个章节");
    assert.equal(fs.readFileSync(path.join(root,"episodes/ep/script.md"),"utf8"),"现有制作稿");
    assert.equal((await post(save,{...payload,sourceEpisodeId:"ep",text:"竞争修改"})).status,409);
    put("episodes/ep/episode.json",{id:"ep",title:"ep",scenes:[],sourceChapterFiles:[]});
    assert.equal((await post(save,{...payload,sourceEpisodeId:"ep",text:"修改第五章"})).status,409);
    assert.equal(fs.readFileSync(path.join(root,chapter),"utf8"),"修改第五章");
});

test("folder membership removes only the active manifest entry, restores stable identity, rejects stale or unconfirmed changes and preserves data",async t=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-membership-")),root=path.join(tmp,"show");t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
    initFolderProject(root,{id:"show",title:"Fixture"});
    const put=(file:string,data:unknown)=>{const dest=path.join(root,file);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,typeof data==="string"?data:JSON.stringify(data));};
    put("project.json",{formatVersion:1,id:"show",title:"Fixture",episodes:["a","b"]});
    put("episodes/a/episode.json",{id:"a",title:"A",scenes:["s"],sourceText:"原文甲"});put("episodes/a/script.md","制作稿甲");
    put("episodes/a/scenes/s.json",{id:"s",shots:[{id:"shot",duration:4,characters:[]}],clips:[{id:"clip",shotIds:["shot"]}]});put("episodes/a/prompts/clip.md","prompt");
    put("media/videos/video.mp4","video archive");put("episodes/a/selections.json",{clip:{file:"media/videos/video.mp4"}});
    put("episodes/b/episode.json",{id:"b",title:"B",scenes:[],sourceText:"原文乙"});put("episodes/b/script.md","");put("episodes/b/selections.json",{});
    const preserved=["episodes/a/episode.json","episodes/a/script.md","episodes/a/scenes/s.json","episodes/a/prompts/clip.md","episodes/a/selections.json","episodes/b/episode.json","media/videos/video.mp4"].map(file=>[file,fs.readFileSync(path.join(root,file),"utf8")] as const);
    let active=true;
    const production={status:()=>({runs:active?[{rows:[{episodeId:"a",state:"pending"}]}]:[]})};
    const app=express();app.use(express.json());registerFolderProjectRoutes(app,{token:"test"},undefined,undefined,undefined,production as never);
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");t.after(()=>{server.closeAllConnections();server.close();});
    const url="http://127.0.0.1:"+(server.address() as any).port+"/folder-projects";
    const post=async(route:string,body:unknown)=>{const r=await fetch(url+route,{method:"POST",headers:{authorization:"Bearer test","content-type":"application/json"},body:JSON.stringify(body)});return {status:r.status,data:await r.json()};};
    const opened=await post("/open",{directory:root});assert.equal(opened.status,200);
    const sceneBefore=opened.data.files.find((f:any)=>f.file==="project.json"),base="/"+opened.data.sessionId,route=base+"/episodes/membership";
    const request={episodeId:"a",expectedManifestHash:sceneBefore.sha256,action:"retire",confirmText:"第 1 集"};
    assert.equal((await post(route,request)).status,400);active=false;
    assert.equal((await post(route,{...request,confirmText:"第 2 集"})).status,400);
    const epFile=opened.data.files.find((f:any)=>f.file==="episodes/a/episode.json");
    const archived=await post(base+"/episodes/archive",{episodeId:"a",expectedHash:epFile.sha256,archived:true});assert.equal(archived.status,200);
    assert.equal((await post(route,request)).status,400);
    const unlocked=await post(base+"/episodes/archive",{episodeId:"a",expectedHash:archived.data.files.find((f:any)=>f.file==="episodes/a/episode.json").sha256,archived:false});assert.equal(unlocked.status,200);
    // The explicit archive action records its own operation identity. Only
    // compare membership effects from this new baseline.
    preserved[0]=["episodes/a/episode.json",fs.readFileSync(path.join(root,"episodes/a/episode.json"),"utf8")];
    assert.equal((await post(base+"/save",{file:"project.json",baseline:sceneBefore.text,baselineHash:sceneBefore.sha256,text:JSON.stringify({...JSON.parse(sceneBefore.text),episodes:["b"]})})).status,400);
    const removed=await post(route,request);assert.equal(removed.status,200,JSON.stringify(removed.data));assert.deepEqual(removed.data.project.episodes,["b"]);assert.equal(removed.data.project.retiredEpisodes[0].id,"a");
    assert.equal((await post(route,request)).data.receipt.writes,0);
    assert.equal((await post(route,{episodeId:"b",expectedManifestHash:removed.data.files.find((f:any)=>f.file==="project.json").sha256,action:"retire",confirmText:"第 1 集"})).status,400);
    const restore={episodeId:"a",expectedManifestHash:removed.data.files.find((f:any)=>f.file==="project.json").sha256,action:"restore"};
    const restored=await post(route,restore);assert.equal(restored.status,200,JSON.stringify(restored.data));assert.deepEqual(restored.data.project.episodes,["a","b"]);assert.deepEqual(restored.data.project.retiredEpisodes,[]);
    assert.equal((await post(route,restore)).data.receipt.writes,0);assert.equal((await post(route,request)).status,409);
    for(const [file,text] of preserved)assert.equal(fs.readFileSync(path.join(root,file),"utf8"),text,file);
    assert.equal(restored.data.episodes.a.selections.clip.file,"media/videos/video.mp4");
});

test("director pack imports into native empty episode without rewriting existing data, preserves ordered Pictures and exact frame timing, and replays safely",async t=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-pack-")),root=path.join(tmp,"show");t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
    initFolderProject(root,{id:"show",title:"Fixture"});
    const put=(file:string,value:unknown)=>{const dest=path.join(root,file);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,typeof value==="string"?value:JSON.stringify(value));};
    put("project.json",{formatVersion:1,id:"show",title:"Fixture",episodes:["a","b","c"]});
    for(const id of ["a","b","c"]){
        put("episodes/"+id+"/episode.json",{id,title:id,scenes:[],sourceText:"原文 "+id,sourceFormat:"script"});
        put("episodes/"+id+"/script.md","Original "+id);put("episodes/"+id+"/selections.json",{});
    }
    put("episodes/b/episode.json",{id:"b",title:"b",scenes:["sc"],sourceText:"旧原文",sourceFormat:"script"});
    put("episodes/b/scenes/sc.json",{id:"sc",shots:[{id:"shot",duration:3,characters:[]}],clips:[{id:"old",shotIds:["shot"]}]});
    put("episodes/b/prompts/old.md","Old prompt");put("episodes/b/selections.json",{old:{file:"media/videos/old.mp4"}});
    put("media/videos/old.mp4","old media");put("assets/characters/existing/asset.json",{id:"existing",name:"Existing",kind:"character",defaultLook:"main",looks:{main:{}}});
    const preserved=["episodes/b/episode.json","episodes/b/script.md","episodes/b/scenes/sc.json","episodes/b/prompts/old.md","episodes/b/selections.json","media/videos/old.mp4","assets/characters/existing/asset.json"].map(f=>[f,fs.readFileSync(path.join(root,f),"utf8")] as const);
    const app=express();app.use(express.json());registerFolderProjectRoutes(app,{token:"test"});
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");t.after(()=>{server.closeAllConnections();server.close();});
    const url="http://127.0.0.1:"+(server.address() as any).port+"/folder-projects";
    const post=async(route:string,body:unknown,token="test")=>{const r=await fetch(url+route,{method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json","connection":"close"},body:JSON.stringify(body)});return {status:r.status,data:await r.json()};};
    const opened=await post("/open",{directory:root});assert.equal(opened.status,200);
    const {createHash}=await import("node:crypto"),sharp=(await import("sharp")).default;
    const pic=async(role:string,color:string)=>{
        const bytes=await sharp({create:{width:4,height:4,channels:3,background:color}}).png().toBuffer();
        return {role,extension:"png",sha256:createHash("sha256").update(bytes).digest("hex"),base64:bytes.toString("base64")};
    };
    const images=[await pic("prop","#123456"),await pic("scene","#654321"),await pic("character_identity","#334455")];
    const shot=(frames:number,text:string)=>({frames,title:"shot",visual:text,action:"",camera:{framing:"MS"},dialogues:[{speaker:"讲师",text:"你好"}],imagePrompt:"",videoPrompt:""});
    const segments=[{id:"first",prompt:"<Picture 1> and <Picture 2> and <Picture 3>",frames:48,sceneIndex:0,sceneName:"Village",shots:[shot(25,"one"),shot(23,"two")],tailFrame:false,motionContext:false,videoContinuation:false,pictures:images},
        {id:"second",prompt:"Next",frames:72,sceneIndex:0,sceneName:"Village",shots:[shot(72,"three")],tailFrame:true,motionContext:false,videoContinuation:false,pictures:[]}];
    const basis=(id:string)=>opened.data.files.find((f:any)=>f.file==="episodes/"+id+"/episode.json").sha256;
    const endpoint="/"+opened.data.sessionId+"/director-pack-import",input={episodeId:"a",expectedHash:basis("a"),packName:"Director pack",prompts:true,fps:24,size:"864x480",segments};
    assert.equal((await post(endpoint,input,"bad")).status,403);
    assert.equal((await post(endpoint,{...input,episodeId:"b",expectedHash:basis("b")})).status,400);
    assert.equal((await post(endpoint,{...input,segments:[{...segments[0],pictures:[{...images[0],base64:images[1].base64}]}]})).status,400);
    const corrupt=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRdIAAAAASUVORK5CYII=","base64");
    const corruptPicture={...images[0],base64:corrupt.toString("base64"),sha256:createHash("sha256").update(corrupt).digest("hex")};
    assert.equal((await post(endpoint,{...input,segments:[{...segments[0],pictures:[corruptPicture]}]})).status,400);
    assert.equal((await post(endpoint,{...input,segments:[{...segments[0],pictures:[{...images[0],role:"motion_reference"}]}]})).status,400);
    assert.equal(Object.keys(fs.readdirSync(path.join(root,"assets/props"))).length,0);
    const firstRefs=await post(endpoint,{...input,prompts:false});assert.equal(firstRefs.status,200,JSON.stringify(firstRefs.data));
    assert.equal(firstRefs.data.receipt.uploaded,3);
    // Fail exactly at the episode commit boundary after staging the sources.
    // Node's filesystem mock observes the real request and writes, not a fake
    // import service. The original episode still opens; retry publishes once.
    const originalRename=fs.renameSync;let faulted=false;
    t.mock.method(fs,"renameSync",((from:any,to:any)=>{
        if(!faulted&&String(to)===path.join(root,"episodes/a/episode.json")){faulted=true;throw Object.assign(Error("fixture interrupted publication"),{code:"EPERM"});}
        return originalRename(from,to);
    }) as typeof fs.renameSync);
    const interrupted=await post(endpoint,input);assert.equal(interrupted.status,400);assert.equal(faulted,true);
    t.mock.restoreAll();
    const staged=await post("/open",{directory:root});assert.equal(staged.status,200);assert.deepEqual(staged.data.episodes.a.scenes,[]);
    const imported=await post(endpoint,input);assert.equal(imported.status,200,JSON.stringify(imported.data));
    assert.equal(Object.keys(imported.data.assets).length,Object.keys(firstRefs.data.assets).length);
    assert.deepEqual([imported.data.receipt.clips,imported.data.receipt.shots,imported.data.receipt.uploaded],[2,3,3]);assert.equal(imported.data.mediaSubmitted,false);
    const ep=imported.data.episodes.a,scene=ep.sceneRecords[ep.scenes[0]],ids=scene.clips.map((c:any)=>c.id);
    assert.equal(ep.sourceText,"原文 a");assert.equal(ep.script,"Original a");assert.deepEqual(ep.selections,{});
    assert.equal(ep.prompts[ids[0]],segments[0].prompt);assert.deepEqual(scene.shots.map((s:any)=>s.duration),[25/24,23/24,3]);
    assert.equal(scene.shots[0].dialogues[0].text,"你好");assert.equal(scene.clips[0].videoSize,"864x480");assert.equal(ep.boundaries[0].from,ids[0]);assert.equal(ep.boundaries[0].to,ids[1]);assert.equal(ep.boundaries[0].tailFrame,true);
    const refs=imported.data.references.find((r:any)=>r.clipId===ids[0]);
    assert.deepEqual(refs.references.map((r:any)=>[r.role,r.sha256]),images.map(p=>[p.role,p.sha256]));
    assert.deepEqual(refs.issues,[]);
    for(const [i,r] of refs.references.entries())assert.equal(fs.readFileSync(path.join(root,r.file)).toString("base64"),images[i].base64);
    assert.equal((await post(endpoint,input)).data.receipt.writes,0);
    const onlyRefs={...input,episodeId:"b",expectedHash:basis("b"),prompts:false};
    const catalog=await post(endpoint,onlyRefs);assert.equal(catalog.status,200,JSON.stringify(catalog.data));assert.equal(catalog.data.receipt.clips,0);assert.equal(catalog.data.receipt.uploaded,3);
    assert.equal((await post(endpoint,onlyRefs)).data.receipt.writes,0);
    for(const [file,text] of preserved)assert.equal(fs.readFileSync(path.join(root,file),"utf8"),text,file);
    const changedPrompt="episodes/a/prompts/"+ids[0]+".md";
    put(changedPrompt,"Later authored edit");
    assert.equal((await post(endpoint,input)).status,409);
    assert.equal(fs.readFileSync(path.join(root,changedPrompt),"utf8"),"Later authored edit");
    const draft=await post(endpoint,{...input,episodeId:"c",expectedHash:basis("c"),segments:segments.map(s=>({...s,pictures:[]}))});
    assert.equal(draft.status,200,JSON.stringify(draft.data));assert.equal(draft.data.references.filter((r:any)=>r.episodeId==="c"&&r.issues.length).length,1);
});

test("file episode split preserves exact authored source, selections and original take receipts, with recoverable publication",async t=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-split-")),root=path.join(tmp,"show");
    // Node test hooks run in registration order and a failed hook skips the
    // remaining cleanup. Close HTTP and SQLite *before* removing the fixture,
    // otherwise Windows may reject the open DB's deletion and leave the server
    // alive indefinitely. Register one cleanup that also covers setup failure.
    let closeDatabase:(()=>void)|undefined,closeServer:(()=>Promise<void>)|undefined;
    t.after(async()=>{try{await closeServer?.();}finally{try{closeDatabase?.();}finally{fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5,retryDelay:100});}}});
    initFolderProject(root,{id:"show",title:"Fixture"});
    const put=(f:string,v:unknown)=>{const dest=path.join(root,f);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,typeof v==="string"?v:JSON.stringify(v));};
    const {createHash,randomUUID}=await import("node:crypto");
    const hash=(v:string)=>createHash("sha256").update(v).digest("hex");
    const source="甲进门。\n乙离开。",epBase="episodes/a";
    put("project.json",{formatVersion:1,id:"show",title:"Fixture",episodes:["a","b"]});
    put(epBase+"/episode.json",{id:"a",title:"A",scenes:["s1","s2"],sourceText:source,sourceFormat:"script",boundaries:[{from:"c1",to:"c2",tailFrame:false,motionContext:false,reason:"独立切换"}]});
    put(epBase+"/script.md",source);
    for(const [i,quote] of ["甲进门。","乙离开。"].entries()){
        const n=i+1,begin=source.indexOf(quote);
        put(epBase+"/scenes/s"+n+".json",{id:"s"+n,shots:[{id:"shot"+n,duration:4,characters:[],sourceQuote:quote,sourceAnchor:{unit:"utf16",start:begin,end:begin+quote.length,sourceDigest:hash(source)}}],clips:[{id:"c"+n,shotIds:["shot"+n]}]});
        put(epBase+"/prompts/c"+n+".md","prompt "+n);
    }
    put("media/videos/selected.mp4","selected video");put("media/videos/old.mp4","older version");
    const {readFolderProject}=await import("@basketikun/canvas-agent/drama/folder-project");
    const {appendFolderHistory,readFolderHistory}=await import("@basketikun/canvas-agent/drama/folder-execution");
    const selectedId=randomUUID(),oldId=randomUUID();
    put(epBase+"/selections.json",{c2:{file:"media/videos/selected.mp4",sha256:hash("selected video"),takeId:selectedId}});
    put("episodes/b/episode.json",{id:"b",title:"B",scenes:[],sourceText:"其他集"});
    put("episodes/b/script.md","Other");put("episodes/b/selections.json",{});
    for(const [id,file,text] of [[selectedId,"media/videos/selected.mp4","selected video"],[oldId,"media/videos/old.mp4","older version"]]){
        appendFolderHistory(readFolderProject(root),{version:1,kind:"take",id,projectId:"show",episodeId:"a",clipId:"c2",createdAt:new Date().toISOString(),file,sha256:hash(text),source:"local"});
    }
    const preserved=[epBase+"/scenes/s2.json",epBase+"/prompts/c2.md","media/videos/selected.mp4","media/videos/old.mp4","episodes/b/episode.json",...fs.readdirSync(path.join(root,".canvas/history/a/c2")).map(f=>".canvas/history/a/c2/"+f)].map(f=>[f,fs.readFileSync(path.join(root,f),"utf8")] as const);
    let active=false;
    const production={status:()=>({runs:active?[{rows:[{episodeId:"a",state:"pending"}]}]:[]})};
    const {BackendDatabase}=await import("../db.js"),{createStores}=await import("../stores/index.js"),{FolderExecutionService}=await import("./folder-execution-service.js");
    const db=new BackendDatabase(path.join(tmp,"tasks.sqlite"));closeDatabase=()=>db.close();
    let generated=0;
    const execution=new FolderExecutionService(createStores(db),{start:async()=>{generated++;throw Error("unexpected generation");}} as never);
    const app=express();app.use(express.json());registerFolderProjectRoutes(app,{token:"test"},execution,undefined,undefined,production as never);
    const server=app.listen(0,"127.0.0.1");
    closeServer=()=>new Promise<void>(resolve=>{server.closeAllConnections();server.close(()=>resolve());});
    await once(server,"listening");
    const url="http://127.0.0.1:"+(server.address() as any).port+"/folder-projects";
    const post=async(route:string,body:unknown)=>{const r=await fetch(url+route,{method:"POST",headers:{authorization:"Bearer test","content-type":"application/json","connection":"close"},body:JSON.stringify(body)});return {status:r.status,data:await r.json()};};
    const opened=await post("/open",{directory:root});assert.equal(opened.status,200);
    const base="/"+opened.data.sessionId,preview=base+"/episodes/split-preview",apply=base+"/episodes/split-apply",input={episodeId:"a",afterTargetIds:["c1"],titles:["A1","A2"]};
    active=true;assert.equal((await post(preview,input)).status,400);active=false;
    assert.equal((await post(preview,{...input,afterTargetIds:["c2"]})).status,400);
    const originalEp=fs.readFileSync(path.join(root,epBase,"episode.json"),"utf8");
    put(epBase+"/episode.json",{...JSON.parse(originalEp),boundaries:[{from:"c1",to:"c2",tailFrame:true,motionContext:false,reason:"依赖"}]});
    assert.equal((await post(preview,input)).status,400);put(epBase+"/episode.json",originalEp);
    const originalScene=fs.readFileSync(path.join(root,epBase,"scenes/s2.json"),"utf8");
    const broken=JSON.parse(originalScene);broken.shots[0].sourceQuote="无法定位";delete broken.shots[0].sourceAnchor;
    put(epBase+"/scenes/s2.json",broken);assert.equal((await post(preview,input)).status,400);put(epBase+"/scenes/s2.json",originalScene);
    const wrongOrder=await post(preview,{...input,expectedTargetOrder:["c2","c1"]});
    assert.equal(wrongOrder.status,409);assert.equal(wrongOrder.data.code,"FOLDER_EDIT_CONFLICT");
    const planned=await post(preview,{...input,expectedTargetOrder:["c1","c2"]});assert.equal(planned.status,200,JSON.stringify(planned.data));
    assert.deepEqual(planned.data.boundaries,[{from:{id:"c1",no:1,scene:1,label:"甲进门。"},to:{id:"c2",no:2,scene:2,label:"乙离开。"}}]);
    Object.assign(input,{expectedTargetOrder:["c1","c2"]});
    assert.deepEqual(planned.data.groups.map((g:any)=>g.selectedVideos),[0,1]);assert.equal(planned.data.predictedNewVideoGenerations,0);
    const next=planned.data.groups[1].episodeId;
    assert.equal(fs.existsSync(path.join(root,"episodes",next)),false);
    assert.equal((await post(apply,{...input,expectedPlanHash:"0".repeat(64)})).status,409);
    active=true;assert.equal((await post(apply,{...input,expectedPlanHash:planned.data.planHash})).status,400);active=false;
    // Interrupt the final project publication after the existing structural
    // journal has committed the original manifest and selection partition.
    const rename=fs.renameSync;let faulted=false;
    t.mock.method(fs,"renameSync",((from:any,to:any)=>{
        if(!faulted&&String(to)===path.join(root,"project.json")){faulted=true;throw Object.assign(Error("fixture power loss"),{code:"EPERM"});}
        return rename(from,to);
    }) as typeof fs.renameSync);
    const interrupted=await post(apply,{...input,expectedPlanHash:planned.data.planHash});assert.equal(interrupted.status,400,JSON.stringify(interrupted.data));assert.equal(faulted,true);
    t.mock.restoreAll();
    const restored=await post("/open",{directory:root});assert.equal(restored.status,200,JSON.stringify(restored.data));
    const p=readFolderProject(root,{includeSourceFiles:true});
    assert.deepEqual(p.project.episodes,["a",next,"b"]);assert.equal(p.episodes.a.sourceText!+p.episodes[next].sourceText!,source);assert.equal(p.episodes.a.script+p.episodes[next].script,source);
    assert.deepEqual(Object.keys(p.episodes.a.selections),[]);assert.equal(p.episodes[next].selections.c2.takeId,selectedId);
    assert.equal(p.episodes[next].prompts.c2,"prompt 2");assert.equal(p.episodes[next].sceneRecords.s2.shots[0].sourceQuote,"乙离开。");
    assert.deepEqual(readFolderHistory(p,next,"c2").takes.map(x=>x.id).sort(),[selectedId,oldId].sort());
    assert.equal(readFolderHistory(p,next,"c2").takes.every(x=>x.source==="local"&&x.inherited?.episodeId==="a"),true);
    for(const [f,text] of preserved)assert.equal(fs.readFileSync(path.join(root,f),"utf8"),text,f);
    assert.equal((await post(apply,{...input,expectedPlanHash:planned.data.planHash})).data.receipt.writes,0);
    assert.equal((await post(preview,{episodeId:next,afterTargetIds:["c2"]})).status,400);
    const historyUrl=url+base+"/history?episodeId="+next+"&clipId=c2";
    const history=await (await fetch(historyUrl,{headers:{authorization:"Bearer test"}})).json();
    assert.ok(history.takes.every((take:any)=>take.available&&!take.verified&&take.inputOutdated===null));
    assert.equal(history.takes.find((take:any)=>take.selected)?.id,selectedId);
    const historical=history.takes.find((take:any)=>take.id===oldId);
    const media=await fetch(url+base+"/media?"+new URLSearchParams({episodeId:next,clipId:"c2",file:historical.file,sha256:historical.sha256,token:"test"}));
    assert.equal(media.status,200);assert.equal(await media.text(),"older version");
    const adopt=await post(base+"/adopt",{episodeId:next,clipId:"c2",takeId:oldId,selectionVersion:history.selectionVersion});
    assert.equal(adopt.status,200,JSON.stringify(adopt.data));assert.equal(adopt.data.episodes[next].selections.c2.takeId,oldId);
    assert.equal((await post(base+"/adopt",{episodeId:next,clipId:"c2",takeId:selectedId,selectionVersion:history.selectionVersion})).status,409);
    const revised=await (await fetch(historyUrl,{headers:{authorization:"Bearer test"}})).json();
    assert.equal(revised.takes.find((take:any)=>take.selected)?.id,oldId);
    assert.equal((await post(base+"/adopt",{episodeId:next,clipId:"c2",takeId:selectedId,selectionVersion:revised.selectionVersion})).status,200);
    assert.equal(generated,0);for(const [f,text] of preserved)assert.equal(fs.readFileSync(path.join(root,f),"utf8"),text,f);
});

test("file episode split partitions explicitly bound whole chapters without rewriting source files",async t=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"folder-chapter-split-")),root=path.join(tmp,"show");t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));initFolderProject(root,{id:"show",title:"Fixture"});
    const put=(f:string,v:unknown)=>{const dest=path.join(root,f);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,typeof v==="string"?v:JSON.stringify(v));};
    const {createHash}=await import("node:crypto");
    const hash=(v:string)=>createHash("sha256").update(v).digest("hex");
    const texts=["甲进门。\n甲坐下。","乙离开。","丙出现。"],source=texts.join("\n\n"),quotes=["甲进门。","甲坐下。","乙离开。","丙出现。"];
    const chapters=texts.map((text,i)=>{const file="story/chapters/00000"+(i+1)+"-chapter.md";put(file,text);return {file,no:i+1,title:"Chapter "+(i+1),sourceFormat:"script"};});
    put("project.json",{formatVersion:1,id:"show",title:"Fixture",episodes:["a"]});
    put("episodes/a/episode.json",{id:"a",title:"A",scenes:["s1","s2","s3","s4"],sourceChapterFiles:chapters});
    put("episodes/a/script.md",source);put("episodes/a/selections.json",{});
    for(const [i,q] of quotes.entries()){
        const n=i+1,start=source.indexOf(q);
        put("episodes/a/scenes/s"+n+".json",{id:"s"+n,shots:[{id:"shot"+n,duration:4,characters:[],sourceQuote:q,sourceAnchor:{unit:"utf16",start,end:start+q.length,sourceDigest:hash(source)}}],clips:[{id:"c"+n,shotIds:["shot"+n]}]});
        put("episodes/a/prompts/c"+n+".md","prompt "+n);
    }
    const app=express();app.use(express.json());registerFolderProjectRoutes(app,{token:"test"});
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");t.after(()=>{server.closeAllConnections();server.close();});
    const url="http://127.0.0.1:"+(server.address() as any).port+"/folder-projects";
    const post=async(route:string,body:unknown)=>{const r=await fetch(url+route,{method:"POST",headers:{authorization:"Bearer test","content-type":"application/json","connection":"close"},body:JSON.stringify(body)});return {status:r.status,data:await r.json()};};
    const opened=await post("/open",{directory:root});assert.equal(opened.status,200);
    const base="/"+opened.data.sessionId+"/episodes/split-",input={episodeId:"a",afterTargetIds:["c3"],titles:["A1","A2"]};
    assert.equal((await post(base+"preview",{...input,afterTargetIds:["c1"]})).status,400);
    const third="episodes/a/scenes/s3.json",original=fs.readFileSync(path.join(root,third),"utf8");
    const missing=JSON.parse(original);delete missing.shots[0].sourceQuote;delete missing.shots[0].sourceAnchor;
    put(third,missing);assert.equal((await post(base+"preview",input)).status,400);put(third,original);
    const plan=await post(base+"preview",input);assert.equal(plan.status,200,JSON.stringify(plan.data));
    const next=plan.data.groups[1].episodeId;
    put("episodes/a/script.md",source+"补充。");assert.equal((await post(base+"apply",{...input,expectedPlanHash:plan.data.planHash})).status,409);put("episodes/a/script.md",source);
    put(chapters[2].file,texts[2]+"新增。");assert.equal((await post(base+"apply",{...input,expectedPlanHash:plan.data.planHash})).status,400);put(chapters[2].file,texts[2]);
    const applied=await post(base+"apply",{...input,expectedPlanHash:plan.data.planHash});assert.equal(applied.status,200,JSON.stringify(applied.data));
    const {readFolderProject}=await import("@basketikun/canvas-agent/drama/folder-project");
    const p=readFolderProject(root,{includeSourceFiles:true});
    assert.deepEqual(p.project.episodes,["a",next]);
    assert.deepEqual(p.episodes.a.sourceChapterFiles,chapters.slice(0,2));assert.deepEqual(p.episodes[next].sourceChapterFiles,chapters.slice(2));
    assert.equal(p.episodes.a.sourceText,undefined);assert.equal(p.episodes[next].sourceText,undefined);
    assert.equal(p.episodes.a.script+p.episodes[next].script,source);
    assert.deepEqual(p.episodes[next].sceneRecords.s4.shots[0].sourceAnchor,{unit:"utf16",start:0,end:texts[2].length,sourceDigest:hash(texts[2])});
    assert.deepEqual(p.episodes.a.sceneRecords.s3.shots[0].sourceAnchor,{unit:"utf16",start:texts[0].length+2,end:texts[0].length+2+texts[1].length,sourceDigest:hash(texts.slice(0,2).join("\n\n"))});
    for(const [i,ch] of chapters.entries())assert.equal(fs.readFileSync(path.join(root,ch.file),"utf8"),texts[i]);
    assert.equal((await post(base+"apply",{...input,expectedPlanHash:plan.data.planHash})).data.receipt.writes,0);
});
