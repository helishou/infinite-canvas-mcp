import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {once} from "node:events";
import {BackendClient} from "./runtime/backend-client.js";
import {watchRun,watchDelivery} from "./canvas-cli.js";
test("watch uses matching events, reads persisted state, ignores unrelated runs",async t=>{
    let reads=0,stream: http.ServerResponse|undefined,status="running";
    const server=http.createServer((req,res)=>{
        assert.equal(req.headers.authorization,"Bearer test");
        if(req.url==="/events"){
            res.writeHead(200,{"content-type":"text/event-stream"});res.flushHeaders();stream=res;
            res.write('event: events.sync\ndata: {"cursor":"initial","reset":true}\n\n');
        }else{
            assert.equal(req.url,"/drama/episodes/ep/production/batches/r");reads++;
            res.setHeader("content-type","application/json");
            res.end(JSON.stringify({ok:true,run:{runId:"r",episodeId:"ep",status,targets:["segment:s"]}}));
        }
    });
    server.listen(0,"127.0.0.1");await once(server,"listening");
    t.after(()=>{stream?.end();server.closeAllConnections();server.close();});
    const client=new BackendClient("http://127.0.0.1:"+(server.address() as any).port,"test");
    const values:any[]=[];
    const completed=watchRun(client,{kind:"episode",id:"ep",runId:"r"},receipt=>{
        values.push(receipt);
        if(values.length===1){status="succeeded";
            for(const runId of ["other","r"]){stream!.write("event: drama-production.updated\ndata: "+JSON.stringify({type:"drama-production.updated",entityId:"ep",payload:{runId}})+"\n\n");}
        }
    });
    assert.equal((await completed as any).run.status,"succeeded");
    assert.equal(reads,2);assert.equal(values.length,2);
});

test("episode delivery watch ignores other run events and exits on persisted blocking or completion",async t=>{
    let reads=0,stream:http.ServerResponse|undefined,render="queued",settled=0;
    const server=http.createServer((req,res)=>{
        if(req.url==="/events"){
            res.writeHead(200,{"content-type":"text/event-stream"});res.flushHeaders();stream=res;
            res.write('event: events.sync\ndata: {"cursor":"initial","reset":true}\n\n');return;
        }
        assert.equal(req.url,"/drama/drama/pipeline/status?view=episode_progress&episodeId=ep");
        reads++;res.setHeader("content-type","application/json");res.end(JSON.stringify({ok:true,progress:{operationId:"delivery1",render,counts:{succeeded:settled}}}));
    });
    server.listen(0,"127.0.0.1");await once(server,"listening");
    t.after(()=>{stream?.end();server.closeAllConnections();server.close();});
    const api=new BackendClient("http://127.0.0.1:"+(server.address() as any).port,"test");
    const updates:any[]=[];
    const send=(type:string,entityId:string,operationId?:string)=>stream!.write("event: "+type+"\ndata: "+JSON.stringify({type,entityId,operationId})+"\n\n");
    const outcome=await watchDelivery(api,{dramaId:"drama",episodeId:"ep",operationId:"delivery1"},receipt=>{
        updates.push(receipt);
        if(updates.length===1){
            send("production.run.completed","ep","other");send("production.segment-video.settled","other-episode");
            settled=1;send("production.segment-video.settled","ep");
        }else if(updates.length===2){
            render="succeeded";send("production.run.completed","ep","delivery1");
        }
    });
    assert.equal(outcome.progress?.render,"succeeded");assert.equal(reads,3);assert.equal(updates.length,3);
});

