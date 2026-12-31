import { z } from "zod";
import { productionSourceFieldsSchema, assertProductionSourceFields } from "./production-source-fields.js";
import { directorRunStartFields, validateDirectorRunScope, canonicalProduction, activeProductionEditSchema, productionPublishSchema, productionRestoreSchema, productionOperationSchema, productionPreflightSchema, productionSceneEntries, type ProductionOperation } from "./production-contract.js";
import { productionReadQuery, productionSourceSectionSchema, productionWriteReceipt } from "./production-read.js";
import { productionOwnerPath, productionReceiptPath, PRODUCTION_EDIT_SUFFIX, PRODUCTION_PUBLISH_SUFFIX, PRODUCTION_RESTORE_SUFFIX, PRODUCTION_PREFLIGHT_SUFFIX } from "./production-owner.js";
import { planStoryboardWriteOps } from "./chapter-storyboard.js";
import { auditSegment, planLinePatches, selectSegments, extractClipDialogues, sourceLinesForSegment, type LinePatchLineInput } from "./production-lines.js";
import { productionNumbering } from "./production-numbering.js";
import { createHash } from "node:crypto";
export { productionOwnerPath } from "./production-owner.js";

const owner = { kind: z.enum(["episode", "canvas"]), id: z.string().min(1) };
const identity = z.object(owner).strict();
const stage = z.enum(["script", "shots", "director"]);
const run = identity.extend({ runId: z.string().min(1) });
const batchRead = run.extend({ view: z.enum(["summary", "full"]).default("summary") });
const version = identity.extend({ version: z.number().int().min(1) });
const runRead = version.extend({ view: z.enum(["summary", "full"]).default("summary") });
const readSnapshot = { snapshot: z.enum(["draft", "published"]).default("draft"), ifRevision: z.number().int().nonnegative().optional() };
const sourceRead = z.object({ ...owner, ...readSnapshot, sourceSection: productionSourceSectionSchema.optional(), sourceSections: z.array(productionSourceSectionSchema).min(1).max(8).optional(), fields: productionSourceFieldsSchema, targetIds: z.array(z.string().min(1)).optional(), pageSize: z.number().int().min(1).max(50).default(20), chunkBytes: z.number().int().min(1).max(65536).optional(), cursor: z.string().optional(), ifChanged: z.string().regex(/^[a-f0-9]{64}$/i).optional(), includeRefreshes: z.boolean().default(false) }).strict();
const artifactIndexRead = z.object({ ...owner, ...readSnapshot, targetIds: z.array(z.string().min(1)).optional(), pageSize: z.number().int().min(1).max(50).default(20), cursor: z.string().optional() }).strict();
const artifactRead = z.object({ ...owner, ...readSnapshot, targetId: z.string().min(1), chunkBytes: z.number().int().min(1).max(65536).default(32768), cursor: z.string().optional() }).strict();
const versionSourceRead = z.object({ kind: owner.kind, id: owner.id, version: z.number().int().min(1), snapshot: z.enum(["draft", "published"]).default("published"), sourceSection: sourceRead.shape.sourceSection, fields: sourceRead.shape.fields, targetIds: sourceRead.shape.targetIds, pageSize: sourceRead.shape.pageSize, chunkBytes: sourceRead.shape.chunkBytes, cursor: sourceRead.shape.cursor }).strict();
const versionArtifactIndexRead = z.object({ kind: owner.kind, id: owner.id, version: z.number().int().min(1), snapshot: z.enum(["draft", "published"]).default("published"), targetIds: artifactIndexRead.shape.targetIds, pageSize: artifactIndexRead.shape.pageSize, cursor: artifactIndexRead.shape.cursor }).strict();
const versionArtifactRead = z.object({ kind: owner.kind, id: owner.id, version: z.number().int().min(1), snapshot: z.enum(["draft", "published"]).default("published"), targetId: artifactRead.shape.targetId, chunkBytes: artifactRead.shape.chunkBytes, cursor: artifactRead.shape.cursor }).strict();
const workbenchRead = z.object({ ...owner, ...readSnapshot, targetId: z.string().min(1).optional(),
    targetName: z.string().trim().min(1).optional().describe("按页面显示名称定位单个 Subject/Shot/Clip；与 targetId、编号参数二选一，歧义时改用稳定 ID"),
    clipNumber: z.number().int().positive().optional().describe("当前制作页 Clip 编号，从 1 开始，不能从 ID 后缀或 H3 节点下标推导"),
    shotNumber: z.number().int().positive().optional().describe("全片镜头编号，从 1 开始"),
    shotInClip: z.number().int().positive().optional().describe("配合 clipNumber 定位 Clip 内第几镜，从 1 开始"),
    view: z.enum(["subject_workbench", "shot_workbench", "clip_workbench"]), includeContext: z.boolean().default(false), includeRuntime: z.boolean().default(false), chunkBytes: z.number().int().min(1).max(65536).default(32768), cursor: z.string().optional() }).strict();
