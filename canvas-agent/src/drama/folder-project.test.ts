import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { initFolderProject, readFolderProject, validateFolderProject, resolveFolderPath, hashFolderFile, folderAssetRelativePath } from "./folder-project.js";

const digest=(content:Buffer|string)=>createHash("sha256").update(content).digest("hex");
function fixture(t:test.TestContext) {
    const parent=fs.mkdtempSync(path.join(os.tmpdir(),"folder-project-")),root=path.join(parent,"万妖姬录传");
    t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));
    initFolderProject(root,{id:"work-stable",title:"万妖姬录传"});
    const write=(name:string,value:unknown)=>{
        const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});
        fs.writeFileSync(file,typeof value==="string"||Buffer.isBuffer(value)?value:JSON.stringify(value,null,2));
    };
    const character={id:"char-muli",name:"慕璃",kind:"character",defaultLook:"morning",looks:{
        morning:{portrait:"looks/morning/肖像.png"},night:{portrait:"looks/night/肖像.png"},ceremony:{portrait:"looks/ceremony/肖像.png"},
    }};
    const episodeId="episode-stable-a",base="episodes/"+episodeId;
    const scene={id:"scene-occurrence",shots:[
        {id:"shot-a",duration:5,characters:[{assetId:"char-muli",presentation:"visible"}],scene:{assetId:"bedroom"},props:[{assetId:"dragon-scale"}],visual:"晨光",dialogue:["早上好"]},
        {id:"shot-b",duration:10,characters:[{assetId:"char-muli",presentation:"offscreen"}],action:"画外音旁白"},
    ],clips:[{id:"clip-a",shotIds:["shot-a","shot-b"]}]};
    const setProject=(episodes:string[])=>write("project.json",{formatVersion:1,id:"work-stable",title:"万妖姬录传",episodes});
    const addEpisode=(id:string,scenes:string[]=[])=>{
        write("episodes/"+id+"/episode.json",{id,title:"分集",scenes});
        write("episodes/"+id+"/script.md","剧本文本");
        write("episodes/"+id+"/selections.json",{});
    };
    const fill=()=>{
        setProject([episodeId]);
        for(const [look,photo] of Object.entries(character.looks))write("assets/characters/char-muli/"+photo.portrait,"mock image "+look);
        write("assets/characters/char-muli/asset.json",character);
        write("assets/scenes/bedroom/asset.json",{id:"bedroom",kind:"scene",name:"卧室",defaultLook:"default",looks:{default:{main:"主图.png"}}});
        write("assets/scenes/bedroom/主图.png","bedroom-image");
        write("assets/props/dragon-scale/asset.json",{id:"dragon-scale",kind:"prop",name:"龙鳞",defaultLook:"default",looks:{default:{main:"main.png"}}});
        write("assets/props/dragon-scale/main.png","dragon-scale-image");
        addEpisode(episodeId,[scene.id]);
        write(base+"/scenes/"+scene.id+".json",scene);
        write(base+"/prompts/clip-a.md","{{character:char-muli.identity}} 出镜\n");
        write("media/videos/clip-a.mp4",Buffer.from([255,0,42]));
        write(base+"/selections.json",{"clip-a":{file:"media/videos/clip-a.mp4",sha256:digest(Buffer.from([255,0,42]))}});
    };
    return {root,parent,write,fill,character,scene,episodeId,base,setProject,addEpisode};
}

test("initialize an empty portable workspace; existing project never overwritten",t=>{
    const f=fixture(t);
    assert.deepEqual(validateFolderProject(f.root),{valid:true,issues:[]});
    const project=readFolderProject(f.root);
    assert.equal(project.project.id,"work-stable");
    assert.deepEqual(project.project.episodes,[]);
    const original=fs.readFileSync(path.join(f.root,"project.json"),"utf8");
    assert.throws(()=>initFolderProject(f.root,{id:"other",title:"替换"}),/already exists/);
    assert.equal(fs.readFileSync(path.join(f.root,"project.json"),"utf8"),original);
});

