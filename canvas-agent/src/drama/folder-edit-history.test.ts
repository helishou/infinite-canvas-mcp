import test, {type TestContext} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {initFolderProject,readFolderProject} from "./folder-project.js";
import {diffFolderEditSnapshot,recordFolderEditSnapshot,readFolderEditSnapshot,listFolderEditSnapshots,previewFolderMissingRestore,applyFolderMissingRestore} from "./folder-edit-history.js";
const encode=(value:unknown)=>JSON.stringify(value,null,2)+"\n";
function fixture(t:TestContext){
    const parent=fs.mkdtempSync(path.join(os.tmpdir(),"edit-history-")),root=path.join(parent,"工程");
    t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));
    initFolderProject(root,{id:"project",title:"History"});
    const write=(file:string,value:string)=>{const destination=path.join(root,file);fs.mkdirSync(path.dirname(destination),{recursive:true});fs.writeFileSync(destination,value);};
    const read=(file:string)=>fs.readFileSync(path.join(root,file),"utf8");
    const remove=(file:string)=>fs.unlinkSync(path.join(root,file));
    write("project.json",encode({formatVersion:1,id:"project",title:"History",episodes:["e1"]}));
    write("episodes/e1/episode.json",encode({id:"e1",title:"E1",scenes:["scene"]}));
    write("episodes/e1/scenes/scene.json",encode({id:"scene",shots:[{id:"s1",duration:2,characters:[]},{id:"s2",duration:2,characters:[]}],clips:[{id:"c1",shotIds:["s1"]},{id:"c2",shotIds:["s2"]}]}));
    write("episodes/e1/script.md","原文");
    write("episodes/e1/prompts/c1.md","提示词一\r\n");
    write("episodes/e1/prompts/c2.md","提示词二\n");
    write("media/videos/selected.mp4","NOT A MEDIA COPY");
    write("episodes/e1/selections.json",encode({c1:{file:"media/videos/selected.mp4"}}));
    const checkpoint=()=>recordFolderEditSnapshot(root,readFolderProject(root,{includeSourceFiles:true}),{kind:"checkpoint",operator:"test"});
    return {root,read,write,remove,checkpoint};
}
test("history stores exact UTF-8 bytes once, with metadata and no media",t=>{
    const f=fixture(t),first=f.checkpoint(),second=f.checkpoint();
    assert.equal(first.operator,"test");
    assert.equal(Object.keys(first.files).length,7);
    assert.equal(first.files["media/videos/selected.mp4"],undefined);
    assert.deepEqual(readFolderEditSnapshot(f.root,first.id),JSON.parse(JSON.stringify(first)));
    const dir=path.join(f.root,".canvas/history/edits/objects");
    assert.equal(fs.readdirSync(dir).length,7);
    assert.equal(fs.readFileSync(path.join(dir,first.files["episodes/e1/prompts/c1.md"]),"utf8"),"提示词一\r\n");
    assert.equal(listFolderEditSnapshots(f.root).some(s=>s.id===second.id),true);
});
test("recover only missing prompts; preserve unrelated newer edits and history media",t=>{
    const f=fixture(t),snapshot=f.checkpoint();
    f.remove("episodes/e1/prompts/c1.md");f.write("episodes/e1/prompts/c2.md","new independent edit");
    const plan=previewFolderMissingRestore(f.root,snapshot.id,"e1");
    assert.deepEqual(plan.missing,[{path:"episodes/e1/prompts/c1.md",sha256:snapshot.files["episodes/e1/prompts/c1.md"]}]);
    assert.equal(applyFolderMissingRestore(f.root,plan).restored,1);
    assert.equal(f.read("episodes/e1/prompts/c1.md"),"提示词一\r\n");
    assert.equal(f.read("episodes/e1/prompts/c2.md"),"new independent edit");
    assert.equal(f.read("media/videos/selected.mp4"),"NOT A MEDIA COPY");
    assert.equal(readFolderProject(f.root).episodes.e1.prompts.c2,"new independent edit");
    assert.equal(previewFolderMissingRestore(f.root,snapshot.id,"e1").missing.length,0);
});
test("changed scene identity and stale restore preview never write",t=>{
    const f=fixture(t),snapshot=f.checkpoint();
    f.remove("episodes/e1/prompts/c1.md");
    const plan=previewFolderMissingRestore(f.root,snapshot.id,"e1");
    f.write("episodes/e1/prompts/c1.md","recovered by editor");
    assert.throws(()=>applyFolderMissingRestore(f.root,plan),/preview changed/);
    assert.equal(f.read("episodes/e1/prompts/c1.md"),"recovered by editor");
    f.remove("episodes/e1/prompts/c1.md");
    const scene=JSON.parse(f.read("episodes/e1/scenes/scene.json"));scene.shots[0].duration=3;
    f.write("episodes/e1/scenes/scene.json",encode(scene));
    const stale=previewFolderMissingRestore(f.root,snapshot.id,"e1");
    assert.equal(stale.missing.length,0);
    assert.equal(stale.preserved[0].reason,"identity-changed");
});
test("tampered object and plan rejected before recovery",t=>{
    const f=fixture(t),snapshot=f.checkpoint();
    const prompt="episodes/e1/prompts/c1.md";f.remove(prompt);
    const plan=previewFolderMissingRestore(f.root,snapshot.id,"e1");
    assert.throws(()=>applyFolderMissingRestore(f.root,{...plan,id:"0".repeat(64)}),/preview changed/);
    f.write(".canvas/history/edits/objects/"+snapshot.files[prompt],"corrupted");
    assert.throws(()=>applyFolderMissingRestore(f.root,plan),/object digest mismatch/);
    assert.equal(fs.existsSync(path.join(f.root,prompt)),false);
});
test("links at history and prompt destinations fail closed",t=>{
    const f=fixture(t),snapshot=f.checkpoint();
    const prompt="episodes/e1/prompts/c1.md";f.remove(prompt);
    const target=path.join(f.root,"episodes/e1/script.md");
    try{fs.symlinkSync(target,path.join(f.root,prompt),"file");}catch(err){if(["EPERM","ENOSYS","EACCES"].includes((err as NodeJS.ErrnoException).code??"")){t.skip("symlink permission unavailable");return;}throw err;}
    assert.throws(()=>previewFolderMissingRestore(f.root,snapshot.id,"e1"),/Unsafe restore target/);
    assert.equal(f.read("episodes/e1/script.md"),"原文");
});
test("unrelated same-scene shot edit does not invalidate exact missing Clip identity",t=>{
    const f=fixture(t),snapshot=f.checkpoint();
    f.remove("episodes/e1/prompts/c1.md");
    const scene=JSON.parse(f.read("episodes/e1/scenes/scene.json"));scene.shots[1].duration=4;
    f.write("episodes/e1/scenes/scene.json",encode(scene));
    const plan=previewFolderMissingRestore(f.root,snapshot.id,"e1");
    assert.equal(plan.missing.length,1);
    assert.equal(applyFolderMissingRestore(f.root,plan).restored,1);
    assert.equal(readFolderProject(f.root).episodes.e1.sceneRecords.scene.shots[1].duration,4);
});
test("changed bound asset bytes block recovery despite unchanged asset metadata",t=>{
    const f=fixture(t);
    f.write("assets/characters/hero/asset.json",encode({id:"hero",kind:"character",name:"Hero",defaultLook:"default",looks:{default:{portrait:"hero.png"}}}));
    f.write("assets/characters/hero/hero.png","old");
    const scene=JSON.parse(f.read("episodes/e1/scenes/scene.json"));scene.shots[0].characters=[{assetId:"hero",presentation:"visible"}];
    f.write("episodes/e1/scenes/scene.json",encode(scene));
    const snapshot=f.checkpoint();f.remove("episodes/e1/prompts/c1.md");
    f.write("assets/characters/hero/hero.png","new");
    const plan=previewFolderMissingRestore(f.root,snapshot.id,"e1");
    assert.equal(plan.missing.length,0);
    assert.equal(plan.preserved[0].reason,"identity-changed");
});