test("delivery watch reconnects after transport loss, checks the same persisted operation and never submits again", {timeout:10000}, async t=>{
    let streams=0, reads=0, posts=0, render="running", firstStream:http.ServerResponse|undefined;
    const cursors:string[]=[];
    const server=http.createServer((req,res)=>{
        if(req.method!=="GET"){posts++; res.writeHead(500).end();return;}
        const url=new URL(req.url!,"http://localhost");
        if(url.pathname==="/events"){
            streams++; cursors.push(url.searchParams.get("cursor")||String(req.headers["last-event-id"]||""));
            if(streams===2){res.writeHead(503).end();return;}
            res.writeHead(200,{"content-type":"text/event-stream"});res.flushHeaders();
            res.write(`id: fixture:${streams}\nevent: events.sync\ndata: {"cursor":"fixture:${streams}","reset":true}\n\n`);
            if(streams===1)firstStream=res;
            return;
        }
        reads++;res.setHeader("content-type","application/json");res.end(JSON.stringify({ok:true,progress:{operationId:"delivery1",render}}));
    });
    server.listen(0,"127.0.0.1");await once(server,"listening");
    t.after(()=>{server.closeAllConnections();server.close();});
    const client=new BackendClient("http://127.0.0.1:"+(server.address() as any).port,"test");
    const updates:any[]=[];
    const result=await watchDelivery(client,{dramaId:"drama",episodeId:"ep",operationId:"delivery1"},v=>{updates.push(v);if(updates.length===1){render="succeeded";firstStream!.destroy();}});
    assert.equal(result.progress?.render,"succeeded");assert.equal(streams,3);assert.equal(reads,2);assert.equal(posts,0);
    assert.deepEqual(cursors,["","fixture:1","fixture:1"]);assert.equal(updates.length,2);
});

test("watch stops on replacement or auth failure instead of reconnecting to a different operation",{timeout:5000},async t=>{
    let streams=0,reads=0,posts=0,operationId="original",firstStream:http.ServerResponse|undefined;
    const server=http.createServer((req,res)=>{
        if(req.method!=="GET"){posts++;res.writeHead(500).end();return;}
        if(req.url?.startsWith("/events")){
            streams++;res.writeHead(200,{"content-type":"text/event-stream"});res.flushHeaders();
            res.write(`id: f:${streams}\nevent: events.sync\ndata: {"reset":true}\n\n`);
            if(streams===1)firstStream=res;
            return;
        }
        reads++;res.setHeader("content-type","application/json");res.end(JSON.stringify({ok:true,progress:{operationId,render:"queued"}}));
    });
    server.listen(0,"127.0.0.1");await once(server,"listening");t.after(()=>{server.closeAllConnections();server.close();});
    const client=new BackendClient("http://127.0.0.1:"+(server.address() as any).port,"test");
    await assert.rejects(watchDelivery(client,{dramaId:"drama",episodeId:"ep",operationId:"original"},()=>{operationId="replacement";firstStream!.destroy();}),/no longer the current episode run/);
    assert.equal(streams,2);assert.equal(reads,2);assert.equal(posts,0);
});

test("watch rejects unauthorized SSE immediately with no status reads",{timeout:5000},async t=>{
    let requests=0;const server=http.createServer((_req,res)=>{requests++;res.writeHead(401).end();});
    server.listen(0,"127.0.0.1");await once(server,"listening");t.after(()=>{server.closeAllConnections();server.close();});
    const client=new BackendClient("http://127.0.0.1:"+(server.address() as any).port,"bad-token");
    await assert.rejects(watchRun(client,{kind:"episode",id:"ep",runId:"r"},()=>assert.fail("unauthorized snapshot")),(e:any)=>e.status===401);
    assert.equal(requests,1);
});

