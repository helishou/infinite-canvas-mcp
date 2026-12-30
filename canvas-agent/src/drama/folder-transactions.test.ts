import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {initFolderProject,readFolderProject} from "./folder-project.js";
import {applyFolderEditPlan,buildFolderEditPlan,FolderEditConflict,hashFolderFile} from "./folder-transactions.js";

const assetFile="assets/characters/hero/asset.json";
const lockFile=".canvas/transactions/edit.lock";
const json=(value:unknown)=>JSON.stringify(value,null,2)+"\n";
function fixture(t:test.TestContext){
    const base=fs.mkdtempSync(path.join(os.tmpdir(),"canvas-folder-transactions-"));
    t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
    const root=path.join(base,"万妖 工程 [编辑]");
    initFolderProject(root,{id:"work",title:"Folder project"});
    const write=(relative:string,content:string)=>{
        const dest=path.join(root,relative);
        fs.mkdirSync(path.dirname(dest),{recursive:true});
        fs.writeFileSync(dest,content,"utf8");
    };
    const asset={id:"hero",kind:"character",name:"英雄",defaultLook:"a",looks:{a:{portrait:"a.png"},b:{portrait:"b.png"}}};
    write(assetFile,json(asset));
    write("assets/characters/hero/a.png","fixture-a");
    write("assets/characters/hero/b.png","fixture-b");
    write("project.json",json({formatVersion:1,id:"work",title:"Folder project",episodes:["episode-a"]}));
    write("episodes/episode-a/episode.json",json({id:"episode-a",title:"Original episode",scenes:["scene-a"]}));
    write("episodes/episode-a/script.md","Original story");
    write("episodes/episode-a/scenes/scene-a.json",json({id:"scene-a",shots:[{id:"shot",duration:5,characters:[{assetId:"hero",presentation:"visible"}]}],clips:[{id:"clip",shotIds:["shot"]}]}));
    write("episodes/episode-a/prompts/clip.md","Original prompt");
    write("media/videos/selected.mp4","historical-media");
    write("episodes/episode-a/selections.json",json({clip:{file:"media/videos/selected.mp4",sha256:hashFolderFile(root,"media/videos/selected.mp4")}}));
    const plan=(next=asset)=>buildFolderEditPlan(readFolderProject(root).inputHashes,[{path:assetFile,after:json(next)}]);
    const next=()=>plan({...asset,defaultLook:"b"});
    const read=(relative:string)=>fs.readFileSync(path.join(root,relative),"utf8");
    return {root,write,read,asset,plan,next};
}
test("atomic source write and idempotent reapply preserve media and prompt bytes",t=>{
    const f=fixture(t),plan=f.next(),before=readFolderProject(f.root);
    const first=applyFolderEditPlan(f.root,plan);
    assert.deepEqual(first,{planId:plan.id,status:"applied",writes:1,mediaSubmitted:false});
    const after=readFolderProject(f.root);
    assert.equal(after.assets.hero.defaultLook,"b");
    assert.deepEqual(Object.keys(before.inputHashes).filter(p=>before.inputHashes[p]!==after.inputHashes[p]),[assetFile]);
    assert.equal(f.read("media/videos/selected.mp4"),"historical-media");
    assert.equal(f.read("episodes/episode-a/prompts/clip.md"),"Original prompt");
    const stat=fs.statSync(path.join(f.root,assetFile));
    assert.deepEqual(applyFolderEditPlan(f.root,JSON.parse(JSON.stringify(plan))),{planId:plan.id,status:"already-applied",writes:0,mediaSubmitted:false});
    const replayStat=fs.statSync(path.join(f.root,assetFile));
    assert.equal(replayStat.mtimeMs,stat.mtimeMs);assert.equal(replayStat.ino,stat.ino);
    assert.equal(fs.existsSync(path.join(f.root,lockFile)),false);
    assert.equal(fs.readdirSync(path.join(f.root,"assets/characters/hero")).some(n=>n.endsWith(".tmp")),false);
    assert.equal(applyFolderEditPlan(f.root,f.plan({...f.asset,defaultLook:"b"})).status,"no-changes");
});
test("stale target preserves a text editor's independent content",t=>{
    const f=fixture(t),plan=f.next(),edited=json({...f.asset,name:"Other edit"});
    f.write(assetFile,edited);
    assert.throws(()=>applyFolderEditPlan(f.root,plan),(err:unknown)=>err instanceof FolderEditConflict&&err.paths.includes(assetFile));
    assert.equal(f.read(assetFile),edited);
    assert.equal(fs.existsSync(path.join(f.root,lockFile)),false);
});
test("dependency, new asset, media, and replay after extra edits all reject",t=>{
    const f=fixture(t),plan=f.next();
    const script="episodes/episode-a/script.md";
    f.write(script,"Changed");
    assert.throws(()=>applyFolderEditPlan(f.root,plan),(err:unknown)=>err instanceof FolderEditConflict&&err.paths.includes(script));
    f.write(script,"Original story");
    f.write("assets/characters/extra/asset.json",json({id:"extra",kind:"character",name:"extra",defaultLook:"empty",looks:{empty:{}}}));
    assert.throws(()=>applyFolderEditPlan(f.root,plan),/extra\/asset.json/);
    fs.rmSync(path.join(f.root,"assets/characters/extra"),{recursive:true});
    f.write("assets/characters/hero/b.png","replacement");
    assert.throws(()=>applyFolderEditPlan(f.root,plan),/b.png/);
    f.write("assets/characters/hero/b.png","fixture-b");
    assert.equal(applyFolderEditPlan(f.root,plan).writes,1);
    f.write(script,"Post-application edit");
    assert.throws(()=>applyFolderEditPlan(f.root,plan),/script.md/);
    assert.equal(readFolderProject(f.root).assets.hero.defaultLook,"b");
});
test("invalid proposed content never reaches disk",t=>{
    const f=fixture(t),bad=f.plan({...f.asset,defaultLook:"missing"});
    assert.throws(()=>applyFolderEditPlan(f.root,bad),/Default look does not exist/);
    assert.equal(readFolderProject(f.root).assets.hero.defaultLook,"a");
    assert.equal(fs.existsSync(path.join(f.root,lockFile)),false);
});
test("tamper, missing basis, non-source, traversal, and multi-file edits fail closed",t=>{
    const f=fixture(t),basis=readFolderProject(f.root).inputHashes,plan=f.next();
    const modified={...plan,changes:[{...plan.changes[0],after:json({...f.asset,defaultLook:"b",name:"Tampered"})}]};
    assert.throws(()=>applyFolderEditPlan(f.root,modified),/digest mismatch/);
    assert.throws(()=>buildFolderEditPlan(basis,[{path:assetFile,beforeSha256:"0".repeat(64),after:"{}"}]),/hash does not match/);
    assert.throws(()=>buildFolderEditPlan(basis,[{path:"../asset.json",after:"{}"}]),/noneditable/);
    assert.throws(()=>buildFolderEditPlan(basis,[{path:"media/videos/selected.mp4",after:"changed"}]),/noneditable/);
    assert.throws(()=>buildFolderEditPlan(basis,[{path:assetFile,after:json({...f.asset,defaultLook:"b"})},{path:"episodes/episode-a/script.md",after:"Changed"}]),/Multi-file/);
    assert.equal(readFolderProject(f.root).assets.hero.defaultLook,"a");
    assert.equal(f.read("episodes/episode-a/script.md"),"Original story");
    assert.equal(fs.existsSync(path.join(f.root,lockFile)),false);
});
test("cooperating writer lock fails closed and never removes another owner's evidence",t=>{
    const f=fixture(t),plan=f.next();
    f.write(lockFile,"interrupted writer receipt");
    assert.throws(()=>applyFolderEditPlan(f.root,plan),/locked by another writer/);
    assert.equal(f.read(lockFile),"interrupted writer receipt");
    assert.equal(readFolderProject(f.root).assets.hero.defaultLook,"a");
    // Simulate verified interrupted-writer cleanup in an isolated fixture;
    // application does not auto-remove a lock based on age or PID heuristics.
    fs.unlinkSync(path.join(f.root,lockFile));
    assert.equal(applyFolderEditPlan(f.root,plan).writes,1);
});
test("transaction directory junction/symlink is refused without modifying the source",t=>{
    const f=fixture(t),plan=f.next(),old=f.read(assetFile);
    const alias=path.join(f.root,".canvas","transactions");
    fs.renameSync(alias,alias+"-original");
    fs.symlinkSync(alias+"-original",alias,process.platform==="win32"?"junction":"dir");
    assert.throws(()=>applyFolderEditPlan(f.root,plan),/symbolic links/);
    assert.equal(f.read(assetFile),old);
    // rmdir on Windows removes the junction itself, never its destination.
    if(process.platform==="win32")fs.rmdirSync(alias);else fs.unlinkSync(alias);
    fs.renameSync(alias+"-original",alias);
});
test("destination file symlink is refused without modifying pointed-to bytes",t=>{
    const f=fixture(t),plan=f.next(),old=f.read(assetFile);
    const outside=path.join(f.root,"copy.json");
    fs.renameSync(path.join(f.root,assetFile),outside);
    try{fs.symlinkSync(outside,path.join(f.root,assetFile),"file");}
    catch(error){
        if(process.platform==="win32"&&["EPERM","EACCES"].includes((error as NodeJS.ErrnoException).code??"")){t.skip("Windows file symlink privilege unavailable; directory junction tested separately");return;}
        throw error;
    }
    assert.throws(()=>applyFolderEditPlan(f.root,plan),/Symbolic links/);
    assert.equal(fs.readFileSync(outside,"utf8"),old);
});
test("a destination directory cannot replace an authored file or become an edit target",t=>{
    const f=fixture(t),plan=f.next(),original=f.read(assetFile),destination=path.join(f.root,assetFile);
    fs.renameSync(destination,destination+".backup");
    fs.mkdirSync(destination);
    assert.throws(()=>applyFolderEditPlan(f.root,plan),/Unexpected file type/);
    assert.equal(fs.readFileSync(destination+".backup","utf8"),original);
    assert.equal(fs.statSync(destination).isDirectory(),true);
});
test("an occupied source rejects an atomic rename without replacing old content and allows exact retry",t=>{
    const f=fixture(t),plan=f.next(),old=f.read(assetFile);
    const rename=t.mock.method(fs,"renameSync",()=>{throw Object.assign(new Error("Simulated locked Windows file"),{code:"EPERM"});});
    assert.throws(()=>applyFolderEditPlan(f.root,plan),/Simulated locked Windows file/);
    assert.equal(f.read(assetFile),old);
    assert.equal(fs.existsSync(path.join(f.root,lockFile)),false);
    assert.deepEqual(fs.readdirSync(path.join(f.root,"assets/characters/hero")).filter(n=>n.endsWith(".tmp")),[]);
    rename.mock.restore();
    assert.equal(applyFolderEditPlan(f.root,plan).writes,1);
    assert.equal(readFolderProject(f.root).assets.hero.defaultLook,"b");
});
