import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initFolderProject,readFolderProject } from "./folder-project.js";
import { compileFolderPrompt,folderReferenceUsage,previewFolderLook,previewFolderScene,resolveFolderReferences,validateFolderReferences } from "./folder-references.js";
import { applyFolderEditPlan } from "./folder-transactions.js";

const json=(x:unknown)=>JSON.stringify(x,null,2)+"\n";
function fixture(t:{after(fn:()=>void):void}){
    const parent=mkdtempSync(path.join(tmpdir(),"folder-refs-")),root=path.join(parent,"demo");
    t.after(()=>rmSync(parent,{recursive:true,force:true}));
    initFolderProject(root,{id:"demo",title:"工程"});
    function put(relative:string,value:any){
        const f=path.join(root,relative);mkdirSync(path.dirname(f),{recursive:true});
        writeFileSync(f,typeof value==="string"?value:json(value));
    }
    function asset(id:string,kind:"character"|"scene"|"prop",looks:any,defaultLook:string){
        const base="assets/"+({character:"characters",scene:"scenes",prop:"props"}[kind])+"/"+id;
        put(base+"/asset.json",{id,name:id,kind,looks,defaultLook,authoredNote:"保留自定义字段"});
        for(const look of Object.values<any>(looks))for(const f of [look.portrait,look.fullbody,look.main])if(f)put(base+"/"+f,base+"/"+f);
    }
    asset("muli","character",{morning:{portrait:"m.png"},night:{portrait:"n.png"},special:{portrait:"s.png"},empty:{} },"morning");
    asset("luchen","character",{default:{portrait:"a.png",fullbody:"a.png"}},"default");
    asset("bedroom","scene",{default:{main:"ref.png"}},"default");
    asset("scroll","prop",{default:{main:"ref.png"}},"default");
    const ep="episode-stable",base="episodes/"+ep;
    put("project.json",{formatVersion:1,id:"demo",title:"剧",episodes:[ep]});
    put(base+"/episode.json",{id:ep,title:"第99集",scenes:["scene1"],authoredNote:"未丢字段"});
    put(base+"/script.md","原文");
    const shots=Array.from({length:26},(_,i)=>({id:"shot"+(i+1),duration:4,
        characters:i===25?[{assetId:"luchen",presentation:"visible"}]:[{assetId:"muli",presentation:i===24?"offscreen":"visible",...(i===23?{lookId:"special"}:{})}],
        scene:{assetId:"bedroom"},props:[{assetId:"scroll"}],dialogue:"对白"}));
    const clips=shots.map((s,i)=>({id:"clip"+(i+1),shotIds:[s.id]}));
    put(base+"/scenes/scene1.json",{id:"scene1",shots,clips});
    for(const c of clips)put(base+"/prompts/"+c.id+".md","原文和语义标签");
    put(base+"/selections.json",{clip1:{file:"media/videos/old.mp4"}});
    put("media/videos/old.mp4","previous selected video");
    return {root,base,put,shots,clips};
}