test("selected run watch reconnects after clean EOF, does not re-read replayed notifications before sync", {timeout:5000},async t=>{
    let streams=0,reads=0,posts=0,status="running",firstStream:http.ServerResponse|undefined;
    const event=(seq:number)=>`id: f:${seq}\nevent: drama-production.updated\ndata: {"type":"drama-production.updated","entityId":"ep","payload":{"runId":"r"}}\n\n`;
    const server=http.createServer((req,res)=>{
        if(req.method!=="GET"){posts++;res.writeHead(500).end();return;}
        if(req.url?.startsWith("/events")){
            streams++;res.writeHead(200,{"content-type":"text/event-stream"});res.flushHeaders();
            if(streams===2){assert.match(req.url,/cursor=f%3A1/);res.write(event(2));res.write(event(3));}
            res.write(`id: f:${streams===1?1:3}\nevent: events.sync\ndata: {"reset":false}\n\n`);
            if(streams===1)firstStream=res;
            return;
        }
        reads++;res.setHeader("content-type","application/json");res.end(JSON.stringify({ok:true,run:{runId:"r",episodeId:"ep",status}}));
    });
    server.listen(0,"127.0.0.1");await once(server,"listening");t.after(()=>{server.closeAllConnections();server.close();});
    const client=new BackendClient("http://127.0.0.1:"+(server.address() as any).port,"test");
    const updates:any[]=[];
    const result:any=await watchRun(client,{kind:"episode",id:"ep",runId:"r"},v=>{updates.push(v);if(updates.length===1){status="succeeded";firstStream!.end();}});
    assert.equal(result.run.status,"succeeded");assert.equal(streams,2);assert.equal(reads,2);assert.equal(posts,0);
});

test("split preview resolves formal Clip numbers and apply sends the exact reviewed hash without re-resolving", {timeout:5000}, async t=>{
    const {runCanvasCli}=await import("./canvas-cli.js");
    const {mkdtempSync,writeFileSync,rmSync}=await import("node:fs");const {tmpdir}=await import("node:os");const {join}=await import("node:path");
    const requests:Array<{url:string;body?:unknown}>=[];const hash="a".repeat(64);
    const server=http.createServer(async(req,res)=>{
        const parts:Buffer[]=[];for await(const part of req)parts.push(part as Buffer);
        const body=parts.length?JSON.parse(Buffer.concat(parts).toString()):undefined;requests.push({url:req.url!,body});
        res.setHeader("content-type","application/json");
        if(req.url?.includes("?view=numbering")){res.end(JSON.stringify({production:{numbering:{items:[{clipNumber:1,segmentId:"SEG-a"},{clipNumber:2,segmentId:"stable-z"},{clipNumber:3,segmentId:"SEG-k"}],total:3,nextCursor:null}}}));return;}
        if(req.url?.endsWith("/split-preview")){res.end(JSON.stringify({sourceEpisodeId:"ep",planHash:hash,groups:[],blockedIssues:[],predictedNewVideoGenerations:0}));return;}
        res.end(JSON.stringify({applied:true,planHash:hash}));
    });server.listen(0,"127.0.0.1");await once(server,"listening");
    const original=process.env.INFINITE_CANVAS_BACKEND_URL, token=process.env.INFINITE_CANVAS_BACKEND_TOKEN;
    process.env.INFINITE_CANVAS_BACKEND_URL="http://127.0.0.1:"+(server.address() as any).port;process.env.INFINITE_CANVAS_BACKEND_TOKEN="test";
    const dir=mkdtempSync(join(tmpdir(),"split-cli-"));t.after(()=>{server.closeAllConnections();server.close();rmSync(dir,{recursive:true,force:true});if(original===undefined)delete process.env.INFINITE_CANVAS_BACKEND_URL;else process.env.INFINITE_CANVAS_BACKEND_URL=original;if(token===undefined)delete process.env.INFINITE_CANVAS_BACKEND_TOKEN;else process.env.INFINITE_CANVAS_BACKEND_TOKEN=token;});
    const p=await runCanvasCli(["episode","split-preview","--episode","ep","--after","2","--titles","one|two"]);
    assert.deepEqual(requests[1].body,{afterTargetIds:["stable-z"],titles:["one","two"]});
    const file=join(dir,"plan.json");writeFileSync(file,JSON.stringify(p));
    await runCanvasCli(["episode","split","--plan",file,"--operation-id","once"]);
    assert.equal(requests.length,3);assert.equal(requests[2].url,"/drama/episodes/ep/production/split");
    assert.deepEqual(requests[2].body,{afterTargetIds:["stable-z"],titles:["one","two"],expectedPlanHash:hash,operationId:"once"});
    await assert.rejects(runCanvasCli(["episode","split-preview","--episode","ep","--after","2,2"]),/strictly increasing/);
    assert.equal(requests.length,3);
});