const edit = activeProductionEditSchema.omit({ orchestrationIntentHash: true, workspaceClipBases: true }).extend(owner).strict();
/** shotInputs 定点补丁工具：只改镜头输入字段，走 production_edit 的 patch_shot_inputs 操作。 */
const patchShotInputs = z.object({
    ...owner,
    operationId: z.string().min(1),
    expectedRevision: z.number().int().min(0).optional().describe("可省略；省略时不做基线比较"),
    patch: z.record(z.record(z.unknown())).describe("shotId → 要修改/删除的输入字段。值 null 删除该字段。常用于 sceneAssetId、keyframePolicy、keyframeAssetId。"),
}).strict();
/** 场景级写镜：beats 沿用改编草案结构，不接受调用方手拼 ops。 */
const storyboardScene = z.object({
    sceneKey: z.string().optional(),
    sceneName: z.string().optional(),
    environmentId: z.string().min(1),
    sourceSceneId: z.string().min(1).optional(),
    beats: z.array(z.record(z.string(), z.unknown())).min(1),
}).strict();
const authoredStoryboardLine = z.object({
    speaker: z.string().trim().min(1), text: z.string().min(1).refine(text => Boolean(text.trim()), "对白不能为空"),
    voiceover: z.boolean().optional(), delivery: z.string().optional(),
    localStartFrame: z.number().int().nonnegative(), localEndFrame: z.number().int().positive(),
}).strict();
const authoredStoryboardBeat = z.object({
    title: z.string().trim().min(1), visual: z.string().optional(), action: z.string().optional(),
    seconds: z.number().finite().positive().max(15), shotSize: z.string().optional(),
    camera: z.string().optional(), cameraDetails: z.object({
        description: z.string().min(1), framing: z.enum(["EWS","WS","FS","MS","MCU","CU","ECU"]),
        editorial_reason: z.string().min(1), lens_mm: z.number().positive(), sensor_basis: z.string().min(1),
        shutter_angle: z.number().positive().max(360),
    }).strict().optional(),
    imagePrompt: z.string().optional(), videoPrompt: z.string().optional(), audio: z.string().optional(),
    dialogue: z.string().optional(), speaker: z.string().optional(), dialogues: z.array(authoredStoryboardLine).max(32).optional(),
    sourceQuote: z.string().optional(), characterIds: z.array(z.string().min(1)).optional(),
    offscreenCharacterIds: z.array(z.string().min(1)).optional(), propIds: z.array(z.string().min(1)).optional(),
    sceneId: z.string().min(1).optional(),
}).strict();
const storyboardWrite = z.object({
    ...owner,
    chapterId: z.string().min(1),
    scene: storyboardScene,
    operationId: z.string().min(1),
    expectedRevision: z.number().int().nonnegative(),
    fps: z.number().int().positive().optional(),
    timingPolicy: z.literal("authored").optional().describe("当前 Agent 自主创作必须使用 authored：保留镜头时长及顺序、动作、原文对白；对白多句支持 dialogues[{speaker,text,localStartFrame,localEndFrame,voiceover?,delivery?}]。缺项或超出 4–15s 返回修改原因，绝不自动压缩或拆镜。不传兼容旧自动草案装箱。"),
    executionMode: z.enum(["T2VA","I2VA","FL2VA","L2VA","Ref2VA"]).optional(),
    pacing: z.enum(["rapid", "fast", "standard", "relaxed", "slow"]).optional().describe("节奏档位（平均秒数见 pacingRules）：beats.seconds 经 ShotMs 按该档硬夹；省略按 relaxed（与制作台拆镜默认一致）"),
    dialogueMode: z.enum(["dense", "standard", "sparse", "custom"]).optional().describe("对白密度档；影响台词撑长镜头的拟合。省略按 standard"),
    clipSeconds: z.number().positive().max(15).optional(),
    clipIds: z.array(z.string().min(1)).optional().describe("已有场次原有的 Clip ID 顺序；重建该场时必须与现有集合一致（后端 SCENE_STORYBOARD_SEGMENTS）"),
    clipCount: z.number().int().positive().max(30).optional().describe("目标 Clip 段数；省略时取 clipIds 长度。仅调整分组，不压缩镜头或台词；无法安全分组时明确拒绝"),
    mode: z.enum(["replace", "rebuild"]).default("replace").describe("replace=只换镜并保留该场原 Clip 集合；rebuild=整场重建（可改分段数，代价是该场原镜头与 Clip 记录被替换）"),
    dryRun: z.boolean().default(false),
}).strict();
type StoryboardWriteInput = z.infer<typeof storyboardWrite>;
/** 与制作台改编共用同一装箱/诊断路径；调用方只给 beats，不接触 Clip 分区与整条替换规则。 */
function planStoryboardWrite(input: StoryboardWriteInput) {
    const authored = input.timingPolicy === "authored";
    if (authored) authoredStoryboardBeat.array().parse(input.scene.beats);
    else if (input.scene.beats.some(beat => ["dialogues", "audio", "cameraDetails"].some(field => Object.hasOwn(beat, field))))
        throw new Error("AUTHORED_STORYBOARD_POLICY: 多句/画外音、原始摄影参数或声音需使用 timingPolicy=authored，避免丢失创作内容");
    return planStoryboardWriteOps({
        chapterId: input.chapterId,
        scene: { ...input.scene, ...(authored ? { sceneKey: input.scene.sourceSceneId || input.scene.environmentId } : {}) } as Parameters<typeof planStoryboardWriteOps>[0]["scene"],
        fps: input.fps,
        timingPolicy: input.timingPolicy,
        executionMode: input.executionMode,
        clipSeconds: input.clipSeconds,
        pacing: input.pacing,
        dialogueMode: input.dialogueMode,
        sceneId: input.scene.sourceSceneId,
        opType: input.mode === "rebuild" ? "rebuild_director_scene_storyboard" : "replace_director_scene_storyboard",
        clipIds: input.clipIds,
        clipCount: input.clipCount,
        fitClipCount: input.clipCount ?? input.clipIds?.length,
    });
}
const productionLinePatchLineSchema = z.object({
    shotId: z.string().min(1),
    kind: z.enum(["spoken", "os"]).describe("spoken=出声台词（dialogues）；os=内心独白/OS（utterances voiceover:true）"),
    speakerName: z.string().trim().min(1).optional().describe("os 必填；须与该 shot 现有 dialogues 的 speaker 写法对齐（speakerSubjectId 对不上会被后端拒，只传 speakerName）"),
    oldText: z.string().min(1).optional().describe("spoken 必填，须在该 shot dialogues 中唯一命中（0 命中 MISS、多命中 AMBIGUOUS 均拒写该条）"),
    newText: z.string().min(1),
    localStartFrame: z.number().int().nonnegative().optional().describe("os 必填，须满足 0<=start<end<=该 shot duration_frames"),
    localEndFrame: z.number().int().positive().optional(),
    alsoPatchFields: z.array(z.string().min(1)).optional().describe("spoken 同步替换的复述字段，默认含 sourceQuote/videoPrompt/action；替换后全字段旧词计数必须为 0 才继续"),
}).strict().superRefine((value, ctx) => {
    if (value.kind === "spoken" && !value.oldText) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["oldText"], message: "spoken 须传 oldText" });
    if (value.kind === "os" && (value.localStartFrame === undefined || value.localEndFrame === undefined)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["localStartFrame"], message: "os 须传 localStartFrame/localEndFrame" });
});
const productionAuditLinesSchema = z.object({
    ...owner,
    clipNumbers: z.array(z.number().int().positive()).min(1).optional().describe("当前制作页 Clip 编号（1 基），与 segmentIds 二选一或并集；都空=全部段"),
    segmentIds: z.array(z.string().min(1)).min(1).optional(),
    oldText: z.string().min(1).optional().describe("可选：新旧关键句计数口径（旧词应为已归零、新词应在源稿与 Clip 全在）"),
    newText: z.string().min(1).optional(),
}).strict();
const productionPatchLinesSchema = z.object({
    ...owner,
    operationId: z.string().min(1),
    expectedRevision: z.number().int().nonnegative().describe("源稿基线 revision，不符标 REVISION_CONFLICT 拒写不覆盖"),
    lines: z.array(productionLinePatchLineSchema).min(1).max(100),
    dryRun: z.boolean().default(false).describe("true 只回逐段命中表（HIT/MISS/AMBIGUOUS、计数、revision）零写入"),
}).strict();
export const productionToolSchemas = {
    production_preflight: productionPreflightSchema.extend(owner).extend({ view: z.enum(["summary", "diagnostics", "targets"]).default("summary"), pageSize: z.number().int().positive().max(50).default(20), cursor: z.string().optional(), chunkBytes: z.number().int().positive().max(65536).optional() }).strict(),
    production_get: z.object({ ...owner, ...readSnapshot, view: z.enum(["summary", "numbering", "checkout"]).default("summary"), targetIds: z.array(z.string().min(1)).min(1).optional(), chunkBytes: z.number().int().min(1).max(65536).optional(), pageSize: z.number().int().min(1).max(50).optional(), cursor: z.string().optional(),
        // MCP 读摘要默认不带生成回执列表（几十 KB 噪音）；需要时显式传 true。
        includeRefreshes: z.boolean().default(false) }).strict(),
    production_get_source: sourceRead,
    production_get_artifact_index: artifactIndexRead,
    production_get_artifact: artifactRead,
    production_get_workbench: workbenchRead,
    production_get_readiness: identity.extend({ source: z.enum(["draft", "published"]).optional(), snapshot: z.enum(["draft", "published"]).optional().describe("与 source 同义；其他制作读取统一使用该名称，二者二选一，省略均为 draft"), view: z.enum(["summary", "targets", "identity_suggestions"]).default("summary"), targetIds: z.array(z.string().min(1)).min(1).optional().describe("只返回指定目标；使用 readiness 的完整目标 ID，如 segment:CLIP1"), pageSize: z.number().int().positive().max(50).default(20), cursor: z.string().optional() }),
    production_start_run: identity.extend({...directorRunStartFields,version:directorRunStartFields.version.removeDefault().optional(),inputBasis:directorRunStartFields.inputBasis.removeDefault().optional(),scope:directorRunStartFields.scope.removeDefault().optional()}),
    production_get_batch: batchRead, production_pause_run: run, production_resume_run: run,
    production_retire_run: run.extend({ reason: z.string().trim().min(8).max(400) }),
    production_list_versions: identity,
    production_get_version: version.extend(readSnapshot).strict(),
    production_get_version_source: versionSourceRead,
    production_get_version_artifact_index: versionArtifactIndexRead,
    production_get_version_artifact: versionArtifactRead,
    production_preview_impact: identity.extend({ stage }),
    production_edit: edit,
    production_patch_shot_inputs: patchShotInputs,
    production_audit_lines: productionAuditLinesSchema,
    production_patch_lines: productionPatchLinesSchema,
    production_write_storyboard: storyboardWrite,
    production_publish: productionPublishSchema.extend(owner),
    production_restore: productionRestoreSchema.extend(owner).strict(),
    production_get_operation_receipt: identity.extend({ operationId: z.string().min(1) }),
    production_sync_clips: identity,
    production_get_run: runRead,
    production_export_markdown: identity.extend({ stage, version: z.number().int().min(1).optional() }),
    production_handoff: identity.extend({ action:z.enum(["history","preview"]), baselineId:z.string().optional(), captions:z.boolean().optional() }),
};
export type ProductionToolName = keyof typeof productionToolSchemas;
export const productionToolNames = Object.keys(productionToolSchemas) as ProductionToolName[];
export const isProductionTool = (name: string): name is ProductionToolName => Object.hasOwn(productionToolSchemas, name);
export const productionToolDescriptions: Record<ProductionToolName, string> = {
    production_preflight: "按 kind/id/action 只读预检，不提交媒体。generationReady 表示全通过；batch.status=ready/partial/blocked/empty。默认摘要，view=diagnostics 或 targets 可用 cursor 分页（20–50 条）及 chunkBytes 分块。request 按 action：edit/publish 需 operationId/expectedRevision；generate 需 runId/idempotencyKey/expectedRevision/targets。identityPicturePreview 区分未落点、可补绑和已绑段。",
    production_get: "按 kind/id 读取制作摘要，canvasId 是 Backend 实际绑定的画布 projectId（null 表示未绑定），canvasRevision 与制作 revision 独立；view=numbering 按页读取 1 基 Clip/Shot 编号与稳定 ID。view=checkout 一次取分集剧本、资产、分镜、实际正文/图序、选片及 promptBasis；targetIds 限定段，chunkBytes/cursor 分块。整批 production_edit 传每段 expectedPromptBasis 和 editOnly:true，只保存。分区另用 source/artifact/workbench 读取",
    production_get_source: "读取 sourceSection，或 sourceSections 批量最多 8 段（shots/segments/script_scenes/settings 等）。单段默认 20 条、上限 50，cursor/targetIds/chunkBytes 分页分块。多段返回完整内容/counts，超限改读单段。fields 只选顶层字段，返回 partialSource/sourceFields/稳定 ID/缺失字段，不能用于整稿替换。story_beats 可读未拆镜钩子；script/keyframes/keyframe_reviews/settings 为制作正文，其余为导演源稿。v2 shots 返回 targetClipMappings（Shot→Segment），正式返修通过 production_edit 用稳定 Shot ID，Backend 重解析当前映射。",
    production_get_artifact_index: "分页读取轻量产物目录，不含提示词和引用；默认每页 20 条，最多 50 条。",
    production_get_artifact: "按 targetId 分块读取正式编译提示词及引用绑定；Picture 编号对应本产物引用列表。Clip 应用时若画布参考顺序不同，Backend 按绑定身份同步重编号。使用 cursor 读完并核对 sha256。",
    production_get_workbench: "读取 Subject、Shot 或 Clip。优先 1 基页面编号（clipNumber；Shot 用 clipNumber+shotInClip 或 shotNumber）；勿猜 ID 后缀/index。targetId、targetName、编号三选一；同名要求稳定 ID。回读 ID 后操作。默认 32 KiB 正文，cursor 续读；includeContext=true 附连续性/解析，includeRuntime=true 附画布 Prompt/基线/引用/状态。audio_bindings 为正式音频，audioRuntime 为通过节点和 storageKey 核实的映射；referenceBindingId 与 authoredBindingId 不互换。Subject entityNodeSource 给真实 projectId/nodeId。快速查状态用 artifact_index。",
    production_get_readiness: "读取就绪摘要和 firstBlockedTarget（准确 Segment ID/缺项）。先用 production_prepare_targets 解决缺 H3 落点，回读绑定后再写词。source/snapshot 二选一，默认 draft。view=targets（20–50 条、cursor）；view=identity_suggestions 只读 draft，targetIds 限定完整目标 ID。选中建议原样传 apply_director_identity_picture_suggestions；可先 production_preflight(action=edit)。",
    production_start_run: "仅执行已授权目标。Agent 创作使用 executionOnly=true、scope=selected；冻结画布输入，拒绝缺项和隐式文字调用。普通 scope=all_ready 可补全就绪目标。inputBasis=published 使用指定发布稿。返回预检与批次回执，完整快照用 production_get_batch(view=full)。保存、审核、发布不授权生成。",
    production_get_batch: "按 kind/id/runId 读取固定生产范围、状态与任务 ID。默认返回紧凑摘要；传 view: \"full\" 读取完整执行快照、逐目标诊断与运行参数。",
    production_pause_run: "先用 production_get_batch 按原 kind/id/runId 核对批次；已结束的批次不能暂停。在途任务会完成后停在边界，不取消已提交任务。",
    production_resume_run: "先用 production_get_batch 核对状态；仅继续可恢复的原 kind/id/runId，复用原快照和任务，不自动重生成失败任务。",
    production_retire_run: "结束已暂停或待审核的 kind/id/runId，释放其未执行目标；必须提供原因。仅当批次没有在途或状态未知的任务时接受，已完成任务和媒体保留。",
    production_list_versions: "列出 kind/id 的历史发布版本。",
    production_get_version: "只读取 kind/id/version 历史摘要。snapshot 默认 draft；三个 production_get_version_* 详情工具默认 published，需要同一版本口径时显式传相同 snapshot。历史源稿、产物目录、单个提示词和工作台内容使用对应的 production_get_version_* 工具。",
    production_get_version_source: "读取指定历史版本的 sourceSection；fields 可定向选择顶层字段，保留稳定 ID 与部分读取标记；分页和分块沿用原契约。",
    production_get_version_artifact_index: "分页读取指定历史版本的轻量产物目录，不含提示词和引用。",
    production_get_version_artifact: "按 targetId 分块读取历史正式编译提示词及引用绑定；Picture 编号对应该产物引用列表。Clip 应用时若画布参考顺序不同，Backend 按绑定身份同步重编号。使用 cursor 读完并核对 sha256。",
    production_preview_impact: "按 kind/id/stage 预览发布影响，不提交媒体。",
    production_edit: "原子编辑正式 v2 制作稿。当前 Agent 主导初始化、分镜或提示词须 agentAuthored:true、editOnly:true、当前 expectedRevision；冻结自动创作，未收敛旧任务拒写。其他编辑可省略 expectedRevision，提交事务合并字段；完整 set_director_production 只接受最新完整稿。字段白名单见 production_get_contract.patchFields；Shot camera/performance 深合并，数组、null、标量替换；提示词不得泄露内部 ID（对白、可见文字按契约豁免）。replace_director_clip_storyboard 默认完整 segment/shots/shotInputs，已有镜头局部改用 patch:true。edit_director_shot 带 shotId 插入已有 Clip，不带则新建（shot 或 shots[]），anchorShotId 后插入否则追加；segment.id 可省略、mode 可覆盖；中插 Clip 校验时长和连续性。可同批 repartition_director_clips，只有 shot_ids 完全一致沿用原 Clip ID。回读新 Segment/H3 落点，缺绑定用 production_prepare_targets。replace_director_scene_storyboard 保留原 Clip 集合，改变段数用 rebuild 或 repartition。删除 Clip 最后一镜须 delete_director_clip（一次一段，当前 expectedCanvasRevision）。set_director_clip_prompt 可只传 shotId；批量改镜和完整正文同一 ops；checkout 后用 expectedPromptBasis 逐段校验，冲突整批回滚。reverse_sync_director_prompt 仅可唯一定位 SourceMap 时回写；采用编译正文用 adoptCompiledPrompts（Clip targetId），否则保留人工正文。音频用 audio_bindings；历史选片传精确 generationLogId 或 taskId。",
    production_audit_lines: "只读台词对账：逐段比对源稿 shots（dialogues[].text 与 utterance_refs[voiceover 区分出声/OS]）与正式 Clip 语义正文中的 <d>[Chinese]…</d>（完整标签提取）。逐段回 consistent、新旧关键句（oldText/newText）在源稿与 Clip 的出现次数；不一致给出差句与定位（shotId/segmentId）。零写入，不改库。",
    production_patch_lines: "源稿原子补丁：只改源稿台词真值，不直写正式 Clip。spoken 走 patch_director_source(dialogues+sourceQuote/videoPrompt/action 同句复述一并替换，替换后全字段旧词计数须为 0）；os 走 set_director_shot_utterances（voiceover:true，只传 speakerName，同 shot 已有出声行在同一 utterances 数组原样带回不覆盖）。dryRun 只回命中表零写入；任一条 MISS/多命中则整批拒写；expectedRevision 不符标 REVISION_CONFLICT。sourceSaved=true 表示源稿已保存，不要重放；若同时修改对应正式 Clip 正文，在一次 production_edit 中提交源稿修改与 set_director_clip_prompt。",
    production_patch_shot_inputs: "定点改 shotInputs，null 删除；不改源稿。换正式场景用 production_edit 的 set_segment_scene_reference，须当前 revision。",
    production_write_storyboard: "按已登记场次一次写入全部镜头；dryRun=true 只返回预演。当前 Agent 传 timingPolicy=authored，无后台文本模型、无生成授权。beats 用 title/visual/action/seconds/shotSize/camera/cameraDetails/imagePrompt/videoPrompt/audio/sourceQuote/characterIds/offscreenCharacterIds/propIds/sceneId；单句 speaker/dialogue，多句 dialogues[{speaker,text,localStartFrame,localEndFrame,voiceover?,delivery?}]；身份用稳定 ID，不按名称推断。镜头帧数和对白原样保留，4–15 秒无法安全装箱则拒；不传 timingPolicy 兼容旧自动改编。replace 保留原 Clip 集合，rebuild 可调整段数。最后为受影响 Clip 写完整正文。",
    production_publish: "按 kind/id 发布指定制作阶段；保留 operationId、expectedRevision，返回短回执。",
    production_restore: "按 kind/id 恢复历史版本为草稿；保留 operationId 和 expectedRevision，不修改历史快照。",
    production_get_operation_receipt: "按明确制作 owner 和原 operationId 查询已提交的历史回执；只读，found=false 不代表允许用新 ID 重发。",
    production_sync_clips: "同步 kind/id 当前发布 Clip 输入，不提交媒体；相同输入、绑定和顺序不推进版本。",
    production_get_run: "读取 kind/id 指定发布版本的制作运行。默认返回状态、目标和任务摘要；传 view: \"full\" 读取完整运行参数与执行快照。",
    production_export_markdown: "按 kind/id/stage 导出指定或当前发布版本的制作文档。",
    production_handoff: "分集剪映交付历史/预检（只读）；按 baselineId 核对增量，下载用 canvas episode handoff。",
};

