import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {canonicalProduction} from "./production-contract.js";
import {previewEpisodeSceneReferenceBatch,applyEpisodeSceneReferenceBatch,auditEpisodeReferences} from "./episode-scene-reference-batch.js";

test("database scene preview and audit call only exact official scoped endpoints",async()=>{
    const calls:Array<{path:string;body?:unknown}>=[];
    const request={assetId:"room",pictureBindingId:"pic",targetIds:["clip-a","clip-b"]};
    const api={post:async(path:string,body:unknown)=>{calls.push({path,body});return {ok:true};},
        get:async(path:string)=>{calls.push({path});return {ok:true,audit:{summary:{formalClips:2},issues:[]}};}};
    await previewEpisodeSceneReferenceBatch(api,"ep/1",request);
    assert.deepEqual(calls,[{path:"/drama/episodes/ep%2F1/production/scene-reference-batch/preview",body:request}]);
    await assert.rejects(()=>previewEpisodeSceneReferenceBatch(api,"ep",{assetId:"room",targetIds:["same","same"]}),/exact stable/);
    const audit=await auditEpisodeReferences(api,"ep/1",true,["clip-a","clip-b"]);
    assert.deepEqual(audit,{summary:{formalClips:2},issues:[]});
    assert.equal(calls[1].path,"/drama/episodes/ep%2F1/production/reference-audit?detail=true&targetIds=clip-a%2Cclip-b");
});

test("database scene apply is edit-only and retries original operation ID; tampered scope fails before HTTP",async()=>{
    const calls:Array<{path:string;body:any}>=[];
    const api={post:async(path:string,body:unknown)=>{calls.push({path,body});return {ok:true,mediaAuthorized:false,mediaSubmitted:false,production:{revision:2,sceneBatchReceipt:{sourceSaved:true,projectionVerified:true,mediaSubmitted:false,matched:1,changed:1,revalidated:1,needsAuthorReview:0,clips:[{targetId:"clip-a"}]}}};},get:async()=>null};
    const draft={episodeId:"ep",request:{assetId:"room",pictureBindingId:"pic",targetIds:["clip-a"]},revision:1,
        ops:[{type:"set_segment_scene_reference",segmentId:"clip-a",shotIds:["shot"],assetId:"room",pictureBindingId:"pic",sceneReferenceBasis:{storageKey:"image:scene",sha256:"b".repeat(64),choiceHash:"c".repeat(64),oldShotInputsHash:"d".repeat(64)}}],
        bases:[{targetId:"clip-a",nodeId:"node",segmentId:"physical",basis:"a".repeat(64)}]};
    const signed=(value:typeof draft)=>({...value,ok:true,mediaSubmitted:false,planId:createHash("sha256").update(canonicalProduction(value)).digest("hex")});
    const plan=signed(draft);
    await applyEpisodeSceneReferenceBatch(api,plan);await applyEpisodeSceneReferenceBatch(api,plan);
    assert.equal(calls.length,2);assert.deepEqual(calls[0],calls[1]);assert.equal(calls[0].body.operationId,"scene-refs-"+plan.planId);
    assert.equal(calls[0].body.editOnly,true);assert.equal(calls[0].path,"/drama/episodes/ep/production/ops");
    const altered=signed({...draft,ops:[{...draft.ops[0],assetId:"wrong"}]});
    await assert.rejects(()=>applyEpisodeSceneReferenceBatch(api,altered),/write scope/);
    await assert.rejects(()=>applyEpisodeSceneReferenceBatch(api,{...plan,revision:5}),/digest mismatch/);
    assert.equal(calls.length,2);
});