test("one default look source write changes exactly 23/26 clips and preserves selection, explicit and offscreen references",t=>{
    const {root,base}=fixture(t);
    const before=readFolderProject(root), usage=folderReferenceUsage(before,"muli");
    assert.equal(usage.visibleClips,24);assert.equal(usage.offscreenOnlyClips,1);
    const preview=previewFolderLook(before,{assetId:"muli",lookId:"night"});
    assert.equal(preview.affected.length,23);
    assert.deepEqual(preview.unchanged.map(x=>[x.clipId,x.reason]),[["clip24","overridden"],["clip25","offscreen"],["clip26","unrelated"]]);
    assert.ok(preview.affected.every(x=>x.promptReviewRequired));
    assert.equal(preview.affected[0].selectedMediaRetained,true);
    assert.ok(preview.plan); assert.equal(preview.plan.changes.length,1);
    const selected=readFileSync(path.join(root,base,"selections.json"),"utf8");
    const result=applyFolderEditPlan(root,preview.plan);
    assert.equal(result.writes,1);
    const replay=applyFolderEditPlan(root,preview.plan);
    assert.equal(replay.writes,0);
    assert.equal(readFileSync(path.join(root,base,"selections.json"),"utf8"),selected);
    const next=readFolderProject(root);
    assert.equal(next.assets.muli.defaultLook,"night");
    assert.equal(next.assets.muli.authoredNote,"保留自定义字段");
    assert.equal(previewFolderLook(next,{assetId:"muli",lookId:"night"}).plan?.changes.length,0);
    assert.deepEqual(resolveFolderReferences(next).find(x=>x.clipId==="clip25")?.references.map(x=>x.assetId),["bedroom","scroll"]);
});
test("the shared resolver keeps scene/character/prop order and the different purpose slots for identical bytes",t=>{
    const {root}=fixture(t),refs=resolveFolderReferences(readFolderProject(root)).find(c=>c.clipId==="clip26")!.references;
    assert.deepEqual(refs.map(r=>[r.picture,r.assetId,r.purpose,r.role]),[
        [1,"bedroom","environment","scene"],[2,"luchen","identity","character_identity"],[3,"luchen","body","character_turnaround"],[4,"scroll","prop","prop"],
    ]);
    assert.equal(refs[1].sha256,refs[2].sha256);assert.equal(refs[1].file,refs[2].file);
});
test("exact look precedence and episode-only override preserves shot, clip, scene overrides",t=>{
    const {root,base,shots,clips,put}=fixture(t);
    put(base+"/episode.json",{id:"episode-stable",title:"episode",scenes:["scene1","scene2"],defaults:{cast:{muli:{lookId:"night"}}},custom:"keep"});
    put(base+"/scenes/scene1.json",{id:"scene1",cast:{muli:{lookId:"morning"}},shots:shots.slice(0,2),clips:[{...clips[0],cast:{muli:{lookId:"special"}}},clips[1]]});
    put(base+"/scenes/scene2.json",{id:"scene2",shots:shots.slice(2),clips:clips.slice(2)});
    const project=readFolderProject(root);
    const uses=resolveFolderReferences(project).map(c=>c.uses.find(u=>u.assetId==="muli"));
    assert.deepEqual(uses.slice(0,3).map(x=>[x?.lookId,x?.authority]),[["special","clip"],["morning","scene"],["night","episode"]]);
    assert.deepEqual([uses[23]?.lookId,uses[23]?.authority],["special","shot"]);
    const preview=previewFolderLook(project,{assetId:"muli",lookId:"special",episodeId:"episode-stable"});
    assert.equal(preview.affected.length,21);
    assert.equal(preview.sourceFile,base+"/episode.json");
    assert.equal(preview.plan?.changes.length,1);
    assert.equal(JSON.parse(preview.plan!.changes[0].after).custom,"keep");
    assert.equal(JSON.parse(preview.plan!.changes[0].after).prompts,undefined);
});
test("semantic prompt mapping uses exact references and never rewrites literal dialogue",t=>{
    const {root,base,put}=fixture(t);
    const prompt="{{character:muli.identity}} beside {{scene:bedroom}} and {{prop:scroll}}. <d>{{unknown:literal}} <Picture 1></d>";
    put(base+"/prompts/clip1.md",prompt);
    const value=compileFolderPrompt(readFolderProject(root),"episode-stable","clip1");
    assert.equal(value.compiledPrompt,"<Picture 2> beside <Picture 1> and <Picture 3>. <d>{{unknown:literal}} <Picture 1></d>");
    assert.equal(value.warnings.length,0);
    assert.equal(readFileSync(path.join(root,base,"prompts/clip1.md"),"utf8"),prompt);
    put(base+"/prompts/clip25.md","{{character:muli.identity}}");
    assert.throws(()=>compileFolderPrompt(readFolderProject(root),"episode-stable","clip25"),/Unmapped/);
    put(base+"/prompts/clip25.md","{{character:unknown}}");
    assert.throws(()=>compileFolderPrompt(readFolderProject(root),"episode-stable","clip25"),/Unmapped/);
    put(base+"/prompts/clip25.md","<Picture 1> 保留编号");
    const numeric=compileFolderPrompt(readFolderProject(root),"episode-stable","clip25");
    assert.equal(numeric.compiledPrompt,"<Picture 1> 保留编号");
    assert.equal(numeric.warnings.length,2);
});
test("a two-look clip demands an explicit look qualifier and never guesses",t=>{
    const {root,base,put,shots,clips}=fixture(t);
    shots[1].characters=[{assetId:"muli",presentation:"visible",lookId:"special"}];
    put(base+"/scenes/scene1.json",{id:"scene1",shots,clips:[{id:"clip1",shotIds:[shots[0].id,shots[1].id]},...clips.slice(2)]});
    put(base+"/prompts/clip1.md","{{character:muli.identity}}");
    assert.throws(()=>compileFolderPrompt(readFolderProject(root),"episode-stable","clip1"),/Ambiguous/);
    put(base+"/prompts/clip1.md","{{character:muli.identity@special}}");
    assert.equal(compileFolderPrompt(readFolderProject(root),"episode-stable","clip1").compiledPrompt,"<Picture 3>");
});
test("missing media blocks default look application and a changed dependency stales a previously reviewed plan",t=>{
    const {root,base,put}=fixture(t),project=readFolderProject(root);
    const missing=previewFolderLook(project,{assetId:"muli",lookId:"empty"});
    assert.equal(missing.plan,null);assert.equal(missing.blockers.length,23);
    const preview=previewFolderLook(project,{assetId:"muli",lookId:"night"});
    assert.ok(preview.plan);
    put(base+"/prompts/clip1.md","new unrelated prompt after preview");
    assert.throws(()=>applyFolderEditPlan(root,preview.plan!));
    assert.equal(readFolderProject(root).assets.muli.defaultLook,"morning");
});
test("episode scoped preview changes no other episode and keeps explicitly authored extra manifest fields",t=>{
    const {root,base,put}=fixture(t);
    put("project.json",{formatVersion:1,id:"demo",title:"剧",episodes:["episode-other","episode-stable"]});
    put("episodes/episode-other/episode.json",{id:"episode-other",title:"第1集",scenes:["scene1"]});
    put("episodes/episode-other/script.md","other script");
    put("episodes/episode-other/scenes/scene1.json",{id:"scene1",shots:[{id:"shot1",duration:4,characters:[{assetId:"muli",presentation:"visible"}]}],clips:[{id:"clip1",shotIds:["shot1"]}]});
    put("episodes/episode-other/prompts/clip1.md","other prompt");
    put("episodes/episode-other/selections.json",{});
    put(base+"/episode.json",{id:"episode-stable",title:"第2集",scenes:["scene1"],custom:{value:1}});
    const preview=previewFolderLook(readFolderProject(root),{assetId:"muli",lookId:"night",episodeId:"episode-stable"});
    assert.equal(preview.affected.length,23);
    assert.ok(preview.affected.every(x=>x.episodeId==="episode-stable"));
    assert.ok(preview.plan);applyFolderEditPlan(root,preview.plan);
    const refs=resolveFolderReferences(readFolderProject(root));
    assert.equal(refs[0].episodeId,"episode-other");
    assert.equal(refs[0].references[0].lookId,"morning");
    assert.equal(refs.find(x=>x.episodeId==="episode-stable"&&x.clipId==="clip1")!.references.find(x=>x.assetId==="muli")!.lookId,"night");
    assert.equal(JSON.parse(readFileSync(path.join(root,base,"episode.json"),"utf8")).custom.value,1);
});
test("look preview checks media bytes, not filename, and rejects a changed image after preview",t=>{
    const {root,put}=fixture(t),project=readFolderProject(root),preview=previewFolderLook(project,{assetId:"muli",lookId:"night"});
    assert.ok(preview.plan);
    const ref=preview.affected[0].after.find(x=>x.assetId==="muli")!;
    assert.equal(ref.file,"assets/characters/muli/n.png");
    put(ref.file,"replaced image");
    assert.throws(()=>applyFolderEditPlan(root,preview.plan!));
    assert.equal(readFolderProject(root).assets.muli.defaultLook,"morning");
});
test("look change reports now-invalid qualified prompt, with no silent prompt rewrite",t=>{
    const {root,base,put}=fixture(t);
    const prompt="{{character:muli.identity@morning}}";
    put(base+"/prompts/clip1.md",prompt);
    const project=readFolderProject(root);
    assert.equal(compileFolderPrompt(project,"episode-stable","clip1").compiledPrompt,"<Picture 2>");
    const preview=previewFolderLook(project,{assetId:"muli",lookId:"night"});
    assert.ok(preview.affected[0].promptReviewReasons.some(reason=>reason.includes("Unmapped semantic reference")));
    assert.ok(preview.plan);applyFolderEditPlan(root,preview.plan);
    const changed=readFolderProject(root);
    assert.equal(changed.episodes["episode-stable"].prompts.clip1,prompt);
    assert.throws(()=>compileFolderPrompt(changed,"episode-stable","clip1"),/Unmapped/);
    assert.equal(validateFolderReferences(changed).find(clip=>clip.clipId==="clip1")?.issues[0].code,"PROMPT_REFERENCE_INVALID");
});