test("read-only diff diagnoses 49 missing out of 60 formal prompts even when complete reader fails",t=>{
    const f=fixture(t),shots=Array.from({length:60},(_,i)=>({id:"s"+i,duration:2,characters:[]}));
    f.write("episodes/e1/scenes/scene.json",encode({id:"scene",shots,clips:shots.map((shot,i)=>({id:"c"+i,shotIds:[shot.id]}))}));
    for(let i=0;i<60;i++)f.write("episodes/e1/prompts/c"+i+".md","original "+i);
    const snapshot=f.checkpoint();
    for(let i=0;i<49;i++)f.remove("episodes/e1/prompts/c"+i+".md");
    f.write("episodes/e1/prompts/c49.md","newer independently edited");
    f.write("story/new.md","new story file");
    assert.throws(()=>readFolderProject(f.root),/missing/);
    const result=diffFolderEditSnapshot(f.root,snapshot.id);
    assert.deepEqual(result.episodes,[{episodeId:"e1",formalPrompts:60,present:11,missing:49,unknown:0,recoverable:49,needsReview:0}]);
    assert.equal(result.counts.changed,1);
    assert.equal(result.counts.new,1);
    assert.equal(result.counts.missing,49);
    assert.equal(result.entries.find(e=>e.path.endsWith("/c49.md"))?.status,"changed");
    assert.equal(f.read("episodes/e1/prompts/c49.md"),"newer independently edited");
    assert.equal(fs.existsSync(path.join(f.root,"episodes/e1/prompts/c0.md")),false);
    assert.equal(listFolderEditSnapshots(f.root).length,1);
});
test("diff does not follow links or report link destination as missing",t=>{
    const f=fixture(t),snapshot=f.checkpoint();
    const prompt="episodes/e1/prompts/c1.md";f.remove(prompt);
    try{fs.symlinkSync(path.join(f.root,"episodes/e1/script.md"),path.join(f.root,prompt),"file");}catch(err){if(["EPERM","ENOSYS","EACCES"].includes((err as NodeJS.ErrnoException).code??"")){t.skip("symlink permission unavailable");return;}throw err;}
    const result=diffFolderEditSnapshot(f.root,snapshot.id);
    assert.equal(result.entries.find(e=>e.path===prompt)?.status,"unsafe");
    assert.equal(result.episodes[0].unknown,1);
    assert.equal(result.episodes[0].missing,0);
    assert.ok(result.episodes[0].recoveryBlocked);
});

