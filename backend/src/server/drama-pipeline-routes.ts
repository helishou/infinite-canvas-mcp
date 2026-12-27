import { ReviewConflict } from "../drama/pipeline/episode-readiness.js";
/**
 * 全自动流水线 HTTP 路由（对齐影策 /api/dramas/:id/start、/pause、approve、release、retry-failed）。
 * 由 index.ts 注入已 startLoop 的 DramaPipeline 实例。
 */
import { DRAMA_VIDEO_RESOLUTION_TIERS } from "@basketikun/canvas-agent/drama/video-resolution";
import type { Router } from "express";
import { z } from "zod";
import { StaleSegmentStop } from "../drama/pipeline/segment-stop.js";
import { StaleRetryError } from "../drama/pipeline/execution.js";
import type { DramaPipeline } from "../drama/pipeline.js";
import type { BackendDatabase } from "../db.js";
import { adoptSharedAssetImage, bindPipelineAssetImage, restoreAssetsFromCanvas } from "../drama/pipeline-asset-image.js";
import { adoptTake, listTakes, recordTake } from "../drama/clip-video-versions.js";

/** 写作技能引用：name/title/path 对齐前端 SkillRef；content/instruction 允许前端预解析后直传。 */
const pipelineTextSkillSchema = z.object({
    name: z.string(),
    title: z.string().optional(),
    path: z.string().optional(),
    content: z.string().optional(),
    instruction: z.string().optional(),
});

/** 制作设置运行期选项契约（budgetMicrocredits 为影策同名预算上限，0/不设=不限）。 */
export const pipelineOptionsSchema = z.object({
    /** 排空开关：false=停止派发新作业，在途照常收敛（对齐影策 IsDraining）。 */
    acceptingWork: z.boolean().optional(),
    storyboardModel: z.string().optional(),
    assetExtractModel: z.string().optional(),
    videoPromptModel: z.string().optional(),
    planModel: z.string().optional(),
    bibleModel: z.string().optional(),
    scriptModel: z.string().optional(),
    imageResolution: z.enum(["1k", "2k", "4k"]).optional(),
    // 剧目级段视频分辨率档位（影策 videoResolution）：短边像素档 + 画幅，联动写进 H3 段真实出片参数。
    videoResolution: z.enum([...DRAMA_VIDEO_RESOLUTION_TIERS, ""]).optional(),
    videoAspectRatio: z.enum(["16:9", "9:16"]).optional(),
    sampleMode: z.boolean().optional(),
    textThinking: z.object({ plan: z.string().optional(), storyboard: z.string().optional(), extract: z.string().optional(), prompt: z.string().optional() }).optional(),
    // 影策 PromptRules：表演强度/运镜动感 1-10 档，全自动 runPrompts 映射为 5 档文字注入 style/cameraMotion。
    // performanceIntensity 是前端设置项原名，作为兼容别名一并接受。
    performance: z.number().int().min(1).max(10).optional(),
    performanceIntensity: z.number().int().min(1).max(10).optional(),
    cameraDynamics: z.number().int().min(1).max(10).optional(),
    // 开篇钩子/结尾悬念：全自动 script-proposal 透传的创作方向。
    hook: z.string().optional(),
    cliffhanger: z.string().optional(),
    // 写作技能（拆镜/提示词步骤）：不落库，仅本次运行期透传。
    textSkills: z.object({
        extract: pipelineTextSkillSchema.optional().nullable(),
        storyboard: pipelineTextSkillSchema.optional().nullable(),
        prompt: pipelineTextSkillSchema.optional().nullable(),
    }).optional(),
    videoModel: z.string().optional(),
    imageModelsByKind: z.object({ character: z.string().optional(), scene: z.string().optional(), prop: z.string().optional() }).optional(),
    referenceLimit: z.number().int().min(0).max(20).optional(),
    independent: z.boolean().optional(),
    storyboardRules: z.object({
        episodeSeconds: z.number().optional(),
        segmentMode: z.enum(["auto", "fixed", "range"]).optional(),
        segmentRange: z.object({ min: z.number(), max: z.number() }).optional(),
        dialogueDensity: z.string().optional(),
        transitionMode: z.string().optional(),
        transitionMs: z.number().optional(),
        pacing: z.string().optional(),
    }).optional(),
    // 影策 DramaSettings.Concurrency：单值，text/image/video/render 四池各自独立计数。
    concurrency: z.number().int().min(1).max(16).optional(),
    // 参考图提示词模板（制作设置「角色/场景/默认提示词」）：空则用内置方案模板拼装。
    assetPromptTemplates: z.object({
        default: z.string().max(8000).optional(),
        character: z.string().max(8000).optional(),
        scene: z.string().max(8000).optional(),
        prop: z.string().max(8000).optional(),
    }).optional(),
    // 预算上限（影策 budgetMicrocredits，单位微积分）：0/不设=不限；累计生成花费达限自动暂停流水线。
    budgetMicrocredits: z.number().min(0).optional(),
}).partial();

