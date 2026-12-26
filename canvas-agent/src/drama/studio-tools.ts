import { z } from "zod";
import { DRAMA_VIDEO_ASPECT_RATIOS, DRAMA_VIDEO_RESOLUTION_TIERS } from "./video-resolution.js";

/** 剧目制作台（/drama-studio）的原生 MCP 工具：复用 Backend 权威路由，不另建第二份数据。 */
const dramaId = z.string().trim().min(1).describe("剧目 ID，来自 drama_create_project / drama_get_project");
const episodeId = z.string().trim().min(1).describe("分集 ID，来自 drama_list_episodes");
const assetId = z.string().trim().min(1).describe("资产 ID，来自资产库或造型面板");
const lookId = z.string().trim().min(1).optional().describe("造型 ID；与 outfitId / pictureBindingId 对齐，省略时按造型别名解析");

const pipelineControl = z.discriminatedUnion("action", [
    z.object({ action: z.literal("generate_episode").describe("按当前分镜登记全集视频并自动合成，后台继续执行。重放须用原 operationId。"),
        episodeId, operationId: z.string().uuid(), model: z.string().trim().min(1).optional(),
        resolution: z.enum(DRAMA_VIDEO_RESOLUTION_TIERS).optional(), aspectRatio: z.enum(DRAMA_VIDEO_ASPECT_RATIOS).optional(),
        forceRegenerate: z.boolean().default(false) }).strict(),
    z.object({ action: z.literal("start"), reviewMode: z.enum(["auto", "sample", "every"]).default("auto"), mediaMode: z.enum(["auto", "manual"]).default("auto"), options: z.record(z.unknown()).optional().describe("运行期制作设置，原样透传，不落库") }),
    z.object({ action: z.literal("pause") }),
    z.object({ action: z.literal("resume") }),
    z.object({ action: z.literal("approve"), episodeId }),
    z.object({ action: z.literal("release"), target: z.enum(["assets", "episodes", "all"]).default("all") }),
    z.object({ action: z.literal("retry_failed") }),
    z.object({ action: z.literal("retry_job"), jobId: z.string().trim().min(1).describe("失败作业 ID：jobs[].id 或 segmentJobs[].jobId"), retryVersion: z.string().regex(/^[a-f0-9]{64}$/).describe("同一失败作业行的 retryVersion；若拒绝请重新读取状态") }),
]);

export const studioToolSchemas = {
    drama_pipeline_status: z.object({ dramaId, view: z.literal("episode_progress").optional().describe("与 episodeId 一起读取本集视频进度：按当前正式段汇总完成/生成中/等待/失败/过期计数、合成状态和首个失败；有整集登记批次时带 operationId，不返回日志"), episodeId: z.string().trim().min(1).optional().describe("只返回该集作业、段明细和段摘要；流水线总体计数仍为整部剧目"), pageSize: z.number().int().min(1).max(100).default(20), cursor: z.string().optional(),
        // 段级明细（每集每段的提示词/视频记录）默认只给数量与状态分布；需要逐段时显式打开。
        segmentJobs: z.boolean().default(false).describe("是否返回段级明细（每集每段的提示词/视频记录）。默认 false 只回 segmentJobsSummary 的数量与状态分布；需要逐段核对时显式传 true，返回体会明显变大") }).strict(),
    drama_pipeline_control: z.object({ dramaId, control: pipelineControl }).strict(),
    drama_rescript_episode: z.object({ dramaId, episodeId, instruction: z.string().optional(), model: z.string().trim().min(1).optional() }).strict(),
    drama_restyle_impact: z.object({ dramaId, assetId, lookId, groupId: z.string().trim().min(1).optional(), pageSize: z.number().int().min(1).max(100).default(20), cursor: z.string().optional() }).strict(),
    drama_restyle_apply: z.object({ dramaId, assetId, lookId, groupId: z.string().trim().min(1).optional(), restyleSegments: z.boolean().default(true), submitGeneration: z.boolean().default(false).describe("默认 false；仅在用户明确授权重新生成媒体时传 true") }).strict(),
    drama_get_legacy_clips: z.object({ episodeId, pageSize: z.number().int().min(1).max(50).default(20), cursor: z.string().optional() }).strict(),
};
export const studioToolNames = Object.keys(studioToolSchemas) as Array<keyof typeof studioToolSchemas>;
export type StudioToolName = keyof typeof studioToolSchemas;