test("explicit v2 Picture order keeps a mixed prop/character sequence without freezing inherited look and blocks missing or ambiguous slots",t=>{
    const {root,base,put,shots,clips}=fixture(t);
    put("project.json",{formatVersion:2,id:"demo",title:"剧",episodes:["episode-stable"]});
    shots[0].characters.push({assetId:"luchen",presentation:"visible"});
    const order=[{assetId:"bedroom",purpose:"environment",shotIds:[shots[0].id]},{assetId:"muli",purpose:"identity",shotIds:[shots[0].id]},
        {assetId:"scroll",purpose:"prop",shotIds:[shots[0].id]},{assetId:"luchen",purpose:"identity",shotIds:[shots[0].id]},{assetId:"luchen",purpose:"body",shotIds:[shots[0].id]}];
    const first={...clips[0],pictureOrder:order};
    const save=(next:any)=>put(base+"/scenes/scene1.json",{id:"scene1",shots,clips:[next,...clips.slice(1)]});
    save(first);
    put(base+"/prompts/clip1.md","{{prop:scroll}} and {{character:luchen.identity}}; <Picture 3> <d><Picture 4></d>");
    const p=readFolderProject(root),before=compileFolderPrompt(p,"episode-stable","clip1");
    assert.equal(before.compiledPrompt,"<Picture 3> and <Picture 4>; <Picture 3> <d><Picture 4></d>");
    assert.deepEqual(before.references.map(r=>[r.picture,r.assetId,r.purpose]),[[1,"bedroom","environment"],[2,"muli","identity"],[3,"scroll","prop"],[4,"luchen","identity"],[5,"luchen","body"]]);
    const change=previewFolderLook(p,{assetId:"muli",lookId:"night"});assert.ok(change.plan);applyFolderEditPlan(root,change.plan);
    const after=resolveFolderReferences(readFolderProject(root))[0];assert.equal(after.references[1].lookId,"night");assert.equal(after.references[2].assetId,"scroll");assert.equal(after.references[3].assetId,"luchen");
    put("assets/scenes/new-room/asset.json",{id:"new-room",name:"New room",kind:"scene",defaultLook:"main",looks:{main:{main:"ref.png"}}});put("assets/scenes/new-room/ref.png","new room bytes");
    const sceneChange=previewFolderScene(readFolderProject(root),{episodeId:"episode-stable",sceneId:"scene1",assetId:"new-room",targetIds:["clip1"]});
    assert.ok(sceneChange.plan);applyFolderEditPlan(root,sceneChange.plan);const changed=resolveFolderReferences(readFolderProject(root))[0];assert.equal(changed.references[0].assetId,"new-room");assert.equal(changed.references[2].assetId,"scroll");
    // Structural edits cannot silently use a partial or shifted Picture order.
    save({...first,pictureOrder:order.slice(0,4)});
    assert.throws(()=>compileFolderPrompt(readFolderProject(root),"episode-stable","clip1"),/does not cover every current reference/);
    save({...first,pictureOrder:[...order,order[0]]});assert.throws(()=>readFolderProject(root),/Duplicate Picture order selector/);
    save({...first,pictureOrder:[{...order[0],shotIds:[shots[1].id]},...order.slice(1)]});assert.throws(()=>readFolderProject(root),/outside its Clip/);
    save(first);put("project.json",{formatVersion:1,id:"demo",title:"剧",episodes:["episode-stable"]});assert.throws(()=>readFolderProject(root),/requires formatVersion 2/);
});

