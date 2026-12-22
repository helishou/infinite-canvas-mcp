import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import { H3_EXPLICIT_WORKFLOW_SIZE } from "@basketikun/canvas-agent/drama/video-resolution";
import { BackendDatabase } from "../db.js";
import { BackendEventBus } from "../events.js";
import { createStores } from "../stores/index.js";
import { CanvasGenerationService } from "./generation-service.js";
import { freezeHostedH3Clip, launchFrozenHostedH3Clip } from "./hosted-h3.js";
import { CanvasH3Runner } from "./h3-runner.js";
import { CanvasVideoDispatcher } from "./video-dispatcher.js";

test("freeze all geometry privately; reopen SQLite, single/batch send only the pinned plan to the HTTP gateway", async t => {
    const revision = "v1:" + "a".repeat(64), seen: Record<string, any>[] = [];
    let liveRevision = revision;
    const httpd = http.createServer(async (req,res) => {
        res.setHeader("content-type","application/json");
        if (req.url === "/v1/models/shot?video_workflow_plan=1&reference_count=0") return res.end(JSON.stringify({
            id: "shot", workflow_revision: liveRevision, run_target: "local",
            fields: [{ id: "w", input: "width", type: "number" }, { id: "h", input: "height", type: "number" },
                { id: "mp", input: "megapixels", type: "number" }, { id: "text", isPrompt: true, type: "text" },
                {id:"picture",type:"image"}, {id:"voice",type:"audio"}],
            media_inputs: { images: ["picture"], audios: ["voice"], videos: [] }
        }));
        if (req.method === "POST" && req.url?.startsWith("/v1/videos")) {
            let body=""; for await (const chunk of req) body += chunk;
            seen.push(JSON.parse(body)); res.statusCode=422;
            return res.end(JSON.stringify({error:{code:"invalid_request",message:"synthetic stop after POST"}}));
        }
        res.statusCode=404;res.end("{}");
    });
    await new Promise<void>(resolve => httpd.listen(0,"127.0.0.1",resolve));
    t.after(() => { httpd.closeAllConnections(); httpd.close(); });
    const dir=mkdtempSync(join(tmpdir(),"hosted-contract-")), file=join(dir,"tasks.sqlite");
    let db=new BackendDatabase(file), stores=createStores(db);
    t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
    const model="ch::shot", baseUrl="http://127.0.0.1:"+(httpd.address() as {port:number}).port;
    stores.settings.set("ai.config",{ channels:[{id:"ch",kind:"api",baseUrl,models:[{name:"shot"}]}] });
    const refs=[["picture","image","image/png","scene"],["voice","audio","audio/wav","voice"]].map(([id,type,mimeType,role])=>{
        const file=stores.media.store(Buffer.from("frozen "+id),{name:id+"."+mimeType.split("/")[1],mimeType,category:"input"});
        return { id, assetId:id,mediaType:type,role,enabled:true,label:id,storageKey:file.storageKey };
    });
    const clips=["a","b","c"].map(id=>({ id,prompt:`Frozen shot ${id}.`,duration:4,mode:"t2v",aspectRatio:"16:9",megapixels:0.4,
        selectedVideoModelEnabled:true, selectedVideoModel:model,
        selectedVideoModelFieldValues:{ [model+"::shot"]:{w:864,h:480,mp:0.4,[H3_EXPLICIT_WORKFLOW_SIZE]:true} },
        ...(id==="b"? {mode:"ref2va",referenceBindings:refs}:{}),result:"/media/old",resultStorageKey:"video:old",cacheFingerprint:"old" }));
    db.createCanvasProject({id:"p",nodes:[{id:"n",type:"minimax-h3:video",metadata:{segments:clips}}],connections:[]});
    const project = stores.projects.get("p")!;
    const ctx={project,nodeId:"n",defaults:{},forceRegenerate:false};
    const single=await freezeHostedH3Clip(stores,{...ctx,segmentIds:["a"],videoSettings:{model,resolution:"1080p",aspectRatio:"16:9"}});
    const batch=await freezeHostedH3Clip(stores,{...ctx,segmentIds:["b","c"],videoSettings:{resolution:"1080p",aspectRatio:"9:16"}});
    for (const [f,geometry] of [[single,[1920,1088,1920,1080]],[batch,[1088,1920,1080,1920]]] as const) {
        assert.equal(f.input.forceRegenerate,true); assert.equal(f.plan.plans.length,f.targetMetadata.length);
        for (const m of f.targetMetadata) assert.deepEqual([m.width,m.height,m.finalWidth,m.finalHeight,m.megapixels,m.workflowRevision],[...geometry,2,revision]);
    }
    const portraitPreset=structuredClone(project);
    (portraitPreset.nodes as any[])[0].metadata.segments[0].selectedVideoModelFieldValues[model+"::shot"]={w:480,h:864,mp:0.4,[H3_EXPLICIT_WORKFLOW_SIZE]:true};
    const portrait=await freezeHostedH3Clip(stores,{...ctx,project:portraitPreset,segmentIds:["a"],videoSettings:{resolution:"1080p"}});
    assert.equal(portrait.targetMetadata[0].size,"1088x1920","tier alone respects the selected portrait preset even if saved aspect is old");
    assert.equal(seen.length,0);
    assert.deepEqual(stores.projects.get("p"),project);
    stores.settings.set("test.frozen",[single,batch]);
    db.applyCanvasProjectOperations("p",undefined,[{type:"update_h3_segment",nodeId:"n",segmentId:"b",patch:{prompt:"New editable draft",megapixels:0.8,referenceBindings:[]}}],{});
    db.close();db=new BackendDatabase(file);stores=createStores(db);
    const [one,many]=stores.settings.get("test.frozen") as [typeof single,typeof batch];
    const events=new BackendEventBus();
    const video=new CanvasVideoDispatcher(stores,{getConfig:()=>null} as never,{} as never);
    const runner=new CanvasH3Runner(stores,events,video);
    const generation=new CanvasGenerationService({} as never,stores,events,undefined,video,runner);
    const finish=async(id:string)=>{ for(let i=0;i<400;i++){ const task=stores.tasks.get(id);if(task && ["failed","succeeded","cancelled"].includes(task.status))return;await wait(20); } assert.fail("parent did not settle"); };
    for(const [taskId,f] of [["test-hosted-one",one],["test-hosted-many",many]] as const){
        await launchFrozenHostedH3Clip(generation,f,taskId);await finish(taskId);
        const count=seen.length;await launchFrozenHostedH3Clip(generation,f,taskId);assert.equal(seen.length,count);
    }
    assert.deepEqual(seen.map(v=>[v.prompt,v.size,v.fields.w,v.fields.h,v.fields.mp,v.expected_workflow_revision]),
        [["Frozen shot a.","1920x1088",1920,1088,2,revision],["Frozen shot b.","1088x1920",1088,1920,2,revision],["Frozen shot c.","1088x1920",1088,1920,2,revision]]);
    for(const id of ["picture","voice"]) assert.equal(Buffer.from(String(seen[1].fields[id]).split(",")[1],"base64").toString(),"frozen "+id);
    assert.equal((stores.projects.get("p")!.nodes as any[])[0].metadata.segments[1].prompt,"New editable draft");
    await assert.rejects(launchFrozenHostedH3Clip(generation,one,"test-hosted-many"),/幂等|idempotency/i);
    const changed=structuredClone(one); changed.targetMetadata[0].width=864;
    await assert.rejects(launchFrozenHostedH3Clip(generation,changed,"bad"),/HOSTED_PLAN_CHANGED/);
    liveRevision="v1:"+"b".repeat(64);
    await launchFrozenHostedH3Clip(generation,one,"revised");await finish("revised");
    assert.equal(seen.length,3);
});

