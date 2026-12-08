import assert from "node:assert/strict";
import test from "node:test";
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
    assert.match(
        index,
        /return \["running", "checking", "compiling", "applying", "queued"\]\.includes\(j\.status\)/,
        "队列 active 过滤必须包含 queued 与 running（改编脚本作业的实际状态）",
    );
    // 队列行确实来自 pipeline.jobs（script job 就在其中），不是只有段级记录。
    assert.match(index, /\.\.\.\[\.\.\.\(pipeline\?\.jobs \|\| \[\]\), \.\.\.historyJobs\]/, "队列必须并入 pipeline.jobs");
});

test("状态栏统计与队列同源，改编 job 计入运行中", () => {
    assert.match(
        index,
        /统计与队列列表同源[\s\S]{0,200}pipeline\?\.jobs \|\| \[\]/,
        "状态栏运行中/排队数必须与队列读同一份 pipeline.jobs",
    );
});
