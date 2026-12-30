import { z } from "zod";
import { DRAMA_VIDEO_ASPECT_RATIOS, DRAMA_VIDEO_RESOLUTION_TIERS } from "./video-resolution.js";

/** Public pipeline wire contract. HTTP, Web and MCP share these exact validators and paths. */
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
    episodeWindow: z.number().int().nonnegative().optional(),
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

export const startSchema = z.object({
    reviewMode: z.enum(["auto", "sample", "every"]).default("auto"),
    mediaMode: z.enum(["auto", "manual"]).default("auto"),
    options: pipelineOptionsSchema.optional(),
    // 用户在制作台亲手点名的集：plan 对这些集放宽「老集不自动编排」闸门。
    episodes: z.array(z.string().min(1)).optional(),
}).strict();

export const rewritePromptsSchema = z.object({ episodeId: z.string().min(1), segments: z.array(z.number().int().nonnegative()).optional(), dramaId: z.string().min(1).optional() }).strict();
export const rewriteScriptSchema = z.object({
    episodeId: z.string().min(1),
    instruction: z.string().optional(),
    model: z.string().optional(),
    options: z.record(z.unknown()).optional(),
    // 对 ambiguous 共享资产的明确身份选择：{ "prop:九州妖域图": { decision: "new" } }
    sharedAssetDecisions: z.record(z.object({
        decision: z.enum(["new", "reuse"]),
        sharedAssetId: z.string().min(1).nullable().optional(),
        evidence: z.string().min(1).optional(),
    }).strict()).optional(),
    dramaId: z.string().min(1).optional(),
}).strict();

export const revokeSchema = z.object({ episodeId: z.string().min(1) }).strict();
export const approveSchema = revokeSchema.extend({ kind: z.enum(["content", "sample"]).optional(),
    expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(), operationId: z.string().min(1).max(128).optional() });
const jobIdSchema = z.object({ jobId: z.string().min(1) }).strict();
export const manualStopSchema = jobIdSchema.extend({ stopVersion: z.string().regex(/^[a-f0-9]{64}$/).optional() });
export const manualRetrySchema = jobIdSchema.extend({ retryVersion: z.string().regex(/^[a-f0-9]{64}$/).optional() });
export const releaseSchema = z.object({ target: z.enum(["assets", "episodes", "all"]).default("all") }).strict();

export const deliverySchema = z.object({
    operationId: z.string().uuid(),
    model: z.string().trim().min(1).optional(),
    resolution: z.enum(DRAMA_VIDEO_RESOLUTION_TIERS).optional(),
    aspectRatio: z.enum(DRAMA_VIDEO_ASPECT_RATIOS).optional(),
    forceRegenerate: z.boolean().default(false),
    executionOnly: z.boolean().optional().describe("Use saved inputs; no background writing or LLM routing."),
}).strict();
export const segmentSelectionSchema = z.object({
    episodeId: z.string().min(1),
    segmentIds: z.array(z.string().min(1)).min(1),
    manualSavedInput: z.literal(true).optional(),
    dialogueRepair: z.object({taskId:z.string().min(1),evidenceToken:z.string().regex(/^[a-f0-9]{64}$/)}).strict().optional(),
}).strict();
export const episodeDeliverySchema = z.object({ episodeId: z.string().min(1), delivery: deliverySchema }).strict();
export const generateSegmentsSchema = z.union([segmentSelectionSchema, episodeDeliverySchema]);
export const resumeSchema = z.object({ scope: z.enum(["current", "drama"]).default("current") }).strict();
export const emptyPipelineSchema = z.object({}).strict();
export const optionsSchema = z.object({ options: pipelineOptionsSchema }).strict();
export const versionedApproveSchema = approveSchema.required({ kind: true, expectedFingerprint: true, operationId: true });
export const versionedRetrySchema = manualRetrySchema.required({ retryVersion: true });

export const pipelineRoutes = {
    start: { suffix: "start", schema: startSchema },
    options: { suffix: "options", schema: optionsSchema },
    pause: { suffix: "pause", schema: emptyPipelineSchema },
    resume: { suffix: "resume", schema: resumeSchema },
    approve: { suffix: "approve", schema: approveSchema },
    revoke: { suffix: "revoke", schema: revokeSchema },
    release: { suffix: "release", schema: releaseSchema },
    retry_failed: { suffix: "retry-failed", schema: emptyPipelineSchema },
    retry_job: { suffix: "retry-job", schema: manualRetrySchema },
    cancel_job: { suffix: "cancel-job", schema: manualStopSchema },
    generate_segments: { suffix: "segments/generate", schema: generateSegmentsSchema },
} as const;
export type PipelineAction = keyof typeof pipelineRoutes;
export type PipelineOptions = z.input<typeof pipelineOptionsSchema>;
export type PipelineActionInput<A extends PipelineAction> = z.input<(typeof pipelineRoutes)[A]["schema"]>;
export type PipelineStartInput = z.input<typeof startSchema>;
export type PipelineDelivery = z.input<typeof deliverySchema>;
export type VersionedApproval = z.input<typeof versionedApproveSchema>;
export type PipelineRewriteScript = z.input<typeof rewriteScriptSchema>;