const startSchema = z.object({
    reviewMode: z.enum(["auto", "sample", "every"]).default("auto"),
    mediaMode: z.enum(["auto", "manual"]).default("auto"),
    options: pipelineOptionsSchema.optional(),
    // 用户在制作台亲手点名的集：plan 对这些集放宽「老集不自动编排」闸门。
    episodes: z.array(z.string().min(1)).optional(),
}).strict();

const rewritePromptsSchema = z.object({ episodeId: z.string().min(1), segments: z.array(z.number().int().nonnegative()).optional() }).strict();
const rewriteScriptSchema = z.object({
    episodeId: z.string().min(1),
    instruction: z.string().optional(),
    model: z.string().optional(),
    options: z.record(z.unknown()).optional(),
}).strict();

const revokeSchema = z.object({ episodeId: z.string().min(1) }).strict();
const approveSchema = revokeSchema.extend({ kind: z.enum(["content", "sample"]).optional(),
    expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(), operationId: z.string().min(1).max(128).optional() });
const jobIdSchema = z.object({ jobId: z.string().min(1) }).strict();
const manualStopSchema = jobIdSchema.extend({ stopVersion: z.string().regex(/^[a-f0-9]{64}$/).optional() });
const manualRetrySchema = jobIdSchema.extend({ retryVersion: z.string().regex(/^[a-f0-9]{64}$/).optional() });
const releaseSchema = z.object({ target: z.enum(["assets", "episodes", "all"]).default("all") }).strict();
const bindAssetImageSchema = z.object({
    episodeId: z.string().min(1),
    assetId: z.string().min(1),
    nodeId: z.string().min(1),
    storageKey: z.string().min(1),
    taskId: z.string().optional(),
    imageId: z.string().optional(),
}).strict();

const adoptSharedAssetImageSchema = z.object({
    projectId: z.string().min(1),
    nodeId: z.string().min(1),
    storageKey: z.string().min(1),
    assetId: z.string().optional(),
    taskId: z.string().optional(),
    imageId: z.string().optional(),
    operationId: z.string().trim().min(1).max(200).optional(),
}).strict();

const takeInputSchema = z.object({
    episodeId: z.string().min(1), ownerId: z.string().min(1),
    kind: z.enum(["video", "final", "cast"]), storageKey: z.string().min(1),
    taskId: z.string().optional(), sha256: z.string().optional(), title: z.string().optional(), segmentId: z.string().optional(),
    durationMs: z.number().int().nonnegative().nullable().optional(),
}).strict();
const takeAdoptSchema = z.object({
    episodeId: z.string().min(1), ownerId: z.string().min(1),
    kind: z.enum(["video", "final", "cast"]), version: z.number().int().positive(),
}).strict();

/**
 * 段级明细的摘要投影：段级明细实测可达 182 条 / 1.08 MB（占整个 /pipeline/status 响应的 94%），
 * 是 MCP 单次返回超限的主因。网页工作台仍需逐段明细，因此由调用方按 segmentJobs 显式选择；
 * 摘要只保留数量与状态分布，并给出下一步读取入口。
 */
export function summarizeSegmentJobs(segmentJobs: ReadonlyArray<Record<string, unknown>>) {
    const byStatus: Record<string, number> = {};
    for (const job of segmentJobs) {
        const status = String(job.status || "").toLowerCase();
        if (status) byStatus[status] = (byStatus[status] || 0) + 1;
    }
    return { total: segmentJobs.length, byStatus, nextRead: { tool: "canvas_next", note: "段级明细请按集读取；此摘要只给数量与状态分布" } };
}

