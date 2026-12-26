import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { directorProductionSchema, readEpisodeStoryBeats } from "@basketikun/canvas-agent/drama/production-contract";
import { bundledSourceValidatorIdentity } from "@basketikun/canvas-agent/skills/acheng";
import { BackendDatabase } from "../db.js";
import { EpisodeProductionRunner } from "../drama/production-runner.js";
import type { CanvasGenerationService } from "../canvas/generation-service.js";
import { EpisodeProductionService } from "../drama/production.js";
import { DramaPipeline } from "../drama/pipeline.js";
import { PipelineStore } from "../drama/pipeline-store.js";
import { requestOpenAiText, resolveTextProvider } from "../canvas/text-dispatcher.js";
import { registerBackendMcpHttpRoutes } from "../mcp.js";
import { startServer } from "../server.js";
import { registerDramaSourceChapterRoutes } from "./drama-source-chapter-routes.js";
import { registerDramaScriptRoutes } from "./drama-planning-routes.js";
import { registerDramaProductionRoutes } from "./drama-production-routes.js";

test("新建分集经实际 HTTP/MCP 初始化、拆镜、发布、H3 投影与连续性检查均不依赖外部导演包", async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "native-first-split-"));
    const token = process.env.INFINITE_CANVAS_BACKEND_TOKEN, home = process.env.INFINITE_CANVAS_ACHENG_HOME;
    process.env.INFINITE_CANVAS_BACKEND_TOKEN = "fixture";
    process.env.INFINITE_CANVAS_ACHENG_HOME = path.join(dir, "missing-legacy");
    const file = path.join(dir, "runtime.sqlite");
    const db = new BackendDatabase(file);
    db.upsertCanvasFolder({id:"drama",name:"楼梯",isDrama:true,createdAt:new Date().toISOString()});
    const config = {url:"http://127.0.0.1",token:"fixture",port:0,origins:[]};
    const {app,stores} = startServer(db,config);
    const service = new EpisodeProductionService(db,undefined,dir);
    const runner = new EpisodeProductionRunner(service,stores,{start(){assert.fail("no media generation during split")}} as unknown as CanvasGenerationService);
    registerDramaProductionRoutes(app,service,runner);
    registerDramaScriptRoutes(app,db,stores);
    registerDramaSourceChapterRoutes(app,db);
    const identity = bundledSourceValidatorIdentity();
    let modelCalls = 0, expectedScene = "";
    app.post("/mock/v1/chat/completions", (req,res) => {
        modelCalls++;
        const message = modelCalls === 1
            ? "本集梗概：夜里有人敲门。\n场1｜内景·楼梯｜夜｜灯亮了。\n开场钩子：空屋铃响\n结尾悬念：楼梯消失"
            : JSON.stringify({demand:"楼梯",scenes:[{sceneKey:"scene-new",environmentId:expectedScene,sceneName:"楼梯",
                beats:[{title:"灯亮",visual:"灯从楼梯顶端亮起。",seconds:5,scene_id:expectedScene},{title:"台阶消失",visual:"最后一级台阶慢慢消失。",seconds:5,scene_id:expectedScene}]}]});
        res.json({choices:[{message:{content:message}}]});
    });
    app.post("/canvas/generation",async (req,res)=>{
        assert.equal(req.body.mode,"text");
        // Use the real text-provider HTTP adapter, replacing only media task scheduling
        // with a completed mock text task. Every production mutation below is real.
        const director = service.get("ep").draft.director!;
        expectedScene = String((director.source.script_scenes as any[])[0].scene_id);
        try {
            const provider = resolveTextProvider(stores.settings.get("ai.config"), "mock");
            const text = await requestOpenAiText(provider, req.body.prompt, []);
            const task = stores.tasks.create("text-split","canvas-text",req.body,{});
            stores.tasks.update(task.id,{status:"succeeded",progress:1,result:{texts:[{content:text}]}});
            res.json({ok:true,taskId:task.id});
        } catch (error) { res.status(400).json({error:String(error)}); }
    });
    const server = app.listen(0,"127.0.0.1"); await once(server,"listening");
    config.url = "http://127.0.0.1:"+(server.address() as {port:number}).port;
    stores.settings.set("ai.config",{textModel:"mock",channels:[{id:"mock",apiFormat:"openai-chat",baseUrl:config.url+"/mock",apiKey:"fixture",models:[{name:"mock",capability:"text"}]}]});
    const routes = registerBackendMcpHttpRoutes(app,config);
    const client = new Client({name:"native-split-test",version:"1"});
    const pipelineStore = new PipelineStore(file);
    const pipeline = new DramaPipeline({store:pipelineStore,token:"fixture",baseUrl:config.url,resolveTextModel:()=>"mock"});
    t.after(async ()=>{
        await client.close(); await routes.closeAll(); server.closeAllConnections();
        await new Promise<void>(resolve=>server.close(()=>resolve()));
        await pipeline.stop(); pipelineStore.close(); db.close();
        await fs.rm(dir,{recursive:true,force:true});
        if(token === undefined) delete process.env.INFINITE_CANVAS_BACKEND_TOKEN; else process.env.INFINITE_CANVAS_BACKEND_TOKEN=token;
        if(home === undefined) delete process.env.INFINITE_CANVAS_ACHENG_HOME; else process.env.INFINITE_CANVAS_ACHENG_HOME=home;
    });
    await client.connect(new StreamableHTTPClientTransport(new URL(config.url+"/mcp")));
    const req=async(method:string,route:string,body?:unknown)=>{
        const response=await fetch(config.url+route,{method,headers:{authorization:"Bearer fixture","content-type":"application/json"},...(body?{body:JSON.stringify(body)}:{})});
        return {status:response.status,json:await response.json() as any};
    };
    const call=async(name:string,args:Record<string,unknown>)=>{
        const response:any=await client.callTool({name,arguments:{kind:"episode",id:"ep",...args}});
        assert.equal(response.isError,undefined,JSON.stringify(response.content));
        return JSON.parse(response.content[0].text);
    };
    const created=await req("POST","/drama/projects/drama/episodes",{id:"ep",episodeNumber:1,title:"楼梯",synopsis:"场景：楼梯\n灯亮了。"});
    assert.equal(created.status,201,JSON.stringify(created.json));
    const init={operationId:"native-first",expectedRevision:0,ops:[{type:"initialize_director_from_demand"}]};
    const preflight=await call("production_preflight",{action:"edit",request:init,view:"diagnostics"});
    assert.equal(preflight.preflight.valid,true,JSON.stringify(preflight));
    await call("production_edit",init);
    assert.deepEqual(service.get("ep").draft.director?.sourceValidator,identity); assert.equal(service.get("ep").draft.director?.engine,undefined);
    const result=await (pipeline as any).runScript("ep","drama",{},undefined);
    assert.equal(result.shots,2,JSON.stringify(result)); assert.equal(modelCalls,2);
    const saved=service.get("ep"), director=saved.draft.director!;
    assert.deepEqual(readEpisodeStoryBeats(saved.draft),{hook:"空屋铃响",cliffhanger:"楼梯消失"});
    assert.equal(director.engine,undefined); assert.deepEqual(director.sourceValidator,identity);
    assert.equal((director.source.shots as any[]).length,2); assert.ok(saved.draft.clipGroups.length);
    assert.equal(saved.published?.director?.sourceHash,director.sourceHash);
    const info=service.episodeInfo("ep");
    const project=db.getCanvasProject(info.canvasId!);
    assert.ok(project?.nodes.length);
    assert.ok(saved.draft.clipGroups.every(group=>group.nodeId && group.segmentId),JSON.stringify(saved.draft.clipGroups));
    const before=service.get("ep");
    const generation = await service.preflight("ep", {action:"generate",request:{inputBasis:"canvas",runId:"must-block",idempotencyKey:"must-block",expectedRevision:before.revision,targets:["segment:"+before.draft.clipGroups[0].id]}});
    assert.equal(generation.generationReady,false,JSON.stringify(generation));
    assert.doesNotMatch(JSON.stringify(generation.diagnostics),/active\.json|缺少 Acheng|ENGINE_UNAVAILABLE/);
    assert.ok(generation.diagnostics.some(item=>/prompt|提示词|model|模型/i.test(item.code+" "+item.message)),JSON.stringify(generation));
    assert.equal(stores.tasks.list().filter(task=>task.kind!=="canvas-text").length,0);
    const legacyFixture=JSON.parse(await fs.readFile(new URL("./fixtures/version-compare-real.json",import.meta.url),"utf8"));
    const legacy=JSON.parse(legacyFixture.versions[2].snapshotJson).director;
    assert.ok(legacy.artifacts.length);
    assert.equal(directorProductionSchema.safeParse({...legacy,engine:undefined,sourceValidator:identity}).success,false,
        "真实旧工件不允许丢失编译器身份，再冒充原生稿");
    const bad=structuredClone(director);
    (bad.source.segments as any[])[0].shot_ids=["invented-id"];
    const rejected=await req("POST","/drama/episodes/ep/production/ops",{operationId:"bad-shot",ops:[{type:"set_director_production",director:bad}]});
    assert.equal(rejected.status>=400,true,JSON.stringify(rejected.json)); assert.equal(service.get("ep").revision,before.revision);
    const continuity=await service.checkContinuity("ep",{operationId:"native-continuity",expectedRevision:before.revision});
    assert.match(continuity.runtimeId || continuity.report?.runtimeId || "",/canvas-bundled-source-validator:continuity:/);
    // A native draft has no compiler receipts. Stripping the identity or importing a
    // historical compiler artifact without its true engine must fail schema validation.
    const noId=structuredClone(director); delete noId.sourceValidator;
    assert.equal(directorProductionSchema.safeParse(noId).success,false);
    assert.equal(director.artifacts.length,0);
    const publishedSource=structuredClone(saved.published!.director!.source);
    const revision=service.get("ep").revision;
    await service.edit("ep",{operationId:"rename-beats",expectedRevision:revision,ops:[{type:"set_episode_story_beats",hook:"临时",cliffhanger:""}]});
    await service.restore("ep",saved.publishedVersion,"restore-native",service.get("ep").revision);
    const reopened=new BackendDatabase(file);
    try {
        const readback=new EpisodeProductionService(reopened,undefined,dir).get("ep");
        assert.deepEqual(readback.draft.director!.source,publishedSource);
        assert.equal(readback.draft.director!.engine,undefined);
        assert.deepEqual(readback.draft.director!.sourceValidator,identity);
        assert.deepEqual(readback.draft.storyBeats,saved.published!.storyBeats);
    } finally { reopened.close(); }
});


