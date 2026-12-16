/** 影策七段机；queued/done 是边界，真正入队的作业阶段是 script/assets/prompts/video/render。 */
export const PIPELINE_STAGES = ["queued", "script", "assets", "prompts", "review", "video", "render", "done"] as const;
export type PipelineStage = (typeof PIPELINE_STAGES)[number];

export type JobKind = "bible" | "plan" | "script" | "assets" | "prompts" | "video" | "render" | "segment_prompt" | "segment_video" | "cast_image";
export type PoolName = "text" | "image" | "video" | "render" | "";
type CostKind = "text" | "image" | "video" | null;

/**
 * 阶段元数据单一真值（对齐影策按 kind 声明式的 stage 集合）。
 * 新增阶段只在此表加一行：入队顺序、前置、池、超时、中文名、预算口径、等待汇总文案全部派生，
 * 不再需要同步改 6 张手写表。段级作业由集级扇出，不进 STAGE_JOBS。
 */
type StageSpec = {
    stage: string;
    kind: JobKind;
    requires: string[];
    pool: PoolName;
    label: string;
    /** 等待汇总用的短名（「等待X完成」），与详细 label 同源一行声明。 */
    shortLabel: string;
    stallMs: number;
    cost: CostKind;
    scope: "drama" | "episode" | "segment" | "display";
};
const STAGE_REGISTRY: StageSpec[] = [
    // 剧目级：没有分集也要先跑圣经与分集规划。
    { stage: "bible", kind: "bible", requires: [], pool: "text", label: "作品圣经", shortLabel: "圣经", stallMs: 20 * 60_000, cost: "text", scope: "drama" },
    { stage: "plan", kind: "plan", requires: ["bible"], pool: "text", label: "分集规划", shortLabel: "分集", stallMs: 30 * 60_000, cost: "text", scope: "drama" },
    // 集级：入队顺序即阶段顺序（review 是闸门、不建作业）。
    { stage: "script", kind: "script", requires: [], pool: "text", label: "改编拆镜", shortLabel: "剧本", stallMs: 45 * 60_000, cost: "text", scope: "episode" },
    { stage: "assets", kind: "assets", requires: ["script"], pool: "image", label: "资产参考图", shortLabel: "参考图", stallMs: 25 * 60_000, cost: "image", scope: "episode" },
    { stage: "prompts", kind: "prompts", requires: ["assets"], pool: "text", label: "整集提示词", shortLabel: "提示词", stallMs: 40 * 60_000, cost: "text", scope: "episode" },
    { stage: "video", kind: "video", requires: ["prompts"], pool: "video", label: "整集视频", shortLabel: "视频", stallMs: 60 * 60_000, cost: "video", scope: "episode" },
    { stage: "render", kind: "render", requires: ["video"], pool: "render", label: "合成成片", shortLabel: "成片", stallMs: 40 * 60_000, cost: null, scope: "episode" },
    // 段级：同段提示词/上一段视频的额外依赖在 QueueIndex 里按 segmentIndex 判定。
    { stage: "segment_prompt", kind: "segment_prompt", requires: ["assets"], pool: "text", label: "视频提示词", shortLabel: "段提示词", stallMs: 15 * 60_000, cost: "text", scope: "segment" },
    { stage: "segment_video", kind: "segment_video", requires: ["prompts"], pool: "video", label: "视频", shortLabel: "段视频", stallMs: 20 * 60_000, cost: "video", scope: "segment" },
    // 展示行：由 assets 派生逐图记录，pool 为空 → dispatch 不领取，避免 UNKNOWN_JOB_KIND。
    { stage: "cast_image", kind: "cast_image", requires: [], pool: "", label: "参考图", shortLabel: "参考图", stallMs: 20 * 60_000, cost: "image", scope: "display" },
];
/** 只读快照：供测试与前端/文档核对阶段元数据完整性，不提供写入口。 */
export const PIPELINE_STAGE_SPECS = STAGE_REGISTRY.map(spec => ({ ...spec, requires: [...spec.requires] }));
const STAGE_BY_KIND = new Map(STAGE_REGISTRY.map(spec => [spec.kind, spec]));
export const DEFAULT_STAGE_STALL_MS = 20 * 60_000;
const DEFAULT_STAGE_SPEC: StageSpec = { stage: "", kind: "script", requires: [], pool: "text", label: "", shortLabel: "", stallMs: DEFAULT_STAGE_STALL_MS, cost: null, scope: "display" };

const specOf = (kind: string): StageSpec => STAGE_BY_KIND.get(kind as JobKind) || DEFAULT_STAGE_SPEC;
/** 预算口径按 kind 单一分派，替代此前 dispatch/applier/recovery 三处重复 if 链。 */
export const costKindOf = (kind: string): CostKind => specOf(kind).cost;

/** 剧目级作业（episodeId=null）：新剧目没有分集也要先跑圣经与分集规划。 */
export const DRAMA_LEVEL_JOBS = STAGE_REGISTRY.filter(spec => spec.scope === "drama")
    .map(spec => ({ stage: spec.stage, kind: spec.kind as "bible" | "plan", requires: spec.requires }));
/** 入队顺序即阶段顺序（review 是闸门、不建作业）。 */
export const STAGE_JOBS = STAGE_REGISTRY.filter(spec => spec.scope === "episode").map(spec => ({ stage: spec.stage, kind: spec.kind }));
/** 每个作业阶段的前置阶段（严格保序；auto 只跳过审批闸门，不跳过真实前置作业）。 */
export const STAGE_REQUIRES: Record<string, string[]> = Object.fromEntries(STAGE_REGISTRY.map(spec => [spec.stage, spec.requires]));
/** 阶段先后顺序（自愈时判断「这个失败是否还挡着后面的作业」）。 */
const STAGE_ORDER = STAGE_REGISTRY.map(spec => String(spec.stage));
export const stageRank = (stage: string) => { const index = STAGE_ORDER.indexOf(String(stage || "")); return index < 0 ? STAGE_ORDER.length : index; };
/** 集级阶段中文名（与段级「段 N · 视频提示词 / 视频」区分粒度）。 */
export const STAGE_LABEL: Record<string, string> = Object.fromEntries(STAGE_REGISTRY.map(spec => [spec.stage, spec.label]));
export const STAGE_SHORT_LABEL: Record<string, string> = Object.fromEntries(STAGE_REGISTRY.map(spec => [spec.stage, spec.shortLabel]));
export const STAGE_STALL_MS: Record<string, number> = Object.fromEntries(STAGE_REGISTRY.map(spec => [spec.stage, spec.stallMs]));
export const POOL_OF_KIND: Record<JobKind, PoolName> = Object.fromEntries(STAGE_REGISTRY.map(spec => [spec.kind, spec.pool])) as Record<JobKind, PoolName>;
/** 池的中文名，等待文案与影策 dramaPoolLabels 对齐。 */
export const POOL_LABEL: Record<PoolName, string> = { text: "文字", image: "参考图", video: "段视频", render: "成片合成", "": "" };

export const MAX_ATTEMPTS = 3;
/** 绝对重试红线：无论外部如何 requeue，attempt 超过此值一律强制终态，防止死循环。 */
export const MAX_ATTEMPTS_HARD = 6;
