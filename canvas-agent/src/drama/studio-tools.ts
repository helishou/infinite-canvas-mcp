import { workAssetImportSchema, workAssetImportPath } from "./work-asset-import-api.js";
import { z } from "zod";
import { pipelineControlSchema, pipelineControlRequest, pipelineStatusPath, rewriteScriptSchema, PIPELINE_REWRITE_SCRIPT_PATH, scriptReviewTargetSchema, scriptReviewResolveSchema, scriptProposalReviewPath } from "./pipeline-api.js";

/** 剧目制作台（/drama-studio）的原生 MCP 工具：复用 Backend 权威路由，不另建第二份数据。 */
const dramaId = z.string().trim().min(1).describe("剧目 ID，来自 drama_create_project / drama_get_project");
const episodeId = z.string().trim().min(1).describe("分集 ID，来自 drama_list_episodes");
const assetId = z.string().trim().min(1).describe("资产 ID，来自资产库或造型面板");
const lookId = z.string().trim().min(1).optional().describe("造型 ID；与 outfitId / pictureBindingId 对齐，省略时按造型别名解析");

export const studioToolSchemas = {
    drama_pipeline_status: z.object({ dramaId, view: z.enum(["episode_progress","episode_cost"]).optional().describe("与 episodeId 一起使用。episode_cost 读取已保留任务的成本、Token、耗时和交付回执（缺失计量为未知）；episode_progress 按当前正式段汇总进度、合成状态和首个失败。"), episodeId: z.string().trim().min(1).optional().describe("只返回该集作业、段明细和段摘要；流水线总体计数仍为整部剧目"), pageSize: z.number().int().min(1).max(100).default(20), cursor: z.string().optional(),
        // 段级明细（每集每段的提示词/视频记录）默认只给数量与状态分布；需要逐段时显式打开。
        segmentJobs: z.boolean().default(false).describe("是否返回段级明细（每集每段的提示词/视频记录）。默认 false 只回 segmentJobsSummary 的数量与状态分布；需要逐段核对时显式传 true，返回体会明显变大") }).strict(),
    drama_pipeline_control: z.object({ dramaId, control: pipelineControlSchema }).strict(),
    drama_rescript_episode: rewriteScriptSchema.extend({ dramaId, episodeId }).strict(),
    drama_get_script_review: scriptReviewTargetSchema,
    drama_resolve_script_review: scriptReviewResolveSchema,
    drama_restyle_impact: z.object({ dramaId, assetId, lookId, groupId: z.string().trim().min(1).optional(), pageSize: z.number().int().min(1).max(100).default(20), cursor: z.string().optional() }).strict(),
    drama_restyle_apply: z.object({ dramaId, assetId, lookId, groupId: z.string().trim().min(1).optional(), restyleSegments: z.boolean().default(true), submitGeneration: z.boolean().default(false).describe("默认 false；仅在用户明确授权重新生成媒体时传 true") }).strict(),
    drama_import_work_assets: workAssetImportSchema.extend({ dramaId, previewOnly: z.boolean().default(true) }).strict(),
    drama_get_legacy_clips: z.object({ episodeId, pageSize: z.number().int().min(1).max(50).default(20), cursor: z.string().optional() }).strict(),
};
export const studioToolNames = Object.keys(studioToolSchemas) as Array<keyof typeof studioToolSchemas>;
export type StudioToolName = keyof typeof studioToolSchemas;

