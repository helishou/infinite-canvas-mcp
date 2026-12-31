import assert from "node:assert/strict";
import test from "node:test";
import { authoritativeEpisodeOutputs, currentStudioBlocker, episodeSchedulerLabel, episodeDisplayStatus, studioMediaAdmissionTargets } from "./studio-episode-scheduler";
import type { StudioEpisode } from "./use-studio-data";
import type { DramaPipelineStatus } from "@/services/backend-api";

const episode = (fields: Partial<StudioEpisode>) => ({ id: "E2", no: 2, segmentCount: 62, videoReady: 22, videoReview: 40, promptReady: 62, ...fields } as StudioEpisode);
const ep = episode({});
const state = { executing:0, dispatchable:0, waitingResource:0, waitingUpstream:0, waitingInput:0, needsVerification:0, outsideScope:0, waitingRetry:0, paused:0, restoring:0, failed:0, awaitingReview:0 };
test("工作流待核验与真实产物分别计数，不冒充运行或失败", () => {
    const label = episodeSchedulerLabel(ep, {...state, needsVerification: 40}, [
        { episodeId: "E2", status: "failed", waitKind: "verification", waitReason: "旧成片工作流待核验；保留原片并自动对账" },
    ]);
    assert.equal(label?.text, "工作流待核验 40 项 · 已有 62/62");
    assert.equal(label?.tone, "review");
    assert.match(label?.detail || "", /22 段已核实、40 段未核实/);
    assert.equal(episodeSchedulerLabel(ep,{...state,executing:1})?.tone,"working");
    assert.equal(episodeSchedulerLabel(ep,{...state,failed:1})?.tone,"failed");
    assert.equal(episodeSchedulerLabel(episode({ videoReview: undefined }), {...state,needsVerification:40})?.text, "任务待核验 40 项");
    assert.equal(episodeSchedulerLabel(episode({ videoReady: 62, videoReview: 40 }), {...state,needsVerification:40})?.text, "任务待核验 40 项");
});
test("四集实际状态：成片、工作流待核验、待继续写词、等待前置素材", () => {
    const one = episode({ id:"E1", no:1, segmentCount:60, videoReady:60, videoReview:0, episodeFinalStorageKey:"video:final", finalStale:false });
    const three = episode({ id:"E3",no:3,segmentCount:64,videoReady:0,videoReview:0,promptReady:39 });
    const four = episode({ id:"E4",no:4,segmentCount:49,videoReady:0,videoReview:0,promptReady:0 });
    const episodes = [one,ep,three,four];
    const statuses = new Map([
        [one.id,episodeSchedulerLabel(one,state)],
        [ep.id,episodeSchedulerLabel(ep,{...state,needsVerification:40},[{episodeId:ep.id,status:"failed",waitKind:"verification",waitReason:"旧成片工作流待核验"}])],
        [three.id,episodeSchedulerLabel(three,{...state,outsideScope:25})],
        [four.id,episodeSchedulerLabel(four,{...state,waitingUpstream:49})],
    ]);
    assert.equal(statuses.get("E1")?.text,"成片已生成");
    assert.match(statuses.get("E2")?.text || "",/工作流待核验.*62\/62/);
    assert.match(statuses.get("E3")?.text || "",/等待继续制作.*39\/64/);
    assert.match(statuses.get("E4")?.text || "",/等待准备素材/);
    const blocker = currentStudioBlocker(episodes,statuses,{ok:true} as DramaPipelineStatus);
    assert.equal(blocker?.episode.id,"E2");
    assert.equal(blocker?.count,3);
});
test("区分等待人工授权与等待依赖，未知权限不得猜测", () => {
    const reason = (waitReason: string, episodeId = "E2") => [{ episodeId, status: "queued", waitKind:"input", waitReason }];
    assert.equal(episodeSchedulerLabel(ep,{...state,waitingInput:1},reason("等待审阅"))?.text,"等待人工授权");
    assert.equal(episodeSchedulerLabel(ep,{...state,waitingInput:1},reason("等待媒体放行"))?.action,"assets");
    assert.equal(episodeSchedulerLabel(ep,{...state,waitingInput:1},reason("等待本集提示词就绪或核对本段制作内容"))?.tone,"ready");
    assert.equal(episodeSchedulerLabel(ep,{...state,waitingInput:1},reason("等待审阅","foreign"))?.tone,"ready");
});
test("已生成成片与待合成/暂停/等待资源明确区分", () => {
    assert.equal(episodeSchedulerLabel({...ep,episodeFinalStorageKey:"video:test",finalStale:false},state)?.text,"成片已生成");
    assert.equal(episodeSchedulerLabel({...ep,episodeFinalStorageKey:"video:test",finalStale:false},{...state,failed:1})?.text,"成片已生成", "old failure does not make current assembled output failed");
    const unready = episode({ promptReady:0, doneStages:[], videoReady:0,videoReview:0 });
    const scoped = episodeSchedulerLabel(unready,{...state,outsideScope:1},[{episodeId:unready.id,stage:"assets",status:"queued",waitKind:"scope"}]);
    assert.match(scoped?.text || "",/等待准备素材/);
    assert.match(scoped?.detail || "",/不在本轮授权范围/);
    assert.equal(episodeSchedulerLabel({...ep,episodeFinalStorageKey:"video:test",finalStale:true},state)?.text,"已修改 · 查看当前分段");
    assert.equal(episodeSchedulerLabel(ep,{...state,paused:1})?.tone,"pending");
    assert.match(episodeSchedulerLabel(ep,{...state,waitingResource:1})?.text || "",/等待算力/);
    assert.match(episodeSchedulerLabel({...ep,segmentCount:64,promptReady:39},{...state,waitingUpstream:1})?.text || "",/39\/64/);
    assert.equal(currentStudioBlocker([ep],new Map([[ep.id,episodeSchedulerLabel(ep,{...state,executing:1})]]),{ok:true}),undefined);
    assert.equal(currentStudioBlocker([ep],new Map([[ep.id,episodeSchedulerLabel(ep,{...state,needsVerification:1})]]),{ok:false}),undefined);
});

