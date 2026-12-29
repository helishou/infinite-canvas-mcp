import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {checkoutEpisode,diffEpisode,applyEpisode} from "./episode-workspace.js";
const clip=(i:number)=>({targetId:"seg"+i,clipNumber:i,nodeId:"node",segmentId:"c"+i,prompt:"中文旧词"+i,promptBasis:String(i).repeat(64),bindingStatus:"resolved"});
function fixture(t:test.TestContext){
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"canvas-workspace-")),root=path.join(dir,"episode");
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const owner={kind:"episode" as const,id:"ep"};
    const checkout={owner,episodeId:"ep",revision:5,checkoutFingerprint:"a".repeat(64),clips:[clip(1),clip(2)],shots:[],segments:[],assets:{},scriptScenes:[],originalText:"原文",settings:{},utterances:[],ledger:{}};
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