export function productionToolRequest(name: ProductionToolName, raw: unknown) {
    const parsed = name === "production_start_run"
        ? productionToolSchemas.production_start_run.superRefine(validateDirectorRunScope).parse(raw)
        : productionToolSchemas[name].parse(raw);
    const { kind, id, ...input } = parsed as typeof parsed & Record<string, any>;
    const base = productionOwnerPath({ kind, id });
    const get = (path: string) => ({ method: "GET" as const, path });
    const post = (path: string, body: unknown) => ({ method: "POST" as const, path, body });
    switch (name) {
        case "production_handoff": {
            if(kind!=="episode") throw new Error("剪映交付仅支持稳定分集 ID");
            if(input.action==="history") return get(base+"/jianying/deliveries");
            return post(base+"/jianying/delivery-preview",{...(input.baselineId?{baselineId:input.baselineId}:{}),...(input.captions!==undefined?{captions:input.captions}:{})});
        }
        case "production_get": return get(base + productionReadQuery({ ...input, ...(input.view === "numbering" ? { pageSize: input.pageSize || 20 } : {}) }));
        case "production_get_source": return get(base + productionReadQuery({ ...input, view: "source" }));
        case "production_get_artifact_index": return get(base + productionReadQuery({ ...input, view: "artifact_index" }));
        case "production_get_artifact": return get(base + productionReadQuery({ ...input, view: "artifacts", targetIds: [input.targetId] }));
        case "production_get_workbench": return get(base + productionReadQuery({ ...input, ...(input.targetId ? { targetIds: [input.targetId] } : {}) }));
        case "production_get_readiness": {
            if (input.source !== undefined && input.snapshot !== undefined) throw new Error("READINESS_SNAPSHOT_CONFLICT: source 与 snapshot 二选一");
            const query = new URLSearchParams({ source: input.source ?? input.snapshot ?? "draft", view: input.view, pageSize: String(input.pageSize), ...(input.cursor ? { cursor: input.cursor } : {}) });
            for (const id of input.targetIds ?? []) query.append("targetIds", id);
            return get(base + `/readiness?${query}`);
        }
        case "production_preflight": return post(base + PRODUCTION_PREFLIGHT_SUFFIX, { action: input.action, request: input.request });
        case "production_start_run": return post(base + "/runs", input);
        case "production_get_batch": {
            const query = new URLSearchParams();
            if (input.view === "full") query.set("view","inputs");
            return get(`${base}/batches/${encodeURIComponent(input.runId)}${query.size ? "?"+query : ""}`);
        }
        case "production_pause_run": return post(`${base}/batches/${encodeURIComponent(input.runId)}/pause`, {});
        case "production_resume_run": return post(`${base}/batches/${encodeURIComponent(input.runId)}/resume`, {});
        case "production_retire_run": return post(`${base}/batches/${encodeURIComponent(input.runId)}/retire`, { reason: input.reason });
        case "production_list_versions": return get(base + "/versions");
        case "production_get_version": return get(`${base}/versions/${input.version}${productionReadQuery({ ...input, view: "summary" })}`);
        case "production_get_version_source": return get(`${base}/versions/${input.version}${productionReadQuery({ ...input, view: "source" })}`);
        case "production_get_version_artifact_index": return get(`${base}/versions/${input.version}${productionReadQuery({ ...input, view: "artifact_index" })}`);
        case "production_get_version_artifact": return get(`${base}/versions/${input.version}${productionReadQuery({ ...input, view: "artifacts", targetIds: [input.targetId] })}`);
        case "production_preview_impact": return get(`${base}/impact?stage=${input.stage}`);
        case "production_audit_lines":
        case "production_patch_lines":
            throw new Error(`${name} 由 executeProductionTool 本地编排执行（读源稿与画布，按需原子写入源稿），不直连后端路由`);
        case "production_edit": return post(base + PRODUCTION_EDIT_SUFFIX, input);
        case "production_patch_shot_inputs": {
            const { kind: _kind, id: _id, operationId, expectedRevision, patch } = input as { kind: string; id: string; operationId: string; expectedRevision?: number; patch: Record<string, Record<string, unknown>> };
            return post(base + PRODUCTION_EDIT_SUFFIX, {
                operationId,
                ...(expectedRevision === undefined ? {} : { expectedRevision }),
                ops: [{ type: "patch_shot_inputs", patch }],
            });
        }
        case "production_write_storyboard": {
            if (input.dryRun) throw new Error("STORYBOARD_WRITE_DRYRUN_LOCAL: dryRun 由调用层直接返回 preview，不发起写入");
            const planned = planStoryboardWrite(input as StoryboardWriteInput);
            return post(base + PRODUCTION_EDIT_SUFFIX, { operationId: input.operationId, expectedRevision: input.expectedRevision, ops: planned.ops,
                ...(input.timingPolicy === "authored" ? { editOnly: true, ...(input.kind === "episode" ? { agentAuthored: true } : {}) } : {}) });
        }
        case "production_publish": return post(base + PRODUCTION_PUBLISH_SUFFIX, input);
        case "production_restore": return post(base + PRODUCTION_RESTORE_SUFFIX, input);
        case "production_get_operation_receipt": return get(productionReceiptPath(base, input.operationId));
        case "production_sync_clips": return post(base + "/sync-clips", {});
        case "production_get_run": return get(`${base}/runs/${input.version}`);
        case "production_export_markdown": return get(`${base}/export?stage=${input.stage}${input.version ? `&version=${input.version}` : ""}`);
    }
}

