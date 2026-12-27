import assert from "node:assert/strict";
import test from "node:test";
import { episodeSchedulerLabel } from "./studio-episode-scheduler";
import type { StudioEpisode } from "./use-studio-data";
const ep = { segmentCount: 62, videoReady: 22, videoReview: 40, promptReady:62 } as StudioEpisode;
const state = {executing:0,dispatchable:0,waitingResource:0,waitingUpstream:0,waitingInput:0,needsVerification:0,outsideScope:0,waitingRetry:0,paused:0,restoring:0,failed:0,awaitingReview:0};
test("工作流待核验显示已有成片数量，不冒充运行或失败", () => {
    assert.deepEqual(episodeSchedulerLabel(ep,{...state,needsVerification:40}),{text:"40 项待核验 · 已有 62/62",tone:"review"});
    assert.equal(episodeSchedulerLabel(ep,{...state,executing:1})?.tone,"working");
    assert.equal(episodeSchedulerLabel(ep,{...state,failed:1})?.tone,"failed");
});
test("已生成成片与待合成/暂停/等待资源明确区分", () => {
    assert.equal(episodeSchedulerLabel({...ep,episodeFinalStorageKey:"video:test",finalStale:false},state)?.text,"成片已生成");
    assert.equal(episodeSchedulerLabel({...ep,episodeFinalStorageKey:"video:test",finalStale:true},state)?.text,"已修改 · 待重新合成");
    assert.equal(episodeSchedulerLabel(ep,{...state,paused:1})?.tone,"pending");
    assert.match(episodeSchedulerLabel(ep,{...state,waitingResource:1})?.text || "",/等待算力/);
    assert.match(episodeSchedulerLabel({...ep,segmentCount:64,promptReady:39},{...state,waitingUpstream:1})?.text || "",/39\/64/);
});
