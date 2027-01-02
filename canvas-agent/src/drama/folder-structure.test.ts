import test,{type TestContext} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {createHash,randomUUID} from "node:crypto";
import {initFolderProject,readFolderProject,hashFolderFile} from "./folder-project.js";
import {appendFolderHistory,folderClipInput,folderExecutionHash} from "./folder-execution.js";
import {previewFolderSplitClip,applyFolderSplitClip,previewFolderMergeClips,applyFolderMergeClips,previewFolderSplitShot,applyFolderSplitShot,previewFolderMoveClip,applyFolderMoveClip,type FolderSplitClipRequest} from "./folder-structure.js";
import {pendingFolderJournals} from "./folder-transactions.js";
import {diffFolderEditSnapshot,listFolderEditSnapshots,readFolderEditSnapshot} from "./folder-edit-history.js";
const json=(v:unknown)=>JSON.stringify(v,null,2)+"\n";
const sha=(v:string)=>createHash("sha256").update(v).digest("hex");
function fixture(t:TestContext){
    const parent=fs.mkdtempSync(path.join(os.tmpdir(),"structural-")),root=path.join(parent,"工程");
    t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));initFolderProject(root,{title:"title",id:"project"});
    const write=(file:string,value:string)=>{const dest=path.join(root,file);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,value);};
    const read=(file:string)=>fs.readFileSync(path.join(root,file),"utf8");
    const base="episodes/e",scenePath=base+"/scenes/sc.json",selectionPath=base+"/selections.json";
    write("project.json",json({formatVersion:1,id:"project",title:"title",episodes:["e"]}));
    write(base+"/episode.json",json({id:"e",title:"title",scenes:["sc"],boundaries:[{from:"c",to:"other",tailFrame:true,motionContext:false,reason:"keep dependency"}]}));
    write(base+"/script.md","story");
    write(scenePath,json({id:"sc",shots:[{id:"s1",characters:[],duration:6,dialogue:"一"},{id:"s2",characters:[],duration:9,dialogue:"二"},{id:"s3",characters:[],duration:4}],clips:[{id:"c",shotIds:["s1","s2"]},{id:"other",shotIds:["s3"]}]}));
    write(base+"/prompts/c.md","old source prompt");write(base+"/prompts/other.md","unrelated prompt");
    write("media/videos/selected.mp4","historical video");write("media/videos/other.mp4","other video");
    const take={version:1 as const,kind:"take" as const,id:randomUUID(),projectId:"project",episodeId:"e",clipId:"c",createdAt:new Date().toISOString(),file:"media/videos/selected.mp4",sha256:sha("historical video"),source:"local" as const};
    write(selectionPath,json({c:{file:take.file,sha256:take.sha256,takeId:take.id},other:{file:"media/videos/other.mp4",sha256:sha("other video")}}));
    appendFolderHistory(readFolderProject(root),take);
    const request:FolderSplitClipRequest={episodeId:"e",clipId:"c",afterShotId:"s1",firstClipId:"c1",secondClipId:"c2",firstPrompt:"first explicit prompt",secondPrompt:"second explicit prompt",boundaryReason:"independent cut",reviewAcknowledged:true};
    return {root,base,scenePath,selectionPath,write,read,request,take};
}
test("split preserves source, shot bytes/meaning, old selection lineage and media; new clips unselected",t=>{
    const f=fixture(t),before=readFolderProject(f.root),oldScene=before.episodes.e.sceneRecords.sc;
    const plan=previewFolderSplitClip(f.root,f.request);
    const result=applyFolderSplitClip(f.root,plan);
    assert.equal(result.status,"applied");assert.equal(result.mediaSubmitted,false);
    const final=readFolderProject(f.root),ep=final.episodes.e,scene=ep.sceneRecords.sc;
    assert.deepEqual(scene.shots,oldScene.shots);
    assert.deepEqual(scene.clips.map(c=>[c.id,c.shotIds]),[["c1",["s1"]],["c2",["s2"]],["other",["s3"]]]);
    assert.equal(ep.prompts.c1,f.request.firstPrompt);assert.equal(ep.prompts.c2,f.request.secondPrompt);
    assert.equal(ep.prompts.c,undefined);assert.equal(f.read(f.base+"/prompts/c.md"),"old source prompt");
    assert.deepEqual(ep.selections,{other:before.episodes.e.selections.other});
    assert.equal(f.read("media/videos/selected.mp4"),"historical video");
    const lineage=(scene as any).clipLineage[0];
    assert.equal(lineage.selection.takeId,f.take.id);assert.equal(lineage.sourcePrompt.sha256,sha("old source prompt"));
    assert.equal(lineage.takes[0].id,f.take.id);
    assert.equal(fs.existsSync(path.join(f.root,".canvas/history/e/c/take-"+f.take.id+".json")),true);
    assert.deepEqual(ep.boundaries?.find(b=>b.to==="other")?.from,"c2");
    const snapshots=listFolderEditSnapshots(f.root).filter(s=>s.operationId===plan.id);
    assert.equal(snapshots.length,2);
    const beforeSnapshot=snapshots.find(s=>s.kind==="before")!;
    assert.equal(readFolderEditSnapshot(f.root,beforeSnapshot.id).files[f.base+"/prompts/c.md"],sha("old source prompt"));
    assert.equal(f.read(".canvas/history/edits/objects/"+beforeSnapshot.files[f.base+"/prompts/c.md"]),"old source prompt");
    const diff=diffFolderEditSnapshot(f.root,beforeSnapshot.id);
    assert.equal(diff.entries.find(row=>row.path===f.base+"/prompts/c.md")?.status,"retired-historical");
    assert.equal(diff.entries.find(row=>row.path===f.base+"/prompts/c1.md")?.status,"new");
    assert.equal(diff.episodes[0].missing,0);
    assert.equal(pendingFolderJournals(f.root).length,0);
    assert.equal(applyFolderSplitClip(f.root,plan).status,"already-applied");
});
test("reject invalid boundary, reused prompt ID, un-authored prompt, stale preview",t=>{
    const f=fixture(t);
    assert.throws(()=>previewFolderSplitClip(f.root,{...f.request,afterShotId:"s2"}),/interior/);
    assert.throws(()=>previewFolderSplitClip(f.root,{...f.request,firstPrompt:""}),/explicit/);
    f.write(f.base+"/prompts/c1.md","external file");
    assert.throws(()=>previewFolderSplitClip(f.root,f.request),/identity is already used/);
    fs.unlinkSync(path.join(f.root,f.base+"/prompts/c1.md"));
    const plan=previewFolderSplitClip(f.root,f.request);
    f.write(f.base+"/prompts/other.md","new edit");
    assert.throws(()=>applyFolderSplitClip(f.root,plan),/inputs changed/);
    assert.equal(fs.existsSync(path.join(f.root,f.base+"/prompts/c1.md")),false);
    assert.equal(f.read(f.base+"/prompts/other.md"),"new edit");
});
test("interrupted structural transaction resumes from exact original plan and preserves old history",t=>{
    const f=fixture(t),plan=previewFolderSplitClip(f.root,f.request);
    const manifest=plan.changes.map(change=>({path:change.path,beforeSha256:change.before===null?null:sha(change.before),afterSha256:sha(change.after)}));
    const prefix=plan.changes.slice(0,-1);
    for(const change of prefix)f.write(change.path,change.after);
    f.write(".canvas/transactions/journal-"+plan.id+".json",json({version:1,kind:"structural",planId:plan.id,projectId:plan.projectId,changes:manifest,completed:prefix.map(c=>c.path),createdAt:new Date().toISOString()}));
    assert.throws(()=>readFolderProject(f.root),/Resume the original structural edit plan/);
    const result=applyFolderSplitClip(f.root,plan);
    assert.equal(result.status,"applied");
    assert.equal(readFolderProject(f.root).episodes.e.prompts.c2,f.request.secondPrompt);
    assert.equal(pendingFolderJournals(f.root).length,0);
    assert.equal(f.read(f.base+"/prompts/c.md"),"old source prompt");
});