test("history works with Chinese episode and clip paths",t=>{
    const parent=fs.mkdtempSync(path.join(os.tmpdir(),"edit-history-cn-")),root=path.join(parent,"万妖姬录传");
    t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));
    initFolderProject(root,{id:"万妖姬录传",title:"万妖姬录传"});
    const write=(file,value)=>{const destination=path.join(root,file);fs.mkdirSync(path.dirname(destination),{recursive:true});fs.writeFileSync(destination,value);};
    const read=(file)=>fs.readFileSync(path.join(root,file),"utf8");
    write("project.json",encode({formatVersion:1,id:"万妖姬录传",title:"万妖姬录传",episodes:["01-降妖系统已绑定"]}));
    write("episodes/01-降妖系统已绑定/episode.json",encode({id:"01-降妖系统已绑定",title:"第一集：降妖系统已绑定",scenes:["01-龙宫密室"]}));
    write("episodes/01-降妖系统已绑定/scenes/01-龙宫密室.json",encode({id:"01-龙宫密室",shots:[{id:"shot-1",duration:2,characters:[]}],clips:[{id:"clip-01",shotIds:["shot-1"]}]}));
    write("episodes/01-降妖系统已绑定/script.md","原文");
    write("episodes/01-降妖系统已绑定/prompts/clip-01.md","提示词\n");
    write("episodes/01-降妖系统已绑定/selections.json",encode({}));
    const snapshot=recordFolderEditSnapshot(root,readFolderProject(root,{includeSourceFiles:true}),{kind:"checkpoint",operator:"test"});
    fs.unlinkSync(path.join(root,"episodes/01-降妖系统已绑定/prompts/clip-01.md"));
    const plan=previewFolderMissingRestore(root,snapshot.id,"01-降妖系统已绑定");
    assert.equal(plan.missing.length,1);
    assert.equal(applyFolderMissingRestore(root,plan).restored,1);
    assert.equal(read("episodes/01-降妖系统已绑定/prompts/clip-01.md"),"提示词\n");
});
