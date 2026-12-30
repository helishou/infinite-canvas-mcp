import assert from "node:assert/strict";
import test from "node:test";
import { qualityRows, qualityCue, qualityBoundaries, type QualityScope, type QualitySlot } from "./studio-quality-review";
import type { DirectorPromptReport } from "@/services/backend-api";
import type { EpisodeAuditResponse } from "./studio-dialogue-audit";
const scope:QualityScope={episodeId:"ep",sourceHash:"source",revision:4};
const sha="a".repeat(64), otherSha="b".repeat(64);
const first:QualitySlot={targetId:"s1",storageKey:"video:one",generationLogId:"g1",sha256:sha,playable:true};
const second:QualitySlot={targetId:"s2",storageKey:"video:two",generationLogId:"g2",sha256:otherSha,playable:true};
const slotList=[first,second];
function visual():DirectorPromptReport {
    return {episodeId:"ep",sourceHash:"source",productionRevision:4,canvasRevision:5,mediaSubmitted:false,semanticVerified:false,clips:slotList.map((slot,index)=>({
        targetId:slot.targetId,clipNumber:index+1,shotIds:[],duration:10,promptSha256:null,inputFingerprint:null,technicalStatus:"no_static_findings",semanticReview:"not_reviewed",
        references:[],issues:[],visualReview:"not_reviewed",reviewBasis:"basis",
        reviewScope:{level:"current_references",verifiedHistoricalReferences:0,verifiedCurrentReferences:1,historicalInputs:"unavailable"},
        selectedVideo:{storageKey:slot.storageKey!,generationLogId:slot.generationLogId!,sha256:slot.sha256!,state:"selected",durationMs:10000,sampleTimesMs:[100,9000],submitted:null}
    }))};
}
function audio():EpisodeAuditResponse {
    return {ok:true,state:"ready",message:"",sourceHash:"source",revision:4,segments:slotList.map(slot=>({
        targetId:slot.targetId,storageKey:slot.storageKey!,generationLogId:slot.generationLogId,verifiedSha256:slot.sha256,plan:[],
        report:{status:"matched",lines:[],note:"",issues:[],assessment:{state:"asr_matched",source:"asr",humanListening:false}}
    }))};
}
test("no static findings or archive bytes do not become visual verification",()=>{
    const rows=qualityRows(scope,slotList,visual());
    assert.equal(rows[0].archiveState,"verified");
    assert.equal(rows[0].visualState,"not_checked");
    assert.equal(rows[0].audioState,"not_checked");
    assert.equal(qualityRows(scope,[{targetId:"none",playable:false}])[0].visualState,"missing");
});
test("media-only consistent and legacy ASR cannot become matching evidence",()=>{
    const v=visual(),a=audio();
    v.clips[0].visualReview="consistent";v.clips[0].reviewScope!.level="media_only";
    delete a.segments[0].verifiedSha256;
    let r=qualityRows(scope,slotList,v,a);
    assert.equal(r[0].visualState,"insufficient");
    assert.equal(r[0].audioState,"insufficient");
    assert.equal(r[1].audioState,"observed");
    v.clips[0].visualReview="needs_repair";
    assert.equal(qualityRows(scope,slotList,v,a)[0].visualState,"review");
});
test("wrong project revision, old selections, different bytes, and duplicate targets cannot supply current observations",()=>{
    const v=visual(),a=audio();v.clips[0].visualReview="consistent";
    assert.equal(qualityRows({...scope,revision:9},slotList,v,a)[0].visualState,"not_checked");
    assert.equal(qualityRows({...scope,sourceHash:"new"},slotList,v,a)[0].audioState,"not_checked");
    assert.equal(qualityRows(scope,[{...first,generationLogId:"old"},second],v,a)[0].visualState,"insufficient");
    assert.equal(qualityRows(scope,[{...first,generationLogId:"old"},second],v,a)[0].audioState,"insufficient");
    a.segments[0].verifiedSha256=otherSha;
    assert.equal(qualityRows(scope,[{...first,sha256:undefined},second],v,a)[0].archiveState,"insufficient");
    assert.equal(qualityRows(scope,[first,first],v,a)[0].visualState,"insufficient");
});
test("only exact selected, hash-bound real-time cues and current continuity evidence can be used",()=>{
    assert.equal(qualityCue(first,otherSha,1),undefined);
    assert.equal(qualityCue(first,sha,NaN),undefined);
    assert.equal(qualityCue({...first,playable:false},sha,1),undefined);
    assert.deepEqual(qualityCue(first,sha,3.25),{targetId:"s1",storageKey:"video:one",generationLogId:"g1",sha256:sha,seconds:3.25});
    const v=visual();
    v.continuity=[{leftTargetId:"s1",rightTargetId:"s2",leftClipNumber:1,rightClipNumber:2,status:"reviewed_usable",left:{storageKey:first.storageKey!,sha256:sha,sampleTimesMs:[9000]},right:{storageKey:second.storageKey!,sha256:otherSha,sampleTimesMs:[100]}}];
    assert.equal(qualityBoundaries(scope,qualityRows(scope,slotList,v),v)[0].status,"reviewed_usable");
    v.continuity[0].right!.sha256=sha;
    assert.equal(qualityBoundaries(scope,qualityRows(scope,slotList,v),v)[0].status,"insufficient");
    v.continuity[0].status="not_checked";
    v.continuity[0].legacyReview="usable";
    v.continuity[0].right!.sha256=otherSha;
    assert.equal(qualityBoundaries(scope,qualityRows(scope,slotList,v),v)[0].status,"not_checked");
});

test("adopted selection identity is separate from a verified original-generation record",()=>{
    const v=visual();
    v.clips[0].selectedVideo!.selectedGenerationLogId="g1";
    v.clips[0].selectedVideo!.generationLogId=null;
    v.clips[0].selectedVideo!.provenance={state:"adopted_verified",eligible:true};
    v.clips[0].reviewScope!.level="media_only";
    v.clips[0].visualReview="needs_repair";
    const row=qualityRows(scope,slotList,v)[0];
    assert.equal(row.archiveState,"verified");
    assert.equal(row.visualState,"review");
    assert.equal(row.clip?.selectedVideo?.generationLogId,null);
});