test("parse editable UTF-8 source, exact file digests, stable IDs and selected bytes offline; relocate whole folder",t=>{
    const f=fixture(t);f.fill();
    const p=readFolderProject(f.root),e=p.episodes[f.episodeId];
    assert.equal(e.script,"剧本文本");
    assert.equal(e.sceneRecords["scene-occurrence"].shots[0].visual,"晨光");
    assert.deepEqual(e.sceneRecords["scene-occurrence"].shots[0].dialogue,["早上好"]);
    assert.equal(e.prompts["clip-a"],"{{character:char-muli.identity}} 出镜\n");
    assert.equal(folderAssetRelativePath(p.assets["char-muli"]),"assets/characters/char-muli");
    assert.equal(p.inputHashes["media/videos/clip-a.mp4"],digest(Buffer.from([255,0,42])));
    assert.equal(hashFolderFile(f.root,"media/videos/clip-a.mp4"),p.inputHashes["media/videos/clip-a.mp4"]);
    f.write(f.base+"/prompts/clip-a.md","离线修改 Prompt");
    f.write(f.base+"/script.md","离线修改剧本");
    f.addEpisode("before-a");f.setProject(["before-a",f.episodeId]);
    const moved=path.join(f.parent,"复制工程");
    fs.cpSync(f.root,moved,{recursive:true});
    const relocated=readFolderProject(moved);
    assert.deepEqual(relocated.project.episodes,["before-a",f.episodeId]);
    assert.equal(relocated.episodes[f.episodeId].script,"离线修改剧本");
    assert.equal(relocated.episodes[f.episodeId].prompts["clip-a"],"离线修改 Prompt");
    assert.equal(relocated.episodes[f.episodeId].selections["clip-a"].sha256,p.episodes[f.episodeId].selections["clip-a"].sha256);
});

test("explicit scene and characters must match typed assets and concrete look IDs",t=>{
    const f=fixture(t);f.fill();
    f.write(f.base+"/episode.json",{id:f.episodeId,title:"分集",scenes:[f.scene.id],defaults:{cast:{"char-muli":{lookId:"night"}}}});
    assert.equal(validateFolderProject(f.root).valid,true);
    f.write(f.base+"/episode.json",{id:f.episodeId,title:"分集",scenes:[f.scene.id],defaults:{cast:{"char-muli":{lookId:"unknown"}}}});
    assert.equal(validateFolderProject(f.root).issues[0].code,"MISSING_LOOK");
    f.write(f.base+"/episode.json",{id:f.episodeId,title:"分集",scenes:[f.scene.id]});
    f.scene.shots[0].scene={assetId:"char-muli"};
    f.write(f.base+"/scenes/"+f.scene.id+".json",f.scene);
    assert.equal(validateFolderProject(f.root).issues[0].code,"ASSET_KIND_MISMATCH");
});

test("legacy selection remains untouched when image or archived media becomes unavailable",t=>{
    const f=fixture(t);f.fill();
    const selections=fs.readFileSync(path.join(f.root,f.base,"selections.json"));
    fs.unlinkSync(path.join(f.root,"assets/scenes/bedroom/主图.png"));
    const failure=validateFolderProject(f.root);
    assert.equal(failure.issues[0].code,"MISSING_FILE");
    assert.equal(failure.issues[0].path,"assets/scenes/bedroom/主图.png");
    assert.deepEqual(fs.readFileSync(path.join(f.root,f.base,"selections.json")),selections);
    f.write("assets/scenes/bedroom/主图.png","bedroom-image");
    f.write("media/videos/clip-a.mp4",Buffer.from([1,2,3]));
    assert.equal(validateFolderProject(f.root).issues[0].code,"MEDIA_HASH_MISMATCH");
});

test("reject unsafe path traversal, Windows path aliases, reserved names, links and corrupt JSON",t=>{
    const f=fixture(t);f.fill();
    for(const invalid of ["../secret.txt","/etc/passwd","C:\\test","assets/../project.json","assets/CON.txt","assets/project.json:stream","assets/trailing. "])
        assert.throws(()=>resolveFolderPath(f.root,invalid),/portable relative path/);
    fs.symlinkSync(path.join(f.root,"assets"),path.join(f.root,"bad-dir"),process.platform==="win32"?"junction":"dir");
    assert.throws(()=>resolveFolderPath(f.root,"bad-dir/characters/char-muli/asset.json"),/Symbolic links/);
    f.write(f.base+"/episode.json","{broken-json");
    assert.equal(validateFolderProject(f.root).issues[0].code,"INVALID_JSON");
    assert.equal(fs.readFileSync(path.join(f.root,f.base,"episode.json"),"utf8"),"{broken-json");
});

