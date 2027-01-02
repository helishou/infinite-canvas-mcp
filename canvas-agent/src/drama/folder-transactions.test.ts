import {createHash} from "node:crypto";
import {adoptFolderAssetImage,readFolderAssetImageReceipt} from "./folder-transactions.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {folderClipInput,folderExecutionHash} from "./folder-execution.js";
import {initFolderProject,readFolderProject} from "./folder-project.js";
import {applyFolderEditPlan,buildFolderEditPlan,FolderEditConflict,hashFolderFile,setFolderEpisodeArchived,selectFolderVideo,folderSelectionVersion} from "./folder-transactions.js";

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
test("tamper, missing basis, and non-source edits fail closed",t=>{
    const f=fixture(t),basis=readFolderProject(f.root).inputHashes,plan=f.next();
    const modified={...plan,changes:[{...plan.changes[0],after:json({...f.asset,defaultLook:"b",name:"Tampered"})}]};
    assert.throws(()=>applyFolderEditPlan(f.root,modified),/digest mismatch/);
    assert.throws(()=>buildFolderEditPlan(basis,[{path:assetFile,beforeSha256:"0".repeat(64),after:"{}"}]),/hash does not match/);
    assert.throws(()=>buildFolderEditPlan(basis,[{path:"../asset.json",after:"{}"}]),/noneditable/);
    assert.throws(()=>buildFolderEditPlan(basis,[{path:"media/videos/selected.mp4",after:"changed"}]),/noneditable/);
    assert.equal(buildFolderEditPlan(basis,[{path:assetFile,after:json({...f.asset,defaultLook:"b"})},{path:"episodes/episode-a/script.md",after:"Changed"}]).changes.length,2);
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

test("10 real processes select disjoint Clips from the same preview and preserve all independent writes",async t=>{
    const f=fixture(t),base="episodes/episode-a";
    const {selectFolderVideo,folderSelectionVersion}=await import("./folder-transactions.js");
    const {execFile}=await import("node:child_process"),{promisify}=await import("node:util");
    const shots=Array.from({length:10},(_,i)=>({id:"shot"+i,duration:5,characters:[]}));
    f.write(base+"/scenes/scene-a.json",json({id:"scene-a",shots,clips:shots.map((s,i)=>({id:"clip"+i,shotIds:[s.id]}))}));
    for(let i=0;i<10;i++){
        f.write(base+"/prompts/clip"+i+".md","Exact prompt "+i);
        f.write("media/videos/new"+i+".mp4","new-video-"+i);
    }
    f.write(base+"/selections.json","{}");
    const source=readFolderProject(f.root),prompts=source.episodes["episode-a"].prompts;
    const child=path.join(f.root,"worker.mjs"),moduleUrl=new URL("./folder-transactions.ts",import.meta.url).href;
    fs.writeFileSync(child,`import {selectFolderVideo} from "${moduleUrl}";const [root,c,selection,basis]=process.argv.slice(2);console.log(JSON.stringify(selectFolderVideo(root,"episode-a",c,JSON.parse(selection),JSON.parse(basis),"work")));`);
    const tsx=import.meta.resolve("tsx");
    const select=(i:number)=>({file:"media/videos/new"+i+".mp4",sha256:source.inputHashes["media/videos/new"+i+".mp4"]??hashFolderFile(f.root,"media/videos/new"+i+".mp4")});
    const basis=(i:number)=>({selectionVersion:folderSelectionVersion(source,"episode-a","clip"+i)});
    const results=await Promise.all(shots.map((_s,i)=>promisify(execFile)(process.execPath,["--import",tsx,child,f.root,"clip"+i,JSON.stringify(select(i)),JSON.stringify(basis(i))])));
    assert.equal(results.filter(r=>JSON.parse(r.stdout).writes===1).length,10);
    const next=readFolderProject(f.root);
    assert.deepEqual(next.episodes["episode-a"].prompts,prompts);
    for(let i=0;i<10;i++)assert.deepEqual(next.episodes["episode-a"].selections["clip"+i],select(i));
    const {listFolderEditSnapshots}=await import("./folder-edit-history.js");
    const count=listFolderEditSnapshots(f.root).length;
    assert.equal(selectFolderVideo(f.root,"episode-a","clip0",select(0),basis(0),"work").writes,0);
    assert.equal(listFolderEditSnapshots(f.root).length,count);
    assert.throws(()=>selectFolderVideo(f.root,"episode-a","clip0",select(1),basis(0),"work"),FolderEditConflict);
    assert.deepEqual(readFolderProject(f.root).episodes["episode-a"].selections,next.episodes["episode-a"].selections);
});

test("receipt cannot alias source or existing unrelated data",t=>{
    const f=fixture(t),plan=f.next(),before=f.read(assetFile);
    const source=path.join(f.root,assetFile);
    assert.throws(()=>applyFolderEditPlan(f.root,plan,source),/Receipt path/);
    const linked=path.join(path.dirname(f.root),"alias.json");
    fs.linkSync(source,linked);
    assert.throws(()=>applyFolderEditPlan(f.root,plan,linked),/Unsafe receipt/);
    fs.unlinkSync(linked);fs.writeFileSync(linked,"unrelated");
    assert.throws(()=>applyFolderEditPlan(f.root,plan,linked),/unrelated data/);
    assert.equal(f.read(assetFile),before);
    assert.equal(fs.readFileSync(linked,"utf8"),"unrelated");
    const receipt=path.join(f.root,".canvas/transactions/receipt-"+plan.id+".json");
    assert.equal(applyFolderEditPlan(f.root,plan,receipt).writes,1);
    assert.equal(applyFolderEditPlan(f.root,plan,receipt).writes,0);
});

test("checkpoint skips unchanged authoring sources and records external edits",async t=>{
    const f=fixture(t),{checkpointFolderEditSnapshot}=await import("./folder-transactions.js");
    const {listFolderEditSnapshots}=await import("./folder-edit-history.js");
    const before=readFolderProject(f.root,{includeSourceFiles:true});
    const first=checkpointFolderEditSnapshot(f.root,before);
    assert.equal(checkpointFolderEditSnapshot(f.root,before).id,first.id);
    f.write("episodes/episode-a/prompts/clip.md","External editor changes");
    assert.throws(()=>checkpointFolderEditSnapshot(f.root,before),FolderEditConflict);
    const changed=checkpointFolderEditSnapshot(f.root,readFolderProject(f.root,{includeSourceFiles:true}));
    assert.notEqual(changed.id,first.id);
    assert.equal(listFolderEditSnapshots(f.root).length,2);
});

function imageFixture(t:test.TestContext){
    const f=fixture(t),expectedFile="assets/characters/hero/a.png";
    const bytes=Buffer.from("new image");
    const request={operationId:"op-1",workspaceId:"workspace",nodeId:"node",projectId:"work",assetId:"hero",
        lookId:"a",expectedFile,expectedSha256:hashFolderFile(f.root,expectedFile),
        extension:".png",sha256:createHash("sha256").update(bytes).digest("hex"),bytes};
    return {...f,request};
}
test("character adoption merges sibling edits and restore retains both images and receipts",t=>{
    const {root,read,write,asset,request}=imageFixture(t);
    const original=read(assetFile);
    assert.equal(readFolderAssetImageReceipt(root,request.operationId),null);
    assert.equal(read(assetFile),original);
    write(assetFile,json({...asset,looks:{...asset.looks,b:{portrait:"b.png",description:"concurrent"}}}));
    const adopted=adoptFolderAssetImage(root,request);
    assert.equal(read(adopted.file),"new image");
    assert.equal(read(adopted.previousFile),"fixture-a");
    assert.equal(readFolderProject(root).assets.hero.looks.b.description,"concurrent");
    assert.deepEqual(readFolderAssetImageReceipt(root,request.operationId),adopted);
    assert.throws(()=>adoptFolderAssetImage(root,{...request,operationId:"stale"}),FolderEditConflict);
    assert.throws(()=>adoptFolderAssetImage(root,{...request,workspaceId:"other"}),FolderEditConflict);
    const restored=adoptFolderAssetImage(root,{...request,operationId:"restore",expectedFile:adopted.file,
        expectedSha256:adopted.sha256,restoreFile:adopted.previousFile,bytes:Buffer.from("fixture-a"),sha256:adopted.previousSha256});
    assert.equal(restored.file,request.expectedFile);
    assert.deepEqual(adoptFolderAssetImage(root,request),adopted);
    assert.equal(readFolderProject(root).assets.hero.looks.a.portrait,"a.png");
    assert.equal(read(adopted.file),"new image");
});
test("character adoption rejects stale, mismatched or unsafe inputs before publication",t=>{
    const {root,read,request}=imageFixture(t);
    const before=read(assetFile);
    for(const change of [{projectId:"other"},{lookId:"b"},{assetId:"other"},{sha256:"0".repeat(64)},
        {expectedSha256:"0".repeat(64)},{restoreFile:"assets/characters/hero/../asset.json"},{extension:"../png"}]){
        assert.throws(()=>adoptFolderAssetImage(root,{...request,...change}));
        assert.equal(read(assetFile),before);
        assert.equal(readFolderAssetImageReceipt(root,request.operationId),null);
    }
});
test("interruption after pointer swap exposes no receipt until exact journal recovery",t=>{
    const {root,read,request}=imageFixture(t);
    const rename=fs.renameSync;
    const fail=t.mock.method(fs,"renameSync",(from:fs.PathLike,to:fs.PathLike)=>{
        if(path.basename(String(to)).startsWith("asset-image-")&&JSON.parse(fs.readFileSync(from,"utf8")).committed)
            throw Error("simulated receipt interruption");
        return rename(from,to);
    });
    assert.throws(()=>adoptFolderAssetImage(root,request),/simulated receipt interruption/);
    fail.mock.restore();
    const swapped=read(assetFile);
    assert.match(swapped,/refined-/);
    assert.equal(readFolderAssetImageReceipt(root,request.operationId),null);
    assert.throws(()=>adoptFolderAssetImage(root,{...request,nodeId:"other"}),FolderEditConflict);
    const receipt=adoptFolderAssetImage(root,request);
    assert.equal(receipt.previousFile,request.expectedFile);
    assert.equal(read(assetFile),swapped);
    assert.deepEqual(readFolderAssetImageReceipt(root,request.operationId),receipt);
    assert.equal(readFolderProject(root).inputHashes[receipt.file],request.sha256);
});

test("asset slots isolate body, scene and prop adoption even for identical original bytes",t=>{
    const {root,write,request,asset}=imageFixture(t);
    write(assetFile,json({...asset,looks:{...asset.looks,a:{portrait:"a.png",fullbody:"a.png"}}}));
    const body=adoptFolderAssetImage(root,{...request,slot:"fullbody"});
    const look=readFolderProject(root).assets.hero.looks.a;
    assert.equal(look.portrait,"a.png");
    assert.equal(look.fullbody,path.basename(body.file));
    assert.throws(()=>adoptFolderAssetImage(root,{...request,slot:"portrait"}),FolderEditConflict);
    for(const kind of ["scene","prop"]){
        const dir="assets/"+kind+"s/"+kind;
        write(dir+"/asset.json",json({kind,id:kind,name:kind,defaultLook:"a",looks:{a:{main:"base.png"}}}));
        write(dir+"/base.png","fixture-a");
        const change={...request,assetId:kind,operationId:kind,expectedFile:dir+"/base.png"};
        assert.throws(()=>adoptFolderAssetImage(root,{...change,slot:"portrait"}));
        const result=adoptFolderAssetImage(root,change);
        assert.equal(readFolderProject(root).assets[kind].looks.a.main,path.basename(result.file));
    }
});

test("transaction writes Chinese-named asset path",t=>{
    const base=fs.mkdtempSync(path.join(os.tmpdir(),"canvas-folder-cn-trans-"));
    t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
    const root=path.join(base,"工程");
    initFolderProject(root,{id:"工程",title:"工程"});
    const write=(relative,content)=>{const dest=path.join(root,relative);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,content,"utf8");};
    const asset={id:"陆沉",kind:"character",name:"陆沉",defaultLook:"肖像",looks:{肖像:{portrait:"肖像.png"},全身:{portrait:"全身.png"}}};
    write("assets/characters/陆沉/asset.json",JSON.stringify(asset,null,2)+"\n");
    write("assets/characters/陆沉/肖像.png","a");write("assets/characters/陆沉/全身.png","b");
    write("project.json",JSON.stringify({formatVersion:1,id:"工程",title:"工程",episodes:[]},null,2)+"\n");
    const plan=buildFolderEditPlan(readFolderProject(root).inputHashes,[{path:"assets/characters/陆沉/asset.json",after:JSON.stringify({...asset,defaultLook:"全身"},null,2)+"\n"}]);
    assert.equal(applyFolderEditPlan(root,plan).status,"applied");
    assert.equal(readFolderProject(root).assets["陆沉"].defaultLook,"全身");
});

test("Windows deletion-sharing EPERM while acquiring an exclusive lock retries acquisition only",t=>{
    const f=fixture(t),plan=f.next(),location=path.join(f.root,lockFile);
    const previous=Object.getOwnPropertyDescriptor(process,"platform")!;
    Object.defineProperty(process,"platform",{...previous,value:"win32"});
    t.after(()=>Object.defineProperty(process,"platform",previous));
    const original=fs.openSync;let attempts=0;
    const injected=t.mock.method(fs,"openSync",((file:fs.PathLike,flags:any,mode?:any)=>{
        if(file===location&&flags==="wx"&&++attempts===1)throw Object.assign(new Error("Windows delete sharing"),{code:"EPERM"});
        return original(file,flags,mode);
    }) as typeof fs.openSync);
    assert.equal(applyFolderEditPlan(f.root,plan).writes,1);
    assert.equal(attempts,2);
    assert.equal(fs.existsSync(location),false);
    injected.mock.restore();
});

test("persistent Windows lock-permission error does not run the edit or remove any evidence",t=>{
    const f=fixture(t),plan=f.next(),location=path.join(f.root,lockFile);
    const previous=Object.getOwnPropertyDescriptor(process,"platform")!;
    Object.defineProperty(process,"platform",{...previous,value:"win32"});
    t.after(()=>Object.defineProperty(process,"platform",previous));
    const original=fs.openSync;
    const injected=t.mock.method(fs,"openSync",((file:fs.PathLike,flags:any,mode?:any)=>{
        if(file===location&&flags==="wx")throw Object.assign(new Error("Permission denied"),{code:"EPERM"});
        return original(file,flags,mode);
    }) as typeof fs.openSync);
    assert.throws(()=>applyFolderEditPlan(f.root,plan),/Permission denied/);
    injected.mock.restore();
    assert.equal(readFolderProject(f.root).assets.hero.defaultLook,"a");
    assert.equal(fs.existsSync(location),false);
});


test("formal input locks protect exact source, inherited pictures, model and structure without freezing unrelated work",t=>{
    const f=fixture(t),sceneFile="episodes/episode-a/scenes/scene-a.json",prompt="episodes/episode-a/prompts/clip.md",episodeFile="episodes/episode-a/episode.json",selections="episodes/episode-a/selections.json";
    const original=readFolderProject(f.root),hash=folderExecutionHash(folderClipInput(original,"episode-a","clip"));
    const edit=(changes:{path:string;after:string}[])=>applyFolderEditPlan(f.root,buildFolderEditPlan(readFolderProject(f.root).inputHashes,changes));
    const scene=()=>JSON.parse(f.read(sceneFile));
    const setLock=(value:boolean)=>{const next=scene();next.clips[0].inputLocked=value;return edit([{path:sceneFile,after:json(next)}]);};
    assert.equal(setLock(true).writes,1);
    assert.equal(folderExecutionHash(folderClipInput(readFolderProject(f.root),"episode-a","clip")),hash);
    const intact=readFolderProject(f.root).inputHashes;
    assert.throws(()=>edit([{path:prompt,after:"replace prompt"}]),/输入已锁定.*episode-a\/clip/);
    assert.throws(()=>applyFolderEditPlan(f.root,f.next()),/输入已锁定/);
    const ep=JSON.parse(f.read(episodeFile));
    assert.throws(()=>edit([{path:episodeFile,after:json({...ep,defaults:{videoModel:"new-fixed-model"}})}]),/输入已锁定/);
    assert.throws(()=>edit([{path:episodeFile,after:json({...ep,defaults:{videoSize:"480x864"}})}]),/输入已锁定/);
    const revised=scene();revised.shots[0].duration=6;
    assert.throws(()=>edit([{path:sceneFile,after:json(revised)}]),/输入已锁定/);
    const omitted=scene();delete omitted.clips[0].inputLocked;
    assert.throws(()=>edit([{path:sceneFile,after:json(omitted)}]),/输入已锁定/);
    assert.deepEqual(readFolderProject(f.root).inputHashes,intact);
    // Ordinary project titles, unused look metadata, archive and selection changes remain legal.
    const unused={...f.asset,looks:{...f.asset.looks,b:{...f.asset.looks.b,description:"unused revision"}}};
    assert.equal(applyFolderEditPlan(f.root,f.plan(unused)).writes,1);
    assert.equal(edit([{path:episodeFile,after:json({...ep,title:"New episode title"})}]).writes,1);
    const archive=scene();archive.clips[0].archived=true;
    assert.equal(edit([{path:sceneFile,after:json(archive)}]).writes,1);
    assert.throws(()=>applyFolderEditPlan(f.root,buildFolderEditPlan(readFolderProject(f.root).inputHashes,[{path:selections,after:"{}"}],{readPaths:[selections]})),/段已归档/);
    assert.throws(()=>edit([{path:prompt,after:"archive edit"}]),/段已归档/);
    const restore=scene();restore.clips[0].archived=false;
    assert.equal(edit([{path:sceneFile,after:json(restore)}]).writes,1);
    assert.equal(applyFolderEditPlan(f.root,buildFolderEditPlan(readFolderProject(f.root).inputHashes,[{path:selections,after:"{}"}],{readPaths:[selections]})).writes,1);
    assert.equal(folderExecutionHash(folderClipInput(readFolderProject(f.root),"episode-a","clip")),hash);
    // A directly edited file cannot be intercepted; the next actual execution hash exposes the change.
    f.write(prompt,"external editor new prompt");
    assert.notEqual(folderExecutionHash(folderClipInput(readFolderProject(f.root),"episode-a","clip")),hash);
    assert.equal(setLock(false).writes,1);
    assert.equal(edit([{path:prompt,after:"explicit unlocked prompt"}]).writes,1);
});

test("a lock does not allow silent partial application of a shared image adoption",t=>{
    const f=fixture(t),sceneFile="episodes/episode-a/scenes/scene-a.json",scene=JSON.parse(f.read(sceneFile));scene.clips[0].inputLocked=true;
    f.write(sceneFile,json(scene));const p=readFolderProject(f.root),before=f.read(assetFile),bytes=Buffer.from("candidate image"),sha256=createHash("sha256").update(bytes).digest("hex");
    assert.throws(()=>adoptFolderAssetImage(f.root,{projectId:"work",operationId:"lock-test",workspaceId:"workspace",nodeId:"node",assetId:"hero",lookId:"a",extension:"png",sha256,bytes,expectedSha256:p.inputHashes["assets/characters/hero/a.png"]}),/输入已锁定/);
    assert.equal(f.read(assetFile),before);assert.equal(f.read("assets/characters/hero/a.png"),"fixture-a");
});

test("archived folder clip permits incoming continuation edits without changing media or prompt",t=>{
    const f=fixture(t),epFile="episodes/episode-a/episode.json",sceneFile="episodes/episode-a/scenes/scene-a.json";
    const scene=JSON.parse(f.read(sceneFile));
    scene.shots.unshift({id:"previous-shot",duration:5,characters:[]});scene.clips.unshift({id:"previous",shotIds:["previous-shot"]});
    scene.clips[1].archived=true;
    f.write(sceneFile,json(scene));f.write("episodes/episode-a/prompts/previous.md","Previous prompt");
    const before=readFolderProject(f.root),ep=JSON.parse(f.read(epFile));
    const sel=f.read("episodes/episode-a/selections.json");
    for(const [tailFrame,videoContinuation] of [[true,false],[false,true],[false,false]]) {
        const text=json({...ep,boundaries:[{from:"previous",to:"clip",tailFrame,videoContinuation,motionContext:false,reason:"Explicit user choice"}]});
        assert.equal(applyFolderEditPlan(f.root,buildFolderEditPlan(readFolderProject(f.root).inputHashes,[{path:epFile,after:text}])).writes,1);
        const current=readFolderProject(f.root);
        assert.equal(current.episodes["episode-a"].boundaries?.[0].videoContinuation,videoContinuation);
        assert.equal(current.episodes["episode-a"].sceneRecords["scene-a"].clips[1].archived,true);
        assert.equal(current.episodes["episode-a"].prompts.clip,before.episodes["episode-a"].prompts.clip);
        assert.equal(f.read("episodes/episode-a/selections.json"),sel);
    }
});

test("episode archive is separate, stable, protects shared inputs and selected media without blocking independent edits",t=>{
    const f=fixture(t),epId="episode-a",file="episodes/"+epId+"/episode.json",prompt="episodes/"+epId+"/prompts/clip.md",sel="episodes/"+epId+"/selections.json";
    f.write("story/chapters/01.md","Original chapter");
    const current=readFolderProject(f.root);
    const basis=folderExecutionHash(folderClipInput(current,epId,"clip"));
    const expected={episodeId:epId,expectedHash:current.inputHashes[file],archived:true};
    let checked=0;
    const applyArchive=(request=expected)=>setFolderEpisodeArchived(f.root,"work",request,()=>{checked++;});
    assert.throws(()=>setFolderEpisodeArchived(f.root,"work",expected,()=>{throw Error("active task");}),/active task/);
    assert.equal(f.read(file),json({id:epId,title:"Original episode",scenes:["scene-a"]}));
    assert.equal(applyArchive().writes,1);assert.equal(checked,1);
    const archived=readFolderProject(f.root);
    assert.ok(archived.episodes[epId].archivedAt);
    assert.equal(folderExecutionHash(folderClipInput(archived,epId,"clip")),basis);
    assert.equal(applyArchive().writes,0);assert.equal(checked,1);
    const change=(changes:Array<{path:string;after:string}>)=>applyFolderEditPlan(f.root,buildFolderEditPlan(readFolderProject(f.root).inputHashes,changes));
    const manifest=JSON.parse(f.read(file)),beforeSelection=f.read(sel),beforePrompt=f.read(prompt);
    assert.throws(()=>change([{path:file,after:json({...manifest,archivedAt:undefined,title:"bad"})}]),/单独/);
    assert.throws(()=>change([{path:prompt,after:"A changed prompt"}]),/已归档/);
    assert.throws(()=>change([{path:"story/chapters/01.md",after:"Changed chapter"}]),/已归档/);
    assert.throws(()=>applyFolderEditPlan(f.root,f.next()),/已归档/);
    assert.throws(()=>change([{path:"project.json",after:json({...archived.project,videoSize:"864x480"})}]),/已归档/);
    assert.equal(change([{path:"project.json",after:json({...archived.project,title:"Other project title"})}]).writes,1);
    assert.equal(change([{path:assetFile,after:json({...f.asset,looks:{...f.asset.looks,b:{portrait:"b.png",description:"unrelated look"}}})}]).writes,1);
    f.write("media/videos/candidate.mp4","candidate");
    const selection={file:"media/videos/candidate.mp4",sha256:hashFolderFile(f.root,"media/videos/candidate.mp4")};
    assert.throws(()=>selectFolderVideo(f.root,epId,"clip",selection,{selectionVersion:folderSelectionVersion(archived,epId,"clip")},"work"),/已归档/);
    assert.equal(f.read(sel),beforeSelection);assert.equal(f.read(prompt),beforePrompt);
    assert.equal(applyArchive({episodeId:epId,expectedHash:archived.inputHashes[file],archived:false}).writes,1);assert.equal(checked,1);
    assert.throws(()=>applyArchive(),FolderEditConflict);
    assert.equal(change([{path:prompt,after:"A changed prompt"}]).writes,1);
    assert.equal(f.read(sel),beforeSelection);assert.equal(f.read("media/videos/selected.mp4"),"historical-media");
});
