import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** 静态回归：暂停/恢复按影策「要产出自动恢复、只编辑不恢复」对齐。 */
test("产出类入口统一先恢复，暂停真值取自后端，横幅写明边界", () => {
    const file = fileURLToPath(new URL("./index.tsx", import.meta.url));
    const source = readFileSync(file, "utf8");

    // 单一真值：每轮直接读后端暂停投影，不用 localStorage 存储第二份状态。
    assert.match(source, /const paused = pipelineState === "paused" \|\| pipeline\?\.pause\?\.paused === true/);
    assert.doesNotMatch(source, /drama-studio:paused:|setPausedPersist/);
    assert.doesNotMatch(source, /pauseSyncedRef/);

    // 普通产出动作先恢复；重新改编例外：后端原子临时放行这一集的 script，
    // 浏览器先全剧 resume 会使其他集/旧段越过候选确认及暂停边界。
    const rescript = source.match(/^    const runRescript = [\s\S]*?^    \};/m)?.[0] || "";
    assert.match(rescript, /await rewriteDramaEpisodeScript\(/);
    assert.doesNotMatch(rescript, /resumeIfPaused|resumeDramaPipeline/);
    for (const [name, re] of [
        ["release media", /await resumeIfPaused\(\);[\s\S]{0,120}releaseDramaPipelineMedia/],


    ] as const) assert.match(source, re, `缺少自动恢复调用：${name}`);

    const approval = source.match(/^    const handleApproveVideo = [\s\S]*?^    \};/m)?.[0] || "";
    assert.match(approval, /await approveDramaPipelineEpisode/);
    assert.doesNotMatch(approval, /resumeIfPaused|approveEpisodeVideo/);
    const retry = source.match(/^    const handleRetryJobs = [\s\S]*?^    \};/m)?.[0] || "";
    assert.ok(retry.indexOf("await resumeIfPaused();") !== -1
        && retry.indexOf("await retryDramaPipelineJob(") > retry.indexOf("await resumeIfPaused();"),
        "重试的精确作业必须先恢复");
    assert.doesNotMatch(retry, /retryFailedDramaPipeline/, "不以隐式全剧重排替代用户确认的作业集合");

    // 按回调边界核对，不能让其他入口中的恢复调用或新增的分集过滤逻辑影响断言。
    const releaseAll = source.match(/^    const confirmReleaseAll = [\s\S]*?^    \};/m)?.[0] || "";
    const resume = releaseAll.indexOf("await resumeIfPaused();");
    assert.ok(resume !== -1 && releaseAll.indexOf("await startDramaPipeline(") > resume, "全部放行必须先完成恢复");

    // 这些按钮不再因暂停而禁用（影策允许点后立即恢复）。
    assert.doesNotMatch(source, /disabled=\{paused \|\| bannerBusy/);
    assert.doesNotMatch(source, /disabled=\{paused\}\n/);

    // 恢复失败、内容编辑不自动继续的边界写进横幅。
    assert.match(source, /const pauseExplanation = pauseReasonLabel\(backendPauseReason\) \|\| t\("studioLayout.pauseExplanation"\)/);
});