test("project discovery and semantic review CLI group exact identities, preserve evidence and send one scoped edit-only apply",async t=>{
    const {runCanvasCli}=await import("./canvas-cli.js");
    const {mkdtempSync,writeFileSync,rmSync}=await import("node:fs");const {tmpdir}=await import("node:os");const {join}=await import("node:path");
    const requests:Array<{url:string;body?:unknown}>=[];const basis="a".repeat(64),digest="b".repeat(64);
    const evidence=(physical:string,assetId="new-room")=>({references:[{id:physical,assetId,ordinal:1,token:"<Picture 1>",role:"scene",usage:"reference",mediaType:"image",subjectId:assetId,pictureBindingId:"binding-"+assetId,picturePurpose:["environment"],storageKey:"image:"+assetId,label:assetId}],subjects:[],citations:[{
        token:"<Picture 1>",original:{id:"old-slot-"+physical,slotKind:"media",subjectId:"old-room",pictureBindingId:"old-binding",assetId:"old-room",sourceNodeId:null,role:"scene",usage:"reference",picturePurpose:["environment"],archiveKeys:["image:old-room"],archiveEvidence:"recorded"},current:{slotId:physical,subjectId:assetId,referenceIds:[physical]},originalDestinations:[],reason:"No unique original identity in current manifest"}]});
    const archive={storageKey:"image:old-room",sha256:digest,mimeType:"image/png",verified:true};
    const rows=["clip-A","clip-B","clip-C","clip-D","clip-E"].map((id,i)=>({targetId:id,status:"author_review",clipNumber:i+1,authorBasis:basis,prompt:"Original <Picture 1>. <d>Keep it.</d>",
        citationEvidence:evidence("live"+i,i<2?"new-room":"different-room"),archives:[archive,{...archive,storageKey:i<2?"image:new-room":"image:different-room"}],dialogue:["Keep it."]}));
    for (const row of rows.slice(3)) {row.citationEvidence.citations[0].original.archiveEvidence="unavailable";row.citationEvidence.citations[0].original.archiveKeys=[];}
    const server=http.createServer(async(req,res)=>{
        const parts:Buffer[]=[];for await(const part of req)parts.push(part as Buffer);
        const body=parts.length?JSON.parse(Buffer.concat(parts).toString()):undefined; requests.push({url:req.url!,body});
        res.setHeader("Content-Type","application/json");
        if(req.url?.startsWith("/drama/projects/search?")){res.end(JSON.stringify({ok:true,matches:[{dramaId:"drama",episodeId:"ep",episodeNumber:7,dramaName:"万妖姬录传"}],hasMore:false}));return;}
        if(req.url?.endsWith("/review-context")){res.end(JSON.stringify({ok:true,episodeId:"ep",canvasId:"canvas",revision:3,canvasRevision:5,rows,mediaSubmitted:false,mediaAuthorized:false}));return;}
        res.end(JSON.stringify({ok:true,episodeId:"ep",repaired:1,targets:[{targetId:"clip-A",nodeId:"node",segmentId:"physical",promptHash:basis}],mediaSubmitted:false,mediaAuthorized:false}));
    });server.listen(0,"127.0.0.1");await once(server,"listening");
    const original=process.env.INFINITE_CANVAS_BACKEND_URL,token=process.env.INFINITE_CANVAS_BACKEND_TOKEN;
    process.env.INFINITE_CANVAS_BACKEND_URL="http://127.0.0.1:"+(server.address() as any).port;process.env.INFINITE_CANVAS_BACKEND_TOKEN="test";
    const dir=mkdtempSync(join(tmpdir(),"review-cli-"));t.after(()=>{server.closeAllConnections();server.close();rmSync(dir,{recursive:true,force:true});if(original===undefined)delete process.env.INFINITE_CANVAS_BACKEND_URL;else process.env.INFINITE_CANVAS_BACKEND_URL=original;if(token===undefined)delete process.env.INFINITE_CANVAS_BACKEND_TOKEN;else process.env.INFINITE_CANVAS_BACKEND_TOKEN=token;});
    const found=await runCanvasCli(["project","find","--title","万妖姬录传"]) as any;
    assert.equal(found.matches[0].episodeId,"ep");assert.equal(new URL(requests[0].url,"http://local").searchParams.get("keyword"),"万妖姬录传");
    const result=await runCanvasCli(["refs","review-context","--episode","ep"]) as any;
    assert.equal(requests.length,2);assert.equal(requests[1].url,"/drama/episodes/ep/production/reference-repair/review-context");assert.deepEqual(requests[1].body,{});
    assert.equal(result.groups.length,4);assert.deepEqual(result.groups[0].targets.map((r:any)=>r.targetId),["clip-A","clip-B"]);
    assert.equal(result.archives.length,3);assert.equal(result.archives[0].fetch.sha256,digest);
    assert.deepEqual(result.rows[0].dialogue,["Keep it."]);assert.equal(result.rows.length,5);
    const file=join(dir,"review.json"),plan={episodeId:"ep",edits:[{targetId:"clip-A",basis,prompt:"Corrected <Picture 1>. <d>Keep it.</d>"}]};
    writeFileSync(file,JSON.stringify(plan));
    await assert.rejects(runCanvasCli(["refs","review-apply","--episode","ep","--plan",file]),/edit-only/);
    await assert.rejects(runCanvasCli(["refs","review-apply","--episode","different","--plan",file,"--edit-only"]),/exact episode/);
    assert.equal(requests.length,2);
    await runCanvasCli(["refs","review-apply","--episode","ep","--plan",file,"--edit-only"]);
    assert.equal(requests.length,3);assert.equal(requests[2].url,"/drama/episodes/ep/production/reference-repair/author-apply");assert.deepEqual(requests[2].body,{editOnly:true,edits:plan.edits});
});