test("file symlinks are rejected when the filesystem supports their creation",t=>{
    const f=fixture(t);f.fill();
    try{fs.symlinkSync(path.join(f.root,f.base,"script.md"),path.join(f.root,"link.md"),"file");}
    catch(error){
        if(process.platform==="win32"&&["EPERM","EACCES"].includes((error as NodeJS.ErrnoException).code??"")){t.skip("Windows file symlink creation requires Developer Mode or elevated privileges; directory junction and alias checks run independently");return;}
        throw error;
    }
    assert.throws(()=>resolveFolderPath(f.root,"link.md"),/Symbolic links/);
});

test("IDs, clip membership and 15-second cap enforced on authored files",t=>{
    const f=fixture(t);f.fill();
    const file=f.base+"/scenes/"+f.scene.id+".json";
    assert.equal(validateFolderProject(f.root).valid,true);
    f.scene.shots[0].duration=6;f.write(file,f.scene);
    assert.equal(validateFolderProject(f.root).issues[0].code,"CLIP_DURATION");
    f.scene.shots[0].duration=5;f.scene.clips[0].shotIds=["shot-a","other"];
    f.write(file,f.scene);assert.equal(validateFolderProject(f.root).issues[0].code,"UNKNOWN_SHOT");
    f.scene.clips[0].shotIds=["shot-a","shot-a"];
    f.write(file,f.scene);assert.equal(validateFolderProject(f.root).issues[0].code,"DUPLICATE_ID");
    f.scene.clips[0].shotIds=["shot-a","shot-b"];
    f.write(file,f.scene);f.setProject([f.episodeId,"EPISODE-STABLE-A"]);
    assert.equal(validateFolderProject(f.root).issues[0].code,"DUPLICATE_ID");
});

test("prospective text override validates without modifying source or media",t=>{
    const f=fixture(t);f.fill();
    const file="assets/characters/char-muli/asset.json",original=fs.readFileSync(path.join(f.root,file),"utf8");
    const next=JSON.stringify({...f.character,defaultLook:"night"});
    const model=readFolderProject(f.root,{textOverrides:{[file]:next}});
    assert.equal(model.assets["char-muli"].defaultLook,"night");
    assert.equal(model.inputHashes[file],digest(next));
    assert.equal(fs.readFileSync(path.join(f.root,file),"utf8"),original);
    assert.throws(()=>readFolderProject(f.root,{textOverrides:{[file]:JSON.stringify({...f.character,defaultLook:"unknown"})}}),/Default look/);
    assert.throws(()=>readFolderProject(f.root,{textOverrides:{"media/videos/clip-a.mp4":"malicious"}}),/consumed editable text file/);
});