test("two archived looks of one asset in the same shots need a lookId-qualified Picture order slot",t=>{
    const {root,base,put,shots,clips}=fixture(t);
    put("project.json",{formatVersion:2,id:"demo",title:"剧",episodes:["episode-stable"]});
    // The authored order puts the prop before two identity Pictures of one character.
    shots[0].characters=[{assetId:"muli",lookId:"morning",presentation:"visible"},{assetId:"muli",lookId:"night",presentation:"visible"}];
    const slot=(lookId?:string)=>({assetId:"muli",purpose:"identity",shotIds:[shots[0].id],...(lookId?{lookId}:{})});
    const save=(pictureOrder:any)=>put(base+"/scenes/scene1.json",{id:"scene1",shots,clips:[{...clips[0],pictureOrder},...clips.slice(1)]});
    const head=[{assetId:"bedroom",purpose:"environment",shotIds:[shots[0].id]},{assetId:"scroll",purpose:"prop",shotIds:[shots[0].id]}];
    // Without lookId the selector cannot tell the two identity Pictures apart.
    save([...head,slot(),slot()]);assert.throws(()=>readFolderProject(root),/Duplicate Picture order selector/);
    save([...head,slot("morning"),slot("night")]);
    const refs=resolveFolderReferences(readFolderProject(root))[0];
    assert.deepEqual(refs.references.map(r=>[r.picture,r.assetId,r.purpose,r.lookId]),[[1,"bedroom","environment","default"],[2,"scroll","prop","default"],[3,"muli","identity","morning"],[4,"muli","identity","night"]]);
    assert.equal(refs.issues.length,0);
    // A lookId that names no live Picture of that slot is an explicit conflict, never a guess.
    save([...head,slot("morning"),slot("special")]);
    assert.match(resolveFolderReferences(readFolderProject(root))[0].issues.map(i=>i.code).join(","),/PICTURE_ORDER_CONFLICT/);
});