test("split refuses unresolved attempt and invalid new numeric reference",t=>{
    const f=fixture(t);
    assert.throws(()=>previewFolderSplitClip(f.root,{...f.request,firstPrompt:"<Picture 1>"}),/absent Picture/);
    const project=readFolderProject(f.root),input={clip:folderClipInput(project,"e","c"),model:"model",workflowRevision:"v1:"+sha("workflow"),engineModel:"engine",channelId:"channel",routeHash:sha("route")};
    appendFolderHistory(project,{version:1,kind:"attempt",id:randomUUID(),projectId:project.project.id,scope:sha("scope"),taskId:"folder-video-"+sha("task"),createdAt:new Date().toISOString(),inputHash:folderExecutionHash(input),input});
    assert.throws(()=>previewFolderSplitClip(f.root,f.request),/unresolved attempt/);
});

test("explicit dialogue blocks are preserved, unwrapped content needs acknowledged semantic review",t=>{
    const f=fixture(t);
    const review=previewFolderSplitClip(f.root,{...f.request,reviewAcknowledged:undefined});
    assert.ok(review.reviewRequired.length);
    assert.throws(()=>applyFolderSplitClip(f.root,review),/review required/i);
    f.write(f.base+"/prompts/c.md","<d>[A] 一</d> gesture <d>[B] 二</d>");
    assert.throws(()=>previewFolderSplitClip(f.root,{...f.request,firstPrompt:"<d>[A] 一</d>",secondPrompt:"<d>[B] wrong</d>"}),/preserve exact original/);
    const plan=previewFolderSplitClip(f.root,{...f.request,reviewAcknowledged:undefined,firstPrompt:"<d>[A] 一</d>",secondPrompt:"<d>[B] 二</d>"});
    assert.equal(plan.reviewRequired.length,0);
    assert.equal(applyFolderSplitClip(f.root,plan).status,"applied");
});


