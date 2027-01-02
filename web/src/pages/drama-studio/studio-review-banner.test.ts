import test from "node:test";
import assert from "node:assert/strict";
import { deriveReviewBanners, mediaHeld, reviewNeededFor, type BannerPipelineStatus, type EpisodeReviewReadiness } from "./studio-review-banner.js";
const ep1={id:"ep1",no:1,status:"待生成"},ep2={id:"ep2",no:2,status:"待生成"};
const eps=[ep1,ep2];
const base=():BannerPipelineStatus=>({pipeline:{status:"running",review_mode:"every",media_mode:"auto"}, approvals:[],jobs:[{episodeId:"ep2",stage:"prompts",status:"succeeded"},{episodeId:"ep2",stage:"video",status:"queued"}]});
const summary=(ready:number, action:EpisodeReviewReadiness["review"]["action"]="none"):EpisodeReviewReadiness=>({
    total:15,counts:{ready,writing:15-ready},segments:[],
    review:{state:ready===15?"pending":"not_ready",required:true,action,blockingSegmentIds:[],expectedFingerprint:"receipt"}
});
test("media gate unchanged; sample first episode does not approve its own video",()=>{
    assert.equal(mediaHeld("manual",[],"assets"),true);
    assert.equal(mediaHeld("manual",["assets"],"assets"),false);
    assert.equal(reviewNeededFor("sample",1),false);
    assert.equal(reviewNeededFor("sample",2),true);
    const s=base();s.pipeline!.media_mode="manual";s.jobs=[{episodeId:"ep2",stage:"script",status:"succeeded"},{episodeId:"ep2",stage:"assets",status:"queued"}];
    assert.equal(deriveReviewBanners(s,eps,ep2).awaitingMedia,true);
});
test("fanout alone does not prove any prompt; 8 of 15 not reviewing; only authoritative action exposes approval",()=>{
    const s=base();
    assert.equal(deriveReviewBanners(s,eps,ep2).reviewing,false);
    s.episodeReadiness={ep2:summary(8)};
    const progress=deriveReviewBanners(s,eps,ep2);
    assert.equal(progress.progress?.counts.ready,8);
    assert.equal(progress.reviewing,false);
    s.episodeReadiness.ep2=summary(15,"approve_content");
    assert.equal(deriveReviewBanners(s,eps,ep2).reviewing,true);
    assert.equal(deriveReviewBanners(s,eps,ep2).expectedFingerprint,"receipt");
    assert.equal(deriveReviewBanners(s,eps,ep1).reviewing,false);
});
test("sample only after backend verifies actual selected render; other episodes wait",()=>{
    const s=base();s.sampleMode=true;
    s.episodeReadiness={ep1:summary(15),ep2:{...summary(15),review:{...summary(15).review,sampleWaiting:true}}};
    assert.equal(deriveReviewBanners(s,eps,ep1).sampleReview,false);
    assert.equal(deriveReviewBanners(s,eps,ep2).sampleWaiting,true);
    s.episodeReadiness.ep1=summary(15,"approve_sample");
    assert.equal(deriveReviewBanners(s,eps,ep1).sampleReview,true);
    s.episodeReadiness.ep1.review.action="none";
    assert.equal(deriveReviewBanners(s,eps,ep1).reviewing,false);
});
test("no pipeline or current target, no guessed approval",()=>{
    assert.equal(deriveReviewBanners(null,eps,ep2).reviewing,false);
    assert.equal(deriveReviewBanners(base(),eps,undefined).reviewing,false);
});