test("folder take adoption accepts Clip selection version or explicit legacy whole-file hash, never both",async t=>{
    const {runCanvasCli}=await import("./canvas-cli.js");
    const requests:any[]=[];
    const server=http.createServer(async(req,res)=>{
        let body="";for await(const chunk of req)body+=chunk;
        const value=body?JSON.parse(body):undefined;
        requests.push({url:req.url,value});
        res.setHeader("content-type","application/json");
        res.end(JSON.stringify(req.url==="/folder-projects/open"?{sessionId:"fixture"}:{ok:true}));
    });
    server.listen(0,"127.0.0.1");await once(server,"listening");
    const previous=process.env.INFINITE_CANVAS_BACKEND_URL,token=process.env.INFINITE_CANVAS_BACKEND_TOKEN;
    process.env.INFINITE_CANVAS_BACKEND_URL="http://127.0.0.1:"+(server.address() as any).port;
    process.env.INFINITE_CANVAS_BACKEND_TOKEN="test";
    t.after(()=>{server.closeAllConnections();server.close();if(previous===undefined)delete process.env.INFINITE_CANVAS_BACKEND_URL;else process.env.INFINITE_CANVAS_BACKEND_URL=previous;if(token===undefined)delete process.env.INFINITE_CANVAS_BACKEND_TOKEN;else process.env.INFINITE_CANVAS_BACKEND_TOKEN=token;});
    const args=["folder","adopt",".","--episode","ep","--clip","c1","--take","take1"],hash="a".repeat(64);
    await runCanvasCli([...args,"--selection-version",hash]);
    assert.deepEqual(requests[1].value,{episodeId:"ep",clipId:"c1",takeId:"take1",selectionVersion:hash});
    await runCanvasCli([...args,"--basis",hash]);
    assert.deepEqual(requests[3].value,{episodeId:"ep",clipId:"c1",takeId:"take1",selectionHash:hash});
    await assert.rejects(runCanvasCli([...args,"--basis",hash,"--selection-version",hash]),/exactly one selection basis/);
    assert.equal(requests.length,4);
});