test("严格对齐：三态文案、剩余产出入口、后端 requestDramaWork 与待处理暂停分组", () => {
    const index = readFileSync(fileURLToPath(new URL("./index.tsx", import.meta.url)), "utf8");
    const cast = readFileSync(fileURLToPath(new URL("./studio-cast-panel.tsx", import.meta.url)), "utf8");
    const inbox = readFileSync(fileURLToPath(new URL("./studio-inbox-tab.tsx", import.meta.url)), "utf8");
    const pipeline = readFileSync(fileURLToPath(new URL("../../../../backend/src/drama/pipeline.ts", import.meta.url)), "utf8");

    // 影策四态显式投影：draft=开始制作 / paused=继续制作 / running=暂停，不再凭内容派生。
    assert.match(index, /pipelineState === "draft" \|\| pipelineState === "completed" \? "开始制作" : paused \? "继续制作" : "暂停"/);
    assert.ok(index.includes("pipeline?.pipelineState ??"), "三态文案取后端显式投影");
    assert.match(pipeline, /还没有开始制作，请先点「开始制作」/);
    assert.doesNotMatch(index, /disabled: pipelineBusy \|\| paused/);

    // 剩余产出类入口也要先恢复：待处理页媒体放行、合成成品、重做参考图。
    for (const [name, re] of [
        ["inbox release media", /放行本剧媒体[\s\S]{0,600}await resumeIfPaused\(\);[\s\S]{0,200}releaseDramaPipelineMedia/],
        ["compose final", /render 是产出阶段[\s\S]{0,200}await resumeIfPaused\(\)/],
        ["regenerate references", /重做参考图是产出类动作[\s\S]{0,200}if \(onAutoResume\) await onAutoResume\(\)/],
    ] as const) assert.match(index + cast, re, `缺少自动恢复调用：${name}`);

    // 后端 requestDramaWork 等价物覆盖四类公共方法（Agent/MCP 透传也获得恢复语义）。
    for (const [name, re] of [
        ["approve", /审批放行[\s\S]{0,400}this\.requestDramaWork\(dramaId\)/],
        ["release", /媒体放行 target=\$\{target\}[\s\S]{0,200}this\.requestDramaWork\(dramaId\)/],
        ["retry all", /^    retryFailed\(dramaId: string\)(?:(?!^    \})[\s\S])*this\.requestDramaWork\(dramaId\)/m],
        ["retry job", /人工重试[\s\S]{0,300}this\.requestDramaWork\(dramaId\)/],
        ["rewrite prompts", /RequestDramaSegmentPrompts[\s\S]{0,300}this\.requestDramaWork\(dramaId\)/],
    ] as const) assert.match(pipeline, re, `后端缺少恢复调用：${name}`);

    // 影策待处理页 paused 分组 → 去设置，不是继续制作。
    assert.match(inbox, /key: "paused"/);
    assert.match(inbox, /制作已暂停/);
});

test("严格对齐补充：四态投影、reopenDrama、参考图重生的后端恢复", () => {
    const index = readFileSync(fileURLToPath(new URL("./index.tsx", import.meta.url)), "utf8");
    const pipeline = readFileSync(fileURLToPath(new URL("../../../../backend/src/drama/pipeline.ts", import.meta.url)), "utf8");
    const regen = readFileSync(fileURLToPath(new URL("../../../../backend/src/server/drama-asset-regenerate-routes.ts", import.meta.url)), "utf8");
    const entry = readFileSync(fileURLToPath(new URL("../../../../backend/src/index.ts", import.meta.url)), "utf8");

    // 后端显式四态：无记录时 status() 投影 draft，前端按 pipelineState 分三态。
    assert.match(pipeline, /pipelineState: pipeline\?\.status \?\? "draft"/);
    assert.match(index, /pipeline\?\.pipelineState \?\?/);

    // 影策 reopenDrama：只有 completed 交回调度，paused 保持暂停。
    assert.match(pipeline, /reopenDramaWork\(dramaId: string\): void \{[\s\S]{0,200}status === "completed"[\s\S]{0,100}resume\(dramaId\)/);

    // 重做参考图的后端路由也注入 requestWork，MCP/直调不受前端是否调用影响。
    assert.match(regen, /requestWork\?\.\(input\.dramaId\)/);
    // 每个合法目标在精确来源核验之后、提交生成之前恢复；批量外层不得
    // 仅因为列表非空就恢复无效来源请求（例如已删除/错误剧目节点）。
    assert.match(regen, /const proof = verifiedSharedSource\([\s\S]*?deps\.requestWork\?\.\(dramaId\);\s*verifySource\(\);\s*const taskId = await startImage/);
    assert.doesNotMatch(regen, /if \(work\.length\) deps\.requestWork\?\.\(dramaId\)/);
    assert.match(entry, /canvasGeneration, undefined,\s*\(dramaId: string\) => dramaPipeline\.requestDramaWork\(dramaId\)/);
});