export const studioToolDescriptions: Record<StudioToolName, string> = {
    drama_pipeline_status: "只读读取剧目全自动流水线状态：运行/暂停状态、分集作业、闸门与失败计数。jobs 默认每页 20 条、最多 100 条，用 cursor 续读并给出 totalJobs 与 nextCursor；传 episodeId 仅回该集作业和段级数据，总体计数仍为整部剧目。段级明细（每集每段的提示词/视频记录）默认只回 segmentJobsSummary 的数量与状态分布，需要逐段核对时显式传 segmentJobs:true。手动重试使用同一失败行的 jobId（jobs 中为 id）及 retryVersion。页面「制作」tab 的进度与待处理卡片同源；不启动、不暂停、不生成。",
    drama_pipeline_control: "控制剧目全自动流水线。generate_episode 按 episodeId 一次登记整集并自动合成，必填稳定 UUID operationId，可选 model、resolution、aspectRatio（缺省用剧目画幅）和 forceRegenerate。用 control.action 显式指定动作：start（可带 reviewMode/mediaMode/options）、pause、resume、approve（需 episodeId）、release（需 target）、retry_failed、retry_job（需 status 同一失败行返回的 jobId 与 retryVersion）。先读 drama_pipeline_status 核对当前状态与作业 ID；pause/resume 幂等。approve、release、retry_failed、retry_job 与重新改编/提示词重写一样属于「产出类」动作：暂停时会先过模型与预算门禁恢复制作，门禁失败则报错并保持暂停；只改内容的编辑不会自动恢复。retry_job 仅用于人工确认后绕过熔断上限。start 的 options 与原制作台设置同源。",
    drama_rescript_episode: "按章编辑原文后对单集重新改编：重置该集 script/assets/prompts/video/render 作业并按新稿重拆，返回被重置的作业与本集状态。dramaId 只用于回执定位，不参与写入；不会改动其他分集。重新改编会把暂停/已完成的制作恢复为运行（仍不自动放行媒体）；预算或模型门禁失败时报错并保持暂停。",
    drama_restyle_impact: "只读预览更换造型影响的分集与 Clip：targets 默认每页 20 条、最多 100 条，用 cursor 续读；hasVideo/inputOutdated/hasActiveTask 与制作台造型面板同源。lookId 优先按 outfitId/pictureBindingId 精确匹配，省略时按别名解析。",
    drama_restyle_apply: "把造型变更投影到受影响段：默认 restyleSegments=true 只标脏引用段、不提交媒体；submitGeneration 默认 false，只有用户明确授权重新生成视频时才传 true。返回 affectedSegments、跳过计数与 impact 摘要；用 drama_restyle_impact 回读。",
    drama_get_legacy_clips: "只读列出改编前留在画布 H3 节点里的旧 Clip 及其真实生成历史（generation_logs 与画布结果），按当前制作稿段身份排除仍在使用的 Clip。Vn 只编号成功且有视频产物的日志，失败保持无编号；旧 Clip 不与当前段建立归属，不提供设为当前。默认每页 20 条、最多 50 条，用 cursor 续读。",
};

export function studioToolRequest(name: StudioToolName, raw: unknown) {
    const input = studioToolSchemas[name].parse(raw) as Record<string, any>;
    const base = `/drama/${encodeURIComponent(String(input.dramaId))}`;
    switch (name) {
        case "drama_pipeline_status": {
            const query = new URLSearchParams({ segmentJobs: input.segmentJobs ? "1" : "0" });
            if (input.episodeId) query.set("episodeId", input.episodeId);
            if (input.view === "episode_progress") {
                if (!input.episodeId || input.cursor || input.segmentJobs) throw new Error("整集进度需要 episodeId，不能同时分页或展开段明细");
                query.set("view", input.view);
            }
            return { method: "GET" as const, path: `${base}/pipeline/status?${query}` };
        }
        case "drama_pipeline_control": {
            const control = input.control as Record<string, any>;
            const action = String(control.action);
            if (action === "generate_episode") {
                const { action: _, episodeId, ...delivery } = control;
                return { method: "POST" as const, path: `${base}/pipeline/segments/generate`, body: { episodeId, delivery } };
            }
            const suffix = action === "retry_failed" ? "retry-failed" : action === "retry_job" ? "retry-job" : action;
            const { action: _action, ...rest } = control;
            return { method: "POST" as const, path: `${base}/pipeline/${suffix}`, body: rest };
        }
        case "drama_rescript_episode": {
            const { dramaId: _dramaId, ...body } = input;
            return { method: "POST" as const, path: "/drama/pipeline/script/rewrite", body };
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
    const nextRead = name === "drama_restyle_apply"
        ? { tool: "drama_restyle_impact", input: { dramaId, assetId: input.assetId, lookId: input.lookId, groupId: input.groupId, pageSize: 20 } }
        : { tool: "drama_pipeline_status", input: { dramaId, ...(input.control?.action === "generate_episode" ? {episodeId: input.control.episodeId, view: "episode_progress"} : {}) } };
    return { ok: ok !== false, tool: name, dramaId, ...rest, nextRead };
}
