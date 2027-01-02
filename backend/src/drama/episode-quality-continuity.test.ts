import test from "node:test";
import assert from "node:assert/strict";
import type { DirectorProduction } from "@basketikun/canvas-agent/drama/production-contract";
import { buildEpisodeQualityContinuity,currentCutpointBasis } from "./episode-quality-continuity.js";

const source = () => ({
    segments:[{id:"a",shot_ids:["s1"]},{id:"b",shot_ids:["s2"]},{id:"c",shot_ids:["s3"]}],
    shots:[{id:"s1",scene_id:"one",action:"turn"},{id:"s2",scene_id:"two",transition:"flashback",action:"walk"},{id:"s3",scene_id:"two",action:"stop"}],
});
const draft=()=>({source:source(),boundaries:[{from:"a",to:"b",tailFrame:false,motionContext:false,reason:"authored flashback"},
    {from:"b",to:"c",tailFrame:true,motionContext:false,reason:"continuation"}],workflow:{}} as unknown as DirectorProduction);
const take=(id:string)=>({targetId:id,nodeId:"n",segmentId:"seg-"+id,storageKey:"video:"+id,generationLogId:"log-"+id,sha256:id.repeat(64),durationMs:3000});
const clips = () => ["a","b","c"].map((id,i)=>({targetId:id,clipNumber:i+1,nodeId:"n",segmentId:"seg-"+id,selectedVideo:take(id)}));

test("continuity preserves authored transitions; unknown, old receipts and new exact review are different states",()=>{
    const d=draft(), list=clips();
    let result=buildEpisodeQualityContinuity(d,list);
    assert.equal(result.length,2);
    assert.equal(result[0].crossScene,true);
    assert.equal(result[0].transition,"flashback");
    assert.equal(result[0].status,"not_checked");
    assert.deepEqual(result[0].left?.sampleTimesMs,[2500,2900]);
    assert.deepEqual(result[0].right?.sampleTimesMs,[0,500]);
    d.workflow.finalCutpointReviews=[{left:take("a"),right:take("b"),decision:"usable"}];
    result=buildEpisodeQualityContinuity(d,list);
    assert.equal(result[0].status,"not_checked");
    assert.equal(result[0].legacyReview,"usable");
    d.workflow.finalCutpointReviews[0].evidenceBasis=currentCutpointBasis(d,take("a"),take("b"));
    assert.equal(buildEpisodeQualityContinuity(d,list)[0].status,"reviewed_usable");
    assert.equal(buildEpisodeQualityContinuity(d,list.slice(1)).length,1);
    // An edit to the unrelated third shot does not expire the first pair.
    (d.source.shots as any[])[2].action="different";
    assert.equal(buildEpisodeQualityContinuity(d,list)[0].status,"reviewed_usable");
    // Same key, different bytes and changed authored transition cannot inherit review.
    list[1].selectedVideo.sha256="f".repeat(64);
    assert.equal(buildEpisodeQualityContinuity(d,list)[0].status,"not_checked");
    list[1].selectedVideo.sha256="b".repeat(64);
    (d.source.shots as any[])[1].transition="hard cut";
    assert.equal(buildEpisodeQualityContinuity(d,list)[0].status,"not_checked");
    const incomplete=clips().map((clip,i)=>i===1?{...clip,selectedVideo:null}:clip);
    assert.ok(buildEpisodeQualityContinuity(d,incomplete).every(row=>row.status==="insufficient"));
});