test("folder conditional selection requires the reviewed Clip token and explicit opt-in",async t=>{
    const {runCanvasCli}=await import("./canvas-cli.js");
    const requests:any[]=[];const server=http.createServer(async(req,res)=>{let body="";for await(const chunk of req)body+=chunk;requests.push({url:req.url,body:JSON.parse(body||"null")});res.setHeader("content-type","application/json");res.end(JSON.stringify(req.url==="/folder-projects/open"?{sessionId:"fixture"}:{ok:true}));});
    server.listen(0,"127.0.0.1");await once(server,"listening");
    const previous=process.env.INFINITE_CANVAS_BACKEND_URL,token=process.env.INFINITE_CANVAS_BACKEND_TOKEN;
    process.env.INFINITE_CANVAS_BACKEND_URL="http://127.0.0.1:"+(server.address() as any).port;process.env.INFINITE_CANVAS_BACKEND_TOKEN="test";
    t.after(()=>{server.closeAllConnections();server.close();if(previous===undefined)delete process.env.INFINITE_CANVAS_BACKEND_URL;else process.env.INFINITE_CANVAS_BACKEND_URL=previous;if(token===undefined)delete process.env.INFINITE_CANVAS_BACKEND_TOKEN;else process.env.INFINITE_CANVAS_BACKEND_TOKEN=token;});
    const hash="a".repeat(64),selectionVersion="b".repeat(64),args=["folder","run",".","--episode","ep","--clip","clip","--model","fixed","--attempt-id","11111111-1111-4111-8111-111111111111","--basis",hash,"--execution-only"];
    await assert.rejects(runCanvasCli([...args,"--select-if-unchanged"]),/requires both/);assert.equal(requests.length,0);
    await runCanvasCli([...args,"--select-if-unchanged","--selection-version",selectionVersion]);assert.deepEqual(requests[1].body.selectIfUnchanged,{selectionVersion});
    await runCanvasCli(args);assert.equal(requests[3].body.selectIfUnchanged,undefined);
    await runCanvasCli(["folder","batch-preview",".","--episode","ep","--clips","c1,c2","--model","fixed","--select-if-unchanged"]);assert.equal(requests[5].body.selectIfUnchanged,true);
});