test("离线旧版本恢复保留实际编译器与已存 H3 回执，不能迁成无编译器的假稿", async t => {
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),"legacy-source-restore-"));
    const priorHome=process.env.INFINITE_CANVAS_ACHENG_HOME;
    process.env.INFINITE_CANVAS_ACHENG_HOME=path.join(dir,"absent-runtime");
    const db=new BackendDatabase(path.join(dir,"db.sqlite"));
    t.after(async()=>{
        db.close(); await fs.rm(dir,{recursive:true,force:true});
        if(priorHome === undefined) delete process.env.INFINITE_CANVAS_ACHENG_HOME; else process.env.INFINITE_CANVAS_ACHENG_HOME=priorHome;
    });
    db.upsertCanvasFolder({id:"d",name:"历史集",isDrama:true,createdAt:new Date().toISOString()});
    db.upsertDramaEpisode({id:"old",dramaId:"d",episodeNumber:1,title:"历史集",synopsis:""});
    const fixture=JSON.parse(await fs.readFile(new URL("./fixtures/version-compare-real.json",import.meta.url),"utf8"));
    const version=fixture.versions[2], data=JSON.parse(version.snapshotJson);
    delete data.shots; delete data.scenes; delete data.clipGroups;
    const raw=JSON.stringify(data);
    db.db.prepare("INSERT INTO episode_production_versions(episode_id,version,stage,snapshot_json,impact_json,created_at) VALUES ('old',?,?,?,?,?)").run(version.version,version.stage,raw,version.impactJson,version.createdAt);
    db.db.prepare("INSERT INTO episode_productions(episode_id,revision,draft_json,published_json,published_version,updated_at) VALUES ('old',10,?,?,?,?)").run(raw,raw,version.version,version.createdAt);
    const service=new EpisodeProductionService(db,undefined,dir);
    const before=service.version("old",version.version).snapshot;
    assert.ok(before.director?.engine && before.director.artifacts.length);
    await service.edit("old",{operationId:"temporary-beat",ops:[{type:"set_episode_story_beats",hook:"临时",cliffhanger:""}]});
    const restored=service.restore("old",version.version,"restore",service.get("old").revision);
    assert.deepEqual(restored.draft.director?.engine,before.director.engine);
    assert.deepEqual(restored.draft.director?.artifacts,before.director.artifacts);
    assert.equal(restored.draft.director?.sourceHash,before.director.sourceHash);
    assert.equal(restored.draft.director?.sourceValidator,undefined);
    const versionsRow=db.db.prepare("SELECT snapshot_json FROM episode_production_versions WHERE episode_id='old' AND version=?").get(version.version);
    assert.equal(versionsRow?.snapshot_json,raw);
    assert.equal(db.listTasks().length,0);
});