test("merge preserves both old clips and media lineage, exact dialogue, no new selection; replay safe",async t=>{
    const f=fixture(t);
    const scene=JSON.parse(f.read(f.scenePath));scene.shots[1].duration=5;f.write(f.scenePath,json(scene));
    f.write(f.base+"/episode.json",json({id:"e",title:"title",scenes:["sc"],boundaries:[{from:"c",to:"other",tailFrame:false,motionContext:false,reason:"cut"}]}));
    f.write(f.base+"/prompts/c.md","<d>一</d> <d>二</d>");f.write(f.base+"/prompts/other.md","<d>三</d>");
    const baseline=readFolderProject(f.root),request={episodeId:"e",firstClipId:"c",secondClipId:"other",newClipId:"merged",prompt:"<d>一</d> <d>二</d> <d>三</d>",reviewAcknowledged:true as const};
    const {runFolderCli}=await import("./folder-cli.js");
    const requestPath=path.join(f.root,"request.json"),planPath=path.join(f.root,"plan.json");
    fs.writeFileSync(requestPath,json(request));
    const plan=runFolderCli(["structure","merge-clips-preview",f.root],{"--request":requestPath}) as ReturnType<typeof previewFolderMergeClips>;
    fs.writeFileSync(planPath,json(plan));
    const result=runFolderCli(["structure","merge-clips-apply",f.root],{"--plan":planPath,"--edit-only":true}) as ReturnType<typeof applyFolderMergeClips>;
    assert.equal(result.status,"applied");assert.equal(result.mediaSubmitted,false);
    const final=readFolderProject(f.root),ep=final.episodes.e,current=ep.sceneRecords.sc;
    assert.deepEqual(current.shots,baseline.episodes.e.sceneRecords.sc.shots);
    assert.deepEqual(current.clips,[{id:"merged",shotIds:["s1","s2","s3"]}]);
    assert.equal(Object.keys(ep.selections).length,0);
    assert.equal(ep.prompts.merged,request.prompt);
    assert.equal(f.read(f.base+"/prompts/c.md"),"<d>一</d> <d>二</d>");
    assert.equal(f.read(f.base+"/prompts/other.md"),"<d>三</d>");
    assert.equal(f.read("media/videos/selected.mp4"),"historical video");assert.equal(f.read("media/videos/other.mp4"),"other video");
    const lineage=current.clipLineage as any[];
    assert.equal(lineage.length,2);assert.equal(lineage[0].selection.takeId,f.take.id);assert.equal(lineage[1].sourceClip.id,"other");
    assert.equal(lineage[0].successors[0].id,"merged");
    const oldSnapshot=listFolderEditSnapshots(f.root).find(s=>s.operationId===plan.id&&s.kind==="before")!;
    const diff=diffFolderEditSnapshot(f.root,oldSnapshot.id);
    assert.equal(diff.entries.filter(e=>e.status==="retired-historical").length,2);
    assert.equal(diff.episodes[0].missing,0);
    assert.equal(applyFolderMergeClips(f.root,plan).status,"already-applied");
});