function projectPreflight(response: any, input: { kind: string; id: string; action: string; request: unknown; view: "summary" | "diagnostics" | "targets"; pageSize: number; cursor?: string; chunkBytes?: number }) {
    const source = response?.preflight;
    if (!source || typeof source !== "object") return response;
    const requestHash = createHash("sha256").update(JSON.stringify(input.request)).digest("hex");
    const revision = source.revision ?? source.canvasRevision ?? null;
    const contentHash = createHash("sha256").update(JSON.stringify([source.diagnostics, source.readyTargets, source.blockedTargets, source.warnings])).digest("hex");
    const binding = { kind: input.kind, id: input.id, action: input.action, revision, requestHash, contentHash, view: input.view, pageSize: input.pageSize };
    const decode = () => {
        if (!input.cursor) return { offset: 0, chunkIndex: null as number | null, byteOffset: 0 };
        try {
            const parsed = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8"));
            if (JSON.stringify(parsed.binding) !== JSON.stringify(binding)) throw new Error("READ_CURSOR_EXPIRED: 制作请求或诊断版本已变化，请重新读取");
            return { offset: Number(parsed.offset || 0), chunkIndex: parsed.chunkIndex == null ? null : Number(parsed.chunkIndex), byteOffset: Number(parsed.byteOffset || 0) };
        } catch (error) { if (error instanceof Error && error.message.startsWith("READ_CURSOR_EXPIRED")) throw error; throw new Error("INVALID_CURSOR"); }
    };
    const encode = (value: { offset?: number; chunkIndex?: number; byteOffset?: number }) => Buffer.from(JSON.stringify({ binding, ...value })).toString("base64url");
    if (input.view === "summary") {
        const { diagnostics = [], readyTargets = [], blockedTargets = [], warnings = [], ...meta } = source;
        return { ...response, preflight: { ...meta, view: "summary", counts: { diagnostics: diagnostics.length, readyTargets: readyTargets.length, blockedTargets: blockedTargets.length, warnings: warnings.length }, nextRead: { tool: "production_preflight", input: { kind: input.kind, id: input.id, action: input.action, request: input.request, view: blockedTargets.length || warnings.length ? "targets" : "diagnostics", pageSize: 20 } } } };
    }
    const list = input.view === "targets" ? [...(source.readyTargets || []).map((targetId: string) => ({ targetId, status: "ready" })), ...(source.blockedTargets || []).map((item: any) => ({ ...item, status: "blocked" })), ...(source.warnings || []).map((item: any) => ({ ...item, status: "warning" }))] : (source.diagnostics || []);
    const position = decode();
    if (position.chunkIndex !== null) {
        if (!input.chunkBytes) throw new Error("分块续读必须继续提供 chunkBytes");
        const value = JSON.stringify(list[position.chunkIndex]);
        const bytes = Buffer.from(value, "utf8");
        if (position.byteOffset > bytes.length) throw new Error("INVALID_CURSOR");
        if (position.byteOffset < bytes.length && (bytes[position.byteOffset] & 0xc0) === 0x80) throw new Error("INVALID_CURSOR");
        let end = Math.min(bytes.length, position.byteOffset + input.chunkBytes);
        while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
        if (end === position.byteOffset && end < bytes.length) throw new Error("CHUNK_TOO_SMALL");
        const nextCursor = end < bytes.length ? encode({ chunkIndex: position.chunkIndex, byteOffset: end }) : position.offset + 1 < list.length ? encode({ offset: position.offset + 1 }) : null;
        return { ...response, preflight: { ...metaPreflight(source), view: input.view, diagnosticChunk: { index: position.chunkIndex, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length, offset: position.byteOffset, text: bytes.subarray(position.byteOffset, end).toString("utf8"), nextCursor } } };
    }
    const items: unknown[] = [];
    let nextOffset = position.offset;
    while (nextOffset < list.length && items.length < input.pageSize) {
        const item = list[nextOffset];
        const itemChars = JSON.stringify(item).length;
        if (itemChars > 90000) break;
        const candidate = [...items, item];
        if (JSON.stringify(candidate).length > 90000 && items.length) break;
        items.push(item);
        nextOffset++;
    }
    const oversized = nextOffset < list.length && JSON.stringify(list[nextOffset]).length > 90000;
    const nextCursor = oversized
        ? encode({ chunkIndex: nextOffset, byteOffset: 0 })
        : nextOffset < list.length ? encode({ offset: nextOffset }) : null;
    return { ...response, preflight: { ...metaPreflight(source), view: input.view, items, total: list.length, nextCursor,
        ...(oversized ? { chunkBytes: 32768, chunkRead: "继续调用 production_preflight，传 view、cursor 和 chunkBytes:32768" } : {}) } };
}