test("原生无编译器稿可提交已具备真实画布正文的生成批次，冻结原 H3 输入而非伪造编译回执", async t=>{
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),"native-h3-"));
    const priorHome=process.env.INFINITE_CANVAS_ACHENG_HOME; process.env.INFINITE_CANVAS_ACHENG_HOME=path.join(dir,"absent-runtime");
    const db=new BackendDatabase(path.join(dir,"db.sqlite"));
    t.after(async()=>{db.close();await fs.rm(dir,{recursive:true,force:true});if(priorHome===undefined)delete process.env.INFINITE_CANVAS_ACHENG_HOME;else process.env.INFINITE_CANVAS_ACHENG_HOME=priorHome;});
    db.upsertCanvasFolder({id:"d",name:"画布生成",isDrama:true,createdAt:new Date().toISOString()});
    db.upsertDramaEpisode({id:"ep",dramaId:"d",episodeNumber:1,title:"空屋",synopsis:"场景：空屋\n风吹动门。"});
    db.setSetting("plugin:minimax-h3:defaults:v1",{modelName:"mock-h3",selectedVideoModel:"mock-h3"});
    const {createStores}=await import("../stores/index.js");
    const service=new EpisodeProductionService(db,undefined,dir);
    const runner=new EpisodeProductionRunner(service,createStores(db),{start(){assert.fail("only freeze inputs, never submit media")}} as unknown as CanvasGenerationService);
    await service.edit("ep",{operationId:"native-init",ops:[{type:"initialize_director_from_demand"}]});
    const current=service.get("ep"), source=current.draft.director!.source;
    const script=(source.script_scenes as any[])[0], sceneId=String(script.scene_id||script.id);
    await service.edit("ep",{operationId:"native-split",ops:[{type:"replace_director_scene_storyboard",sceneId:script.id,shots:[{id:"SHOT1",scene_id:sceneId,source_scene_id:script.id,timeline_id:"main",story_order:0,duration_frames:120,visual:"Wind opens the empty door.",camera:{description:"Static",framing:"WS",editorial_reason:"Establish the empty doorway"}}],segments:[{id:"SEG1",shot_ids:["SHOT1"],mode:"T2VA"}],shotInputs:{SHOT1:{keyframePolicy:"none",assetIds:[]}}}]});
    const revision=service.get("ep").revision;
    await runner.prepareTargets("ep",revision,["segment:SEG1"],"prepare-clip");
    const {h3Prompt}=await import("../../tests/h3-prompt.js");
    const prompt=h3Prompt("Wind opens the empty door.");
    await service.edit("ep",{operationId:"native-prompt",ops:[{type:"set_director_clip_prompt",shotId:"SHOT1",prompt,confirmed:true}]});
    const request={inputBasis:"canvas",runId:"freeze-test",idempotencyKey:"freeze-test",expectedRevision:service.get("ep").revision,targets:["segment:SEG1"]};
    const preflight=await service.preflight("ep",{action:"generate",request});
    assert.equal(preflight.valid,true,JSON.stringify(preflight));
    const batch=await service.startBatch("ep",request);
    assert.equal(batch.engine,null);assert.ok(batch.executionSnapshot);
    assert.equal(batch.executionSnapshot!.targets.length,1);
    const target=batch.executionSnapshot!.targets[0];
    assert.equal(target.id,"segment:SEG1");
    const node=(batch.executionSnapshot!.project.nodes as any[]).find(item=>item.id===target.nodeId);
    const frozenClip=node.metadata.segments.find(item=>item.id===target.segmentId);
    assert.equal(frozenClip.prompt,prompt);
    assert.equal(target.command.segmentId,target.segmentId);
    assert.equal(target.command.model,"mock-h3");
    assert.equal(batch.executionSnapshot!.sourceHash,service.get("ep").draft.director!.sourceHash);
    const replay=await service.startBatch("ep",request);
    assert.deepEqual(replay.executionSnapshot,batch.executionSnapshot);
    assert.equal(service.listBatches("ep").length,1);
    assert.equal(service.get("ep").draft.director!.artifacts.length,0);
    assert.equal(db.listTasks().length,0);
});