test("merge rejects sum above 15s, continuous-media boundary, dropped dialogue, stale plan",t=>{
    const f=fixture(t),r={episodeId:"e",firstClipId:"c",secondClipId:"other",newClipId:"merged",prompt:"<d>一</d> <d>二</d>",reviewAcknowledged:true as const};
    assert.throws(()=>previewFolderMergeClips(f.root,r),/exceeds 15/);
    let scene=JSON.parse(f.read(f.scenePath));scene.shots[1].duration=5;f.write(f.scenePath,json(scene));
    assert.throws(()=>previewFolderMergeClips(f.root,r),/media continuation/);
    f.write(f.base+"/episode.json",json({id:"e",title:"title",scenes:["sc"]}));
    f.write(f.base+"/prompts/c.md","<d>一</d> <d>二</d>");
    f.write(f.base+"/prompts/other.md","<d>三</d>");
    assert.throws(()=>previewFolderMergeClips(f.root,r),/preserve exact original/);
    r.prompt+=" <d>三</d>";
    const plan=previewFolderMergeClips(f.root,r);f.write(f.base+"/script.md","new external edit");
    assert.throws(()=>applyFolderMergeClips(f.root,plan),/inputs changed/);
    assert.equal(fs.existsSync(path.join(f.root,f.base+"/prompts/merged.md")),false);
});

test("silent shot split explicit records, exact reference binding/duration, historical shot and prompt preserved",async t=>{
    const f=fixture(t),r={episodeId:"e",clipId:"other",shotId:"s3",firstShotId:"s3a",secondShotId:"s3b",firstShot:{id:"s3a",duration:1.5,characters:[],visual:"start"},secondShot:{id:"s3b",duration:2.5,characters:[],visual:"end"},newClipId:"other-new",prompt:"explicit first and second visuals",reviewAcknowledged:true as const};
    const {runFolderCli}=await import("./folder-cli.js");
    const requestPath=path.join(f.root,"shot-request.json"),planPath=path.join(f.root,"shot-plan.json");
    fs.writeFileSync(requestPath,json(r));
    const plan=runFolderCli(["structure","split-shot-preview",f.root],{"--request":requestPath}) as ReturnType<typeof previewFolderSplitShot>;
    fs.writeFileSync(planPath,json(plan));
    const result=runFolderCli(["structure","split-shot-apply",f.root],{"--plan":planPath,"--edit-only":true}) as ReturnType<typeof applyFolderSplitShot>;
    assert.equal(result.status,"applied");
    const ep=readFolderProject(f.root).episodes.e,current=ep.sceneRecords.sc;
    assert.deepEqual(current.shots.slice(-2),[r.firstShot,r.secondShot]);
    assert.deepEqual(current.clips[1].shotIds,["s3a","s3b"]);
    assert.equal(ep.selections["other-new"],undefined);assert.equal(ep.selections.other,undefined);assert.equal(ep.selections.c.takeId,f.take.id);
    assert.equal(ep.boundaries?.[0].to,"other-new");
    const lineage=(current.clipLineage as any[])[0];assert.equal(lineage.sourceShot.id,"s3");assert.equal(lineage.sourceShot.duration,4);
    assert.equal(f.read(f.base+"/prompts/other.md"),"unrelated prompt");
    assert.equal(f.read("media/videos/other.mp4"),"other video");
    assert.equal(applyFolderSplitShot(f.root,plan).status,"already-applied");
});