function metaPreflight(source: Record<string, any>) {
    const { diagnostics, readyTargets, blockedTargets, warnings, ...meta } = source;
    return meta;
}

function productionBatchSummary(value: unknown): unknown {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const envelope = value as Record<string, any>;
    const batch = envelope.run;
    if (!batch || typeof batch !== "object" || Array.isArray(batch)) return value;
    const snapshot = batch.executionSnapshot && typeof batch.executionSnapshot === "object" ? batch.executionSnapshot : undefined;
    const plan = batch.plan && typeof batch.plan === "object" ? batch.plan : undefined;
    return {
        ...envelope,
        run: {
            runId: batch.runId,
            episodeId: batch.episodeId,
            version: batch.version,
            sourceRevision: batch.sourceRevision,
            idempotencyKey: batch.idempotencyKey,
            status: batch.status,
            targets: batch.targets,
            submitted: Array.isArray(batch.submitted) ? batch.submitted.map((item: Record<string, any>) => ({
                kind: item.kind, id: item.id, taskId: item.taskId, status: item.status,
            })) : batch.submitted,
            error: batch.error,
            pauseRequested: batch.pauseRequested,
            createdAt: batch.createdAt,
            updatedAt: batch.updatedAt,
            plan: plan ? {
                changedSceneCount: plan.changedSceneIds?.length,
                affectedShotCount: plan.affectedShotIds?.length,
                imageShotCount: plan.imageShotIds?.length,
                clipGroupCount: plan.clipGroupIds?.length,
                missingAssetNodeCount: plan.missingAssetNodeIds?.length,
                assetCount: plan.assetIds?.length,
            } : undefined,
            executionSnapshot: snapshot ? {
                schemaVersion: snapshot.schemaVersion,
                inputBasis: snapshot.inputBasis,
                canvasId: snapshot.canvasId,
                canvasRevision: snapshot.canvasRevision,
                planHash: snapshot.planHash,
                targetCount: Array.isArray(snapshot.targets) ? snapshot.targets.length : undefined,
                blockedTargetCount: Array.isArray(snapshot.blockedTargets) ? snapshot.blockedTargets.length : undefined,
                warningCount: Array.isArray(snapshot.warnings) ? snapshot.warnings.length : undefined,
            } : batch.executionSnapshot,
        },
    };
}