export function pipelineRoute(action: PipelineAction, dramaId?: string): string {
    return `/drama/${dramaId === undefined ? ":dramaId" : encodeURIComponent(dramaId)}/pipeline/${pipelineRoutes[action].suffix}`;
}
export const PIPELINE_STATUS_SUFFIX = "/pipeline/status";
export const PIPELINE_REWRITE_SCRIPT_PATH = "/drama/pipeline/script/rewrite";
export const PIPELINE_REWRITE_PROMPTS_PATH = "/drama/pipeline/prompts/rewrite";
export function pipelineStatusPath(dramaId: string, query?: { segmentJobs?: boolean; episodeId?: string; view?: "episode_progress" | "episode_cost"; history?: boolean }) {
    const params = new URLSearchParams();
    if (query?.segmentJobs !== undefined) params.set("segmentJobs", query.segmentJobs ? "1" : "0");
    if (query?.episodeId) params.set("episodeId", query.episodeId);
    if (query?.view) params.set("view", query.view);
    if (query?.history) params.set("history", "1");
    return `/drama/${encodeURIComponent(dramaId)}${PIPELINE_STATUS_SUFFIX}${params.size ? "?" + params : ""}`;
}
/** Typed request construction; authority and validation remain at the HTTP boundary. */
export function pipelineRequest<A extends PipelineAction>(dramaId: string, action: A, body: PipelineActionInput<A>) {
    return { method: "POST" as const, path: pipelineRoute(action, dramaId), body };
}

/** The MCP action union is a projection of the wire contract, not independent schemas. */
export const pipelineControlSchema = z.discriminatedUnion("action", [
    deliverySchema.extend({ action: z.literal("generate_episode"), episodeId: episodeDeliverySchema.shape.episodeId }),
    segmentSelectionSchema.extend({ action: z.literal("generate_segments") }),
    startSchema.extend({ action: z.literal("start") }),
    emptyPipelineSchema.extend({ action: z.literal("pause") }),
    resumeSchema.extend({ action: z.literal("resume") }),
    versionedApproveSchema.extend({ action: z.literal("approve") }),
    revokeSchema.extend({ action: z.literal("revoke") }),
    releaseSchema.extend({ action: z.literal("release") }),
    emptyPipelineSchema.extend({ action: z.literal("retry_failed") }),
    versionedRetrySchema.extend({ action: z.literal("retry_job") }),
    manualStopSchema.extend({ action: z.literal("cancel_job") }),
    optionsSchema.extend({ action: z.literal("options") }),
    rewritePromptsSchema.omit({ dramaId: true }).extend({ action: z.literal("rewrite_prompts") }),
]);
export function pipelineControlRequest(dramaId: string, input: z.input<typeof pipelineControlSchema>) {
    const control = pipelineControlSchema.parse(input);
    if (control.action === "generate_episode") {
        const { action: _, episodeId, ...delivery } = control;
        return pipelineRequest(dramaId, "generate_segments", { episodeId, delivery });
    }
    if (control.action === "rewrite_prompts") {
        const { action: _, ...body } = control;
        return { method: "POST" as const, path: PIPELINE_REWRITE_PROMPTS_PATH, body: { ...body, dramaId } };
    }
    const { action, ...body } = control;
    // Each arm of the union is derived from the corresponding route schema.
    return { method: "POST" as const, path: pipelineRoute(action, dramaId), body };
}

/** Script candidate review is deliberately separate from video review. */
export const scriptReviewDecisionSchema = z.object({
    operationId: z.string().trim().min(1),
    reviewToken: z.string().regex(/^[a-f0-9]{64}$/),
    decision: z.enum(["apply", "decline"]),
}).strict();
export const SCRIPT_REVIEW_SUFFIX = "/script-proposal-review/:jobId";
export const scriptReviewTargetSchema = z.object({ episodeId: z.string().min(1), jobId: z.string().min(1) }).strict();
export const scriptReviewResolveSchema = scriptReviewTargetSchema.merge(scriptReviewDecisionSchema);
export function scriptProposalReviewPath(episodeId: string, jobId: string) {
    return `/drama/episodes/${encodeURIComponent(episodeId)}/script-proposal-review/${encodeURIComponent(jobId)}`;
}
export type ScriptReviewDecisionInput = z.input<typeof scriptReviewDecisionSchema>;
export type ScriptProposalReview = {
    ok: boolean; episodeId: string; jobId: string; operationId: string; reviewToken: string;
    candidate: { text: string; synopsis: string; hook?: string; cliffhanger?: string };
    current: { fullPlot: string; synopsis: string };
};
export type ReviewReceipt = { operationId: string; dramaId: string; episodeId: string; kind: "content" | "sample";
    fingerprint: string; segments: Record<string, string>; approvedAt: string; revokedAt?: string | null };

/** Backend owns readiness. UI consumes a projection of this exact DTO. */
export type PromptReadiness = "ready" | "writing" | "queued" | "missing" | "stale" | "failed" | "unverifiable";
export type ReviewSegment = {
    segmentId: string; number: number; clipId?: string; nodeId?: string;
    promptState: PromptReadiness; hasSavedPrompt: boolean; contentFingerprint?: string;
    issues: Array<{ code: string; message: string; severity: "blocking" | "warning" }>;
};
export type EpisodeReadiness = {
    episodeId: string; contentFingerprint: string | null; total: number;
    counts: Record<PromptReadiness, number>; segments: ReviewSegment[];
    ready: boolean;
};
export type ReviewProjection = EpisodeReadiness & {
    review: { state: "not_required" | "not_ready" | "pending" | "approved" | "changed" | "unverifiable";
        required: boolean; action: "none" | "approve_content" | "approve_sample"; approvedFingerprint?: string;
        sampleWaiting?: boolean; blockingSegmentIds: string[]; expectedFingerprint?: string };
};
/** UI only needs counts, segments and review. Keep optional legacy display fields. */
export type EpisodeReviewReadiness = Pick<ReviewProjection, "total" | "review"> & {
    counts: Pick<EpisodeReadiness["counts"], "ready"> & Partial<EpisodeReadiness["counts"]>;
    segments: Array<Pick<ReviewSegment, "segmentId" | "number" | "promptState" | "issues">>;
};
export const PIPELINE_API_CONTRACT_VERSION = 1;