test("optional formal directing rules are preserved in old folder projects without changing selections",t=>{
    const f=fixture(t);f.fill();
    const old=readFolderProject(f.root);
    assert.equal(old.project.directingRules,undefined);
    assert.equal(old.episodes[f.episodeId].directingRules,undefined);
    f.write("project.json",{...old.project,directingRules:{pacing:"standard",segmentRange:{min:6,max:15}}});
    const epFile=f.base+"/episode.json",ep=JSON.parse(fs.readFileSync(path.join(f.root,epFile),"utf8"));
    f.write(epFile,{...ep,directingRules:{cameraDynamics:8,dialogueDensity:"sparse"}});
    const updated=readFolderProject(f.root);
    assert.deepEqual(updated.project.directingRules,{pacing:"standard",segmentRange:{min:6,max:15}});
    assert.deepEqual(updated.episodes[f.episodeId].directingRules,{cameraDynamics:8,dialogueDensity:"sparse"});
    assert.deepEqual(updated.episodes[f.episodeId].selections,old.episodes[f.episodeId].selections);
    assert.deepEqual(updated.episodes[f.episodeId].prompts,old.episodes[f.episodeId].prompts);
    assert.equal(updated.inputHashes["media/videos/clip-a.mp4"],old.inputHashes["media/videos/clip-a.mp4"]);
    f.write(epFile,{...ep,directingRules:{segmentRange:{min:4,max:23}}});
    assert.equal(validateFolderProject(f.root).valid,false);
});


  test("folder project accepts Chinese ids but rejects non-NFC and invalid chars",t=>{
  const parent=fs.mkdtempSync(path.join(os.tmpdir(),"folder-cn-")),root=path.join(parent,"万妖姬录传");
  t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));
  initFolderProject(root,{id:"万妖姬录传",title:"万妖姬录传"});
  const write=(name,value)=>{const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,typeof value==="string"?value:JSON.stringify(value,null,2));};
  write("project.json",{formatVersion:1,id:"万妖姬录传",title:"万妖姬录传",episodes:["01-降妖系统已绑定"]});
  write("assets/characters/陆沉/asset.json",{id:"陆沉",name:"陆沉",kind:"character",defaultLook:"肖像",looks:{肖像:{portrait:"肖像.png"}}});
  write("assets/characters/陆沉/肖像.png","img");
  write("episodes/01-降妖系统已绑定/episode.json",{id:"01-降妖系统已绑定",title:"第一集：降妖系统已绑定",scenes:["01-龙宫密室"]});
  write("episodes/01-降妖系统已绑定/script.md","剧本");
  write("episodes/01-降妖系统已绑定/selections.json",{});
  write("episodes/01-降妖系统已绑定/scenes/01-龙宫密室.json",{id:"01-龙宫密室",shots:[{id:"shot-1",duration:5,characters:[{assetId:"陆沉",presentation:"visible"}]}],clips:[{id:"clip-01",shotIds:["shot-1"]}]});
  write("episodes/01-降妖系统已绑定/prompts/clip-01.md","{{character:陆沉.identity}}");
  const p=readFolderProject(root);
  assert.equal(p.episodes["01-降妖系统已绑定"].title,"第一集：降妖系统已绑定");
  assert.equal(p.assets["陆沉"].name,"陆沉");
  // non-NFC
  const nfd="e\u0301";
  write("assets/characters/"+nfd+"/asset.json",{id:nfd,name:"bad",kind:"character",defaultLook:"a",looks:{a:{}}});
  fs.mkdirSync(path.join(root,"assets/characters/"+nfd),{recursive:true});
  const bad=validateFolderProject(root);
  assert.ok(bad.issues.some(i=>i.code==="INVALID_ID"));
});
test("folder project rejects duplicate asset names in same kind",t=>{
  const parent=fs.mkdtempSync(path.join(os.tmpdir(),"folder-dup-")),root=path.join(parent,"proj");
  t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));
  initFolderProject(root,{id:"proj",title:"proj"});
  const write=(name,value)=>{const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,typeof value==="string"?value:JSON.stringify(value,null,2));};
  write("project.json",{formatVersion:1,id:"proj",title:"proj",episodes:[]});
  write("assets/characters/a/asset.json",{id:"a",name:"陆沉",kind:"character",defaultLook:"x",looks:{x:{}}});
  write("assets/characters/b/asset.json",{id:"b",name:" 陆沉 ",kind:"character",defaultLook:"x",looks:{x:{}}});
  const result=validateFolderProject(root);
  assert.ok(result.issues.some(i=>i.code==="DUPLICATE_NAME" && /陆沉/.test(i.message)));
});

test("formal chapter associations use exact file paths instead of episode order",t=>{
    const f=fixture(t);f.fill();
    f.write("story/chapters/000001-unused.md","unrelated");f.write("story/chapters/000005-match.md","bound original");
    const base=JSON.parse(fs.readFileSync(path.join(f.root,f.base,"episode.json"),"utf8"));
    const binding={file:"story/chapters/000005-match.md",no:5,title:"Fifth",sourceFormat:"script"};
    f.write(f.base+"/episode.json",{...base,sourceChapterFiles:[binding]});
    assert.deepEqual(readFolderProject(f.root).episodes[f.episodeId].sourceChapterFiles,[binding]);
    f.write(f.base+"/episode.json",{...base,sourceChapterFiles:[binding],sourceText:"conflicting"});
    assert.equal(validateFolderProject(f.root).issues[0].code,"AMBIGUOUS_ORIGINAL");
    f.write(f.base+"/episode.json",{...base,sourceChapterFiles:[{...binding,file:"story/chapters/000009-no.md"}]});
    assert.equal(validateFolderProject(f.root).issues[0].code,"MISSING_CHAPTER");
});