test("backend summary is authoritative; locally changed or duplicate take stays explicitly pending", () => {
    const ids=new Set(["A","B","C"]);
    const evidence=[{targetId:"A",storageKey:"video:a",generationLogId:"g1",outputState:"current"},
        {targetId:"B",storageKey:"video:b",outputState:"unverified"},{targetId:"C",storageKey:"video:c",outputState:"archive_missing"}];
    assert.deepEqual(authoritativeEpisodeOutputs(ids,evidence),{current:1,review:1,pending:0});
    const live=[{...evidence[0],generationLogId:"g2"},evidence[1],{...evidence[2],storageKey:"video:new"}];
    assert.deepEqual(authoritativeEpisodeOutputs(ids,evidence,live),{current:0,review:1,pending:2});
    assert.deepEqual(authoritativeEpisodeOutputs(ids,undefined,live),{current:undefined,review:undefined,pending:3});
    assert.deepEqual(authoritativeEpisodeOutputs(ids,[...evidence,evidence[0]]),{current:0,review:1,pending:1});
});

test("rail/header status separates immutable selected final composition and changed inputs", () => {
    const oldPublished = episode({ segmentCount:0, videoReady:0, videoReview:0, publishedVersion:3, status:"已完成" });
    assert.equal(episodeDisplayStatus(oldPublished).text, "尚未制作分镜");
    assert.notEqual(episodeDisplayStatus(oldPublished).tone,"done");
    const assembled = episode({ segmentCount:14, publishedVersion:3, videoReady:10, videoReview:0, episodeFinalStorageKey:"video:final", finalStale:false, inputOutdatedCount:4 });
    const display = episodeDisplayStatus(assembled, episodeSchedulerLabel(assembled,state));
    assert.equal(display.tone,"done");
    assert.equal(display.text,"成片已生成");
    assert.equal(display.changedCount,4);
    assert.match(display.detail || "", /修改前版本/);
    assert.equal(episodeDisplayStatus({...assembled,finalStale:true}).text,"已修改 · 查看当前分段");
    assert.equal(episodeDisplayStatus({...assembled,inputOutdatedCount:15}).changedCount,undefined);
    assert.equal(episodeDisplayStatus({...assembled,archived:true}).changedCount,undefined);
});
test("no runtime job means waiting, not a failed or running generation", () => {
    const blank = episode({ segmentCount:0, shotCount:0, videoReady:0, videoReview:0, status:"需要处理", jobs:{running:0,failed:0,succeeded:0} });
    assert.equal(episodeDisplayStatus(blank).tone,"pending");
    assert.equal(episodeDisplayStatus({...blank,error:"failed"}).tone,"failed");
    assert.equal(episodeDisplayStatus({...blank, jobs:{running:1,failed:0,succeeded:0}}).tone,"working");
    assert.equal(episodeDisplayStatus(blank,undefined,{failed:true}).tone,"failed");
    assert.equal(episodeDisplayStatus(blank,undefined,{awaitingMedia:true}).text,"等待媒体放行");
    const clips=episode({segmentCount:1,shotCount:1,promptReady:1,videoReady:0,videoReview:0,status:"待生成"});
    assert.equal(episodeDisplayStatus(clips).tone,"pending");
});
test("global media confirmation displays same explicit target IDs that it submits; old or failed clips are not admitted", () => {
    const pending = episode({ id:"A",status:"待生成",shotCount:2,segmentCount:1,publishedVersion:0 });
    const beforeSegments = {...pending,id:"B",segmentCount:0};
    const rows=[pending,beforeSegments,{...pending,id:"C",archived:true},{...pending,id:"D",publishedVersion:1},
        {...pending,id:"E",error:"generation failed"},{...pending,id:"F",episodeFinalStorageKey:"video:old"},
        {...pending,id:"G",shotCount:0,segmentCount:0}];
    assert.deepEqual(studioMediaAdmissionTargets(rows).map(ep => ep.id),["A","B"]);
    assert.deepEqual(studioMediaAdmissionTargets(rows.slice(2)),[]);
});


test("all current clips allow review without a merged file, including after old final becomes stale",()=>{
    const ep=episode({segmentCount:2,videoReady:2,videoReview:0,episodeFinalStorageKey:"video:old",finalStale:true});
    assert.equal(episodeSchedulerLabel(ep)?.text,"视频已齐 · 可连续审片");
    assert.equal(episodeDisplayStatus(ep).tone,"done");
    assert.equal(episodeDisplayStatus({...ep,episodeFinalStorageKey:undefined,finalStale:false}).text,"视频已齐 · 可连续审片");
});