test("split shot rejects spoken/timed utterances, changed reference bindings and duration",t=>{
    const f=fixture(t),r={episodeId:"e",clipId:"other",shotId:"s3",firstShotId:"s3a",secondShotId:"s3b",firstShot:{id:"s3a",duration:2,characters:[]},secondShot:{id:"s3b",duration:2,characters:[]},newClipId:"other-new",prompt:"explicit prompt",reviewAcknowledged:true as const};
    assert.throws(()=>previewFolderSplitShot(f.root,{...r,firstShot:{...r.firstShot,duration:1}}),/duration must equal/);
    assert.throws(()=>previewFolderSplitShot(f.root,{...r,firstShot:{...r.firstShot,characters:[{assetId:"missing",presentation:"visible"}]}}),/reference bindings changed/);
    const scene=JSON.parse(f.read(f.scenePath));scene.shots[2].dialogueUtterances=[{text:"原话",startMs:100,endMs:2900}];f.write(f.scenePath,json(scene));
    assert.throws(()=>previewFolderSplitShot(f.root,r),/timed utterances/);
    delete scene.shots[2].dialogueUtterances;scene.shots[2].timingContract={start:0,end:4};f.write(f.scenePath,json(scene));
    assert.throws(()=>previewFolderSplitShot(f.root,r),/Ambiguous shot metadata/);
});


test("same-scene Move Clip explicitly rewrites adjacency, preserves shot order/old history, and rejects selected affected neighbor",async t=>{
    const f=fixture(t),r={episodeId:"e",clipId:"c",newClipId:"moved",beforeClipId:null,prompt:"new explicit prompt",boundaries:[{from:"other",to:"moved",tailFrame:false,motionContext:false,reason:"new order"}],reviewAcknowledged:true as const};
    assert.throws(()=>previewFolderMoveClip(f.root,r),/break an explicit media continuation/);
    f.write(f.base+"/episode.json",json({id:"e",title:"title",scenes:["sc"],boundaries:[{from:"c",to:"other",tailFrame:false,motionContext:false,reason:"old order"}]}));
    assert.throws(()=>previewFolderMoveClip(f.root,{...r,boundaries:[]}),/one reviewed boundary/);
    assert.throws(()=>previewFolderMoveClip(f.root,r),/selected neighboring Clip input/);
    // Resolve adjacent selection explicitly in this synthetic fixture only.
    const selection=JSON.parse(f.read(f.selectionPath));delete selection.other;f.write(f.selectionPath,json(selection));
    const {runFolderCli}=await import("./folder-cli.js");
    const rp=path.join(f.root,"request.json"),pp=path.join(f.root,"plan.json");fs.writeFileSync(rp,json(r));
    const plan=runFolderCli(["structure","move-clip-preview",f.root],{"--request":rp}) as ReturnType<typeof previewFolderMoveClip>;
    fs.writeFileSync(pp,json(plan));
    assert.equal((runFolderCli(["structure","move-clip-apply",f.root],{"--plan":pp,"--edit-only":true}) as ReturnType<typeof applyFolderMoveClip>).status,"applied");
    const ep=readFolderProject(f.root).episodes.e,scene=ep.sceneRecords.sc;
    assert.deepEqual(scene.clips.map(c=>c.id),["other","moved"]);
    assert.deepEqual(scene.shots.map(s=>s.id),["s3","s1","s2"]);
    assert.deepEqual(ep.boundaries,r.boundaries);
    assert.equal(ep.selections.moved,undefined);assert.equal(f.read(f.base+"/prompts/c.md"),"old source prompt");
    assert.equal(f.read("media/videos/selected.mp4"),"historical video");
    assert.equal((scene.clipLineage as any[])[0].selection.takeId,f.take.id);
    assert.equal(applyFolderMoveClip(f.root,plan).status,"already-applied");
});