test("hosted tail never uses a previous selected take: exact receipt required; changed draft keeps old selection and new history", async t => {
    const db=new BackendDatabase(":memory:");t.after(()=>db.close());
    const stores=createStores(db),events=new BackendEventBus(), model="ch::shot";
    const server=http.createServer((_req,res)=>{res.setHeader("content-type","application/json");res.end(JSON.stringify({id:"shot",workflow_revision:"v1:"+"e".repeat(64)}));});
    await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
    t.after(()=>{server.closeAllConnections();server.close();});
    stores.settings.set("ai.config",{channels:[{id:"ch",kind:"api",baseUrl:"http://127.0.0.1:"+(server.address() as {port:number}).port}]});
    const base={mode:"t2v", duration:4, noiseSeedMode:"fixed", seed:77, noiseSeed:77, selectedVideoModelEnabled:true,selectedVideoModel:model,aspectRatio:"16:9",megapixels:2};
    const previous=stores.media.store(Buffer.from("previous old"),{name:"old.mp4",mimeType:"video/mp4",category:"output"});
    const selected=stores.media.store(Buffer.from("selected existing"),{name:"selected.mp4",mimeType:"video/mp4",category:"output"});
    const tail=stores.media.store(Buffer.from("captured tail"),{name:"tail.png",mimeType:"image/png",category:"input"});
    db.createCanvasProject({id:"p",nodes:[{id:"n",type:"minimax-h3:video",metadata:{segments:[
        {...base,id:"a",prompt:"Source",tailFrameContinuation:true}, {...base,id:"b",prompt:"Destination",resultStorageKey:selected.storageKey,result:stores.media.url(selected)}
    ]}}],connections:[]});
    const project=stores.projects.get("p")!,ctx={project,nodeId:"n",defaults:{},forceRegenerate:true};
    await assert.rejects(freezeHostedH3Clip(stores,{...ctx,segmentIds:["b"]}),/前置|上一段|依赖/);
    const source=await freezeHostedH3Clip(stores,{...ctx,segmentIds:["a"]});
    const destination=await freezeHostedH3Clip(stores,{...ctx,segmentIds:["b"],predecessor:{nodeId:"n",segmentId:"a"}});
    db.applyCanvasProjectOperations("p",undefined,[{type:"update_h3_segment",nodeId:"n",segmentId:"b",patch:{prompt:"Newer written draft"}}],{});
    const sent:any[] = [], outputs:ReturnType<typeof stores.media.store>[]=[];
    const dispatcher={ generationSettings:()=>({}),start(input:any,onCreated:(task:any)=>void) {
        sent.push(input);
        const child=stores.tasks.create(input.clientTaskId,"canvas-video",input,input.params);
        onCreated(child);
        const output=stores.media.store(Buffer.from("video "+child.id),{name:"new.mp4",mimeType:"video/mp4",category:"output",width:1920,height:1088});
        const requestId="request-"+child.id, baseUrl="http://127.0.0.1:"+(server.address() as {port:number}).port;
        stores.tasks.addEvent(child.id,"engine_video_request",{ requestId, model:"shot",canvasModel:model,baseUrl,workflowRevision:"v1:"+"e".repeat(64),effectiveSize:{width:1920,height:1088,size:"1920x1088"} });
        stores.tasks.addEvent(child.id,"engine_submitted",{ requestId, engineTaskId:"original-engine-"+child.id,workflowRevision:"v1:"+"e".repeat(64) });
        outputs.push(output);
        stores.tasks.update(child.id,{status:"succeeded",progress:1,result:{media:[{url:stores.media.url(output),storageKey:output.storageKey,mimeType:"video/mp4"}]}});
        return {taskId:child.id};
    }};
    const runner=new CanvasH3Runner(stores,events,dispatcher as never);
    const captured:string[]=[];Object.assign(runner,{captureTailFrame:async(p:string)=>{captured.push(p);return tail;}});
    const gen=new CanvasGenerationService({} as never,stores,events,undefined,undefined,runner);
    const finish=async(id:string)=>{for(let i=0;i<200;i++){if(["succeeded","failed"].includes(stores.tasks.get(id)!.status))break;await wait(10);}
        assert.equal(stores.tasks.get(id)!.status,"succeeded",stores.tasks.get(id)?.error||id);};
    await launchFrozenHostedH3Clip(gen,source,"host-a");await finish("host-a");
    const wrong={nodeId:"n",segmentId:"a",storageKey:previous.storageKey,taskId:"host-a"};
    await assert.rejects(launchFrozenHostedH3Clip(gen,destination,"host-b",wrong),/RECEIPT_MISMATCH/);
    assert.deepEqual(sent.map(s=>s.prompt),["Source"]);
    await launchFrozenHostedH3Clip(gen,destination,"host-b",{...wrong,storageKey:outputs[0].storageKey,tailFrameStorageKey:"unproven-still"});await finish("host-b");
    assert.deepEqual(captured,[outputs[0].filePath]);
    assert.deepEqual(sent[1].references.map((r:any)=>r.storageKey),[tail.storageKey]);
    const dest=(stores.projects.get("p")!.nodes as any[])[0].metadata.segments[1];
    assert.equal(dest.prompt,"Newer written draft");assert.equal(dest.resultStorageKey,selected.storageKey);
    assert.equal(dest.inputOutdated,true);assert.ok(dest.results.some((row:any)=>row.storageKey===outputs[1].storageKey));

    const next={...ctx,project:stores.projects.get("p")!,segmentIds:["a"],forceRegenerate:false};
    const reusable=await freezeHostedH3Clip(stores,next);
    assert.ok(reusable.plan.plans[0].hostedReuse, "must prove the exact archived prior child, not simply skip or render again");
    const oldChild=sent[0].clientTaskId;
    assert.equal(reusable.plan.plans[0].hostedReuse.childTaskId,oldChild);
    await launchFrozenHostedH3Clip(gen,reusable,"run-reuse");await finish("run-reuse");
    const receipt=stores.tasks.events("run-reuse").find(e=>e.type==="clip_reused");
    assert.equal(receipt?.payload.childTaskId,oldChild);
    assert.equal(receipt?.payload.hostedInputFingerprint,reusable.targetMetadata[0].inputFingerprint);
    assert.equal(sent.length,2,"explicit verified reuse does not submit a new child");
    // A change to the chosen workflow, geometry or authored input cannot borrow the old clip.
    const small=await freezeHostedH3Clip(stores,{...next,videoSettings:{resolution:"480p"}});
    assert.equal(small.plan.plans[0].hostedReuse,undefined);assert.equal(small.targetMetadata[0].finalWidth,854);
    const force=await freezeHostedH3Clip(stores,{...next,forceRegenerate:true});
    assert.equal(force.plan.plans[0].hostedReuse,undefined);
    db.applyCanvasProjectOperations("p",undefined,[{type:"update_h3_segment",nodeId:"n",segmentId:"a",patch:{prompt:"Another source"}}],{});
    const changed=await freezeHostedH3Clip(stores,{...next,project:stores.projects.get("p")!});
    assert.equal(changed.plan.plans[0].hostedReuse,undefined);
});