test("unattended folder CLI previews explicit stable scopes and starts only reviewed plan with explicit execution-only",async t=>{
    const {runCanvasCli}=await import("./canvas-cli.js"),fs=await import("node:fs"),os=await import("node:os"),path=await import("node:path");
    const {initFolderProject}=await import("./drama/folder-project.js");
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),"production-cli-")),root=path.join(temp,"show");t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));initFolderProject(root,{id:"show",title:"Fixture"});
    const put=(p:string,v:unknown)=>{const file=path.join(root,p);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,typeof v==="string"?v:JSON.stringify(v));};
    put("project.json",{formatVersion:1,id:"show",title:"Fixture",episodes:["ep"]});put("episodes/ep/episode.json",{id:"ep",title:"E",scenes:["scene"]});put("episodes/ep/script.md","Story");put("episodes/ep/scenes/scene.json",{id:"scene",shots:[{id:"shot",duration:4,characters:[]}],clips:[{id:"clip",shotIds:["shot"]}]});put("episodes/ep/prompts/clip.md","Prompt");put("episodes/ep/selections.json",{});
    const requests:any[]=[];const server=http.createServer(async(req,res)=>{let body="";for await(const chunk of req)body+=chunk;requests.push({url:req.url,body:JSON.parse(body||"null")});res.setHeader("content-type","application/json");res.end(JSON.stringify(req.url==="/folder-projects/open"?{sessionId:"fixture"}:{ok:true}));});
    server.listen(0,"127.0.0.1");await once(server,"listening");const previous=process.env.INFINITE_CANVAS_BACKEND_URL,token=process.env.INFINITE_CANVAS_BACKEND_TOKEN;process.env.INFINITE_CANVAS_BACKEND_URL="http://127.0.0.1:"+(server.address() as any).port;process.env.INFINITE_CANVAS_BACKEND_TOKEN="test";
    t.after(()=>{server.closeAllConnections();server.close();if(previous===undefined)delete process.env.INFINITE_CANVAS_BACKEND_URL;else process.env.INFINITE_CANVAS_BACKEND_URL=previous;if(token===undefined)delete process.env.INFINITE_CANVAS_BACKEND_TOKEN;else process.env.INFINITE_CANVAS_BACKEND_TOKEN=token;});
    await runCanvasCli(["production","preview",root,"--episodes","ep","--model","fixed"]);assert.deepEqual(requests[1].body,{targets:[{episodeId:"ep",clipId:"clip"}],skipCurrentSelected:true,model:"fixed"});
    const plan={version:1,fixture:"reviewed"},planFile=path.join(temp,"plan.json");fs.writeFileSync(planFile,JSON.stringify({plan}));
    await assert.rejects(runCanvasCli(["production","start",root,"--plan",planFile]),/execution-only/);
    assert.equal(requests.length,2);
    await runCanvasCli(["production","start",root,"--plan",planFile,"--execution-only"]);assert.deepEqual(requests[3].body,plan);
    await runCanvasCli(["production","status",root]);assert.match(requests[4].url,/production\/status$/);
    await runCanvasCli(["production","pause",root,"--plan-id","a".repeat(64)]);assert.deepEqual(requests[5].body,{directory:root,planId:"a".repeat(64),action:"pause"});
    await runCanvasCli(["production","preview",root,"--episode","ep","--clips","clip","--model","fixed"]);assert.deepEqual(requests[7].body,{targets:[{episodeId:"ep",clipId:"clip"}],skipCurrentSelected:true,model:"fixed"});
    await assert.rejects(runCanvasCli(["production","preview",root,"--episode","ep","--clips","missing","--model","fixed"]),/existing stable clip IDs/);assert.equal(requests.length,8);
});

test("formal folder directing rules and storyboard commands read saved policy and do not mutate authoring",async t=>{
 const {runCanvasCli}=await import("./canvas-cli.js"),fs=await import("node:fs"),os=await import("node:os"),path=await import("node:path");
 const {initFolderProject}=await import("./drama/folder-project.js");
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),"director-policy-cli-")),root=path.join(temp,"show");t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));initFolderProject(root,{id:"show",title:"Fixture"});
 const put=(p:string,v:unknown)=>{const file=path.join(root,p);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,typeof v==="string"?v:JSON.stringify(v));};
 put("project.json",{formatVersion:1,id:"show",title:"Fixture",episodes:["ep"],directingRules:{pacing:"standard"}});
 put("episodes/ep/episode.json",{id:"ep",title:"E",scenes:["scene"],directingRules:{dialogueDensity:"sparse"}});
 put("episodes/ep/script.md","Original");put("episodes/ep/scenes/scene.json",{id:"scene",shots:[{id:"s",duration:12,characters:[]}],clips:[{id:"clip",shotIds:["s"]}]});put("episodes/ep/prompts/clip.md","Original Prompt");put("episodes/ep/selections.json",{});
 const rules:any=await runCanvasCli(["rules","inspect",root,"--episode","ep"]);
 assert.equal(rules.rules.pacing,"standard");assert.equal(rules.settings.Dialogue,"sparse");
 const audit:any=await runCanvasCli(["storyboard","audit",root,"--episode","ep","--clips","clip"]);
 assert.equal(audit.metrics.averageShotSeconds,12);assert.equal(audit.metrics.targetAverageSeconds,3.5);
 assert.ok(audit.findings.some((f:any)=>f.code==="SHOT_LONGER_THAN_PACING"&&f.severity==="warning"));
 assert.equal(audit.mediaSubmitted,false);
 const context:any=await runCanvasCli(["storyboard","context",root,"--episode","ep"]);
 assert.equal(context.clips[0].prompt,"Original Prompt");
 assert.equal(fs.readFileSync(path.join(root,"episodes/ep/prompts/clip.md"),"utf8"),"Original Prompt");
});