test("reviewed one-line split preserves the full original, selection lineage and both cut markers",t=>{
    const f=fixture(t),scene=JSON.parse(f.read(f.scenePath)),dialogues=[{speaker:"李",text:"你看，麦子熟了。"}];
    Object.assign(scene.shots[2],{dialogues,duration_frames:96,legacyShotId:"before"});
    f.write(f.scenePath,json(scene));
    f.write(f.base+"/prompts/other.md","<d>[Chinese] 你看，麦子熟了。</d>");
    const prompt="<!-- canvas:structured-prompt:v1 -->\n"+JSON.stringify({header:"Field",footer:"Wind.",
        shots:[{shotId:"sa",text:"Turn."},{shotId:"sb",text:"Reaction."}],
        crossShotDialogue:[{utteranceId:"u",speaker:"李",sourceText:dialogues[0].text,
            parts:[{shotId:"sa",range:[0,3]},{shotId:"sb",range:[3,8],offscreen:true}]}]});
    const r={episodeId:"e",clipId:"other",newClipId:"next",shotId:"s3",firstShotId:"sa",secondShotId:"sb",
        firstShot:{id:"sa",duration:2,characters:[],dialogues},secondShot:{id:"sb",duration:2,characters:[]},
        splitDialogue:true as const,reviewAcknowledged:true as const,prompt};
    assert.throws(()=>previewFolderSplitShot(f.root,{...r,prompt:prompt.replace("麦子","稻子")}),/original/);
    assert.throws(()=>previewFolderSplitShot(f.root,{...r,prompt:prompt.replace("[0,3]","[0,2]")}),/original/);
    const plan=previewFolderSplitShot(f.root,r);
    assert.equal(applyFolderSplitShot(f.root,plan).status,"applied");
    assert.equal(applyFolderSplitShot(f.root,plan).status,"already-applied");
    const project=readFolderProject(f.root),ep=project.episodes.e;
    assert.deepEqual(ep.sceneRecords.sc.shots.at(-2)?.dialogues,dialogues);
    assert.equal(ep.selections.next,undefined);
    assert.equal(f.read("media/videos/other.mp4"),"other video");
    assert.equal(folderClipInput(project,"e","next").compiledPrompt.match(/<scenetrans>/g)?.length,2);
});

test("structure split works with Chinese episode/clip ids",t=>{
    const parent=fs.mkdtempSync(path.join(os.tmpdir(),"struct-cn-")),root=path.join(parent,"工程");
    t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));initFolderProject(root,{title:"工程",id:"工程"});
    const write=(file,value)=>{const dest=path.join(root,file);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,value);};
    const base="episodes/01-降妖系统已绑定";
    write("project.json",json({formatVersion:1,id:"工程",title:"工程",episodes:["01-降妖系统已绑定"]}));
    write(base+"/episode.json",json({id:"01-降妖系统已绑定",title:"第一集：降妖系统已绑定",scenes:["01-龙宫密室"]}));
    write(base+"/script.md","剧本");
    write(base+"/scenes/01-龙宫密室.json",json({id:"01-龙宫密室",shots:[{id:"镜头-1",characters:[],duration:5,dialogue:"一"},{id:"镜头-2",characters:[],duration:5,dialogue:"二"}],clips:[{id:"clip-01",shotIds:["镜头-1","镜头-2"]}]}));
    write(base+"/prompts/clip-01.md","旧提示词");
    write(base+"/selections.json",json({}));
    const request={episodeId:"01-降妖系统已绑定",clipId:"clip-01",afterShotId:"镜头-1",firstClipId:"clip-01a",secondClipId:"clip-01b",firstPrompt:"第一段",secondPrompt:"第二段",boundaryReason:"拆分",reviewAcknowledged:true};
    const plan=previewFolderSplitClip(root,request);
    assert.equal(applyFolderSplitClip(root,plan).status,"applied");
    const ep=readFolderProject(root).episodes["01-降妖系统已绑定"];
    assert.deepEqual(ep.sceneRecords["01-龙宫密室"].clips.map(c=>c.id),["clip-01a","clip-01b"]);
    assert.equal(ep.prompts["clip-01a"],"第一段");
});


test("a pending locked Clip or locked successor input cannot be structurally retired or rebound",t=>{
    const f=fixture(t),scene=JSON.parse(f.read(f.scenePath));scene.clips[0].inputLocked=true;f.write(f.scenePath,json(scene));
    assert.throws(()=>previewFolderSplitClip(f.root,f.request),/输入已锁定.*e\/c/);
    scene.clips[0].inputLocked=false;scene.clips[1].inputLocked=true;f.write(f.scenePath,json(scene));
    assert.throws(()=>previewFolderSplitClip(f.root,f.request),/输入已锁定.*e\/other/);
    assert.equal(readFolderProject(f.root).episodes.e.prompts.c,"old source prompt");
    assert.equal(pendingFolderJournals(f.root).length,0);
});
