import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {checkoutEpisode,checkoutProject,diffEpisode,applyEpisode} from "./episode-workspace.js";
const clip=(i:number)=>({targetId:"seg"+i,clipNumber:i,nodeId:"node",segmentId:"c"+i,prompt:"中文旧词"+i,promptBasis:String(i).repeat(64),bindingStatus:"resolved"});
function fixture(t:test.TestContext){
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"canvas-workspace-")),root=path.join(dir,"episode");
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const owner={kind:"episode" as const,id:"ep"};
    const checkout={owner,episodeId:"ep",revision:5,checkoutFingerprint:"a".repeat(64),clips:[{...clip(1),shots:[{shotId:"s1"}]},{...clip(2),shots:[{shotId:"s2"}]}],shots:[{id:"s1",visual:"原画面",duration_frames:120},{id:"s2",visual:"第二镜"}],segments:[],assets:{},scriptScenes:[],originalText:"原文",settings:{},utterances:[],ledger:{}};
    const calls:Array<{method:string,path:string,body?:unknown}>=[];
    let lose=false;
    const api={get:async(p:string)=>{calls.push({method:"GET",path:p});return {ok:true,production:checkout};},post:async(p:string,b:unknown)=>{
        calls.push({method:"POST",path:p,body:structuredClone(b)});if(lose){lose=false;throw new Error("connection lost");}
        return {ok:true,mediaSubmitted:false,mediaAuthorized:false,operationId:(b as any).operationId,production:{episodeId:"ep",revision:6,draft:{}}};
    }};
    const edit=(i:number,prompt:string)=>fs.writeFileSync(path.join(root,"clips","00"+i,"prompt.md"),prompt);
    return {root,owner,api,calls,edit,lose:()=>{lose=true}};
}
test("checkout exports editable prompts only; both edits are one edit-only transaction",async t=>{
    const f=fixture(t);await checkoutEpisode(f.api,f.owner,f.root);
    assert.equal(f.calls.length,1);assert.match(f.calls[0].path,/view=checkout/);
    await assert.rejects(()=>checkoutEpisode(f.api,f.owner,f.root),/already exists/);
    assert.deepEqual(diffEpisode(f.root).changes,[]);
    f.edit(1,"镜头一");f.edit(2,"镜头二");
    assert.equal(diffEpisode(f.root).changes.length,2);
    const result=await applyEpisode(f.api,f.root);assert.equal(result.production.revision,6);
    assert.equal(f.calls.length,2);
    const body=f.calls[1].body as any;assert.equal(body.editOnly,true);assert.equal(body.ops.length,2);
    assert.deepEqual(body.ops.map((x:any)=>x.expectedPromptBasis),["1".repeat(64),"2".repeat(64)]);
    assert.deepEqual(await applyEpisode(f.api,f.root),result);assert.equal(f.calls.length,2);
    f.edit(1,"另外一次修改");await assert.rejects(()=>applyEpisode(f.api,f.root),/already committed/);
});
test("lost response preserves pending operation and exact payload; changed context never applies",async t=>{
    const f=fixture(t);await checkoutEpisode(f.api,f.owner,f.root);f.edit(1,"镜头一");f.lose();
    await assert.rejects(()=>applyEpisode(f.api,f.root),/connection lost/);
    f.edit(2,"新的未授权编辑");await assert.rejects(()=>applyEpisode(f.api,f.root),/Original submission unresolved/);
    f.edit(2,"中文旧词2");
    await applyEpisode(f.api,f.root);assert.deepEqual(f.calls[1].body,f.calls[2].body);
    fs.writeFileSync(path.join(f.root,"storyboard.json"),"{}");
    assert.throws(()=>diffEpisode(f.root),/Read-only context changed/);
});
test("workspace rejects replaced manifests and symlink reads",async t=>{
    const f=fixture(t);await checkoutEpisode(f.api,f.owner,f.root);
    const p=path.join(f.root,"clips/001/prompt.md");
    fs.unlinkSync(p);fs.symlinkSync(path.join(f.root,"script.md"),p);
    assert.throws(()=>diffEpisode(f.root),/symlink/);
});

test("definite validation rejection preserves original request and permits corrected input",async t=>{
    const f=fixture(t);await checkoutEpisode(f.api,f.owner,f.root);f.edit(1,"不完整");
    const {BackendClientError}=await import("../runtime/backend-client.js");
    let first:any;const rejectApi={get:f.api.get,post:async(p:string,b:unknown)=>{first=b;throw new BackendClientError("本段正文不完整",{kind:"http",method:"POST",path:p,status:400,code:"PROMPT_INCOMPLETE_H3_SIX_SECTION"});}};
    await assert.rejects(()=>applyEpisode(rejectApi,f.root),/正文不完整/);
    assert.equal(fs.existsSync(path.join(f.root,".canvas/pending.json")),false);
    assert.ok(fs.existsSync(path.join(f.root,".canvas/rejected",first.operationId+".json")));
    f.edit(1,"修正后");await applyEpisode(f.api,f.root);
    assert.notEqual((f.calls[1].body as any).operationId,first.operationId);
});