export const studioToolDescriptions: Record<StudioToolName, string> = {
    drama_pipeline_status: "只读读取剧目全自动流水线状态：运行/暂停状态、分集作业、闸门与失败计数。jobs 默认每页 20 条、最多 100 条，用 cursor 续读并给出 totalJobs 与 nextCursor；传 episodeId 仅回该集作业和段级数据，总体计数仍为整部剧目。段级明细（每集每段的提示词/视频记录）默认只回 segmentJobsSummary 的数量与状态分布，需要逐段核对时显式传 segmentJobs:true。手动重试使用同一失败行的 jobId（jobs 中为 id）及 retryVersion。页面「制作」tab 的进度与待处理卡片同源；不启动、不暂停、不生成。",
    drama_pipeline_control: "控制剧目制作流水线。先读 drama_pipeline_status；start 可指定 episodes、reviewMode、mediaMode、options；resume(scope=current|drama) 为显式恢复；pause 保持人工暂停。approve 必须携带当前 episodeReadiness.review 对应 kind、expectedFingerprint 和稳定 operationId，仅在用户确认当前内容后提交；revoke 撤销审批。generate_episode 带稳定 UUID operationId 和出片参数；generate_segments 指定 segmentIds；cancel_job 使用同一作业的 jobId 和段凭据 stopVersion；retry_job 使用 retryVersion；retry_failed、release、options、rewrite_prompts 均与制作台同源。单独的产出操作不解除整剧人工暂停。不要用整剧启动代替局部任务。",
    drama_rescript_episode: "仅登记指定剧目与分集的改编候选；保留旧制作稿和成片到新拆镜完成。可传 instruction、model 和本集 options。改编阶段的临时执行范围仅限本集候选，不自动放行其他制作。",
    drama_get_script_review: "读取待审改编候选及当前稿正文、operationId 和 reviewToken；只读，不发起模型请求。",
    drama_resolve_script_review: "仅在明确核对候选后 apply 或 decline；使用原候选的 episodeId、jobId、operationId、reviewToken，冲突重新读取，不自动采纳。",
    drama_restyle_impact: "只读预览更换造型影响的分集与 Clip：targets 默认每页 20 条、最多 100 条，用 cursor 续读；hasVideo/inputOutdated/hasActiveTask 与制作台造型面板同源。lookId 优先按 outfitId/pictureBindingId 精确匹配，省略时按别名解析。",
    drama_restyle_apply: "把造型变更投影到受影响段：默认 restyleSegments=true 只标脏引用段、不提交媒体；submitGeneration 默认 false，只有用户明确授权重新生成视频时才传 true。返回 affectedSegments、跳过计数与 impact 摘要；用 drama_restyle_impact 回读。",
    drama_import_work_assets: "其他剧目的共享角色、场景和道具导入本剧目；默认 previewOnly=true 只读候选。实际导入传 false，同名替换须提交候选的精确身份和版本以及 confirmed:true；不按名称覆盖、不启动生成。",
    drama_get_legacy_clips: "只读列出改编前留在画布 H3 节点里的旧 Clip 及其真实生成历史（generation_logs 与画布结果），按当前制作稿段身份排除仍在使用的 Clip。Vn 只编号成功且有视频产物的日志，失败保持无编号；旧 Clip 不与当前段建立归属，不提供设为当前。默认每页 20 条、最多 50 条，用 cursor 续读。",
};

export function studioToolRequest(name: StudioToolName, raw: unknown) {
    const input = studioToolSchemas[name].parse(raw) as Record<string, any>;
    const base = `/drama/${encodeURIComponent(String(input.dramaId))}`;
    switch (name) {
        case "drama_pipeline_status": {
            if (input.view && (!input.episodeId || input.cursor || input.segmentJobs)) throw new Error("整集进度或成本需要 episodeId，不能同时分页或展开段明细");
            return { method: "GET" as const, path: pipelineStatusPath(input.dramaId, { segmentJobs: input.segmentJobs, episodeId: input.episodeId, view: input.view }) };
        }
        case "drama_pipeline_control":
            return pipelineControlRequest(input.dramaId, input.control);
        case "drama_rescript_episode":
            return { method: "POST" as const, path: PIPELINE_REWRITE_SCRIPT_PATH, body: input };
        case "drama_get_script_review":
            return { method: "GET" as const, path: scriptProposalReviewPath(input.episodeId, input.jobId) };
        case "drama_resolve_script_review": {
            const { episodeId, jobId, ...body } = input;
            return { method: "POST" as const, path: scriptProposalReviewPath(episodeId, jobId), body };
        }
        case "drama_restyle_impact": {
            const query = new URLSearchParams({ pageSize: String(input.pageSize) });
            if (input.lookId) query.set("lookId", input.lookId);
            if (input.groupId) query.set("groupId", input.groupId);
            if (input.cursor) query.set("cursor", input.cursor);
            return { method: "GET" as const, path: `${base}/cast/${encodeURIComponent(String(input.assetId))}/impact?${query.toString()}` };
        }
        case "drama_restyle_apply": {
            const query = new URLSearchParams();
            if (input.lookId) query.set("lookId", input.lookId);
            if (input.groupId) query.set("groupId", input.groupId);
            const { dramaId: _dramaId, assetId: _assetId, lookId: _lookId, groupId: _groupId, ...body } = input;
            return { method: "POST" as const, path: `${base}/cast/${encodeURIComponent(String(input.assetId))}/restyle${query.size ? `?${query.toString()}` : ""}`, body };
        }
        case "drama_import_work_assets": { const { dramaId, ...body } = input; return { method: "POST" as const, path: workAssetImportPath(dramaId), body }; }
        case "drama_get_legacy_clips":
            return { method: "GET" as const, path: `/drama/episodes/${encodeURIComponent(String(input.episodeId))}` };
    }
}

/** 改编前历史的分页游标绑定分集身份与当前制作稿版本，避免旧游标跨版本续读。 */
export function projectLegacyHistory(input: Record<string, any>, history: unknown[], binding: Record<string, unknown>) {
    const expected = { episodeId: input.episodeId, binding };
    let offset = 0;
    if (input.cursor) {
        try {
            const parsed = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8"));
            if (JSON.stringify(parsed.expected) !== JSON.stringify(expected)) throw new Error("INVALID_CURSOR");
            offset = Number(parsed.offset || 0);
        } catch { throw new Error("INVALID_CURSOR"); }
        if (!Number.isInteger(offset) || offset < 0 || offset > history.length) throw new Error("INVALID_CURSOR");
    }
    const items = history.slice(offset, offset + input.pageSize);
    const next = offset + items.length;
    return { episodeId: input.episodeId, history: items, total: history.length, nextCursor: next < history.length ? Buffer.from(JSON.stringify({ expected, offset: next })).toString("base64url") : null };
}