test("locked reference edits surface the affected stable Clip in preview and preserve independent edits",t=>{
    const f=fixture(t),sceneFile=f.base+"/scenes/scene1.json",scene=JSON.parse(readFileSync(path.join(f.root,sceneFile),"utf8"));
    scene.clips[0].inputLocked=true;f.put(sceneFile,scene);
    const before=readFolderProject(f.root),look=previewFolderLook(before,{assetId:"muli",lookId:"night"});
    assert.equal(look.plan,null);assert.deepEqual(look.blockers.filter(b=>b.issues.some(i=>i.code==="INPUT_LOCKED")).map(b=>b.clipId),["clip1"]);
    const other=previewFolderLook(before,{assetId:"luchen",lookId:"default"});assert.ok(other.plan);
    f.put("assets/scenes/other-room/asset.json",{id:"other-room",kind:"scene",name:"Other",defaultLook:"main",looks:{main:{main:"room.png"}}});f.put("assets/scenes/other-room/room.png","other bytes");
    const p=readFolderProject(f.root),request={episodeId:"episode-stable",sceneId:"scene1",assetId:"other-room"};
    const blocked=previewFolderScene(p,{...request,targetIds:["clip1","clip2"]});assert.equal(blocked.plan,null);assert.equal(blocked.blockers[0].clipId,"clip1");
    const independent=previewFolderScene(p,{...request,targetIds:["clip2"]});assert.ok(independent.plan);assert.equal(applyFolderEditPlan(f.root,independent.plan!).writes,1);
    assert.equal(readFolderProject(f.root).episodes["episode-stable"].sceneRecords.scene1.shots[0].scene?.assetId,"bedroom");
});