test("project checkout includes full story, shared catalog, exact episode owners and separate editable workspaces",async t=>{
    const f=fixture(t);const snapshots=(await f.api.get("checkout") as any).production;
    const projectApi={get:async(route:string)=>{
        if(route==="/drama/projects/show")return {drama:{id:"show",name:"故事",outline:"完整大纲",description:"世界观"}};
        if(route.includes("asset-coverage"))return {coverage:{dramaId:"show",catalog:[{assetId:"character",name:"角色",portraitAuthority:{storageKey:"img"}}]}};
        if(route.includes("/episodes?"))return {dramaId:"show",page:1,pageSize:100,total:2,episodes:[{id:"one",dramaId:"show",episodeNumber:1,title:"第一集"},{id:"two",dramaId:"show",episodeNumber:2,title:"第二集"}]};
        const ep=route.includes("/one/")?"one":"two";
        const owner={kind:"episode",id:ep};
        const c={...clip(1),shots:[{shotId:"shot"}],references:[{ordinal:1,storageKey:"image:shared"}],selectedResult:{storageKey:"video:result"}};
        return {ok:true,production:{...snapshots,owner,episodeId:ep,dramaId:"show",episodeNumber:ep==="one"?1:2,
            clips:[c],shots:[{id:"shot",title:"真实镜头"}],finalResource:{storageKey:"video:final"}}};
    },post:async()=>{throw Error("Unexpected media/write");}};
    const result=await checkoutProject(projectApi,"show",f.root,["two"]);
    assert.equal(result.mediaCopied,false);assert.equal(result.episodes.length,1);
    assert.equal(fs.readFileSync(path.join(f.root,"story/outline.md"),"utf8"),"完整大纲");
    const ep=path.join(f.root,result.episodes[0].directory);
    assert.equal(JSON.parse(fs.readFileSync(path.join(ep,"clips/001/shots.json"),"utf8"))[0].source.title,"真实镜头");
    assert.equal(JSON.parse(fs.readFileSync(path.join(ep,"clips/001/references.json"),"utf8")).references[0].storageKey,"image:shared");
    assert.equal(JSON.parse(fs.readFileSync(path.join(ep,"clips/001/result.json"),"utf8")).storageKey,"video:result");
    assert.equal(JSON.parse(fs.readFileSync(path.join(ep,"final/result.json"),"utf8")).storageKey,"video:final");
    assert.equal(diffEpisode(ep).owner.id,"two");
    fs.writeFileSync(path.join(ep,"clips/001/prompt.md"),"只修改第二集");
    assert.equal(diffEpisode(ep).changes.length,1);
    await assert.rejects(()=>checkoutProject(projectApi,"show",f.root),/already exists/);
    await assert.rejects(()=>checkoutProject(projectApi,"show",f.root+"-foreign",["missing"]),/does not belong/);
    assert.equal(fs.existsSync(f.root+"-foreign"),false);
});

test("workspace changes existing shot text and direct prompt in a single edit-only request, with exact initial Clip bases",async t=>{
    const f=fixture(t);await checkoutEpisode(f.api,f.owner,f.root);
    const file=path.join(f.root,"clips/001/shots.json");
    const data=JSON.parse(fs.readFileSync(file,"utf8"));
    data[0].source.visual="新画面";
    fs.writeFileSync(file,JSON.stringify(data));
    f.edit(1,"重新写词");
    const diff=diffEpisode(f.root);
    assert.deepEqual(diff.shotChanges?.map(x=>x.patch),[{visual:"新画面"}]);
    f.lose();await assert.rejects(()=>applyEpisode(f.api,f.root),/connection lost/);
    await applyEpisode(f.api,f.root);
    assert.deepEqual(f.calls[1].body,f.calls[2].body);
    const body=f.calls[2].body as any;
    assert.equal(body.editOnly,true);
    assert.deepEqual(body.workspaceClipBases,[{targetId:"seg1",nodeId:"node",segmentId:"c1",basis:"1".repeat(64)}]);
    assert.deepEqual(body.ops[0],{type:"patch_director_source",entity:"shot",id:"s1",patch:{visual:"新画面"}});
    assert.equal(body.ops[1].type,"set_director_clip_prompt");
});
test("workspace refuses edits to shot identity, timing, dialogue or nested camera structure",async t=>{
    const f=fixture(t);await checkoutEpisode(f.api,f.owner,f.root);
    const file=path.join(f.root,"clips/001/shots.json"),baseline=JSON.parse(fs.readFileSync(file,"utf8"));
    for(const patch of [{id:"foreign"},{duration_frames:999},{dialogues:["bad"]},{camera:{type:"pan"}}]){
        const data=structuredClone(baseline);Object.assign(data[0].source,patch);fs.writeFileSync(file,JSON.stringify(data));
        assert.throws(()=>diffEpisode(f.root),/Read-only shot field/);
    }
    assert.equal(f.calls.length,1);
});