// ---- 台词单数据源治理：本地编排（读源稿+读画布 → 纯计划 → 写源稿/编译）----
type LinesApi = { get(path: string): Promise<unknown>; post(path: string, body: unknown): Promise<unknown>; getCanvasProject?(projectId: string): Promise<Record<string, unknown>> };

function linesBase(kind: string, id: string) { return productionOwnerPath({ kind: kind as "episode" | "canvas", id }); }

function orchestrationIntent(tool: string, input: unknown) {
    return createHash("sha256").update(canonicalProduction({ version: 1, tool, input })).digest("hex");
}

async function orchestrationReceipt(api: LinesApi, input: { kind: string; id: string; operationId: string }, intentHash: string) {
    const base = linesBase(input.kind, input.id);
    const receipt: any = await api.get(productionReceiptPath(base, input.operationId) + `?intentHash=${intentHash}`);
    if (!receipt?.found) return undefined;
    if (receipt.production?.replayed !== true || !Number.isInteger(receipt.production.revision)) {
        throw new Error("ORCHESTRATION_RECEIPT_UNAVAILABLE: 未收到绑定原请求的回执，不重新提交");
    }
    return { ok: true, production: receipt.production, replayed: true };
}

async function readLinesSource(api: LinesApi, kind: string, id: string) {
    const base = linesBase(kind, id);
    const view: any = await api.get(base + productionReadQuery({ view: "source", snapshot: "draft", sourceSections: ["shots", "segments", "utterances"], pageSize: 50 }));
    const sources = view?.sources || view?.production?.sources || {};
    const single = view?.source;
    const source = sources.shots || sources.segments ? { shots: sources.shots || [], segments: sources.segments || [], utterances: sources.utterances || [] }
        : (view?.production?.draft?.director?.source || view?.production?.source || single || {});
    return { source: source as Record<string, any>, revision: Number(view?.revision ?? view?.production?.revision ?? 0) };
}

function clipPromptOf(segment: Record<string, any>): string | undefined {
    return typeof segment.prompt === "string" ? segment.prompt : undefined;
}

async function readLinesClips(api: LinesApi, kind: string, id: string, source: Record<string, any>, segmentIds: string[]) {
    // 画布 projectId：kind=canvas 时 id 即画布项目 id；kind=episode 时 id 是 episode id，
    // 需先由 production 摘要取 projectId（后端 production.episodeInfo.canvasId）。
    let projectId = kind === "canvas" ? id : "";
    if (!projectId) {
        const summary: any = await api.get(linesBase(kind, id) + productionReadQuery({ view: "summary", snapshot: "draft" }));
        projectId = String(summary?.projectId || summary?.production?.projectId || "");
    }
    const byTarget = new Map<string, { nodeId: string; prompt: string }>();
    if (!projectId || !api.getCanvasProject) return { projectId, byTarget };
    try {
        const project: any = await api.getCanvasProject(projectId);
        for (const node of (project.nodes || []) as any[]) {
            for (const segment of (((node.metadata || {}).segments || []) as any[])) {
                const targetId = String(segment.productionClipProjection?.targetId || "");
                if (targetId && segmentIds.includes(targetId)) byTarget.set(targetId, { nodeId: String(node.id), prompt: clipPromptOf(segment) ?? "" });
            }
        }
    } catch { /* 读不到画布时逐段标 clipUnavailable，不冒充一致 */ }
    return { projectId, byTarget };
}

async function buildLinesAudit(api: LinesApi, input: { kind: string; id: string; clipNumbers?: number[]; segmentIds?: string[]; oldText?: string; newText?: string }) {
    const { source, revision } = await readLinesSource(api, input.kind, input.id);
    const selected = selectSegments(source, input);
    const numbering = productionNumbering(source);
    const clipNumberOf = new Map(numbering.clips.map((c: any) => [String(c.segmentId), c.clipNumber]));
    const { byTarget, projectId } = await readLinesClips(api, input.kind, input.id, source, selected.map((s: any) => String(s.id)));
    const segments = selected.map((segment: any) => {
        const clip = byTarget.get(String(segment.id));
        const audit = auditSegment({ segment, clipNumber: clipNumberOf.get(String(segment.id)) ?? null, source, clipPrompt: clip?.prompt, oldText: input.oldText, newText: input.newText });
        return { ...audit, ...(clip ? { nodeId: clip.nodeId } : { clipUnavailable: true }) };
    });
    return { source, revision, projectId, segments, consistent: segments.length > 0 && segments.every((s: any) => s.consistent) };
}

/** A continuation cannot be combined with another snapshot. Keep the caller's exact selector
 * (including a historical version), but drop reuse hints that could hide the new first page. */
