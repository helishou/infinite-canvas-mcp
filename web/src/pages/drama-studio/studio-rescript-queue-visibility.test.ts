import assert from "node:assert/strict";
import test from "node:test";
import { studioProgressCounts } from "./studio-genesis-model";
import { studioQueueMatches } from "./studio-queue-projection";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * 静态回归：改编（script job）进行中必须出现在制作台队列与状态栏。
 * 事故现象：详情面板显示「改编中…」，但左下角队列说「没有进行中的工作」、
 * 底部状态栏写「运行中 0 排队 0」。根因是 runRescript 独占等待时把轮询结果
 * 只存在局部变量，没有喂给队列共用的 pipeline state，队列一直读旧快照。
 */
const index = readFileSync(fileURLToPath(new URL("./index.tsx", import.meta.url)), "utf8");

test("改编专用轮询把每次状态同步到队列共用的 pipeline state", () => {
    // runRescript 的等待循环里必须有条件 setPipeline，且用 signature 去重，
    // 否则改编期间队列/状态栏停在提交前的 0 快照。
    assert.match(
        index,
        /while \(Date\.now\(\) < deadline\)[\s\S]{0,400}status\?\.ok\) setPipeline\(prev => pipelineStateSignature\(prev\) === pipelineStateSignature\(status\) \? prev : status\)/,
        "改编轮询必须把每次 pipeline 状态同步给队列共用的 pipeline state",
    );
});

test("队列 active 过滤覆盖 script job 的真实状态，改编中不会被过滤掉", () => {
    // 后端 script job 真实状态为 queued / running / succeeded / canceled；
    // 改编中（queued/running）必须落在 active 过滤集合内。
    for (const status of ["queued", "running"]) assert.equal(studioQueueMatches({ status }, "active"), true);
    // 队列行确实来自 pipeline.jobs（script job 就在其中），不是只有段级记录。
    const queue = index.slice(index.indexOf("const queueBaseRows ="), index.indexOf("return studioQueueProjection(queueJobs)"));
    assert.match(queue, /\.\.\.\(pipeline\?\.jobs \|\| \[\]\)\s*(?:\/\/[^\n]*\s*)*\.filter\(/, "队列必须使用完整的 pipeline.jobs");
    assert.doesNotMatch(index, /fetchDramaPipelineHistory|historyJobs/, "不能跨轮次重复拉取或合并旧的历史子集");
});

test("状态栏统计与队列同源，改编 job 计入运行中", () => {
    const jobs = [{ stage: "script", status: "running" }, { stage: "script", status: "queued" }];
    assert.deepEqual(studioProgressCounts({ ok: true, jobs }), { running: 1, queued: 1, succeeded: 0 });
    assert.deepEqual(studioProgressCounts({ ok: true, jobs, jobCounts: { running: 2, queued: 3, succeeded: 4, failed: 1 } }),
        { running: 2, queued: 3, succeeded: 4 }, "有正式计数时优先使用后端同口径统计");
    assert.match(index, /const bottom = useMemo\(\(\) => studioProgressCounts\(queuePipeline, clipTaskIndex, pipeline\)/);
    // Actual footer and active-tab agreement is exercised in studio-status-summary.mjs (CI real route).
});

test("段级队列进轮询签名与忙判据：直写段状态变化不被旧快照盖住", () => {
    // 段提示词/段视频只在 segmentJobs（后端 status.jobs 已剔除 segment_*）：
    // 签名不含 segmentJobs 时，段行 queued→running→succeeded 会被去重守卫丢弃，
    // 页脚 jobCounts 已更新而列表停在上一帧（运行中 1 但进行中为空）。
    assert.match(index, /segmentJobs,[\s\S]{0,80}join\("\\u0003"\)/, "pipelineStateSignature 必须包含段级行签名");
    assert.match(
        index,
        /segmentJobs \|\| \[\]\)\.some[\s\S]{0,200}running/,
        "轮询忙判据必须看 segmentJobs，段直写期间保持快轮询",
    );
});

// Failure selection and count invariants are independently exercised with real job/receipt
// identities in studio-queue-projection.test.ts and actual footer/failed-tab DOM in
// studio-status-summary.mjs. Keep the source wiring assertion limited to the shared selector.
test("状态栏和失败页签使用同一行投影及失败分类", () => {
    assert.match(index, /queueBaseRows\.filter\(row => studioQueueMatches\(row, "failed"\)\)/);
    assert.match(index, /queueRows\.filter\(j => studioQueueMatches\(j, queueFilter\)\)/);
    assert.doesNotMatch(index, /jobCounts[^\n]*failed[^\n]*\+ errorInbox\.length/);
});