/** 流水线作业分页：摘要仍是整部剧目，jobs 可按集筛选续读。 */
export function projectStudioStatus(input: Record<string, any>, response: any) {
    const envelope = response && typeof response === "object" ? response as Record<string, any> : {};
    if (input.view === "episode_cost") return { ok: envelope.ok === true, cost: envelope.cost ?? null };
    if (input.view === "episode_progress") return { ok: envelope.ok === true, progress: envelope.progress ?? null };
    const all = Array.isArray(envelope.jobs) ? envelope.jobs : [];
    const jobs = input.episodeId ? all.filter(job => String(job?.episodeId || "") === input.episodeId) : all;
    const binding = { dramaId: input.dramaId, episodeId: input.episodeId || "", pageSize: input.pageSize };
    let offset = 0;
    if (input.cursor) {
        try {
            const parsed = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8"));
            if (JSON.stringify(parsed.binding) !== JSON.stringify(binding)) throw new Error("INVALID_CURSOR");
            offset = Number(parsed.offset || 0);
        } catch { throw new Error("INVALID_CURSOR"); }
        if (!Number.isInteger(offset) || offset < 0 || offset > jobs.length) throw new Error("INVALID_CURSOR");
    }
    const page = jobs.slice(offset, offset + input.pageSize);
    const next = offset + page.length;
    const segmentJobs = Array.isArray(envelope.segmentJobs) && input.episodeId
        ? envelope.segmentJobs.filter(row => String(row?.episodeId || "") === input.episodeId) : envelope.segmentJobs;
    return { ...envelope, ...(segmentJobs === undefined ? {} : { segmentJobs }), jobs: page, totalJobs: jobs.length, nextCursor: next < jobs.length ? Buffer.from(JSON.stringify({ binding, offset: next })).toString("base64url") : null };
}

/** 影响集分页：游标绑定身份，防止拿旧查询条件续读别的对象。 */
export function projectStudioImpact(input: Record<string, any>, response: any) {
    const envelope = response && typeof response === "object" ? response as Record<string, any> : {};
    const targets = Array.isArray(envelope.targets) ? envelope.targets : [];
    const binding = { dramaId: input.dramaId, assetId: input.assetId, lookId: input.lookId || "", groupId: input.groupId || "", pageSize: input.pageSize };
    if (input.cursor) {
        let offset = 0;
        try {
            const parsed = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8"));
            if (JSON.stringify(parsed.binding) !== JSON.stringify(binding)) throw new Error("INVALID_CURSOR");
            offset = Number(parsed.offset || 0);
        } catch { throw new Error("INVALID_CURSOR"); }
        if (!Number.isInteger(offset) || offset < 0 || offset > targets.length) throw new Error("INVALID_CURSOR");
        const page = targets.slice(offset, offset + input.pageSize);
        const nextOffset = offset + page.length;
        return { ...envelope, targets: page, total: targets.length, nextCursor: nextOffset < targets.length ? Buffer.from(JSON.stringify({ binding, offset: nextOffset })).toString("base64url") : null };
    }
    const page = targets.slice(0, input.pageSize);
    return { ...envelope, targets: page, total: targets.length, nextCursor: page.length < targets.length ? Buffer.from(JSON.stringify({ binding, offset: page.length })).toString("base64url") : null };
}

/** 写回执只保留操作身份、结果与读回入口，不展开完整制作稿。 */
export function studioWriteReceipt(name: StudioToolName, input: Record<string, any>, response: any) {
    const envelope = response && typeof response === "object" ? response as Record<string, any> : {};
    const { ok, ...rest } = envelope;
    const dramaId = String(input.dramaId || "");
    if (name === "drama_import_work_assets") return { ...envelope, tool: name, dramaId };
    if (name === "drama_resolve_script_review") return { ...envelope, tool: name, nextRead: { tool: "drama_get_episode", input: { episodeId: input.episodeId } } };
    const nextRead = name === "drama_restyle_apply"
        ? { tool: "drama_restyle_impact", input: { dramaId, assetId: input.assetId, lookId: input.lookId, groupId: input.groupId, pageSize: 20 } }
        : { tool: "drama_pipeline_status", input: { dramaId, ...(input.control?.action === "generate_episode" ? {episodeId: input.control.episodeId, view: "episode_progress"} : {}) } };
    return { ok: ok !== false, tool: name, dramaId, ...rest, nextRead };
}