export function registerDramaPipelineRoutes(router: Router, pipeline: DramaPipeline, db?: BackendDatabase) {
    // 一键全自动启动（幂等；影策 create(start:true) 的等价物）
    router.post("/drama/:dramaId/pipeline/start", async (req, res) => {
        const parsed = startSchema.safeParse(req.body || {});
        if (!parsed.success) return void res.status(400).json({ ok: false, error: parsed.error.issues.map(i => i.message).join("; ") });
        try {
            const result = await pipeline.start(String(req.params.dramaId), parsed.data);
            res.json({ ok: true, ...result });
        } catch (error) { res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    });

    // 制作设置页保存时热更新运行选项：视频模型同时写进各分集 Clip，
    // 不必等到下一次「开始制作」才生效。
    router.post("/drama/:dramaId/pipeline/options", async (req, res) => {
        const parsed = pipelineOptionsSchema.safeParse(req.body?.options ?? req.body ?? {});
        if (!parsed.success) return void res.status(400).json({ ok: false, error: parsed.error.issues.map(i => i.message).join("; ") });
        try {
            const result = await pipeline.updateOptions(String(req.params.dramaId), parsed.data);
            res.json({ ok: true, ...result });
        } catch (error) { res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    });

    // 暂停（影策 /pause 等价物）：停派发 + 在跑作业退回可恢复排队 + 请求取消本剧在跑画布任务。
    // 返回暂停摘要（pausedJobs/canceledTasks/failedTasks…），连续暂停幂等。
    router.post("/drama/:dramaId/pipeline/pause", async (req, res) => {
        try { res.json({ ok: true, ...await pipeline.pause(String(req.params.dramaId)) }); }
        catch (error) { res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    });
    router.post("/drama/:dramaId/pipeline/resume", async (req, res) => {
        try { await pipeline.resume(String(req.params.dramaId), req.body?.scope === "drama" ? "drama" : "current"); res.json({ ok: true }); }
        catch (error) { res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    });

    // 状态（前端轮询）。已删除分集的作业一律不回：重规划后它们只会在队列里堆出
    // 「第 6/7/8 集 · 分集不存在」这种幽灵记录，用户看到的集数会比实际集数多。
    // ?history=1 仅表示「保留现有分集的已完成历史」，不再表示「连已删分集的历史也保留」。
    const pipelineStatus = async (req: { params: Record<string, string>; query: Record<string, unknown> }, res: { json: (v: unknown) => void; status: (n: number) => { json: (v: unknown) => void } }) => {
        try {
            const history = String(req.query.history || "") === "1";
            const dramaId = String(req.params.dramaId);
            if (req.query.view === "episode_progress" && typeof req.query.episodeId === "string") {
                return void res.json({ ok: true, progress: await pipeline.episodeProgress(dramaId, String(req.query.episodeId)) });
            }
            // A single owner-scoped snapshot filters live jobs and the previous async projection.
            const activeEpisodeIds = db?.activeEpisodeIds(dramaId);
            const result = pipeline.status(dramaId, { excludeMissingEpisodes: true, activeEpisodeIds });
            // 段级可视化：对齐影策每集每段的「提示词 / 视频」记录，只读派生、不进作业表。
            // 段级明细实测可达 182 条 / 1.08 MB（占整个响应的 94%），是 MCP 单次返回超限的主因：
            // 网页默认仍需明细，非网页读取可传 segmentJobs=0 换成同口径摘要，需要明细时再显式读取。
            const segmentJobsDetail = String(req.query.segmentJobs ?? "1") !== "0";
            // Never block this response on expensive per-episode derivation. A cached row
            // may already have been archived or removed since the last refresh.
            const segmentQueue = pipeline.peekSegmentQueueCache?.(dramaId) ?? [];
            // status().segmentJobs 是与 jobCounts 同源同过滤的段真作业行（路由过滤口径一致）：
            // 派生缓存为空时用它兜底，保证进行中/失败列表第一轮就与计数对齐；缓存齐后以派生行（含日志时间）为准。
            // 两源并集去重（按行 id）：派生行带日志真值（模型/taskId/时间/prompt），真作业行带
            // jobCounts 覆盖的孤儿/直写行——只二选一时，第一轮或派生失败那几轮整段行全是空模型。
            const statusSegmentJobs = (result as any).segmentJobs as Array<Record<string, unknown>> | undefined;
            const byRowId = new Map<string, Record<string, unknown>>();
            for (const row of statusSegmentJobs || []) byRowId.set(String(row.id || ""), row);
            for (const row of segmentQueue) {
                if (activeEpisodeIds && row.episodeId && !activeEpisodeIds.has(String(row.episodeId))) continue;
                const id = String(row.id || "");
                const live = byRowId.get(id);
                // A cached failure or an older task must never replace a live retry identity.
                if ((live?.status === "failed" || (row.jobId && row.status === "failed"))
                    && (!live || live.jobId !== row.jobId || live.retryVersion !== row.retryVersion)) continue;
                if (!live) { byRowId.set(id, row); continue; }
                // Keep current lifecycle and blocker together; cached details may describe
                // a previous poll/retry for the same Clip. A channel wait needs the exact receipt.
                if (live.jobId !== row.jobId || live.status !== row.status || live.attempt !== row.attempt
                    || (live.runtimeTaskId && live.runtimeTaskId !== row.runtimeTaskId)) continue;
                const channelWait = row.waitKind === "channel" && !!live.runtimeTaskId
                    && (!live.waitKind || live.waitKind === "dispatch");
                byRowId.set(id, {
                    ...row, ...live, label: row.label || live.label,
                    runtimeTaskId: live.runtimeTaskId || row.runtimeTaskId,
                    createdAt: live.createdAt || row.createdAt, startedAt: live.startedAt || row.startedAt,
                    finishedAt: live.finishedAt || row.finishedAt, durationMs: live.durationMs ?? row.durationMs,
                    waitKind: channelWait ? row.waitKind : live.waitKind,
                    waitReason: channelWait ? row.waitReason : live.waitReason || (live.status === "canceled" ? row.waitReason : null),
                });
            }
            const episodeId = typeof req.query.episodeId === "string" ? req.query.episodeId.trim() : "";
            const mergedSegmentJobs = [...byRowId.values()].filter(row => !episodeId || String(row.episodeId || "") === episodeId);
            if (episodeId && Array.isArray(result.jobs)) result.jobs = result.jobs.filter(job => String(job.episodeId || "") === episodeId);
            result.segmentJobs = segmentJobsDetail ? mergedSegmentJobs as never : undefined;
            if (!segmentJobsDetail) result.segmentJobsSummary = summarizeSegmentJobs(mergedSegmentJobs) as never;
            // 响应后异步刷新段队列缓存（不 await：不阻塞本次状态返回）。
            void pipeline.segmentQueue(dramaId).catch(() => undefined);
            // 历史模式只回最近 120 条（listJobs 按加入时间升序），与影策 listDramaJobs(projectId, 120) 同量级。
            if (history && Array.isArray(result.jobs)) result.jobs = result.jobs.slice(-120);
            res.json({ ok: true, ...result });
        } catch (error) { res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    };
    router.get("/drama/:dramaId/pipeline/status", pipelineStatus);
    // 状态别名：GET /drama/:id/pipeline 与 /pipeline/status 返回同一份数据（含 pause.reason / pause.lastResult）。
    router.get("/drama/:dramaId/pipeline", pipelineStatus);

    // 强制重写段提示词：忽略画布已有的旧 prompt，逐段用真 LLM 重写并 update_h3_segment 写回。
    router.post("/drama/pipeline/prompts/rewrite", async (req, res) => {
        const parsed = rewritePromptsSchema.safeParse(req.body || {});
        if (!parsed.success) return void res.status(400).json({ ok: false, error: "episodeId 必填" });
        try { res.json({ ok: true, ...await pipeline.rewritePrompts(parsed.data.episodeId, parsed.data.segments) }); }
        catch (error) { res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    });

    // 按章编辑原文 →「确定(保存并重新改编)」：重置本集 script/assets/prompts/video/render 作业并
    // 重入队 script（对齐影策 rescript），script 作业内清旧分镜→按新稿重拆→promoteToCanvas 同步画布。
    router.post("/drama/pipeline/script/rewrite", async (req, res) => {
        const parsed = rewriteScriptSchema.safeParse(req.body || {});
        if (!parsed.success) return void res.status(400).json({ ok: false, error: "episodeId 必填" });
        try {
            res.json({ ok: true, ...await pipeline.rescript(parsed.data.episodeId, {
                instruction: parsed.data.instruction, model: parsed.data.model, options: parsed.data.options,
            }) });
        } catch (error) { res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    });

    // 手动逐段生成（影策 segments/generate）：服务端统一校验审阅/模型/预算闸门后入队，前端不再直连画布绕过。
    router.post("/drama/:dramaId/pipeline/segments/generate", async (req, res) => {
        const parsed = z.union([z.object({
            episodeId: z.string().min(1),
            segmentIds: z.array(z.string().min(1)).min(1),
        }).strict(), z.object({
            episodeId: z.string().min(1),
            delivery: z.object({ operationId: z.string().uuid(), model: z.string().trim().min(1).optional(),
                resolution: z.enum(["480p","720p","900p","1080p"]).optional(), aspectRatio: z.enum(["16:9","9:16"]).optional(),
                forceRegenerate: z.boolean().default(false) }).strict(),
        }).strict()]).safeParse(req.body || {});
        if (!parsed.success) return void res.status(400).json({ ok: false, error: "请指定分集，并提供段列表或完整的整集生成参数" });
        try {
            if ("delivery" in parsed.data) return void res.json({ ok: true, ...await pipeline.generateSegments(String(req.params.dramaId), parsed.data.episodeId, [], parsed.data.delivery) });
            res.json({ ok: true, ...await pipeline.generateSegments(String(req.params.dramaId), parsed.data.episodeId, parsed.data.segmentIds) });
        } catch (error) { res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    });

    // 闸门放行（影策 /episodes/:eid/approve）
    router.post("/drama/:dramaId/pipeline/approve", (req, res) => {
        const parsed = approveSchema.safeParse(req.body || {});
        if (!parsed.success) return void res.status(400).json({ ok: false, error: "episodeId 必填" });
        try {
            const receipt = pipeline.approve(String(req.params.dramaId), parsed.data.episodeId, parsed.data);
            res.json({ ok: true, receipt });
        } catch (error) {
            if (error instanceof ReviewConflict) return void res.status(error.code === "REVIEW_CONTENT_CHANGED" || error.code === "REVIEW_OPERATION_CONFLICT" ? 409 : 400)
                .json({ ok: false, code: error.code, error: error.message, readiness: error.readiness });
            res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    // 撤销审批：制作稿 reviewApproval.approved=false / revokedAt 后，流水线闸门同步回退。
    router.post("/drama/:dramaId/pipeline/revoke", (req, res) => {
        const parsed = revokeSchema.safeParse(req.body || {});
        if (!parsed.success) return void res.status(400).json({ ok: false, error: "episodeId 必填" });
        try { pipeline.revokeApproval(String(req.params.dramaId), parsed.data.episodeId); res.json({ ok: true }); }
        catch (error) { res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    });

    // 媒体放行（影策 /media/release）
    router.post("/drama/:dramaId/pipeline/release", (req, res) => {
        const parsed = releaseSchema.safeParse(req.body || {});
        if (!parsed.success) return void res.status(400).json({ ok: false, error: "target 无效" });
        try { pipeline.releaseMedia(String(req.params.dramaId), parsed.data.target); res.json({ ok: true }); }
        catch (error) { res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    });

    // 失败重试（影策 /retry-failed）
    router.post("/drama/:dramaId/pipeline/retry-failed", (req, res) => {
        try { res.json({ ok: true, ...pipeline.retryFailed(String(req.params.dramaId)) }); }
        catch (error) { res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    });
    // 人工单作业重试：只有用户点击才绕过熔断上限，重置 attempt 后重新入队。
    router.post("/drama/:dramaId/pipeline/retry-job", (req, res) => {
        const parsed = manualRetrySchema.safeParse(req.body || {});
        if (!parsed.success) return void res.status(400).json({ ok: false, error: "作业 ID 或失败记录标识无效" });
        try { res.json(pipeline.retryJobManually(String(req.params.dramaId), parsed.data.jobId, parsed.data.retryVersion)); }
        catch (error) { res.status(error instanceof StaleRetryError ? 409 : 400).json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    });
    // 人工取消单条作业：只作用于该剧目这一条，不暂停整条流水线，也不触碰其它集。
    router.post("/drama/:dramaId/pipeline/cancel-job", async (req, res) => {
        const parsed = manualStopSchema.safeParse(req.body || {});
        if (!parsed.success) return void res.status(400).json({ ok: false, error: "jobId 必填" });
        try { res.json(parsed.data.stopVersion
            ? await pipeline.stopSegmentJob(String(req.params.dramaId), parsed.data.jobId, parsed.data.stopVersion)
            : pipeline.cancelJobManually(String(req.params.dramaId), parsed.data.jobId)); }
        catch (error) { res.status(error instanceof StaleSegmentStop ? 409 : 400).json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    });

    // 全自动流水线资产参考图写回：draft/published.director.assets[assetId] + 实体节点 metadata。
    // 只接受真实归档媒体：storageKey 必须能在 media_files 找到对应文件，sha256 由文件字节计算。
    router.post("/drama/pipeline/assets/bind-image", (req, res) => {
        if (!db) return void res.status(503).json({ ok: false, error: "资产参考图写回需要数据库访问，服务尚未就绪" });
        const parsed = bindAssetImageSchema.safeParse(req.body || {});
        if (!parsed.success) return void res.status(400).json({ ok: false, error: parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ") });
        try { res.json(bindPipelineAssetImage(db, parsed.data)); }
        catch (error) { res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    });

    // 共享资产条目 adopt：把真实归档图片写到共享画布 canonical 节点并锁定；
    // 派生同步会把 storageKey/sha256 传播到所有消费分集 director.assets 与 H3 段参考图。
    router.post("/drama/pipeline/assets/adopt-shared-image", (req, res) => {
        if (!db) return void res.status(503).json({ ok: false, error: "共享资产采用需要数据库访问，服务尚未就绪" });
        const parsed = adoptSharedAssetImageSchema.safeParse(req.body || {});
        if (!parsed.success) return void res.status(400).json({ ok: false, error: parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ") });
        try { res.json(adoptSharedAssetImage(db, parsed.data)); }
        catch (error) { res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    });

    // 流水线收尾对账：整集跑完后从画布实体节点把参考图重新贴回 draft.assets，
    // 抵消 compile/apply 从空的 pictureBindings 重建 assets 造成的清空。
    router.post("/drama/pipeline/assets/restore", (req, res) => {
        if (!db) return void res.status(503).json({ ok: false, error: "资产参考图对账需要数据库访问，服务尚未就绪" });
        const episodeId = String((req.body as Record<string, any> | undefined)?.episodeId || "").trim();
        if (!episodeId) return void res.status(400).json({ ok: false, error: "episodeId 必填" });
        try { res.json({ ok: true, episodeId, ...restoreAssetsFromCanvas(db, episodeId) }); }
        catch (error) { res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    });

    // take 版本库（影策 DramaTake）：记录 / 采用 / 列出；只接受真实 storageKey，taskId 去重。
    router.post("/drama/pipeline/takes/record", (req, res) => {
        if (!db) return void res.status(503).json({ ok: false, error: "take 版本库需要数据库访问，服务尚未就绪" });
        const parsed = takeInputSchema.safeParse(req.body || {});
        if (!parsed.success) return void res.status(400).json({ ok: false, error: parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ") });
        try { res.json({ ok: true, ...recordTake(db, parsed.data) }); }
        catch (error) { res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    });
    router.post("/drama/pipeline/takes/adopt", (req, res) => {
        if (!db) return void res.status(503).json({ ok: false, error: "take 版本库需要数据库访问，服务尚未就绪" });
        const parsed = takeAdoptSchema.safeParse(req.body || {});
        if (!parsed.success) return void res.status(400).json({ ok: false, error: parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ") });
        try {
            const ok = adoptTake(db, parsed.data.episodeId, parsed.data.ownerId, parsed.data.kind, parsed.data.version);
            if (!ok) return void res.status(400).json({ ok: false, error: "版本不存在" });
            res.json({ ok: true });
        } catch (error) { res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    });
    router.get("/drama/pipeline/takes", (req, res) => {
        if (!db) return void res.status(503).json({ ok: false, error: "take 版本库需要数据库访问，服务尚未就绪" });
        const episodeId = String(req.query.episodeId || "").trim();
        const ownerId = String(req.query.ownerId || "").trim();
        const kind = String(req.query.kind || "video");
        if (!episodeId || !ownerId) return void res.status(400).json({ ok: false, error: "episodeId/ownerId 必填" });
        if (!["video", "final", "cast"].includes(kind)) return void res.status(400).json({ ok: false, error: "kind 无效" });
        res.json({ ok: true, takes: listTakes(db, episodeId, ownerId, kind as "video" | "final" | "cast") });
    });
}
