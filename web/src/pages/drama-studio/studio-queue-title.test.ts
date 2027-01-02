import assert from "node:assert/strict";
import test from "node:test";
import { resolveQueueClip, studioQueueTitle } from "./studio-queue-title";

const draft = (...segments: {id: string; title?: string}[]) => ({draft:{director:{source:{segments}}}});
const ep = draft({id:"A",title:"云桥晨光"},{id:"B",title:"湿发贴颊"},{id:"C",title:"第3段"});
test("all source rows use the same formal ordinal, not the old label", () => {
    for(const [stage, name] of [["video","视频"],["prompts","提示词"],["segment_video","视频"],["segment_prompt","提示词"]]){
        const row={title:"第4集 · 段 17 · 视频",episodeId:"ep-4",segmentId:"B",stage,isSegment:true};
        assert.equal(studioQueueTitle(row,4,ep),`第4集 · 第2段 · 湿发贴颊 · ${name}`);
        assert.equal(studioQueueTitle(row,4,draft({id:"B",title:"湿发贴颊"},{id:"A"})),`第4集 · 第1段 · 湿发贴颊 · ${name}`);
        assert.equal(row.segmentId,"B");
        assert.equal(row.title,"第4集 · 段 17 · 视频");
    }
});
test("physical Clip failure uses the already resolved formal target without editing the action target", () => {
    const row={title:"第4集 · 剧情段 clip-8 视频生成失败",segmentId:"clip-8",titleTargetId:"A",isSegment:true,stage:"video"};
    assert.equal(studioQueueTitle(row,4,ep),"第4集 · 第1段 · 云桥晨光 · 视频");
    assert.equal(row.segmentId,"clip-8");
});
test("preserve descriptive canvas title; no invented number for parent/batch or ambiguous target", () => {
    assert.equal(studioQueueTitle({title:"第4集 · 小腹近景",segmentId:"C",segmentTitle:"小腹近景",stage:"video"},4,ep),"第4集 · 第3段 · 小腹近景 · 视频");
    for(const title of ["批次 v1 · 3 目标","第4集 · H3 视频批次","第4集 · 生图"]) assert.equal(studioQueueTitle({title},4,ep),title);
    assert.equal(studioQueueTitle({title:"第4集 · 湿发贴颊",isSegment:true},4,ep),"第4集 · 段号未知 · 视频");
    assert.equal(studioQueueTitle({title:"第4集 · 段 2 · 视频",segmentId:"A"},4,draft({id:"A"},{id:"A"})),"第4集 · 原第2段 · 视频");
});
test("known historical labels are explicit; no cross-episode lookup or free-title guessing", () => {
    const old={title:"第4集 · 段 8 · 视频提示词",segmentId:"gone",stage:"prompts"};
    assert.equal(studioQueueTitle(old,4,ep),"第4集 · 原第8段 · 视频提示词");
    assert.equal(studioQueueTitle(old,undefined,undefined),"第4集 · 第8段 · 视频提示词");
    assert.equal(studioQueueTitle({title:"第8集 · 段 9 · 人物站立",isSegment:true},8,undefined),"第8集 · 段号未知 · 视频");
});
test("exact runtime receipt or exact node+Clip location; node-less and duplicate locations do not guess", () => {
    const clips=[{id:"same",nodeId:"one",targetId:"A",canvasTaskId:"live-one"},{id:"same",nodeId:"two",targetId:"B",canvasTaskId:"live-two"}];
    assert.equal(resolveQueueClip(clips,{taskId:"live-two",segmentId:"same",nodeId:"one"})?.targetId,"A");
    assert.equal(resolveQueueClip(clips,{taskId:"live-two",segmentId:"same"})?.targetId,"B");
    assert.equal(resolveQueueClip(clips,{taskId:"older",segmentId:"same",nodeId:"two"})?.targetId,"B");
    assert.equal(resolveQueueClip(clips,{taskId:"older",segmentId:"same"}),undefined);
    assert.equal(resolveQueueClip(clips,{taskId:"live-two",segmentId:"missing",nodeId:"two"}),undefined);
});