export class ProductionReadRestartError extends Error {
    readonly code = "READ_CURSOR_EXPIRED";
    readonly nextActions;
    readonly details;
    constructor(tool: ProductionToolName, raw: unknown, cause: Error & { details?: Record<string, unknown> }) {
        const { cursor, ifRevision, ifChanged, ...input } = productionToolSchemas[tool].parse(raw) as Record<string, unknown>;
        const message = "丢弃此前该范围的页或分块；用原筛选从第一页重新读取，只拼接新游标返回的数据。";
        super(`READ_CURSOR_EXPIRED: ${message}`, { cause });
        this.nextActions = [{ action: "refresh", message, tool, input }];
        this.details = { ...(typeof cause.details?.currentRevision === "number" ? { currentRevision: cause.details.currentRevision } : {}), discardPartial: true };
    }
}

export async function executeProductionTool(api: LinesApi, name: ProductionToolName, raw: unknown) {
    if (name === "production_audit_lines") {
        const input = productionToolSchemas.production_audit_lines.parse(raw);
        const audit = await buildLinesAudit(api, input);
        return { ok: true, tool: name, readOnly: true, kind: input.kind, id: input.id, revision: audit.revision, projectId: audit.projectId || undefined, consistent: audit.consistent, segments: audit.segments };
    }
    if (name === "production_patch_lines") {
        const input = productionToolSchemas.production_patch_lines.parse(raw);
        const live = await readLinesSource(api, input.kind, input.id);
        // Preserve the hash of already-saved source-only edits across this schema retirement.
        const orchestrationIntentHash = orchestrationIntent(name, { ...input, compileAndApply: false });
        const replay = !input.dryRun && input.expectedRevision !== live.revision
            ? await orchestrationReceipt(api, input, orchestrationIntentHash) : undefined;
        const revision = replay ? input.expectedRevision : live.revision;
        let hitTable: Array<Record<string, unknown>>;
        let source = live.source;
        let editResult: any;
        if (replay) {
            source = replay.production.draft?.director?.source || {};
            hitTable = input.lines.map((line, index) => ({ index, shotId: line.shotId, kind: line.kind, status: "replayed", revision }));
            editResult = replay;
        } else {
            if (input.expectedRevision !== revision) {
                return { ok: true, tool: name, dryRun: input.dryRun, applied: false, status: "REVISION_CONFLICT", expectedRevision: input.expectedRevision, actualRevision: revision, revisionBefore: revision, lines: (input.lines as LinePatchLineInput[]).map((line, index) => ({ index, shotId: line.shotId, kind: line.kind, hit: "MISS", status: "rejected", reason: "REVISION_CONFLICT" })) };
            }
            const planned = planLinePatches(source, input.lines as LinePatchLineInput[]);
            hitTable = planned.map((row) => ({ index: row.index, shotId: row.shotId, kind: row.kind, hit: row.hit, status: row.status, reason: row.reason, fieldCounts: row.fieldCounts, revision }));
            if (input.dryRun) {
                return { ok: true, tool: name, dryRun: true, applied: false, revisionBefore: revision, revision, lines: hitTable };
            }
            const ops: Array<Record<string, unknown>> = [];
            for (const row of planned) {
                if (row.status !== "planned") continue;
                if (row.kind === "spoken" && row.sourcePatch) ops.push({ type: "patch_director_source", entity: "shot", id: row.shotId, patch: row.sourcePatch });
                else if (row.kind === "os" && row.utterances) ops.push({ type: "set_director_shot_utterances", shotId: row.shotId, utterances: row.utterances });
            }
            if (!ops.length || planned.some(row => row.status === "rejected")) {
                return { ok: true, tool: name, dryRun: false, applied: false, sourceSaved: false, status: "rejected", revisionBefore: revision, revision, lines: hitTable };
            }
            editResult = await api.post(linesBase(input.kind, input.id) + PRODUCTION_EDIT_SUFFIX, { operationId: input.operationId, expectedRevision: input.expectedRevision, orchestrationIntentHash, ops });
        }
        const revisionAfter = editResult?.production?.revision ?? editResult?.revision;
        if (!Number.isInteger(revisionAfter) || revisionAfter <= revision) {
            throw new Error(`PRODUCTION_WRITE_UNVERIFIED: 未取得写入回执；用同一 operationId=${input.operationId} 重试，勿换 ID`);
        }
        const receipt = productionWriteReceipt(editResult, { tool: name, input: raw as Record<string, any> });
        const targetSegmentIds = (Array.isArray(source.segments) ? source.segments : [])
            .filter((segment: any) => Array.isArray(segment.shot_ids) && input.lines.some(line => segment.shot_ids.includes(line.shotId)))
            .map((segment: any) => String(segment.id));
        const result = {
            ok: true, tool: name, dryRun: false, sourceSaved: true, operationId: input.operationId,
            ...(replay ? { replayed: true } : {}),
            revisionBefore: revision, revision: revisionAfter, revisionAfter, targetSegmentIds, lines: hitTable, editReceipt: receipt,
        };
        // A replay verifies the original persisted record, not a later edit of the same Shot.
        const after = replay ? { revision: revisionAfter, source } : await readLinesSource(api, input.kind, input.id).catch(() => undefined);
        if (!after || after.revision !== revisionAfter) {
            return { ...result, applied: false, status: "source_unverified", sourceLayerOk: false };
        }
        const sourceLayerOk = input.lines.every(line => {
            const lines = sourceLinesForSegment(after.source, { shot_ids: [line.shotId] });
            return lines.some(current => current.kind === line.kind && current.text === line.newText.trim())
                && (!line.oldText || !lines.some(current => current.kind === line.kind && current.text === line.oldText?.trim()));
        });
        if (!sourceLayerOk) return { ...result, applied: false, status: "mismatch", sourceLayerOk };
        return { ...result, applied: true, status: "applied", sourceLayerOk };
    }
    // 写镜在本地完成「读现有 Clip → 定分段 → 组 ops」后再提交；其余工具原样透传。
    let preparedInput: unknown = raw;
    let storyboardIntentHash: string | undefined;
    // 写镜的 dryRun 只做本地预演：与真写共用同一份 ops/preview，区别只在是否 POST。
    if (name === "production_write_storyboard") {
        const parsed = productionToolSchemas.production_write_storyboard.parse(raw) as StoryboardWriteInput;
        const input: StoryboardWriteInput = { ...parsed };
        if (!parsed.dryRun) storyboardIntentHash = orchestrationIntent(name, parsed);
        // 同后端 replace_director_scene_storyboard 使用相同的剧本场次归属。
        // 多分区读返回 sources；读取失败不能假装这是无 Clip 的新场次。
        if (input.timingPolicy === "authored" || (input.mode !== "rebuild" && !input.clipIds?.length)) {
            const sceneId = String(input.scene.sourceSceneId || input.scene.environmentId || "").trim();
            if (sceneId) {
                const base = productionOwnerPath({ kind: input.kind, id: input.id });
                const view = await api.get(base + productionReadQuery({
                    view: "source", snapshot: "draft", sourceSections: ["segments", "shots", "script_scenes", "context"],
                })) as any;
                const projection = view?.production ?? view;
                if (projection?.revision !== input.expectedRevision) {
                    const replay = storyboardIntentHash ? await orchestrationReceipt(api, input, storyboardIntentHash) : undefined;
                    if (replay) return productionWriteReceipt(replay, { tool: name, input });
                    throw new Error("REVISION_CONFLICT: 制作稿已更新，请读取当前版本后重新规划");
                }
                const effective=projection?.directingRules;
                if(effective?.formal){
                    input.pacing=effective.settings.Pacing;
                    input.dialogueMode=effective.settings.Dialogue;
                }
                const parts = projection?.sources;
                const source = parts ? { ...parts.context, ...parts } : projection?.source ?? projection?.draft?.director?.source;
                if (!Array.isArray(source?.shots) || !Array.isArray(source?.segments) || !Array.isArray(source?.script_scenes)) {
                    throw new Error("SCENE_STORYBOARD_SOURCE_UNAVAILABLE: 无法读取当前场次的镜头与 Clip，未生成替换计划");
                }
                const scene = productionSceneEntries(source).find(entry => entry.id === sceneId);
                if (!scene) throw new Error(`SCENE_STORYBOARD_SCENE_NOT_FOUND: 剧本场次未登记：${sceneId}；先用 production_edit(editOnly:true,agentAuthored:true) 初始化并登记环境与剧本场次`);
                if (input.timingPolicy === "authored") {
                    const fps = Number(source.fps_num ?? 24) / Number(source.fps_den ?? 1);
                    if (!Number.isInteger(fps) || fps < 1 || (input.fps !== undefined && input.fps !== fps))
                        throw new Error("AUTHORED_STORYBOARD_FPS: 使用当前正式稿的整数帧率，不可改变已有时间基准");
                    input.fps = fps;
                    if (scene.environmentId !== input.scene.environmentId) throw new Error("AUTHORED_STORYBOARD_ENVIRONMENT: 场次环境必须与正式登记一致");
                }
                const shotIds = new Set(scene.shotIds);
                const owned = source.segments.filter((segment: any) =>
                    Array.isArray(segment.shot_ids) && segment.shot_ids.some((id: string) => shotIds.has(id)));
                if (input.mode !== "rebuild" && owned.some((segment: any) => segment.shot_ids.some((id: string) => !shotIds.has(id)))) {
                    throw new Error("SCENE_STORYBOARD_SCOPE: 场次 Clip 跨场次");
                }
                if (owned.length && input.mode !== "rebuild") {
                    if (input.clipCount && input.clipCount !== owned.length) throw new Error("SCENE_STORYBOARD_SEGMENTS: 替换须保留原 Clip 数，调整分组请使用 repartition_director_clips");
                    if (!input.clipIds?.length) input.clipIds = owned.map((segment: any) => String(segment.id));
                }
            }
        }
        if (input.dryRun) {
            const planned = planStoryboardWrite(input);
            return {
                ok: true,
                dryRun: true,
                tool: name,
                preview: planned.preview,
                diagnostics: planned.diagnostics,
                ops: planned.ops.map(op => ({ type: op.type, sceneId: op.sceneId, shots: op.shots.length, segments: op.segments.length })),
            };
        }
        preparedInput = input;
    }
    const request = productionToolRequest(name, preparedInput);
    // 超时/热重载/会话失效都不是业务失败：写操作按 operationId 幂等，可直接重放一次；
    // 真正失败时把「用同一 operationId 查回执」这条恢复路径写进错误，避免调用方换 ID 重发。
    const transient = /timed out|timeout|BACKEND_RELOADING|session is no longer available|ECONNRESET|socket hang up|连接超时/i;
    const callWithRetry = async <T>(fn: () => Promise<T>): Promise<T> => {
        try {
            return await fn();
        } catch (error) {
            const first = error instanceof Error ? error.message : String(error);
            if (!transient.test(first)) throw error;
            await new Promise(resolve => setTimeout(resolve, 1500));
            try {
                return await fn();
            } catch (retryError) {
                const second = retryError instanceof Error ? retryError.message : String(retryError);
                throw new Error(`PRODUCTION_TRANSIENT_UNRESOLVED: 首次失败(${first})；重试仍失败(${second})。写操作按 operationId=${(raw as Record<string, any>)?.operationId ?? "-"} 幂等，请用同一 operationId 查回执，不要换 ID 重发`);
            }
        }
    };
    const result = request.method === "GET"
        ? assertProductionSourceFields(await callWithRetry(() => api.get(request.path)).catch(error => {
            if (error instanceof Error && (error as { code?: string }).code === "READ_CURSOR_EXPIRED" && (raw as Record<string, unknown>)?.cursor) {
                throw new ProductionReadRestartError(name, raw, error);
            }
            throw error;
        }), raw as Record<string, unknown>)
        : await callWithRetry(() => api.post(request.path, storyboardIntentHash
            ? { ...(request.body as Record<string, unknown>), orchestrationIntentHash: storyboardIntentHash }
            : request.body));
    if(name==="production_handoff"&&(raw as Record<string,unknown>)?.action==="preview"){
        const value=result as Record<string,any>;
        const preflight=value.preview||{};
        return {ok:value.ok,revision:value.revision,preflightRevision:value.preflightRevision,summary:value.summary,
            subtitleChanged:value.subtitleChanged,addedMediaBytes:value.addedMediaBytes,warnings:value.warnings,
            ...(value.manifest?{episodeId:value.manifest.episodeId}:{}),
            preview:{totalSegments:preflight.totalSegments,availableSegments:preflight.availableSegments,missingSegments:preflight.missingSegments,staleSegments:preflight.staleSegments,captionCount:preflight.captionCount,mediaBytes:preflight.mediaBytes,
                ...(preflight.subtitleReport?{subtitleReport:Object.fromEntries(Object.entries(preflight.subtitleReport).filter(([key])=>key!=="lines"))}:{})},
            changes:Array.isArray(value.changes)?value.changes.filter((row:any)=>row.kind!=="unchanged"||row.subtitleChanged||row.reordered||row.inputOutdated).map((row:any)=>({targetId:row.targetId,kind:row.kind,material:row.material,durationDeltaMs:row.durationDeltaMs,reordered:row.reordered,subtitleChanged:row.subtitleChanged,warnings:row.warnings})):[]};
    }
    if (name === "production_preflight") {
        const input = productionToolSchemas.production_preflight.parse(raw);
        return projectPreflight(result, { ...input, action: input.action, request: input.request });
    }
    // 写工具一律只回操作投影（契约要求）：写镜与准备目标都走同一类写端点，返回结构含完整 production，
    // 此前漏登记导致把后端完整响应（写镜实测一次 239,651 字符）原样交给模型。
    if (name === "production_get_operation_receipt") {
        const receipt = result as Record<string, any>;
        return receipt.found ? { ...productionWriteReceipt(receipt, { tool: name, input: raw as Record<string, any> }), found: true } : receipt;
    }
    const projected = ["production_edit", "production_patch_shot_inputs", "production_publish", "production_restore", "production_sync_clips", "production_write_storyboard", "production_prepare_targets"].includes(name)
        ? productionWriteReceipt(result, { tool: name, input: raw as Record<string, any> }) : result;
    if (["production_start_run","production_pause_run","production_resume_run"].includes(name) || (["production_get_batch", "production_get_run"].includes(name) && (raw as Record<string, any>)?.view !== "full")) return productionBatchSummary(projected);
    return projected;
}
