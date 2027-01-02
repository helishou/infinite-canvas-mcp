import { summarizeBatchPreflight } from "../../canvas/generation-contract.js";
import { modelCatalogReadSchema } from "../../runtime/model-catalog.js";
import { validateH3Edit } from "../../canvas/edit-validation.js";
import { H3_PARAM_KEYS } from "./runtime-params.js";
import type { AgentCanvasNode, McpToolHandler, PluginMcpContext, PluginMcpModule, PluginMcpToolWire } from "../../server/plugin-mcp.js";
import { H3_PLUGIN_VERSION } from "./version.js";
import { normalizeH3GenerationSettings, normalizePlannedSegment, validateVideoPlan, type H3PlannedSegment } from "./video-plan.js";
import { REFERENCE_ROLES, authoredPromptForWrite, compileReferenceSubmission, inferReferenceRole, referenceBindingsOf, referenceCatalogOf, resolveCharacterGroupBindings, assertReferenceCompilation, type ReferenceBinding } from "../../canvas/reference-contract.js";
import { validateH3CharacterGroups } from "../../canvas/character-reference-contract.js";
import { buildCharacterGroupFromExistingNode, buildLookReplacementRefs } from "./character-groups.js";
import { mergeStoryboardInput, writeStoryboardPrompt } from "./storyboard-write.js";
import { aspectRatioOf, buildStoryboardAsset, findStoryboardAsset, listStoryboardGroups, matchesAspectRatio, parseAspectRatio, readNodeImage, resolveStoryboardGroupSlots } from "./storyboard-slots.js";
import { canvasReferenceAssetsPath, canvasReferenceAnalysisPath, referenceAnalysisSchema } from "../../canvas/collaboration-api.js";
import { createHash, randomUUID } from "node:crypto";
import { H3_RUNTIME_SEGMENT_FIELDS } from "../../canvas/runtime-fields.js";
import { protectedClipFields, withFieldEntry } from "../../drama/field-authority.js";
import { H3_LIST_MODELS_TOOL, H3_GET_CLIP_TOOL, H3_GET_CLIP_RUNTIME_TOOL, H3_GET_CLIP_PROMPT_TOOL, H3_GET_CLIP_REFERENCES_TOOL, H3_UPDATE_CLIPS_TOOL, H3_PREPARE_CLIP_UPDATES_TOOL, H3_DISCARD_CLIP_UPDATES_TOOL, H3_PREPARE_CLIP_TOOL, H3_SET_VIDEO_MODEL_TOOL, H3_EPISODE_PRERUN_TOOL, CANVAS_REGISTER_ENGINE_MODEL_TOOL } from "./batch-update-tool.js";
import { buildH3SetVideoModelUpdates } from "./model-switch.js";
import { buildNarrativeEditPatch, H3_MAX_EDIT_PREVIEWS, projectNarrativeFields, type H3EditSummary } from "./narrative-edits.js";
import { readPreparedSource, assertPreparedInvariants, selectCompactUpdate, addPreparedPatchPreviews, type PreparedH3Plan } from "./prepared-updates.js";
import { readClipResult } from "./clip-result.js";
import { CONTINUATION_FIELDS, syncContinuationBoundaries } from "./continuation-sync.js";

// H3 片段(节点 metadata.segments 中的元素)
type H3Segment = Record<string, unknown>;

// 与 H3 前端 Settings 面板的可持久化字段保持同一份有序协议；领域字段使用 videoSteps，
// 仅在提交 ComfyUI 时映射为它要求的 steps。


// 节点根级是 H3 面板/新建片段的配置投影；运行状态、结果历史、提示词和参考图不在此列，
// 避免 MCP 更新片段时把后台回写的运行态或用户正在编辑的内容覆盖掉。
const H3_NODE_PROJECTION_KEYS = [
    "minimaxEngine",
    "modelName", "minimaxBaseModel", "textEncoder", "textEncoderType", "textEncoderDevice", "videoVae", "audioVae", "precision",
    "megapixels", "sampler", "scheduler", "videoSteps", "steps", "denoise", "sageAttention", "allowCompile",
    "loraSlots", "loraName", "loraStrength", "reservedVramGb", "runtimeReserveEnabled", "uniBlockSwapEnabled", "uniBlockSwapBlocks", "keepModelCache",
    "latentUpscaleEnabled", "latentUpscaleModel", "latentUpscaleMegapixels", "latentUpscaleAlign", "latentUpscalePrecision",
    "realtimePreviewEnabled", "realtimePreviewLongEdge", "realtimePreviewFrames", "realtimePreviewFps", "realtimePreviewJpegQuality",
    "rtxEnabled", "rtxResizeMode", "rtxScale", "rtxWidth", "rtxHeight", "rtxQuality",
    "faceRefineEnabled", "faceRefineDetector", "faceRefineConfidence", "faceRefineCropFactor", "faceRefineCanvasSize", "faceRefineDenoise", "faceRefineSteps", "faceRefineSampler", "faceRefineScheduler", "faceRefinePasteRegion", "faceRefineMaskDilation", "faceRefineFeather", "faceRefineColourMatch", "faceRefineBlend", "confirmationMode", "seamFaceFadeFrames", "seamColourMatch", "seamAudioCrossfadeMs",
    "slaEnabled", "slaSparsity", "slaBlockSize", "slaMinSequence", "slaDenseLastSteps", "slaProtectAudio", "slaDenseSteps", "slaBackend", "slaDisableFp16Accum", "slaStabilizeMotion",
    "refImageSize", "referenceLongEdge", "mergedWorkflow", "noDub", "noCaption", "audioMode", "audioDenoiseStrength", "strictPromptTags", "referenceVideoPolicy",
] as const;

function nodeProjection(patch: H3Segment): H3Segment {
    const projection: H3Segment = {};
    for (const key of H3_NODE_PROJECTION_KEYS) if (patch[key] !== undefined) projection[key] = patch[key];
    if (patch.modelName !== undefined && patch.minimaxBaseModel === undefined) projection.minimaxBaseModel = patch.modelName;
    return projection;
}

// expectedFields 会经 JSON 跨进程发送到 Backend，值为 undefined 的键会被 JSON.stringify
// 整体剥离，「读取时字段缺失」这条 CAS 基线就会静默丢失（并发新增角色组/绑定无人拦截）。
// 改用已定义的 null 作缺失哨兵；Backend 对 referenceBindings / h3CharacterGroups 归一化回
// undefined 后再比较（见 backend project-ops.ts CAS 循环）。
function expectedFieldValue(value: unknown): unknown {
    return value === undefined ? null : value;
}

function expectedFieldsForSegment(segment: H3Segment) {
    return {
        h3CharacterGroups: expectedFieldValue(segment.h3CharacterGroups),
        referenceBindings: expectedFieldValue(segment.referenceBindings),
    };
}

function assertH3ClipPatch(project: Record<string, unknown>, target: H3Segment, patch: H3Segment, compileAll = false) {
    if (Object.hasOwn(patch, "h3CharacterGroups") || Object.hasOwn(patch, "characterGroups")) throw new Error("角色组必须通过 h3_bind_existing_character_groups 写入");
    if (compileAll || Object.hasOwn(patch, "referenceBindings")) {
        const writesPrompt = typeof patch.prompt === "string";
        const compiled = compileReferenceSubmission(project, { ...target, ...patch }, { strictAuthoredReferences: writesPrompt });
        if (writesPrompt) patch.prompt = authoredPromptForWrite(compiled);
        assertReferenceCompilation(compiled);
    }
}

/** Prepare every target first; the caller persists the operation array exactly once. */
export function buildH3BatchUpdates(project: Record<string, unknown>, node: AgentCanvasNode, rawUpdates: unknown) {
    if (!isH3Node(node)) throw new Error(`节点 ${node.id} 不是 MiniMax H3 节点`);
    if (!Array.isArray(rawUpdates) || !rawUpdates.length || rawUpdates.length > 100) throw new Error("updates 必须包含 1–100 个 Clip 更新");
    const segments = segmentsOf(node);
    const seen = new Set<string>();
    const operations: Array<Record<string, unknown>> = [];
    const entries: Array<{ segmentId: string; segmentIndex: number; updatedFields: string[]; editSummary?: H3EditSummary }> = [];
    const candidates: H3Segment[] = [];
    const previewBudget = { remaining: H3_MAX_EDIT_PREVIEWS };
    const projection: H3Segment = {};
    const protectedFields = new Set<string>([...H3_RUNTIME_SEGMENT_FIELDS, "id", "h3CharacterGroups", "characterGroups", "metadata", "segments", "__proto__", "constructor", "prototype", "audioReferenceMode", "autoVoiceGroupIds", "voiceReferenceNotes"]);
    for (const raw of rawUpdates) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("updates 每项必须为对象");
        const item = raw as Record<string, unknown>;
        const unknown = Object.keys(item).filter(key => !["segmentId", "patch", "edits"].includes(key));
        if (unknown.length) throw new Error(`INVALID_CLIP_FIELD: updates.${unknown[0]} 不属于更新请求字段`);
        const segmentId = item.segmentId;
        if (typeof segmentId !== "string" || !segmentId || seen.has(segmentId)) throw new Error(`segmentId 缺失或重复:${String(segmentId)}`);
        seen.add(segmentId);
        const segmentIndex = segments.findIndex((segment) => segment.id === segmentId);
        if (segmentIndex < 0) throw new Error(`找不到片段:${segmentId}`);
        const target = segments[segmentIndex];
        // Draft edits do not change the runner's persisted runPlan snapshot.
        // Keep runtime fields protected below; editing must not detach an active task.
        if (item.patch !== undefined && (!item.patch || typeof item.patch !== "object" || Array.isArray(item.patch))) throw new Error(`Clip ${segmentId} 的 patch 必须为对象`);
        const suppliedPatch = structuredClone(item.patch || {}) as H3Segment;
        const edited = Object.hasOwn(item, "edits") ? buildNarrativeEditPatch(target, item.edits, suppliedPatch, previewBudget) : undefined;
        const patch: H3Segment = { ...suppliedPatch, ...(edited?.patch || {}) };
        if (!Object.keys(patch).length) throw new Error(`Clip ${segmentId} 要求非空 patch 或 edits`);
        for (const key of Object.keys(patch)) if (protectedFields.has(key)) throw new Error(`批量更新禁止修改 ${key}；运行态由后台维护，角色组使用专用工具`);
        if (Object.hasOwn(patch, "duration") && (typeof patch.duration !== "number" || !Number.isFinite(patch.duration) || patch.duration <= 0)) throw new Error(`Clip ${segmentId} 的 duration 必须为正数`);
        for (const key of ["title", "prompt"]) if (Object.hasOwn(patch, key) && typeof patch[key] !== "string") throw new Error(`Clip ${segmentId} 的 ${key} 必须为字符串`);
        for (const key of ["referenceBindings", "subjects", "timeline"]) if (Object.hasOwn(patch, key) && !Array.isArray(patch[key])) throw new Error(`Clip ${segmentId} 的 ${key} 必须为数组`);
        validateH3Edit(patch);
        // 续接配置（尾帧参考 / Motion Context / 视频续写）是正式 Clip 允许人工编辑的字段：
        // 画布与制作台两侧都能改，重新编译时按三方合并保留人工值（见 mergeDirectorInput）。
        // 编译身份、正文、参考与分镜仍由源稿投影，继续拒绝在画布直接改。
        const projectedField = target.productionClipProjection ? protectedClipFields().find(key => Object.hasOwn(patch, key)) : undefined;
        if (projectedField) throw new Error(withFieldEntry(projectedField, `FORMAL_CLIP_OWNED: 正式 Clip 的 ${projectedField} 由编译投影维护`));
        assertH3ClipPatch(project, target, patch, true);
        operations.push({ type: "update_h3_segment", nodeId: node.id, segmentId, patch });
        entries.push({ segmentId, segmentIndex, updatedFields: Object.keys(patch), ...(edited ? { editSummary: edited.summary } : {}) });
        candidates.push({ ...target, ...patch });
        Object.assign(projection, nodeProjection(patch));
    }
    if (Object.keys(projection).length) operations.push({ type: "update_node", id: node.id, metadata: projection });
    return { operations, entries, candidates };
}

function committedH3Fields(segment: H3Segment, fields: string[]) {
    const values: Record<string, unknown> = {};
    const fieldSummaries: Record<string, { bytes: number; sha256: string }> = {};
    for (const key of fields) {
        const value = segment[key];
        if (value === null || typeof value === "boolean" || typeof value === "number" || (typeof value === "string" && value.length <= 256)) values[key] = value;
        else {
            const serialized = JSON.stringify(value) ?? "undefined";
            fieldSummaries[key] = { bytes: Buffer.byteLength(serialized), sha256: createHash("sha256").update(serialized).digest("hex") };
        }
    }
    return { values, fieldSummaries };
}

const h3ReferenceBindingSchema = {
    type: "object",
    properties: {
        id: { type: "string", minLength: 1 }, assetId: { type: "string", minLength: 1 }, label: { type: "string", minLength: 1 },
        role: { type: "string", enum: [...REFERENCE_ROLES] }, tags: { type: "array", items: { type: "string" } },
        enabled: { type: "boolean" }, usage: { type: "string", enum: ["reference", "first_frame", "last_frame"] },
        retentionLevel: { type: "string", enum: ["fully_preserved", "partially_preserved", "attribute_transfer", "weak_reference"] },
        subjectId: { type: "string" }, storyboardSubjectIds: { type: "array", items: { type: "string" } },
        mediaType: { type: "string", enum: ["image", "video", "audio"] }, url: { type: "string" }, storageKey: { type: "string" },
        mimeType: { type: "string" }, sourceNodeId: { type: "string" }, pictureBindingId: { type: "string" },
        picturePurpose: { type: "array", items: { type: "string" } }, groupId: { type: "string" }, outfitId: { type: "string" },
        resultSelectionPolicy: { type: "object", properties: {
            mode: { type: "string", enum: ["node_selection", "latest_success", "selected_result"] }, resultId: { type: "string" },
        }, required: ["mode"] },
    },
    required: ["id", "assetId", "label", "role", "tags", "enabled", "usage"],
};

// 工具元信息(声明,供 Agent 动态注册)
const TOOLS: PluginMcpToolWire[] = [
    H3_UPDATE_CLIPS_TOOL,
    H3_SET_VIDEO_MODEL_TOOL,
    H3_EPISODE_PRERUN_TOOL,
    CANVAS_REGISTER_ENGINE_MODEL_TOOL,
    H3_PREPARE_CLIP_UPDATES_TOOL,
    H3_DISCARD_CLIP_UPDATES_TOOL,
    H3_PREPARE_CLIP_TOOL,
    H3_LIST_MODELS_TOOL,
    {
        id: "h3_get_node", annotations: { readOnlyHint: true },
        version: "1.3.0",
        name: "H3 读取画布节点",
        description: "按节点 id 读取 MiniMax H3 节点摘要与当前时间线的稳定 Clip ID、顺序和状态；单段提示词、参考与运行参数请用 h3_get_clip 的定向工具读取。",
        inputJsonSchema: { type: "object", properties: { projectId: { type: "string" }, nodeId: { type: "string", description: "画布节点 id" } }, required: ["projectId", "nodeId"] },
    },
    H3_GET_CLIP_TOOL,
    H3_GET_CLIP_PROMPT_TOOL,
    H3_GET_CLIP_REFERENCES_TOOL,
    H3_GET_CLIP_RUNTIME_TOOL,
    {
        id: "h3_run_clip",
        version: "1.4.0",
        name: "H3 运行单段",
        description: "通过 Backend H3 执行器运行指定片段；若目标被原任务占用，先按错误建议查询并等待原任务，不要重复提交。若上一段当前成片有匹配的完整 AV 潜变量，可直接从连续组中段续跑。",
        inputJsonSchema: {
            type: "object",
            properties: {
                expectedPlanHash: { type: "string", description: "本次相同运行范围的 h3_preview_run planHash" },
                idempotencyKey: { type: "string", description: "稳定运行幂等键；未知结果使用原键恢复" },
                nodeId: { type: "string", description: "画布节点 id" },
                projectId: { type: "string", description: "画布项目 id" },
                segmentId: { type: "string", description: "片段稳定 id；优先使用它定位片段" },
                segmentIndex: { type: "integer", description: "兼容旧调用的片段下标；省略则运行首个未完成的片段" },
                endSegmentId: { type: "string", description: "本次运行包含的最后一个 Clip；必须与预检时的取值一致" },
                runFromCurrent: { type: "boolean", description: "是否从所选 Clip 连跑到段末；必须与预检时的取值一致，否则 planHash 不匹配" },
                skipCompleted: { type: "boolean", description: "是否跳过已有结果的 Clip；必须与预检时的取值一致" },
                forceRegenerate: { type: "boolean", description: "强制重新生成（不复用已有成片缓存）；预检传了它，这里也必须传同一个值" },
                params: { type: "object", description: "设置类参数（aspectRatio/megapixels/steps/loraSlots 等）会在运行前自动写回 Clip 保存值，面板随之显示新值；aspectRatio 传裸比例（如 9:16）或完整标签均可，会自动归一" },
            },
            required: ["projectId", "nodeId"],
        },
    },
    {
        id: 'h3_preview_run', version: '1.2.0', name: 'H3 执行预检', annotations: { readOnlyHint: true },
        description: '默认返回批次状态（ready 全通过、partial 部分通过、blocked 全阻断、empty 无待执行目标）及数量；ready=true 仅表示全通过。view=full/diagnostics/reused 分别按页返回 Clip 详情/阻断原因/复用目标。部分通过时，选定可执行段后用新范围预检；提交传同一范围的 expectedPlanHash。',
        inputJsonSchema: { type: 'object', properties: { projectId: { type: 'string' }, nodeId: { type: 'string' }, nodeIds: { type: 'array', items: { type: 'string' } }, segmentId: { type: 'string' }, segmentIds: { type: 'array', maxItems: 200, items: { type: 'string', minLength: 1 } }, endSegmentId: { type: 'string' }, runFromCurrent: { type: 'boolean' }, skipCompleted: { type: 'boolean' }, forceRegenerate: { type: 'boolean' }, params: { type: 'object' }, view: { type: 'string', enum: ['summary', 'full', 'diagnostics', 'reused'] }, pageSize: { type: 'integer', minimum: 1, maximum: 20, default: 10 }, cursor: { type: 'string' } }, required: ['projectId'] },
    },
    {
        id: "h3_get_defaults", annotations: { readOnlyHint: true },
        version: "1.2.0",
        name: "H3 读取默认参数",
        description: "读取 Backend 中保存的 MiniMax H3 默认参数。",
        inputJsonSchema: { type: "object", properties: {} },
    },
    {
        id: "h3_set_defaults",
        version: "1.4.0",
        name: "H3 保存默认参数",
        description: "把 H3 生成参数保存为全局默认参数，新建节点和 MCP 运行共享该配置。",
        inputJsonSchema: { type: "object", properties: { settings: { type: "object" } }, required: ["settings"] },
    },
    {
        id: "h3_reset_defaults",
        version: "1.3.0",
        name: "H3 重置默认参数",
        description: "删除 Backend 中保存的 H3 默认参数。",
        inputJsonSchema: { type: "object", properties: {} },
    },
    {
        id: "h3_apply_video_plan",
        version: "1.6.0",
        name: "H3 应用结构化视频计划",
        description: "把按镜号拆分的结构化中文视频计划写入 H3 节点，并按角色化参考清单生成最终提示词。追加模式可指定锚点 Clip 前后原子插入，多段保持输入顺序。",
        inputJsonSchema: {
            type: "object",
            properties: {
                projectId: { type: "string" },
                nodeId: { type: "string" },
                replaceSegments: { type: "boolean", description: "true 替换整组；false 追加新 Clip（可指定插入锚点）" },
                beforeSegmentId: { type: "string", description: "仅追加模式：把新 Clip 插入此稳定 Clip ID 之前" },
                afterSegmentId: { type: "string", description: "仅追加模式：把新 Clip 插入此稳定 Clip ID 之后" },
                language: { type: "string", enum: ["zh-CN"] },
                segments: { type: "array", minItems: 1, items: { type: "object", properties: {
                    id: { type: "string", minLength: 1, description: "Clip 稳定 id；字段名是 id，不是 segmentId" },
                    duration: { type: "number", exclusiveMinimum: 0 },
                    timeline: { type: "array", minItems: 1, items: { type: "object", properties: {
                        start: { type: "number", minimum: 0 }, end: { type: "number", exclusiveMinimum: 0 },
                        action: { type: "string" }, camera: { type: "string" }, composition: { type: "string" }, effects: { type: "string" },
                    }, required: ["start", "end"] } },
                    sourceShotId: { type: "string" }, title: { type: "string" }, openingState: { type: "string" }, endingState: { type: "string" },
                    subjects: { type: "array", items: { type: "object", properties: {
                        subjectId: { type: "string", minLength: 1 }, name: { type: "string" }, role: { type: "string" },
                    }, required: ["subjectId"] } },
                    references: { type: "array", items: { type: "object", properties: {
                        id: { type: "string" }, assetId: { type: "string" }, nodeId: { type: "string", minLength: 1, description: "参考素材所在的画布节点 ID" },
                        role: { type: "string", enum: [...REFERENCE_ROLES], description: "参考素材职责" }, picturePurpose: { type: "array", items: { type: "string" } },
                        subjectId: { type: "string" }, order: { type: "integer", minimum: 0, description: "参考素材顺序，片段内唯一" },
                        storageKey: { type: "string", minLength: 1, description: "已归档媒体键" }, name: { type: "string", minLength: 1, description: "提示词中使用的参考素材名称" },
                        type: { type: "string", enum: ["image", "video", "audio"] }, url: { type: "string" }, mimeType: { type: "string" },
                    }, required: ["nodeId", "role", "order", "storageKey", "name", "type"] } }, settings: { type: "object" },
                }, required: ["id", "duration", "timeline"] } },
            },
            required: ["projectId", "nodeId", "segments"],
        },
    },
    {
        id: "h3_write_storyboard_prompt",
        version: "1.5.0",
        name: "H3 写入结构化分镜提示词",
        description: "仅用于草稿（非制作绑定）Clip：按分镜编辑器的新结构写入单个 Clip——开场总体描述、逐镜描述/切换时间/切换方式/已绑定分镜图、声景和配乐；Ref2VA 模式另写 summary，并由当前人物引用按规则生成 subject_definitions 与 retention_analysis，使用共享 SHA-256 缓存。增量写入：Clip 已有结构化分镜基线（segment.storyboardInput）时，只有传入的字段被覆盖，shots 按稳定 id 逐镜合并，未提及的镜头保持原值；基线不存在时首次写入需提供完整 shots 与开场/声景/配乐。正式制作 Clip 用 production_edit 的 set_director_clip_prompt 写入正文；可与 Shot 修改同批提交。",
        inputJsonSchema: {
            type: "object",
            properties: {
                projectId: { type: "string", description: "画布项目 id" },
                nodeId: { type: "string", description: "H3 节点 id" },
                segmentId: { type: "string", description: "目标 Clip 的稳定 id" },
                dryRun: { type: "boolean", description: "只预检并返回拟写入提示词，不修改画布" },
                summary: { type: "string", description: "Ref2VA 模式的摘要；其他模式忽略" },
                openingDescription: { type: "string", description: "detailed_description 开头的非分镜总体描述；增量写入时省略则保留基线" },
                shots: {
                    type: "array",
                    minItems: 1,
                    description: "增量写入时只需传要改的镜头（带 id），未出现的镜头保持基线原值；新镜头不能在本次写入中新增。",
                    items: {
                        type: "object",
                        properties: {
                            id: { type: "string", description: "稳定 Shot ID；可传来源剧本的 sourceShotId。增量写入用它定位镜头" },
                            description: { type: "string", description: "分镜描述，可包含 <Subject N> 与 <Picture N> 等 H3 引用标签；首次写入必填" },
                            duration: { type: "number", description: "本镜在分镜轨中的精确时长（秒），可选" },
                            switchTime: { type: "string", description: "本镜头相对 Clip 开始的切换时间；第一镜忽略" },
                            transitionType: { type: "string", enum: ["continuous", "cut", "dissolve", "fade_black"], description: "从上一镜到本镜的方式：连续镜头不切镜、硬切、叠化、淡出至黑场再淡入；第一镜忽略" },
                            pictureBindingId: { type: "string", description: "当前 Clip 中已绑定的 storyboard 图片 binding id" },
                        },
                    },
                },
                referenceBindings: {
                    type: "array",
                    description: "可选地原子替换本 Clip 的手工参考绑定；角色组参考仍从 h3CharacterGroups 派生。",
                    items: { type: "object", properties: { id: { type: "string" }, assetId: { type: "string" }, label: { type: "string" }, role: { type: "string" }, storageKey: { type: "string" } }, required: ["id", "assetId", "label", "role"] },
                },
                overallSoundscape: { type: "string", description: "整体声景；增量写入时省略则保留基线" },
                nonDiegeticMusic: { type: "string", description: "非画内配乐；增量写入时省略则保留基线" },
            },
            required: ["projectId", "nodeId", "segmentId"],
        },
    },
    {
        id: "h3_get_task",
        version: "1.3.0",
        name: "H3 查询任务",
        description: "按任务 id 查询 MiniMax H3 生成任务的状态、进度与结果。",
        inputJsonSchema: { type: "object", properties: { taskId: { type: "string", description: "任务 id" } }, required: ["taskId"] },
    },
    {
        id: "h3_cancel_task",
        version: "1.3.0",
        name: "H3 取消任务",
        description: "取消正在运行的 MiniMax H3 生成任务。",
        inputJsonSchema: { type: "object", properties: { taskId: { type: "string", description: "任务 id" } }, required: ["taskId"] },
    },
    {
        id: "h3_reclaim_task",
        version: "1.0.0",
        name: "H3 回捞任务结果",
        description: "用原画布 H3 父任务或视频子任务 ID 查回同一次执行，沿原引擎任务号或请求专属回执归档。没有回执、旧引擎不支持查询或队列为空，都不授权重新提交。回捞不会重新生成，也不会自动派发批次其余段。",
        inputJsonSchema: { type: "object", properties: { taskId: { type: "string", description: "画布任务 id" } }, required: ["taskId"] },
    },
    {
        id: "h3_status",
        version: "1.1.0",
        annotations: { readOnlyHint: true },
        name: "H3 统一状态",
        description: "轻量状态查询：返回 Backend、执行引擎、ComfyUI 直连、队列和当前任务。ready/readiness 按所选 Clip 或默认模型的执行路径判断；Tela 可按需启动时为 on_demand，不等同已在线。传 projectId+segmentId 查 Clip 的子任务和父任务；传 taskId 直查任务并补父任务。子项请求失败返回结构化 errors。",
        inputJsonSchema: { type: "object", properties: { projectId: { type: "string" }, nodeId: { type: "string" }, segmentId: { type: "string", description: "与 projectId 一起按 Clip 发现任务链" }, taskId: { type: "string", description: "直查任务（与 segmentId 路径二选一）" } }, additionalProperties: false },
    },
    {
        id: "h3_patch_clip_text",
        version: "1.0.0",
        name: "H3 原子补丁改写文本",
        description: "对单个 Clip 的标量文本字段做精确原子替换：replacements 每项 oldText/newText，要求 oldText 在当前字段中唯一命中（0 命中/多命中整批拒写，code=EDIT_TARGET_MISMATCH）。expectedRevision 可选，传入时与当前画布 revision 不一致拒写（REVISION_CONFLICT）；写入用段字段 CAS + operationId 冻结回执，提交后回读校验。直改熔断：正式制作 Clip（productionClipProjection 命中）默认拒绝，须显式 allowDirectClipEdit:true + reason（>=8 字）才放行，放行回执标 source=direct_clip_edit；草稿 Clip 不受影响。拒绝时 code=DIRECT_CLIP_EDIT_BLOCKED 且 suggestedAction 指向 production_edit 的 set_director_clip_prompt。保留旧整段写入签名不变。",
        inputJsonSchema: { type: "object", properties: {
            projectId: { type: "string", minLength: 1 }, nodeId: { type: "string" }, segmentId: { type: "string", minLength: 1 },
            field: { type: "string", enum: ["prompt", "openingState", "endingState", "continuityIn", "continuityOut", "summary", "soundscape", "music"], default: "prompt" },
            replacements: { type: "array", minItems: 1, maxItems: 100, items: { type: "object", properties: { oldText: { type: "string", minLength: 1 }, newText: { type: "string" } }, required: ["oldText", "newText"], additionalProperties: false } },
            expectedRevision: { type: "integer", minimum: 0, description: "可选画布 revision 基线；不符拒写" },
            allowDirectClipEdit: { type: "boolean", description: "正式制作 Clip（productionClipProjection.targetId 命中）直改熔断：默认拒绝（code=DIRECT_CLIP_EDIT_BLOCKED）；显式 true + reason 才放行。草稿 Clip 不受影响" },
            reason: { type: "string", minLength: 8, description: "直改正式 Clip 的理由（>=8 字），与 allowDirectClipEdit 一起传" },
            operationId: { type: "string", description: "可选稳定幂等键；省略由服务端生成，响应未知时用原 ID 恢复回执" },
        }, required: ["projectId", "segmentId", "replacements"], additionalProperties: false },
    },
    {
        id: "h3_cancel_clip_task",
        version: "1.0.0",
        name: "H3 按 Clip 取消任务",
        description: "按 Clip 发现并取消其当前任务：先由段上 runtimeTaskId/parentTaskId 发现子任务与父任务，scope=child（默认）取消子任务、scope=parent 取消父任务（canonical 取消入口 h3_cancel_task/canvas_task_cancel 仍保留）。返回结构化回执（task/parentTask/taskId/parentTaskId/status）；无可取消任务时返回 TASK_NOT_FOUND 并带 expected/actual。先用 h3_get_clip 或 h3_status 确认状态。",
        inputJsonSchema: { type: "object", properties: { projectId: { type: "string", minLength: 1 }, nodeId: { type: "string" }, segmentId: { type: "string", minLength: 1 }, scope: { type: "string", enum: ["child", "parent"], default: "child" }, taskId: { type: "string", description: "显式指定原任务 ID，必须与当前 Clip 和 scope 匹配" } }, required: ["projectId", "segmentId"], additionalProperties: false },
        annotations: { destructiveHint: true },
    },
    {
        id: "h3_move_clip",
        version: "1.0.0",
        name: "H3 移动片段",
        description: "按稳定 Clip ID 调整指定 H3 节点内的片段顺序；可移动到另一片段前/后，省略目标时移动到末尾。",
        inputJsonSchema: {
            type: "object",
            properties: {
                projectId: { type: "string", description: "画布项目 id" },
                nodeId: { type: "string", description: "H3 节点 id" },
                segmentId: { type: "string", description: "要移动的 Clip 稳定 id" },
                beforeSegmentId: { type: "string", description: "移动到此 Clip 前面；与 afterSegmentId 二选一" },
                afterSegmentId: { type: "string", description: "移动到此 Clip 后面；与 beforeSegmentId 二选一" },
            },
            required: ["projectId", "nodeId", "segmentId"],
        },
    },
    {
        id: "h3_delete_clip",
        version: "1.0.0",
        name: "H3 删除片段",
        description: "从 H3 节点当前时间线移除一个 Clip 配置；不会删除已归档的视频、生成任务或日志。",
        inputJsonSchema: {
            type: "object",
            properties: {
                projectId: { type: "string", description: "画布项目 id" },
                nodeId: { type: "string", description: "H3 节点 id" },
                segmentId: { type: "string", description: "要从当前时间线移除的稳定 Clip id" },
            },
            required: ["projectId", "nodeId", "segmentId"],
        },
    },
    {
        id: "h3_run_all_clips",
        version: "1.4.0",
        name: "H3 运行全部片段",
        description: "通过 Backend H3 执行器运行所有(或指定的)节点。潜空间续写可从已有完整潜变量的组中段继续；指定单个 nodeId、startSegmentId 与 skipCompleted=false。普通批跑默认跳过已完成片段。",
        inputJsonSchema: {
            type: "object",
            properties: {
                expectedPlanHash: { type: "string", description: "本次相同运行范围的 h3_preview_run planHash" },
                idempotencyKey: { type: "string", description: "稳定运行幂等键；未知结果使用原键恢复" },
                projectId: { type: "string", description: "画布项目 id" },
                nodeIds: { type: "array", items: { type: "string" }, description: "限定运行的节点 id;省略则运行全部 H3 节点" },
                endSegmentId: { type: "string", description: "本次运行包含的最后一个 Clip；限定连续组范围" },
                startSegmentId: { type: "string", description: "从该稳定 Clip id 起运行当前及后续片段；组中段须有匹配的上一段 AV 潜变量" },
                skipCompleted: { type: "boolean", description: "是否跳过已有结果；默认 true，潜空间续写必须为 false" },
                runFromCurrent: { type: "boolean", description: "是否从起点连跑到段末；默认 true。必须与预检取值一致，否则 planHash 不匹配" },
                forceRegenerate: { type: "boolean", description: "强制重新生成（不复用已有成片缓存）；预检传了它，这里也必须传同一个值" },
                params: { type: "object", description: "设置类参数（aspectRatio/megapixels/steps/loraSlots 等）会在运行前自动写回 Clip 保存值，面板随之显示新值；aspectRatio 传裸比例（如 9:16）或完整标签均可，会自动归一" },
                waitForCompletion: { type: "boolean", description: "true=提交后在 MCP 内等到本批父任务终态，返回 wait.status(succeeded|partial|timeout|needs_confirmation)、outputs、pending、blocked；默认 false，提交后立即返回任务摘要" },
                timeoutMs: { type: "integer", minimum: 1000, maximum: 1800000, description: "waitForCompletion=true 时的最长等待时间，默认 60000ms；超时返回 pending 与进度比例，原任务保留不重提" },
                pollMs: { type: "integer", minimum: 250, maximum: 10000, description: "waitForCompletion=true 时的轮询间隔，默认 2000ms" },
            },
            required: ["projectId"],
        },
    },
    { id: "canvas_list_reference_assets", annotations: { readOnlyHint: true }, version: "1.0.0", name: "列出项目参考资产", description: "列出项目级参考资产库及其主要职责、标签和媒体句柄。", inputJsonSchema: { type: "object", properties: { projectId: { type: "string" } }, required: ["projectId"] } },
    { id: "canvas_update_reference_asset", version: "1.0.0", name: "更新项目参考资产", description: "新增或更新项目参考资产；职责只保存一个 primary role，补充语义放 tags。", inputJsonSchema: { type: "object", properties: { projectId: { type: "string" }, asset: { type: "object" } }, required: ["projectId", "asset"] } },
    { id: "canvas_analyze_reference_asset", version: "1.0.0", name: "记录参考资产分析", description: "把模型对参考素材的职责、标签和摘要写入项目资产；调用方应先实际查看素材再提交分析。", inputJsonSchema: { type: "object", properties: { projectId: { type: "string" }, assetId: { type: "string" }, role: { type: "string" }, tags: { type: "array", items: { type: "string" } }, summary: { type: "string" }, model: { type: "string" } }, required: ["projectId", "assetId", "role", "tags", "summary"] } },
    {
        id: "h3_set_reference_bindings", version: "1.3.0", name: "设置 Clip 参考绑定",
        description: "整组替换指定 Clip 的手工参考绑定（场景、分镜、关键帧、音频、色卡、道具等），不修改节点位置或运行状态。角色组人物与其服装图片的参考绑定是 h3CharacterGroups 的派生视图，由编译器自动生成：增删改角色、服装或启用状态请调用 h3_bind_existing_character_groups，本工具只需管好非角色组参考。单张分镜图替换请用 h3_replace_storyboard_binding。",
        inputJsonSchema: { type: "object", properties: {
            projectId: { type: "string" }, nodeId: { type: "string" }, segmentId: { type: "string" },
            bindings: { type: "array", items: h3ReferenceBindingSchema }, expectedBindings: { type: "array", items: h3ReferenceBindingSchema, description: "CAS 基线；省略时以服务端当前绑定为基线" },
        }, required: ["projectId", "nodeId", "segmentId", "bindings"] },
    },
    { id: "h3_replace_storyboard_binding", version: "1.1.0", name: "替换单个 Clip 分镜绑定", description: "按 bindingId 只替换一个 storyboard 参考；expectedStorageKey 省略时以服务端读到的当前 storageKey 做 CAS，冲突再报错。保留角色组、其他参考与任务历史。", inputJsonSchema: { type: "object", properties: { projectId: { type: "string" }, nodeId: { type: "string" }, segmentId: { type: "string" }, bindingId: { type: "string" }, expectedStorageKey: { type: "string", description: "旧 storageKey；省略时用服务端当前值做 CAS" }, assetId: { type: "string", description: "已登记且指向新分镜图的项目参考资产 ID" } }, required: ["projectId", "nodeId", "segmentId", "bindingId", "assetId"] } },
    {
        id: "canvas_get_storyboard_slots", annotations: { readOnlyHint: true },
        version: "1.0.0",
        name: "读取分镜组槽位",
        description: "读取有序分镜组的槽位账本：每槽的序号、节点、标题、活动图 storageKey、尺寸与画幅、已登记的分镜资产，以及账本漂移问题（groupSlots 为空、成员归属串组、shotCount 不符）。槽位账本为空时会按成员归属或源视频分镜镜头重建后再返回。省略 groupId 时只列出项目内全部分镜组摘要，用返回的 groupId 再读槽位明细。",
        inputJsonSchema: {
            type: "object",
            properties: {
                projectId: { type: "string" },
                groupId: { type: "string", description: "省略时只列出项目内全部分镜组摘要" },
            },
            required: ["projectId"],
        },
    },
    {
        id: "canvas_replace_storyboard_slots",
        version: "1.1.0",
        name: "替换分镜组指定槽位",
        description: "一次画布事务替换有序分镜组的指定槽位、来源槽位及关联参考资产；旧节点和媒体保留。槽位账本为空或与成员归属不一致时先按成员/源视频分镜镜头重建。expectedAspectRatio 省略时以组内首个有效槽位图的画幅为目标；expectedNodeId 省略时以服务端读到的当前槽位做 CAS；assetIds 省略时自动复用或登记该图的分镜资产。传 dryRun 只预检不写画布。",
        inputJsonSchema: {
            type: "object",
            properties: {
                projectId: { type: "string" },
                groupId: { type: "string", description: "有序分镜组节点 ID；不确定时先用 canvas_get_storyboard_slots 列出" },
                expectedAspectRatio: { type: "string", description: "目标画幅，例如 9:16；省略时取组内首个有效槽位图的画幅" },
                dryRun: { type: "boolean", description: "只校验槽位与画幅并返回将改动的资产，不写画布" },
                slots: { type: "array", minItems: 1, items: { type: "object", properties: {
                    slot: { type: "integer", description: "从 1 开始的槽位序号" },
                    expectedNodeId: { type: "string", description: "当前槽位节点 ID；省略时以服务端当前值做 CAS" },
                    nodeId: { type: "string", description: "已生成新图的节点 ID" },
                    assetIds: { type: "array", items: { type: "string" }, description: "省略时自动复用或登记该图的分镜资产" },
                    label: { type: "string" },
                }, required: ["slot", "nodeId"] } },
            },
            required: ["projectId", "groupId", "slots"],
        },
    },
    { id: "h3_bind_existing_character_groups", version: "1.2.0", name: "绑定或移除 Clip 角色组", description: "从已有 character 节点构建当前 Clip 的角色组；也可按稳定 groupId 移除角色组及其角色参考绑定。characters 与 removeGroupIds 至少提供一项；不删除角色节点或画布连线。", inputJsonSchema: { type: "object", properties: { projectId: { type: "string" }, nodeId: { type: "string" }, segmentId: { type: "string" }, characters: { type: "array", items: { type: "object", properties: { characterNodeId: { type: "string" }, subjectId: { type: "string", description: "提示词使用的稳定 subjectId；将同步写入角色组和全部角色参考绑定" }, selectedOutfitStorageKeys: { type: "array", items: { type: "string" } }, voiceEnabled: { type: "boolean" } }, required: ["characterNodeId", "selectedOutfitStorageKeys"] } }, removeGroupIds: { type: "array", items: { type: "string" }, description: "要从当前 Clip 移除的稳定角色组 ID；对应角色组参考绑定也会一起移除" } }, required: ["projectId", "nodeId", "segmentId"] } },
    {
        id: "h3_set_character_look", version: "1.0.0", name: "替换 Clip 角色造型",
        description: "把一个角色的造型设为该角色节点 characterImages 中的指定一套，原位替换其现有参考图槽位（复用 <Picture N> 编号，提示词正文无需改动）。用于多造型角色按镜头指定嫁衣/真身等；直接改共享派生绑定的 storageKey 会被源覆盖，本工具把造型写入正式 h3CharacterGroups 字段并移除旧普通角色绑定，一次画布事务完成。storageKey 必须属于该 character 节点的服装目录。",
        inputJsonSchema: { type: "object", properties: {
            projectId: { type: "string" }, nodeId: { type: "string" }, segmentId: { type: "string" },
            characterNodeId: { type: "string", description: "已有 character 节点；传共享节点 ID 时自动反查本集引用节点" },
            storageKey: { type: "string", description: "要选用的造型图 storageKey，必须来自该 character 节点的 characterImages" },
            subjectId: { type: "string", description: "提示词使用的稳定 subjectId，省略时沿用现有绑定" },
        }, required: ["projectId", "nodeId", "segmentId", "characterNodeId", "storageKey"] },
    },
    {
        id: "h3_get_character_looks", annotations: { readOnlyHint: true }, version: "1.0.0", name: "读取角色造型目录",
        description: "读取 character 节点 characterImages 造型目录：每套造型的 storageKey、名称、role 与主图（characterPrimaryIndex）标记。用 h3_bind_existing_character_groups / h3_set_character_look 绑定造型前先用本工具取得造型 storageKey；要绑的 storageKey 必须出自本目录。",
        inputJsonSchema: { type: "object", properties: {
            projectId: { type: "string" }, nodeId: { type: "string", description: "character 节点 id" },
        }, required: ["projectId", "nodeId"] },
    },
    { id: "canvas_validate_generation", annotations: { readOnlyHint: true }, version: "1.1.0", name: "生成预检", description: "使用与 Backend 实际提交相同的编译器预检语义提示词、参考顺序、模式上限和缺失媒体。调用成功即代表预检已跑完；是否可生成看返回的 ready（true 可生成）与 blockingIssues 列表，不要把 ready:false 当作工具调用失败。", inputJsonSchema: { type: "object", properties: { projectId: { type: "string" }, nodeId: { type: "string" }, segmentId: { type: "string" } }, required: ["projectId", "nodeId", "segmentId"] } },
];

function segmentsOf(node: AgentCanvasNode): H3Segment[] {
    const meta = node.metadata || {};
    const raw = meta.segments;
    if (Array.isArray(raw)) return raw as H3Segment[];
    return [];
}

function recordOf(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * 画布侧改了正式 Clip 的续接配置后，把结果写回制作台源稿 boundary。
 * 只读画布已提交的结果，不重复读整稿；未涉及续接字段时完全跳过。
 */
async function syncContinuationAfterCommit(
    context: PluginMcpContext,
    projectId: string,
    segments: H3Segment[],
    entries: Array<Record<string, unknown>>,
    operationId: string,
    signal?: AbortSignal,
) {
    const fields = (entry: Record<string, unknown>) => Array.isArray(entry.updatedFields) ? entry.updatedFields.map(String) : [];
    const touched = entries.filter(entry => fields(entry).some(field => (CONTINUATION_FIELDS as readonly string[]).includes(field)));
    if (!touched.length) return undefined;
    const receipt = await syncContinuationBoundaries(context.backend, {
        projectId,
        segments: segments as unknown as Array<Record<string, unknown>>,
        segmentIds: touched.map(entry => String(entry.segmentId || "")),
        operationId,
        signal,
    });
    return receipt.boundaries.length || receipt.skipped.length || receipt.error ? receipt : undefined;
}

function activeImageOf(node: AgentCanvasNode) {
    const metadata = recordOf(node.metadata);
    const storageKey = String(metadata.storageKey || "");
    const images = Array.isArray(metadata.images) ? metadata.images.map(recordOf) : [];
    const image = images.find((item) => String(item.storageKey || "") === storageKey) || {};
    return { storageKey, width: Number(image.naturalWidth || metadata.naturalWidth || 0), height: Number(image.naturalHeight || metadata.naturalHeight || 0) };
}

function h3NodeSummary(node: AgentCanvasNode) {
    const segments = segmentsOf(node);
    return {
        id: node.id, type: node.type, title: node.title,
        segmentCount: segments.length,
        segments: segments.map((segment, index) => ({
            id: String(segment.id || ""), index, title: String(segment.title || ""),
            sourceShotId: String(segment.sourceShotId || ""),
            ...((segment.productionClipProjection as Record<string, unknown> | undefined)?.targetId ? {
                sourceSegmentId: String((segment.productionClipProjection as Record<string, unknown>).targetId),
                numberingBasis: "production_source_order_1_based",
                numbering: segment.productionNumbering || null,
            } : { clipNumber: index + 1, numberingBasis: "standalone_node_order_1_based" }),
            status: String(segment.status || "idle"),
            hasResult: Boolean(segment.result || segment.resultStorageKey),
        })),
    };
}

/**
 * 取节点级可继承的生成参数（模型/LoRA/采样/VEA 等），供写片段计划时并入新 segment。
 *
 * 背景：h3_apply_video_plan 只描述剧情字段（prompt/timeline/refs 等），若直接整段覆盖
 * segments，节点上由节点工厂写入的生成参数会全部丢失。前端 H3Runner 大量使用
 * `segment.x || 硬编码默认`（如 h3-models.ts 的 compatibleH3Settings、H3Runner 的
 * `loraSlots: segment.loraSlots || []`），segment 缺参时会静默回退到错误模型/LoRA。
 *
 * 取值优先级：显式或目标之前最近已完成片段 > 节点级 metadata > nodeMetadata.comfyParams，
 * 未找到已完成片段时才回退到节点级配置；duration 属于计划，由调用方铺在后面覆盖。
 */
export function selectH3InheritanceSource(segments: H3Segment[], targetSegmentId?: string, explicitSourceId?: string): H3Segment | undefined {
    if (explicitSourceId) {
        const explicit = segments.find((segment) => String(segment.id || "") === explicitSourceId);
        return explicit && (Boolean(explicit.result) || String(explicit.status || "") === "success") ? explicit : undefined;
    }
    const targetIndex = targetSegmentId ? segments.findIndex((segment) => String(segment.id || "") === targetSegmentId) : segments.length;
    const before = (targetIndex >= 0 ? segments.slice(0, targetIndex) : segments).reverse();
    return before.find((segment) => Boolean(segment.result) || String(segment.status || "") === "success");
}

export function inheritedH3Params(node: AgentCanvasNode | Record<string, unknown>, sourceSegmentId?: string, suppliedSegments?: H3Segment[]): Record<string, unknown> {
    const meta = (node.metadata && typeof node.metadata === "object" ? node.metadata : node) as Record<string, unknown>;
    const nodeParams = meta.comfyParams && typeof meta.comfyParams === "object" && !Array.isArray(meta.comfyParams)
        ? meta.comfyParams as Record<string, unknown> : {};
    const segments = suppliedSegments || segmentsOf(node as AgentCanvasNode);
    const source = selectH3InheritanceSource(segments, undefined, sourceSegmentId);
    const inherited: Record<string, unknown> = {};
    const take = (value: unknown) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) return;
        const sourceRecord = value as Record<string, unknown>;
        for (const key of H3_PARAM_KEYS) {
            const item = sourceRecord[key];
            if (item !== undefined && item !== null && item !== "") inherited[key] = item;
        }
    };
    take(meta);
    take(nodeParams);
    take(source);
    delete inherited.steps;
    return inherited;
}

export function diffH3Settings(before: Record<string, unknown>, after: Record<string, unknown>) {
    return H3_PARAM_KEYS.filter((key) => !Object.is(before[key], after[key]) && (before[key] !== undefined || after[key] !== undefined))
        .map((key) => ({ key, before: before[key], after: after[key] }));
}

function buildH3ClipSnapshot(segment: H3Segment, compilation: ReturnType<typeof compileReferenceSubmission>, inheritance?: { sourceSegmentId?: string; changedSettings?: unknown[] }) {
    const runtime = Object.fromEntries(H3_PARAM_KEYS.filter((key) => segment[key] !== undefined).map((key) => [key, segment[key]]));
    const groups = Object.values(segment.h3CharacterGroups && typeof segment.h3CharacterGroups === "object" && !Array.isArray(segment.h3CharacterGroups) ? segment.h3CharacterGroups as Record<string, unknown> : {})
        .map((value) => value as Record<string, unknown>)
        .map((group) => ({
            id: String(group.id || ""),
            characterName: String(group.characterName || ""),
            characterNodeId: String(group.characterNodeId || ""),
            subjectId: String(group.subjectId || group.characterNodeId || ""),
            catalogCount: Array.isArray(group.outfits) ? group.outfits.length : 0,
            enabledCount: Array.isArray(group.outfits) ? group.outfits.filter((outfit) => (outfit as Record<string, unknown>)?.enabled === true).length : 0,
            voiceEnabled: group.voiceEnabled === true,
        }));
    // 原始绑定全量（含 disabled）经归一化回显，供 get→set 无损往返；compiled 的 references 按 id+assetId 对账回原始下标。
    const bindings = referenceBindingsOf(segment).bindings;
    const storedIndexByKey = new Map<string, number>();
    bindings.forEach((binding, index) => { const key = `${binding.id}\u0000${binding.assetId}`; if (!storedIndexByKey.has(key)) storedIndexByKey.set(key, index); });
    return {
        ...(inheritance || {}),
        segment: { id: String(segment.id || ""), sourceShotId: String(segment.sourceShotId || ""), title: String(segment.title || ""), duration: segment.duration, taskMode: String(segment.taskMode || "") },
        runtime,
        prompt: { semantic: compilation.semanticPrompt, compiled: compilation.compiledPrompt },
        references: compilation.references.map((reference) => ({ id: reference.id, assetId: reference.assetId, label: reference.label, role: reference.role, mediaType: reference.mediaType, ordinal: reference.ordinal, token: reference.token, subjectId: reference.subjectId, groupId: reference.groupId, outfitId: reference.outfitId, storageKey: reference.storageKey, url: reference.url, storedIndex: storedIndexByKey.get(`${reference.id}\u0000${reference.assetId}`) ?? -1 })),
        bindings,
        bindingCount: bindings.length,
        enabledCount: bindings.filter((binding) => binding.enabled).length,
        referenceCount: compilation.references.length,
        ...(compilation.labelMapHash ? { labelMapHash: compilation.labelMapHash } : {}),
        characterGroups: groups,
        subjectMap: compilation.subjectMap,
        issues: compilation.issues,
    };
}

/** segmentId 兼容两套身份：画布 Clip ID 与制作段 ID（productionClipProjection.targetId）。 */
function h3TargetIdOf(segment: H3Segment): string {
    return String(recordOf(recordOf(segment).productionClipProjection).targetId || "");
}

function h3SegmentMatchesId(segment: H3Segment, segmentId: string): boolean {
    if (!segmentId) return false;
    return String(segment.id || "") === segmentId || h3TargetIdOf(segment) === segmentId;
}

function h3NodeHasSegment(node: AgentCanvasNode | undefined, segmentId: string): boolean {
    return Boolean(node) && segmentsOf(node as AgentCanvasNode).some((item) => h3SegmentMatchesId(item, segmentId));
}

async function readH3Clip(context: PluginMcpContext, input: Record<string, unknown>, signal?: AbortSignal, compile = true, projectSnapshot?: Record<string, unknown>, needsDependencies = compile) {
    const projectId = String(input.projectId || "");
    const segmentId = String(input.segmentId || "");
    const readStarted = Date.now();
    const scopedRead = (targetNodeId: string) => context.getCanvasH3Context
        ? context.getCanvasH3Context(projectId, targetNodeId, segmentId, signal, needsDependencies ? undefined : { savedOnly: true })
        : context.getCanvasProject(projectId);
    let nodeId = String(input.nodeId || "");
    let project: Record<string, unknown> | null = projectSnapshot ?? null;
    if (!project && nodeId) {
        try { project = await scopedRead(nodeId); }
        catch (error) {
            // Only a proven stale node may fall back to locating its segment in
            // this same project. Do not swallow network/auth/project failures.
            if (!segmentId || (error as { code?: string })?.code !== "NODE_NOT_FOUND") throw error;
        }
    }
    // 反查定位：nodeId 省略、或片段不在所指节点时，按 segmentId（两套身份）搜索画布全部 H3 节点，
    // 定位后定向读取；返回的 nodeId 是片段实际所在节点。错误回执列出当前时间线供纠错。
    if (segmentId && !projectSnapshot && !h3NodeHasSegment((Array.isArray(project?.nodes) ? project.nodes : []).find((value) => String((value as Record<string, unknown>).id || "") === nodeId) as AgentCanvasNode | undefined, segmentId)) {
        const scanSource = project && !context.getCanvasH3Context ? project : await context.getCanvasProject(projectId);
        if (!scanSource) throw Object.assign(new Error("画布不存在"), { code: "PROJECT_NOT_FOUND" });
        const matches = (Array.isArray(scanSource.nodes) ? scanSource.nodes : []).filter((value) => isH3Node(value as AgentCanvasNode) && segmentsOf(value as AgentCanvasNode).some((item) => h3SegmentMatchesId(item, segmentId))) as AgentCanvasNode[];
        if (matches.length > 1) throw Object.assign(new Error("AMBIGUOUS_SEGMENT_ID: 多个 H3 节点含该段，须指定实际节点"), {
            code: "AMBIGUOUS_SEGMENT_ID", details: { projectId, segmentId, nodeIds: matches.map(node => node.id) },
        });
        const located = matches[0];
        if (located) {
            nodeId = String(located.id || "");
            project = context.getCanvasH3Context ? await scopedRead(nodeId) : scanSource;
        }
    }
    const missing = (message: string) => Object.assign(new Error(`${message}；用 h3_get_node 核对画布片段。若是未准备的正式 Clip，先用 production_get_canvas_context 确认制作对象，再用 production_get(view=numbering) 读取制作段 ID 和 revision，以 production_prepare_targets 准备 segment:<制作段 ID>。`), {
        code: "H3_CLIP_NOT_FOUND",
        suggestedAction: { tool: "production_get_canvas_context", input: { projectId } },
    });
    if (!project) throw missing(`找不到片段:${segmentId}；已按两套身份反查全部 H3 节点均未命中`);
    const node = (Array.isArray(project.nodes) ? project.nodes : []).find(value => String((value as Record<string, unknown>).id || "") === nodeId) as AgentCanvasNode | undefined;
    if (!node) throw missing(`找不到画布节点:${nodeId}`);
    const projectReadMs = Date.now() - readStarted;
    const matches = segmentsOf(node).filter((item) => h3SegmentMatchesId(item, segmentId));
    if (matches.length > 1) throw Object.assign(new Error("AMBIGUOUS_SEGMENT_ID: 当前节点内该标识对应多个片段，请使用唯一物理 Clip ID"), {
        code: "AMBIGUOUS_SEGMENT_ID", details: { projectId, nodeId, segmentId, clipIds: matches.map(item => item.id) },
    });
    const segment = matches[0];
    if (!segment) {
        const ids = segmentsOf(node).flatMap((item) => {
            const clipId = String(item.id || ""), targetId = h3TargetIdOf(item);
            return clipId && targetId && clipId !== targetId ? [clipId, targetId] : [clipId || targetId];
        }).filter(Boolean);
        throw missing(`找不到片段:${segmentId}；当前 Clip ID 与制作段 ID：${ids.slice(0, 50).join("、")}${ids.length > 50 ? `（另有 ${ids.length - 50} 个）` : ""}`);
    }
    const revision = Number(project.revision || 0);
    if (input.ifRevision !== undefined && Number(input.ifRevision) === revision
        && !(Array.isArray(input.include) && input.include.includes("result"))) {
        return { project, projectId, nodeId, segmentId, segment, revision, unchanged: true, timings: { projectReadMs }, snapshot: undefined };
    }
    if (!compile) return { project, projectId, nodeId, segmentId, segment, revision, timings: { projectReadMs }, snapshot: undefined };
    const compileStarted = Date.now();
    const compilation = compileReferenceSubmission(project, segment);
    return { project, projectId, nodeId, segmentId, segment, revision, timings: { projectReadMs, compileMs: Date.now() - compileStarted }, snapshot: buildH3ClipSnapshot(segment, compilation) };
}

function runtimeValuesOf(segment: H3Segment) {
    return Object.fromEntries(H3_PARAM_KEYS.filter(key => segment[key] !== undefined).map(key => [key, segment[key]]));
}

function issueCountsOf(issues: unknown[]) {
    return issues.reduce<Record<string, number>>((counts, issue) => { const severity = String(recordOf(issue).severity || "unknown"); counts[severity] = (counts[severity] || 0) + 1; return counts; }, {});
}

/**
 * 统一任务摘要（含阶段/最后活动时间）：h3_get_task、h3_get_clip 顶层 task、h3_status 与
 * h3_cancel_clip_task 都用它，保证同一任务在各入口字段形状一致。stage 取任务自身字段
 * （params.stage / result.stage 等），取不到时按 status 派生，不伪造进度。
 */
/**
 * 按 Clip 发现当前任务链：子任务取段上 runtimeTaskId，父任务取 parentTaskId（或子任务的
 * parentTaskId）。任务查询失败时只回段上已有身份 + 结构化错误码，不伪造任务数据。
 * 返回 { task: 子任务摘要|null, parentTask: 父任务摘要|null, children: [子任务摘要], error? }。
 */
async function discoverClipTasks(context: PluginMcpContext, segment: H3Segment) {
    const childTaskId = String(segment.runtimeTaskId || "");
    const parentTaskId = String(segment.parentTaskId || "");
    let task: ReturnType<typeof summarizeRuntimeTask> | undefined;
    let parentTask: ReturnType<typeof summarizeRuntimeTask> | undefined;
    let error: Record<string, unknown> | undefined;
    const load = async (taskId: string) => {
        try {
            const loaded = await context.backend.getTask(taskId);
            return loaded.task;
        } catch (cause) {
            error = unavailableError(cause, taskId);
            return undefined;
        }
    };
    if (childTaskId) task = await load(childTaskId).then(value => value ? summarizeRuntimeTask(value) : undefined);
    const resolvedParentId = parentTaskId || String(task?.parentTaskId || "");
    if (resolvedParentId && resolvedParentId !== childTaskId) parentTask = await load(resolvedParentId).then(value => value ? summarizeRuntimeTask(value) : undefined);
    // 段上只有父任务（整批运行中本段尚未起子任务）时，父任务本身就是当前任务。
    if (!task && parentTask) task = parentTask;
    return {
        ...(task ? { task } : {}),
        ...(parentTask ? { parentTask } : {}),
        ...(task ? { children: [task] } : {}),
        ...(error ? { error } : {}),
    };
}

/** 统一不可用错误：Backend 503/网络/超时 → SERVICE_UNAVAILABLE（带 status/kind 原样信息）。 */
function unavailableError(cause: unknown, taskId?: string): Record<string, unknown> {
    const source = cause && typeof cause === "object" ? cause as Record<string, unknown> : {};
    const status = typeof source.status === "number" ? source.status : undefined;
    const kind = typeof source.kind === "string" ? source.kind : undefined;
    return {
        code: "SERVICE_UNAVAILABLE",
        message: cause instanceof Error ? cause.message : String(cause || "Backend 不可用"),
        ...(status !== undefined ? { status } : {}),
        ...(kind ? { kind } : {}),
        ...(taskId ? { taskId } : {}),
    };
}

function summarizeRuntimeTask(task: import("../../runtime/types.js").RuntimeTask) {
    const params = recordOf(task.params), result = recordOf(task.result);
    const stage = String((task as unknown as Record<string, unknown>).stage || params.stage || result.stage
        || (result.submissionReviewChildTaskId || result.engineSubmissionPending ? "awaiting_submission_reconciliation" : task.status) || "");
    const lastActivityAt = task.updatedAt || String(params.lastActivityAt || "");
    return {
        id: task.id,
        kind: task.kind,
        status: task.status,
        progress: task.progress,
        stage: stage || undefined,
        lastActivityAt: lastActivityAt || undefined,
        projectId: task.projectId,
        nodeId: task.nodeId,
        segmentId: task.segmentId,
        parentTaskId: task.parentTaskId || (typeof params.parentTaskId === "string" ? params.parentTaskId : undefined),
        executor: task.executor,
        model: task.model,
        outputs: task.outputs,
        result: task.result,
        error: task.error,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
    };
}

/** waitForCompletion 三参数夹取：与 h3_run_all_clips schema 同款（timeoutMs 1000–1800000 默认 60000；pollMs 250–10000 默认 2000）。 */
function clampH3WaitMs(value: unknown, fallback: number, min: number, max: number) {
    const n = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
    return Math.min(max, Math.max(min, n));
}

/**
 * wait 状态映射（C1，已核对 h3-runner 父任务终态写回后定稿）：
 * 父任务字段形状：status、result.media（已完成段的 output 数组，item 只有 url/storageKey/mimeType，
 * 无段身份）、result.confirmation.pending（一采待确认段）、result.clipFailures[]/{nodeId,segmentId,message}、
 * result.specificationMismatches[]、task.error（父级错误串）。逐段身份只在任务事件
 * clip_completed/clip_reused 的 payload（nodeId/segmentId/childTaskId/output）里，故优先用事件组装逐段 outputs。
 * - 父 succeeded → succeeded
 * - 父 awaiting_confirmation → needs_confirmation（非终败：pending 段待用户决议，父任务可恢复继续；不进终态失败口径）
 * - 父 failed 且已有 outputs → partial（部分段已落盘，失败段进 blocked）
 * - 父 failed 且无 outputs → partial（统一口径：wait.status 枚举只有 succeeded|partial|timeout|needs_confirmation，
 *   没有 failed，故失败不另立状态；失败原因写入 blocked[].error，不静默吞）
 * - 父 cancelled → partial（同上，blocked 带 cancelled 原因）
 * - 等待超时 → timeout、pending=[父taskId]；signal 断开 → aborted（status 回最后已观察父状态）、pending=[父taskId]
 *   ——两者都不取消、不重提，父任务在 backend 继续推进。
 */
function buildH3RunAllWait(
    task: import("../../runtime/types.js").RuntimeTask,
    events: Array<import("../../runtime/types.js").RuntimeTaskEvent>,
    pendingReason?: "timeout" | "aborted",
) {
    const result = recordOf(task.result);
    const media = Array.isArray(result.media) ? result.media.map(recordOf) : [];
    const segmentOutputs = events
        .filter((event) => event.type === "clip_completed" || event.type === "clip_reused")
        .map((event) => {
            const output = recordOf(recordOf(event.payload).output);
            return {
                segmentId: String(recordOf(event.payload).segmentId || ""),
                nodeId: String(recordOf(event.payload).nodeId || ""),
                storageKey: String(output.storageKey || ""),
                taskId: String(recordOf(event.payload).childTaskId || task.id),
                ...(output.url ? { url: String(output.url) } : {}),
                ...(output.mimeType ? { mimeType: String(output.mimeType) } : {}),
            };
        })
        .filter((item) => item.segmentId && (item.storageKey || item.url));
    // 逐段明细不可得时回父层 outputs/media 并显式标 detailLevel:"parent"，不把父层 item 猜成某一段（不伪造 segmentId/taskId）。
    const parentOutputs = (task.outputs && task.outputs.length ? task.outputs : media) as Array<Record<string, unknown>>;
    const outputs = segmentOutputs.length ? segmentOutputs : parentOutputs;
    const detailLevel = segmentOutputs.length ? "segment" : "parent";
    const blocked: Array<Record<string, unknown>> = [];
    const blockedSegments = new Set<string>();
    const clipFailures = Array.isArray(result.clipFailures) ? result.clipFailures.map(recordOf) : [];
    for (const failure of clipFailures) {
        const segmentId = String(failure.segmentId || "");
        if (segmentId) blockedSegments.add(segmentId);
        blocked.push({ segmentId, nodeId: String(failure.nodeId || ""), taskId: task.id, error: String(failure.message || task.error || "clip failed") });
    }
    const mismatches = Array.isArray(result.specificationMismatches) ? result.specificationMismatches.map(recordOf) : [];
    for (const mismatch of mismatches) {
        const segmentId = String(mismatch.segmentId || "");
        if (blockedSegments.has(segmentId)) continue;
        blocked.push({ segmentId, nodeId: String(mismatch.nodeId || ""), taskId: String(mismatch.childTaskId || task.id), code: "specification_mismatch", error: String(mismatch.error || "specification mismatch") });
    }
    const confirmation = recordOf(result.confirmation);
    const confirmationPending = Array.isArray(confirmation.pending) ? confirmation.pending.map(recordOf) : [];
    let status: string;
    let pending: string[] = [];
    if (pendingReason === "timeout") {
        status = "timeout";
        pending = [task.id];
    } else if (pendingReason === "aborted") {
        status = task.status;
        pending = [task.id];
    } else if (task.status === "succeeded") {
        status = "succeeded";
    } else if (task.status === "awaiting_confirmation") {
        status = "needs_confirmation";
        pending = [task.id];
        for (const item of confirmationPending) {
            blocked.push({ segmentId: String(item.segmentId || ""), nodeId: String(item.nodeId || ""), taskId: String(item.firstPassChildTaskId || task.id), code: "needs_confirmation", error: "awaiting_confirmation" });
        }
    } else {
        status = "partial";
        if (!blocked.length) blocked.push({ taskId: task.id, error: String(task.error || `parent task ${task.status}`) });
    }
    return { status, outputs, pending, blocked, detailLevel, progress: task.progress, ...(pendingReason === "aborted" ? { aborted: true } : {}) };
}

function buildCharacterCandidate(projectNodes: Array<Record<string, unknown>>, segment: H3Segment, rawCharacters: Array<Record<string, unknown>>, rawRemoveGroupIds: string[] = []) {
    if (!rawCharacters.length && !rawRemoveGroupIds.length) throw new Error("characters 或 removeGroupIds 至少提供一项");
    const existingGroups = segment.h3CharacterGroups && typeof segment.h3CharacterGroups === "object" && !Array.isArray(segment.h3CharacterGroups) ? segment.h3CharacterGroups as Record<string, unknown> : {};
    const removeGroupIds = rawRemoveGroupIds.map((id) => String(id || "").trim());
    if (removeGroupIds.some((id) => !id) || new Set(removeGroupIds).size !== removeGroupIds.length) throw new Error("removeGroupIds 不能包含空 ID 或重复 ID");
    const explicitRemovalIds = new Set<string>();
    for (const [key, value] of Object.entries(existingGroups)) {
        const group = value as Record<string, unknown>;
        const groupId = String(group.id || key);
        if (removeGroupIds.includes(key) || removeGroupIds.includes(groupId)) explicitRemovalIds.add(groupId);
    }
    const missingGroupIds = removeGroupIds.filter((id) => !Object.entries(existingGroups).some(([key, value]) => key === id || String((value as Record<string, unknown>)?.id || "") === id));
    if (missingGroupIds.length) throw new Error(`找不到要移除的角色组:${missingGroupIds.join(", ")}`);
    const requestedNodeIds = new Set<string>();
    // 共享资产画布的节点 id 与本节画布的引用节点 id 不同。直接传共享 id 会找不到节点，
    // 以前的出路是「导一份副本进来」——那正是画布上出现两张一样参考图的来源。
    // 这里按 sharedAssetReference / sharedAssetOrigin 的源节点反查本集引用节点，
    // 让调用方永远不需要为「复用已有资产」创建本地副本。
    const resolveLocalCharacterNode = (requestedNodeId: string) => {
        const direct = projectNodes.find((item) => String(item.id || "") === requestedNodeId);
        if (direct) return direct;
        return projectNodes.find((item) => {
            const metadata = item.metadata && typeof item.metadata === "object" ? item.metadata as Record<string, unknown> : undefined;
            return [metadata?.sharedAssetReference, metadata?.sharedAssetOrigin].some((value) => {
                const reference = value && typeof value === "object" ? value as Record<string, unknown> : undefined;
                return Boolean(reference) && [reference!.sourceNodeId, reference!.nodeId].some((id) => String(id || "") === requestedNodeId);
            });
        });
    };
    const built = rawCharacters.map((request) => {
        const requestedNodeId = String(request.characterNodeId || "");
        if (!requestedNodeId) throw new Error("characterNodeId 缺失");
        const sourceNode = resolveLocalCharacterNode(requestedNodeId);
        if (!sourceNode) throw new Error(`找不到已有 character 节点:${requestedNodeId}；若这是共享资产画布上的节点，请先跑一次 production sync 生成本集引用节点，不要导入图片副本`);
        if (String(sourceNode.type || "") !== "character") throw new Error(`只能绑定已有 character 节点:${requestedNodeId}`);
        const characterNodeId = String(sourceNode.id || requestedNodeId);
        if (requestedNodeIds.has(characterNodeId)) throw new Error(`characterNodeId 重复:${characterNodeId}`);
        requestedNodeIds.add(characterNodeId);
        const selected = Array.isArray(request.selectedOutfitStorageKeys) ? request.selectedOutfitStorageKeys.map(String) : [];
        const existingGroup = Object.values(existingGroups).map((value) => value as Record<string, unknown>).find((group) => String(group.characterNodeId || "") === characterNodeId);
        return { characterNodeId, built: buildCharacterGroupFromExistingNode(sourceNode, { selectedOutfitStorageKeys: selected, ...(typeof request.subjectId === "string" ? { subjectId: request.subjectId } : {}), ...(typeof request.voiceEnabled === "boolean" ? { voiceEnabled: request.voiceEnabled } : {}), existingGroup }) };
    });
    const removedGroupIds = new Set([...explicitRemovalIds, ...Object.entries(existingGroups).filter(([, value]) => requestedNodeIds.has(String((value as Record<string, unknown>)?.characterNodeId || ""))).map(([key, value]) => String((value as Record<string, unknown>)?.id || key))]);
    const nextGroups: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(existingGroups)) {
        const group = value as Record<string, unknown>;
        if (!requestedNodeIds.has(String(group.characterNodeId || "")) && !removedGroupIds.has(String(group.id || key))) nextGroups[key] = value;
    }
    for (const item of built) nextGroups[item.built.group.id] = item.built.group;
    const previousBindings = referenceBindingsOf(segment).bindings;
    const preservedBindings = previousBindings.filter((binding) => !binding.groupId || (!removedGroupIds.has(String(binding.groupId)) && Boolean(nextGroups[String(binding.groupId)])));
    return { built, requestedNodeIds, nextGroups, nextBindings: [...preservedBindings, ...built.flatMap((item) => item.built.refs)], removedGroupIds };
}

function isH3Node(node: AgentCanvasNode): boolean {
    return String(node.type || "").includes("minimax");
}

async function getProjectNode(context: PluginMcpContext, projectId: string, nodeId: string, segmentId?: string, signal?: AbortSignal, dependencies?: { sourceNodeIds?: string[]; assetIds?: string[] }) {
    if (!projectId) throw new Error("projectId 必填，MCP 不再自动选择画布");
    const project = context.getCanvasH3Context ? await context.getCanvasH3Context(projectId, nodeId, segmentId, signal, dependencies) : await context.getCanvasProject(projectId);
    if (String(project.id || "") !== projectId) throw new Error(`画布不匹配:${projectId}`);
    const node = (Array.isArray(project.nodes) ? project.nodes : []).find((item) => String((item as Record<string, unknown>).id || "") === nodeId) as AgentCanvasNode | undefined;
    if (!node) throw new Error(`找不到画布节点:${nodeId}`);
    return { project, node };
}

function h3ContextDependencies(value: unknown, targetNodeId: string) {
    const sourceNodeIds = new Set<string>();
    const assetIds = new Set<string>();
    const visit = (current: unknown): void => {
        if (Array.isArray(current)) { for (const item of current) visit(item); return; }
        if (!current || typeof current !== "object") return;
        for (const [key, item] of Object.entries(current as Record<string, unknown>)) {
            if (typeof item === "string") {
                if (["characterNodeId", "sourceNodeId", "nodeId"].includes(key) && item && item !== targetNodeId) sourceNodeIds.add(item);
                if (key === "assetId" && item) assetIds.add(item);
            }
            visit(item);
        }
    };
    visit(value);
    return { sourceNodeIds: [...sourceNodeIds], assetIds: [...assetIds] };
}

export const pluginMcp: PluginMcpModule = {
    id: "minimax-h3",
    version: H3_PLUGIN_VERSION,
    tools: TOOLS,
    createHandler(context: PluginMcpContext): Record<string, McpToolHandler> {
        const handlers: Record<string, McpToolHandler> = {
            h3_preview_run: async (input) => {
                if (!context.backend.previewH3Generation) throw new Error('Backend 缺少 H3 执行预检能力');
                const { view = 'summary', pageSize: rawPageSize, cursor, ...runInput } = input;
                const pageSize = Math.min(20, Math.max(1, Number(rawPageSize) || 10));
                const preview = await context.backend.previewH3Generation({ ...runInput, mode: 'video', operation: 'h3-run' } as import('../../canvas/generation-contract.js').CanvasGenerationCommand);
                const clips = Array.isArray(preview.clips) ? preview.clips : [];
                const diagnostics = Array.isArray(preview.blockedTargets) ? preview.blockedTargets : Array.isArray(preview.diagnostics) ? preview.diagnostics : [];
                const diagnosticCounts = Object.fromEntries(new Map(diagnostics.map(({ code }) => [code, 0])));
                for (const { code } of diagnostics) diagnosticCounts[code]++;
                const scope = { ...runInput, revision: preview.revision, planHash: preview.planHash, pageSize, view };
                const selection = createHash("sha256").update(JSON.stringify(scope)).digest("hex");
                const reusedTargetCount = preview.reusedTargets?.length ?? 0;
                const targetKey = ({ nodeId, segmentId }: { nodeId: string; segmentId: string }) => JSON.stringify([nodeId, segmentId]);
                const blockedKeys = new Set(diagnostics.map(targetKey));
                // Older Backend versions used any-pass `ready`; never forward it as all-pass.
                const readyKeys = new Set((preview.readyTargets ?? []).map(targetKey).filter(key => !blockedKeys.has(key)));
                const batch = preview.batch ?? summarizeBatchPreflight(readyKeys.size, blockedKeys.size);
                const totals = { ready: batch.status === 'ready', batch, targetCount: batch.targetCount,
                    readyTargetCount: batch.readyCount, blockedTargetCount: batch.blockedCount,
                    reusedTargetCount, diagnosticCount: diagnostics.length, diagnosticCounts };
                if (view === 'summary') return { ...totals, projectId: runInput.projectId, revision: preview.revision, planHash: preview.planHash,
                    nextRead: clips.length ? { tool: 'h3_preview_run', input: { ...runInput, view: 'full', pageSize } } : undefined,
                    diagnosticsRead: diagnostics.length ? { tool: 'h3_preview_run', input: { ...runInput, view: 'diagnostics', pageSize } } : undefined,
                    reusedRead: reusedTargetCount ? { tool: 'h3_preview_run', input: { ...runInput, view: 'reused', pageSize } } : undefined,
                };
                let offset = 0;
                if (cursor) {
                    let decoded: Record<string, unknown>;
                    try { decoded = JSON.parse(decodeURIComponent(String(cursor))); } catch { throw new Error('INVALID_CURSOR'); }
                    if (decoded.selection !== selection) throw new Error('READ_CURSOR_EXPIRED: 预检内容或目标范围已变化，请重新读取 summary');
                    offset = Number(decoded.offset);
                    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('INVALID_CURSOR');
                }
                const rows = view === 'diagnostics' ? diagnostics : view === 'reused' ? preview.reusedTargets ?? [] : clips;
                const page = rows.slice(offset, offset + pageSize), nextOffset = offset + page.length;
                const nextCursor = nextOffset < rows.length ? encodeURIComponent(JSON.stringify({ selection, offset: nextOffset })) : null;
                return { ...totals, projectId: runInput.projectId, revision: preview.revision, planHash: preview.planHash, view, offset, pageSize, nextCursor,
                    ...(view === 'diagnostics' ? { blockedTargets: page } : view === 'reused' ? { reusedTargets: page } : {
                        clipOffset: offset, clips: (page as typeof clips).map(row => ({ ...row, status: readyKeys.has(targetKey(row)) ? 'ready' : 'blocked' })),
                    }) };
            },
            h3_get_defaults: async () => context.backend.getH3Defaults(),
            h3_set_defaults: async (input) => {
                const settings = input.settings && typeof input.settings === "object" && !Array.isArray(input.settings) ? input.settings as Record<string, unknown> : {};
                const defaults = await context.backend.setH3Defaults(normalizeH3GenerationSettings(settings));
                return { ok: true, settingCount: Object.keys(defaults).length };
            },
            h3_reset_defaults: async () => { await context.backend.resetH3Defaults(); return { ok: true, defaults: null }; },
            canvas_list_reference_assets: async (input) => {
                const projectId = String(input.projectId || "");
                if (!projectId || !context.backend.get) throw new Error("缺少 projectId 或 Backend 参考资产接口");
                const result = await context.backend.get(canvasReferenceAssetsPath(projectId));
                return { ...(result as Record<string, unknown>), projectId };
            },
            canvas_update_reference_asset: async (input) => {
                const projectId = String(input.projectId || "");
                const patch = input.asset && typeof input.asset === "object" && !Array.isArray(input.asset) ? input.asset as Record<string, unknown> : {};
                if (!projectId || !patch.id || !context.backend.post) throw new Error("projectId 和 asset.id 必填，并需要 Backend 参考资产接口");
                return context.backend.post(canvasReferenceAssetsPath(projectId), patch);
            },
            canvas_analyze_reference_asset: async (input) => {
                const projectId = String(input.projectId || "");
                if (!projectId || !context.backend.post) throw new Error("缺少 projectId 或 Backend 参考资产接口");
                return context.backend.post(canvasReferenceAnalysisPath(projectId), referenceAnalysisSchema.parse({
                    assetId: input.assetId, role: input.role, tags: input.tags, summary: input.summary, model: input.model,
                }));
            },
            h3_set_reference_bindings: async (input) => {
                const projectId = String(input.projectId || "");
                const nodeId = String(input.nodeId || "");
                const segmentId = String(input.segmentId || "");
                const { project, node } = await getProjectNode(context, projectId, nodeId, undefined, undefined, h3ContextDependencies(input, nodeId));
                const segment = segmentsOf(node).find((item) => String(item.id || "") === segmentId);
                if (!segment) throw new Error(`找不到片段:${segmentId}`);
                const rawBindings = Array.isArray(input.bindings) ? input.bindings as Array<Record<string, unknown>> : [];
                const bindings = referenceBindingsOf({ referenceBindings: rawBindings }).bindings;
                if (bindings.length !== rawBindings.length) throw new Error("每个参考绑定都必须包含稳定的 id 和 assetId");
                const expectedBindings = Array.isArray(input.expectedBindings) ? input.expectedBindings : segment.referenceBindings;
                assertReferenceCompilation(compileReferenceSubmission(project, { ...segment, referenceBindings: bindings }));
                const operation: Record<string, unknown> = { type: "update_h3_segment", nodeId, segmentId, patch: { referenceBindings: bindings }, expectedFields: { referenceBindings: expectedFieldValue(expectedBindings) } };
                const result = await context.backend.applyCanvasOperations(projectId, [operation], Number(project.revision || 0));
                return { ok: true, projectId, nodeId, segmentId, bindingCount: bindings.length, revision: result.revision };
            },
            h3_replace_storyboard_binding: async (input) => {
                const projectId = String(input.projectId || "");
                const nodeId = String(input.nodeId || "");
                const segmentId = String(input.segmentId || "");
                const bindingId = String(input.bindingId || "");
                const assetId = String(input.assetId || "");
                const expectedStorageKey = String(input.expectedStorageKey || "");
                const { project, node } = await getProjectNode(context, projectId, nodeId, undefined, undefined, h3ContextDependencies(input, nodeId));
                if (!isH3Node(node)) throw new Error(`节点 ${nodeId} 不是 MiniMax H3 节点`);
                const segment = segmentsOf(node).find((item) => String(item.id || "") === segmentId);
                if (!segment || !Array.isArray(segment.referenceBindings)) throw new Error(`找不到原始 Clip 参考绑定:${segmentId}`);
                if (["queued", "running"].includes(String(segment.status || ""))) throw new Error(`Clip 正在运行，暂不能替换参考:${segmentId}`);
                const bindings = referenceBindingsOf(segment).bindings;
                const index = bindings.findIndex((binding) => binding.id === bindingId);
                if (index < 0 || bindings[index].role !== "storyboard") throw new Error(`找不到 storyboard binding:${bindingId}`);
                const asset = referenceCatalogOf(project).find((item) => item.id === assetId);
                if (!asset || inferReferenceRole(asset) !== "storyboard") throw new Error(`找不到分镜参考资产:${assetId}`);
                const storageKey = String(asset.storageKey || "");
                if (!storageKey.startsWith("image:")) throw new Error(`分镜资产缺少图片 storageKey:${assetId}`);
                const sourceNodeId = String(asset.sourceNodeId || "");
                if (sourceNodeId) {
                    const source = (Array.isArray(project.nodes) ? project.nodes : []).find((item) => String((item as Record<string, unknown>).id || "") === sourceNodeId) as AgentCanvasNode | undefined;
                    if (!source || activeImageOf(source).storageKey !== storageKey) throw new Error(`分镜资产与源节点活动图不一致:${assetId}`);
                }
                const previous = bindings[index];
                if (previous.storageKey === storageKey && previous.assetId === assetId) return { ok: true, unchanged: true, projectId, nodeId, segmentId, bindingId, storageKey };
                // 省略 expectedStorageKey 时以本次读到的原绑定为准；写入仍带 expectedFields 做服务端 CAS。
                if (expectedStorageKey && previous.storageKey !== expectedStorageKey) throw new Error(`binding ${bindingId} 已变化；当前 storageKey:${previous.storageKey || ""}`);
                bindings[index] = { ...previous, assetId, label: asset.label, storageKey, url: `/media/${encodeURIComponent(storageKey)}`, mimeType: asset.mimeType || "image/png", sourceNodeId };
                assertReferenceCompilation(compileReferenceSubmission(project, { ...segment, referenceBindings: bindings }));
                const result = await context.backend.applyCanvasOperations(projectId, [{ type: "update_h3_segment", nodeId, segmentId, patch: { referenceBindings: bindings }, expectedFields: { referenceBindings: segment.referenceBindings } }], Number(project.revision || 0));
                return { ok: true, projectId, nodeId, segmentId, bindingId, oldStorageKey: previous.storageKey, storageKey, revision: result.revision };
            },
            canvas_get_storyboard_slots: async (input) => {
                const projectId = String(input.projectId || "");
                const project = await context.getCanvasProject(projectId);
                const groupId = String(input.groupId || "");
                const revision = Number(project.revision || 0);
                if (!groupId) {
                    const groups = listStoryboardGroups(project).map((group) => ({
                        groupId: group.groupId,
                        title: group.title,
                        slotCount: group.slots.length,
                        slotSource: group.slotSource,
                        declaredShotCount: group.declaredShotCount,
                        issueCodes: [...new Set(group.issues.map((issue) => issue.code))],
                    }));
                    return { ok: true, projectId, revision, groupCount: groups.length, groups, nextRead: groups.length ? "传 groupId 读取该组逐槽位详情" : "项目内没有有序分镜组" };
                }
                const resolved = resolveStoryboardGroupSlots(project, groupId);
                return { ok: true, projectId, revision, ...resolved };
            },
            canvas_replace_storyboard_slots: async (input) => {
                const projectId = String(input.projectId || "");
                const groupId = String(input.groupId || "");
                const dryRun = input.dryRun === true;
                const project = await context.getCanvasProject(projectId);
                const nodes = Array.isArray(project.nodes) ? project.nodes as AgentCanvasNode[] : [];
                const resolved = resolveStoryboardGroupSlots(project, groupId);
                if (!resolved.slots.length) throw new Error(`${resolved.issues.find((issue) => issue.code === "STORYBOARD_SLOT_EMPTY")?.message || `分镜组没有可识别的槽位:${groupId}`}；请先在画布上把镜头图归入该组`);
                const metadata = recordOf(nodes.find((item) => item.id === groupId)?.metadata);
                const slots = resolved.slots.map((slot) => slot.nodeId);
                const sources = Array.isArray(metadata.sourceGroupSlots) ? [...metadata.sourceGroupSlots].map(String) : [...slots];
                const explicitRatio = parseAspectRatio(input.expectedAspectRatio);
                if (input.expectedAspectRatio && !explicitRatio) throw new Error("expectedAspectRatio 必须为宽:高，例如 9:16");
                const baseline = resolved.slots.find((slot) => slot.width > 0 && slot.height > 0);
                const targetRatio = explicitRatio ?? (baseline ? baseline.width / baseline.height : undefined);
                if (!targetRatio) throw new Error("无法从现有槽位推导目标画幅：组内还没有带尺寸的图，请显式传 expectedAspectRatio");
                const targetRatioText = String(input.expectedAspectRatio || "") || aspectRatioOf(baseline!.width, baseline!.height) || "";
                const catalog = referenceCatalogOf(project);
                const raw = Array.isArray(input.slots) ? input.slots.map(recordOf) : [];
                if (!raw.length) throw new Error("slots 至少指定一项");
                const used = new Set<number>();
                const usedAssets = new Set<string>();
                const operations: Array<Record<string, unknown>> = [];
                const changed: Array<Record<string, unknown>> = [];
                let sourceResynced = false;
                const blocked: Array<{ slot: number; code: string; message: string }> = [];
                const processEntry = (entry: Record<string, any>) => {
                    const index = Number(entry.slot) - 1;
                    const nodeId = String(entry.nodeId || "");
                    if (!Number.isInteger(index) || index < 0 || index >= slots.length || used.has(index)) throw new Error(`STORYBOARD_SLOT_INVALID: 槽位 ${String(entry.slot)} 无效或重复；该组当前 ${slots.length} 个槽位（1–${slots.length}）`);
                    used.add(index);
                    const currentNodeId = slots[index];
                    const unchanged = currentNodeId === nodeId;
                    const expectedNodeId = String(entry.expectedNodeId || "");
                    if (!unchanged && expectedNodeId && currentNodeId !== expectedNodeId) throw new Error(`STORYBOARD_SLOT_CHANGED: 第 ${index + 1} 槽已变化；当前节点 ${currentNodeId}`);
                    const node = nodes.find((item) => item.id === nodeId);
                    const nodeMetadata = recordOf(node?.metadata);
                    if (!node || String(nodeMetadata.status || "") !== "success") throw new Error(`STORYBOARD_SLOT_NO_RESULT: 新分镜节点尚无成功结果:${nodeId}`);
                    const image = readNodeImage(node as unknown as Record<string, any>);
                    if (!image.storageKey.startsWith("image:")) throw new Error(`STORYBOARD_SLOT_INVALID_MEDIA: 新分镜 storageKey 不是有效的 image: 媒体键:${nodeId}`);
                    if (!(image.width > 0 && image.height > 0)) throw new Error(`STORYBOARD_SLOT_INVALID_DIMENSIONS: 新分镜图片缺少有效宽高:${nodeId}`);
                    if (!matchesAspectRatio(image.width, image.height, targetRatio)) throw new Error(`STORYBOARD_ASPECT_MISMATCH: 第 ${index + 1} 槽图片 ${image.width}×${image.height}（${aspectRatioOf(image.width, image.height) || "未知"}）不符合目标画幅 ${targetRatioText}`);
                    let assetIds = Array.isArray(entry.assetIds) ? [...new Set(entry.assetIds.map(String))] : [];
                    let created: ReturnType<typeof buildStoryboardAsset> | undefined;
                    if (!assetIds.length) {
                        // 换图最常见的诉求是「换一张」，不该强制调用方先手工登记资产。
                        const reusable = findStoryboardAsset(project, nodeId, image.storageKey);
                        if (reusable) assetIds = [reusable.id];
                        else {
                            created = buildStoryboardAsset({ nodeId, storageKey: image.storageKey, label: String(entry.label || `${resolved.title || "分镜"} 第${index + 1}镜`), url: `/media/${encodeURIComponent(image.storageKey)}`, mimeType: image.mimeType || "image/png" });
                            assetIds = [created.id];
                        }
                    }
                    for (const assetId of assetIds) {
                        if (usedAssets.has(assetId)) throw new Error(`STORYBOARD_ASSET_DUPLICATE: 参考资产在多个槽位重复:${assetId}`);
                        usedAssets.add(assetId);
                        const asset = created && created.id === assetId ? created : catalog.find((item) => item.id === assetId);
                        if (!asset) throw new Error(`STORYBOARD_ASSET_NOT_FOUND: 找不到分镜参考资产:${assetId}`);
                        if (inferReferenceRole(asset) !== "storyboard") throw new Error(`STORYBOARD_ASSET_ROLE: 资产 ${assetId} 的职责不是 storyboard`);
                        if (unchanged && !created && (asset.storageKey !== image.storageKey || asset.sourceNodeId !== nodeId)) throw new Error(`STORYBOARD_ASSET_STALE: 第 ${index + 1} 槽成员已更新，但资产 ${assetId} 未同步`);
                        if (!unchanged || created) operations.push({ type: "upsert_reference_asset", asset: created ?? { ...asset, ...(entry.label ? { label: String(entry.label) } : {}), storageKey: image.storageKey, url: `/media/${encodeURIComponent(image.storageKey)}`, sourceNodeId: nodeId, updatedAt: new Date().toISOString() } });
                    }
                    if (unchanged && sources[index] !== nodeId) {
                        // 来源槽位账本漂移不该让整批替换失败，直接按实际成员纠正。
                        sources[index] = nodeId;
                        sourceResynced = true;
                    }
                    slots[index] = nodeId;
                    sources[index] = nodeId;
                    changed.push({ slot: index + 1, oldNodeId: currentNodeId, nodeId, storageKey: image.storageKey, width: image.width, height: image.height, assetIds, autoAsset: Boolean(created), unchanged });
                };
                for (const entry of raw) {
                    try {
                        processEntry(entry);
                    } catch (error) {
                        // 预检要一次看全所有被拒槽位；真正写入时才在第一个错误上停下。
                        if (!dryRun) throw error;
                        const message = error instanceof Error ? error.message : String(error);
                        const separator = message.indexOf(": ");
                        const code = separator > 0 ? message.slice(0, separator) : "STORYBOARD_SLOT_REJECTED";
                        blocked.push({ slot: Number(entry.slot) || 0, code, message: separator > 0 ? message.slice(separator + 2) : message });
                        used.delete(Number(entry.slot) - 1);
                    }
                }
                if (new Set(slots).size !== slots.length) throw new Error("分镜组成员不能重复");
                const rebuildNeeded = resolved.slotSource !== "groupSlots" || sourceResynced;
                if (dryRun) return { ok: true, dryRun: true, ready: blocked.length === 0, applied: false, projectId, groupId, revision: Number(project.revision || 0), slotSource: resolved.slotSource, targetAspectRatio: targetRatioText, slots: changed, blocked, issues: resolved.issues };
                if (!operations.length && !rebuildNeeded) return { ok: true, unchanged: true, projectId, groupId, revision: project.revision, slotSource: resolved.slotSource, targetAspectRatio: targetRatioText, slots: changed, issues: resolved.issues };
                operations.unshift({ type: "update_node", id: groupId, metadata: { groupSlots: slots, sourceGroupSlots: sources } });
                const result = await context.backend.applyCanvasOperations(projectId, operations, Number(project.revision || 0));
                return { ok: true, projectId, groupId, revision: result.revision, slotSource: resolved.slotSource, targetAspectRatio: targetRatioText, rebuilt: resolved.slotSource !== "groupSlots" || sourceResynced, slots: changed, issues: resolved.issues };
            },
            h3_bind_existing_character_groups: async (input) => {
                const projectId = String(input.projectId || "");
                const nodeId = String(input.nodeId || "");
                const segmentId = String(input.segmentId || "");
                const { project, node } = await getProjectNode(context, projectId, nodeId, undefined, undefined, h3ContextDependencies(input, nodeId));
                const projectNodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, unknown>> : [];
                if (!isH3Node(node)) throw new Error(`节点 ${nodeId} 不是 MiniMax H3 节点`);
                const segment = segmentsOf(node).find((item) => String(item.id || "") === segmentId);
                if (!segment) throw new Error(`找不到片段:${segmentId}`);
                const rawCharacters = Array.isArray(input.characters) ? input.characters as Array<Record<string, unknown>> : [];
                const removeGroupIds = Array.isArray(input.removeGroupIds) ? input.removeGroupIds.map(String) : [];
                const characterCandidate = buildCharacterCandidate(projectNodes, segment, rawCharacters, removeGroupIds);
                const { built, requestedNodeIds, nextGroups, nextBindings, removedGroupIds } = characterCandidate;
                const candidate = { ...segment, h3CharacterGroups: nextGroups, referenceBindings: nextBindings };
                const compilation = compileReferenceSubmission(project, candidate);
                assertReferenceCompilation(compilation);
                const expectedFields = expectedFieldsForSegment(segment);
                const operations: Record<string, unknown>[] = [{ type: "update_h3_segment", nodeId, segmentId, patch: { h3CharacterGroups: nextGroups, referenceBindings: nextBindings }, expectedFields }];
                const connections = Array.isArray(project.connections) ? project.connections as Array<Record<string, unknown>> : [];
                let nextOrder = connections.filter((connection) => String(connection.toNodeId || "") === nodeId).length;
                for (const item of built) {
                    const alreadyConnected = connections.some((connection) => String(connection.fromNodeId || "") === item.characterNodeId && String(connection.toNodeId || "") === nodeId);
                    if (!alreadyConnected) operations.push({ type: "connect_nodes", fromNodeId: item.characterNodeId, toNodeId: nodeId, role: "reference", order: nextOrder++ });
                }
                const result = await context.backend.applyCanvasOperations(projectId, operations, Number(project.revision || 0));
                const refreshedProject = result.project;
                const refreshedNode = refreshedProject && (Array.isArray(refreshedProject.nodes) ? refreshedProject.nodes : []).find((item) => String((item as Record<string, unknown>).id || "") === nodeId) as AgentCanvasNode | undefined;
                const refreshedSegment = refreshedNode && segmentsOf(refreshedNode).find((item) => String(item.id || "") === segmentId);
                if (!refreshedProject || !refreshedSegment) throw new Error(`角色组写入后读取失败:${segmentId}`);
                const refreshedCompilation = compileReferenceSubmission(refreshedProject, refreshedSegment);
                assertReferenceCompilation(refreshedCompilation);
                const refreshedConnections = Array.isArray(refreshedProject.connections) ? refreshedProject.connections as Array<Record<string, unknown>> : [];
                return {
                    ok: true,
                    projectId,
                    nodeId,
                    segmentId,
                    revision: result.revision,
                    groups: built.map((item) => ({ characterNodeId: item.characterNodeId, groupId: item.built.group.id, catalogCount: item.built.group.outfits.length, enabledCount: item.built.group.outfits.filter((outfit) => outfit.enabled).length })),
                    removedGroupIds: [...removedGroupIds],
                    bindingCount: refreshedCompilation.references.filter((reference) => reference.groupId).length,
                    connectionCount: refreshedConnections.filter((connection) => requestedNodeIds.has(String(connection.fromNodeId || "")) && String(connection.toNodeId || "") === nodeId).length,
                };
            },
            h3_set_character_look: async (input) => {
                const projectId = String(input.projectId || "");
                const nodeId = String(input.nodeId || "");
                const segmentId = String(input.segmentId || "");
                const requestedNodeId = String(input.characterNodeId || "");
                const storageKey = String(input.storageKey || "");
                if (!requestedNodeId || !storageKey) throw new Error("characterNodeId 与 storageKey 必填");
                const { project, node } = await getProjectNode(context, projectId, nodeId, undefined, undefined, h3ContextDependencies(input, nodeId));
                const projectNodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, unknown>> : [];
                if (!isH3Node(node)) throw new Error(`节点 ${nodeId} 不是 MiniMax H3 节点`);
                const segment = segmentsOf(node).find((item) => String(item.id || "") === segmentId);
                if (!segment) throw new Error(`找不到片段:${segmentId}`);
                // 反查本集 character 节点（共享节点 ID 也映射到本集引用节点）
                const localNode = projectNodes.find((item) => String(item.id || "") === requestedNodeId)
                    || projectNodes.find((item) => {
                        const meta = item.metadata && typeof item.metadata === "object" ? item.metadata as Record<string, unknown> : undefined;
                        return [meta?.sharedAssetReference, meta?.sharedAssetOrigin].some((value) => {
                            const ref = value && typeof value === "object" ? value as Record<string, unknown> : undefined;
                            return Boolean(ref) && [ref!.sourceNodeId, ref!.nodeId].some((id) => String(id || "") === requestedNodeId);
                        });
                    });
                if (!localNode || String(localNode.type || "") !== "character") throw new Error(`找不到 character 节点:${requestedNodeId}`);
                const characterNodeId = String(localNode.id || requestedNodeId);
                const previousBindings = referenceBindingsOf(segment).bindings;
                // 定位该角色的普通派生参考槽位：共享绑定不保存 sourceNodeId，按稳定 assetId 反查。
                // 本集 character 节点的 sharedAssetReference.assetId 即绑定的权威身份（含派生后缀时归一同比较）。
                const localMeta = localNode.metadata && typeof localNode.metadata === "object" ? localNode.metadata as Record<string, unknown> : {};
                const refMeta = [localMeta.sharedAssetReference, localMeta.sharedAssetOrigin].find((value) => value && typeof value === "object") as Record<string, unknown> | undefined;
                const nodeAssetId = String(refMeta?.assetId || localMeta.characterAssetId || "");
                const canonicalAssetId = (id: string) => id.replace(/-[0-9a-f]{8,}$/, "");
                const slot = previousBindings.find((binding) => !binding.groupId
                    && binding.role === "character_identity"
                    && (binding.mediaType === "image" || !binding.mediaType)
                    && nodeAssetId && canonicalAssetId(binding.assetId) === canonicalAssetId(nodeAssetId));
                if (!slot) throw new Error(`片段 ${segmentId} 没有角色 ${characterNodeId}(asset=${nodeAssetId || '?'}) 的普通参考槽位可替换；若已是角色组造型请用 h3_bind_existing_character_groups 调整`);
                const existingGroups = segment.h3CharacterGroups && typeof segment.h3CharacterGroups === "object" && !Array.isArray(segment.h3CharacterGroups) ? segment.h3CharacterGroups as Record<string, unknown> : {};
                const existingGroup = Object.values(existingGroups).map((value) => value as Record<string, unknown>).find((group) => String(group.characterNodeId || "") === characterNodeId);
                const subjectId = typeof input.subjectId === "string" && input.subjectId.trim()
                    ? input.subjectId.trim()
                    : String((slot as Record<string, unknown>).subjectId || existingGroup?.subjectId || characterNodeId);
                const built = buildCharacterGroupFromExistingNode(localNode, { selectedOutfitStorageKeys: [storageKey], subjectId, existingGroup });
                const lookRefs = buildLookReplacementRefs(built, slot as ReferenceBinding);
                const nextGroups: Record<string, unknown> = { ...existingGroups, [built.group.id]: built.group };
                // 原位替换普通槽位（保持数组顺序与 <Picture N> 编号对齐），声线绑定追加到末尾
                const slotId = String((slot as Record<string, unknown>).id || "");
                const audioRefs = lookRefs.filter((ref) => ref.mediaType === "audio");
                const nextBindings = previousBindings.map((binding) => String((binding as Record<string, unknown>).id || "") === slotId ? lookRefs[0] : binding)
                    .concat(audioRefs);
                // 造型 binding 原位替换普通槽位（复用其 id/label），编译后占用同一 <Picture N>。
                // 提示词正文的 <Subject N> in <Picture N> 保持原样即语义正确，不改 prompt。
                const candidate = { ...segment, h3CharacterGroups: nextGroups, referenceBindings: nextBindings };
                const compilation = compileReferenceSubmission(project, candidate);
                assertReferenceCompilation(compilation);
                const expectedFields = expectedFieldsForSegment(segment);
                const operations: Record<string, unknown>[] = [{ type: "update_h3_segment", nodeId, segmentId, patch: { h3CharacterGroups: nextGroups, referenceBindings: nextBindings }, expectedFields }];
                const connections = Array.isArray(project.connections) ? project.connections as Array<Record<string, unknown>> : [];
                if (!connections.some((connection) => String(connection.fromNodeId || "") === characterNodeId && String(connection.toNodeId || "") === nodeId)) {
                    operations.push({ type: "connect_nodes", fromNodeId: characterNodeId, toNodeId: nodeId, role: "reference", order: connections.filter((connection) => String(connection.toNodeId || "") === nodeId).length });
                }
                const result = await context.backend.applyCanvasOperations(projectId, operations, Number(project.revision || 0));
                const refreshedProject = result.project;
                const refreshedNode = refreshedProject && (Array.isArray(refreshedProject.nodes) ? refreshedProject.nodes : []).find((item) => String((item as Record<string, unknown>).id || "") === nodeId) as AgentCanvasNode | undefined;
                const refreshedSegment = refreshedNode && segmentsOf(refreshedNode).find((item) => String(item.id || "") === segmentId);
                if (!refreshedProject || !refreshedSegment) throw new Error(`造型写入后读取失败:${segmentId}`);
                const refreshedCompilation = compileReferenceSubmission(refreshedProject, refreshedSegment);
                assertReferenceCompilation(refreshedCompilation);
                const lookBinding = refreshedCompilation.references.find((reference) => String((reference as Record<string, unknown>).groupId || "") === built.group.id);
                return {
                    ok: true,
                    projectId, nodeId, segmentId,
                    revision: result.revision,
                    characterNodeId,
                    groupId: built.group.id,
                    look: { storageKey, label: lookBinding?.label || "", picture: lookBinding?.token || (String((slot as Record<string, unknown>).label || "").startsWith("<Picture") ? String((slot as Record<string, unknown>).label) : "") },
                    reusedPicture: String((slot as Record<string, unknown>).label || "").startsWith("<Picture") ? String((slot as Record<string, unknown>).label) : null,
                    bindingCount: refreshedCompilation.references.length,
                };
            },
            h3_get_character_looks: async (input) => {
                const projectId = String(input.projectId || "");
                const nodeId = String(input.nodeId || "");
                if (!nodeId) throw new Error("nodeId 必填");
                const { node } = await getProjectNode(context, projectId, nodeId, undefined, undefined, h3ContextDependencies(input, nodeId));
                if (!node) throw new Error(`找不到节点：${nodeId}`);
                if (String(node.type || "") !== "character") throw new Error(`节点 ${nodeId} 不是 character 节点；h3_get_character_looks 只读 character 节点的造型目录`);
                const meta = node.metadata && typeof node.metadata === "object" ? node.metadata as Record<string, unknown> : {};
                const rawImages = Array.isArray(meta.characterImages) ? meta.characterImages : [];
                const primaryIndex = Number(meta.characterPrimaryIndex);
                const looks = rawImages.map((image, index) => {
                    const rec = image && typeof image === "object" ? image as Record<string, unknown> : {};
                    const storageKey = typeof rec.storageKey === "string" && rec.storageKey ? rec.storageKey : (typeof rec.url === "string" ? rec.url : "");
                    return {
                        index,
                        storageKey,
                        name: typeof rec.outfit === "string" && rec.outfit ? rec.outfit : (typeof rec.name === "string" ? rec.name : ""),
                        role: typeof rec.role === "string" ? rec.role : "character_turnaround",
                        isPrimary: Number.isFinite(primaryIndex) && index === primaryIndex,
                        url: typeof rec.url === "string" ? rec.url : undefined,
                    };
                }).filter((look) => Boolean(look.storageKey));
                return {
                    ok: true,
                    projectId,
                    nodeId,
                    characterName: typeof meta.characterName === "string" && meta.characterName ? meta.characterName : (node.title ? String(node.title) : ""),
                    characterAssetId: typeof meta.characterAssetId === "string" ? meta.characterAssetId : "",
                    characterPrimaryIndex: Number.isFinite(primaryIndex) ? primaryIndex : null,
                    lookCount: looks.length,
                    looks,
                };
            },
            h3_prepare_clip: async (input) => {
                const projectId = String(input.projectId || "");
                const nodeId = String(input.nodeId || "");
                const segmentId = String(input.segmentId || "");
                const { project, node } = await getProjectNode(context, projectId, nodeId, undefined, undefined, h3ContextDependencies(input, nodeId));
                const projectNodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, unknown>> : [];
                if (!isH3Node(node)) throw new Error(`节点 ${nodeId} 不是 MiniMax H3 节点`);
                const expectedRevision = Number(project.revision || 0);
                if (input.expectedRevision !== undefined && input.expectedRevision !== expectedRevision) throw Object.assign(new Error(`revision 基线冲突：期望 ${input.expectedRevision}，当前 ${expectedRevision}`), { code: "REVISION_CONFLICT", expectedRevision: input.expectedRevision, actualRevision: expectedRevision });
                const segments = segmentsOf(node);
                const segment = segments.find((item) => String(item.id || "") === segmentId);
                if (!segment) throw new Error(`找不到片段:${segmentId}`);
                const rawPatch = input.patch && typeof input.patch === "object" && !Array.isArray(input.patch) ? input.patch as Record<string, unknown> : {};
                for (const key of new Set(["id", "metadata", "segments", "__proto__", "constructor", "prototype", "h3CharacterGroups", "characterGroups", "referenceBindings", "audioReferenceMode", "autoVoiceGroupIds", "voiceReferenceNotes", ...H3_RUNTIME_SEGMENT_FIELDS])) {
                    if (Object.prototype.hasOwnProperty.call(rawPatch, key)) throw new Error(`h3_prepare_clip 不允许直接修改 ${key}`);
                }
                const explicitSourceId = input.inheritFromSegmentId ? String(input.inheritFromSegmentId) : undefined;
                if (explicitSourceId && !segments.some((item) => String(item.id || "") === explicitSourceId)) throw new Error(`找不到继承来源片段:${explicitSourceId}`);
                const source = selectH3InheritanceSource(segments, segmentId, explicitSourceId);
                if (explicitSourceId && !source) throw new Error(`继承来源片段未完成，不能作为已验证基线:${explicitSourceId}`);
                const inherited = inheritedH3Params(node, source?.id ? String(source.id) : undefined, segments);
                const preparedPatch: Record<string, unknown> = { ...inherited, ...rawPatch };
                if (Array.isArray(input.referenceBindings)) {
                    const rawBindings = input.referenceBindings as Array<Record<string, unknown>>;
                    const bindings = referenceBindingsOf({ referenceBindings: rawBindings }).bindings;
                    if (bindings.length !== rawBindings.length) throw new Error("每个参考绑定都必须包含稳定的 id 和 assetId");
                    preparedPatch.referenceBindings = bindings;
                }
                let candidate: H3Segment = { ...segment, ...preparedPatch };
                let characterCandidate: ReturnType<typeof buildCharacterCandidate> | undefined;
                if (Array.isArray(input.characters)) {
                    characterCandidate = buildCharacterCandidate(projectNodes, candidate, input.characters as Array<Record<string, unknown>>);
                    preparedPatch.h3CharacterGroups = characterCandidate.nextGroups;
                    preparedPatch.referenceBindings = characterCandidate.nextBindings;
                    candidate = { ...segment, ...preparedPatch };
                }
                if (Object.hasOwn(preparedPatch, "duration") && (typeof preparedPatch.duration !== "number" || !Number.isFinite(preparedPatch.duration) || preparedPatch.duration <= 0)) throw Object.assign(new Error("patch.duration 必须为正数"), { code: "INVALID_INPUT" });
                if (Object.hasOwn(preparedPatch, "prompt") && typeof preparedPatch.prompt !== "string") throw Object.assign(new Error("patch.prompt 必须为字符串"), { code: "INVALID_INPUT" });
                const writesPrompt = typeof preparedPatch.prompt === "string";
                const compilation = compileReferenceSubmission(project, candidate, { strictAuthoredReferences: writesPrompt });
                if (writesPrompt) candidate.prompt = preparedPatch.prompt = authoredPromptForWrite(compilation);
                assertReferenceCompilation(compilation);
                if (input.dryRun === true) return { ok: true, applied: false, projectId, nodeId, segmentId, revision: expectedRevision, snapshot: buildH3ClipSnapshot(candidate, compilation, { ...(source?.id ? { sourceSegmentId: String(source.id) } : {}), changedSettings: diffH3Settings(inherited, candidate) }) };
                const operations: Record<string, unknown>[] = [{
                    type: "update_h3_segment",
                    nodeId,
                    segmentId,
                    patch: preparedPatch,
                    expectedFields: {
                        ...(segment.h3CharacterGroups !== undefined || preparedPatch.h3CharacterGroups !== undefined ? { h3CharacterGroups: expectedFieldValue(segment.h3CharacterGroups) } : {}),
                        ...(segment.referenceBindings !== undefined || preparedPatch.referenceBindings !== undefined ? { referenceBindings: expectedFieldValue(segment.referenceBindings) } : {}),
                    },
                }];
                if (characterCandidate) {
                    const connections = Array.isArray(project.connections) ? project.connections as Array<Record<string, unknown>> : [];
                    let nextOrder = connections.filter((connection) => String(connection.toNodeId || "") === nodeId).length;
                    for (const item of characterCandidate.built) {
                        const alreadyConnected = connections.some((connection) => String(connection.fromNodeId || "") === item.characterNodeId && String(connection.toNodeId || "") === nodeId);
                        if (!alreadyConnected) operations.push({ type: "connect_nodes", fromNodeId: item.characterNodeId, toNodeId: nodeId, role: "reference", order: nextOrder++ });
                    }
                }
                const operationId = randomUUID();
                const result = await context.backend.applyCanvasOperations(projectId, operations, expectedRevision, operationId, true);
                const refreshedProject = result.project;
                const refreshedNode = refreshedProject && (Array.isArray(refreshedProject.nodes) ? refreshedProject.nodes : []).find((item) => String((item as Record<string, unknown>).id || "") === nodeId) as AgentCanvasNode | undefined;
                const refreshedSegment = refreshedNode && segmentsOf(refreshedNode).find((item) => String(item.id || "") === segmentId);
                if (!refreshedProject || !refreshedSegment) throw new Error(`H3 片段准备后读取失败:${segmentId}`);
                const refreshedCompilation = compileReferenceSubmission(refreshedProject, refreshedSegment);
                assertReferenceCompilation(refreshedCompilation);
                const committedFields = committedH3Fields(refreshedSegment, Object.keys(preparedPatch));
                return { ok: true, committed: true, applied: true, replayed: result.duplicated === true, operationId, projectId, nodeId, segmentId, revision: result.revision, updatedFields: Object.keys(preparedPatch), ...committedFields };
            },
            canvas_validate_generation: async (input) => {
                const projectId = String(input.projectId || "");
                const nodeId = String(input.nodeId || "");
                const segmentId = String(input.segmentId || "");
                const { project, node } = await getProjectNode(context, projectId, nodeId);
                const segment = segmentsOf(node).find((item) => String(item.id || "") === segmentId);
                if (!segment) throw new Error(`找不到片段:${segmentId}`);
                const validation = compileReferenceSubmission(project, segment);
                // `ok` 会被 MCP 观测层当成“工具执行失败”，而预检跑通本身就是成功；
                // 校验结论用 ready 表达，避免把“发现阻断项”记成一次工具失败。
                const ready = validation.issues.every((issue) => issue.severity !== "error");
                const executionPreview = await context.backend.previewH3Generation?.({ mode: 'video', operation: 'h3-run', projectId, nodeId, segmentId, skipCompleted: false, params: input.params as Record<string, unknown> | undefined });
                return { ready: ready && (executionPreview?.ready ?? true), blockingIssues: [...validation.issues.filter((issue) => issue.severity === "error"), ...(executionPreview?.diagnostics || [])], projectId, nodeId, segmentId, validation, snapshot: buildH3ClipSnapshot(segment, validation), executionPreview };
            },
            h3_apply_video_plan: async (input) => {
                const projectId = String(input.projectId || "");
                const nodeId = String(input.nodeId || "");
                if (input.language !== undefined && String(input.language) !== "zh-CN") throw new Error("H3 视频计划当前只接受 language=zh-CN");
                const beforeSegmentId = String(input.beforeSegmentId || "").trim();
                const afterSegmentId = String(input.afterSegmentId || "").trim();
                if (beforeSegmentId && afterSegmentId) throw new Error("beforeSegmentId 与 afterSegmentId 只能指定一个");
                if (input.replaceSegments !== false && (beforeSegmentId || afterSegmentId)) throw new Error("beforeSegmentId / afterSegmentId 只支持 replaceSegments=false 追加模式");
                const { project, node } = await getProjectNode(context, projectId, nodeId, undefined, undefined, h3ContextDependencies(input, nodeId));
                if (!isH3Node(node)) throw new Error(`节点 ${nodeId} 不是 MiniMax H3 节点；请用 canvas_create_node 创建 nodeType=minimax-h3:video`);
                const rawSegments = Array.isArray(input.segments) ? input.segments as H3PlannedSegment[] : [];
                if (rawSegments.some((item) => Object.prototype.hasOwnProperty.call(item, "h3CharacterGroups") || Object.prototype.hasOwnProperty.call(item, "characterGroups"))) throw new Error("角色组必须通过 h3_bind_existing_character_groups 写入");
                validateVideoPlan(rawSegments);
                const existing = segmentsOf(node);
                // 计划只描述剧情字段；节点上的生成参数（模型/LoRA/采样等）必须继承下来，
                // 否则前端 H3Runner 会按 segment 缺省值静默回退到错误模型。
                const inherited = inheritedH3Params(node);
                const next = rawSegments.map((item) => {
                    const normalized = normalizePlannedSegment(item) as Record<string, unknown>;
                    const carriesReferences = Object.prototype.hasOwnProperty.call(item, "references");
                    if (!carriesReferences) {
                        delete normalized.refs;
                        delete normalized.refItems;
                        delete normalized.referenceBindings;
                    }
                    const previous = existing.find((segment) => String(segment.id || "") === String(normalized.id || ""));
                    const preservedReferences = previous ? Object.fromEntries(["refs", "refItems", "referenceBindings"].filter((key) => normalized[key] === undefined && previous[key] !== undefined).map((key) => [key, previous[key]])) : {};
                    return { ...inherited, ...preservedReferences, ...normalized };
                });
                const operations: Record<string, unknown>[] = input.replaceSegments === false
                    ? next.map((segment, index) => {
                        if (!segment.id) throw new Error("append 路径要求新段携带 id（add_h3_segment 必填）");
                        const insertAfterPrevious = index > 0 && (beforeSegmentId || afterSegmentId);
                        return {
                            type: "add_h3_segment",
                            nodeId,
                            segment,
                            ...(index === 0 && beforeSegmentId ? { beforeSegmentId } : {}),
                            ...(index === 0 && afterSegmentId ? { afterSegmentId } : {}),
                            ...(insertAfterPrevious ? { afterSegmentId: String(next[index - 1].id) } : {}),
                        };
                    })
                    : [{ type: "replace_h3_segments", nodeId, segments: next }];
                const result = await context.backend.applyCanvasOperations(projectId, operations, Number(project.revision || 0));
                const updatedNode = (result.project.nodes as Array<Record<string, unknown>>).find((item) => String(item.id || "") === nodeId) as AgentCanvasNode | undefined;
                const updatedSegments = updatedNode ? segmentsOf(updatedNode) : [];
                const segmentIds = next.map((segment) => String(segment.id || ""));
                const positions = segmentIds.map((segmentId) => ({ segmentId, index: updatedSegments.findIndex((segment) => String(segment.id || "") === segmentId) }));
                if (positions.some((item) => item.index < 0)) throw new Error("视频计划写入后读取片段顺序失败");
                return { ok: true, projectId, nodeId, count: next.length, segmentIds, positions };
            },
            h3_write_storyboard_prompt: async (input) => {
                const projectId = String(input.projectId || "");
                const nodeId = String(input.nodeId || "");
                const segmentId = String(input.segmentId || "");
                const { project, node } = await getProjectNode(context, projectId, nodeId);
                if (!isH3Node(node)) throw new Error(`节点 ${nodeId} 不是 MiniMax H3 节点`);
                const segment = segmentsOf(node).find((item) => String(item.id || "") === segmentId);
                if (!segment) throw new Error(`找不到片段:${segmentId}`);
                if (recordOf(segment.productionClipProjection).targetId) throw new Error("FORMAL_CLIP_OWNED: 正式 Clip 正文请用 production_edit 的 set_director_clip_prompt 更新，可与 Shot 修改同批提交。本工具只写入草稿 Clip。");
                const promptStarted = Date.now();
                const merged = mergeStoryboardInput(segment.storyboardInput, input, { existingShotCount: Array.isArray(segment.storyboardShots) ? segment.storyboardShots.length : 0 });
                const generated = writeStoryboardPrompt(project, segment, {
                    ...merged.input,
                    ...(Array.isArray(input.referenceBindings) ? { referenceBindings: input.referenceBindings } : {}),
                });
                const promptBuildMs = Date.now() - promptStarted;
                if (input.dryRun === true) return { ok: true, dryRun: true, applied: false, unchanged: generated.unchanged, projectId, nodeId, segmentId, revision: Number(project.revision || 0), fingerprint: generated.fingerprint, subjectCount: generated.subjectCount, shotCount: generated.shotCount, shotIds: merged.shotIds, changedShotIds: merged.changedShotIds, established: merged.established, prompt: generated.prompt, promptLength: generated.prompt.length, referenceBindings: generated.referenceBindings || [], storyboardShots: generated.storyboardShots || [], storyboardDurations: generated.storyboardDurations, timings: { promptBuildMs, applyMs: 0 } };
                if (generated.unchanged) return { ok: true, unchanged: true, projectId, nodeId, segmentId, fingerprint: generated.fingerprint, subjectCount: generated.subjectCount, shotCount: generated.shotCount, shotIds: merged.shotIds, changedShotIds: merged.changedShotIds, promptLength: String(segment.prompt || "").length, timings: { promptBuildMs, applyMs: 0 } };
                const applyStarted = Date.now();
                const result = await context.backend.applyCanvasOperations(projectId, [{ type: "update_h3_segment", nodeId, segmentId, patch: {
                    prompt: generated.prompt,
                    ...(generated.referenceBindings ? { referenceBindings: generated.referenceBindings } : {}),
                    ...(generated.storyboardShots ? { storyboardShots: generated.storyboardShots } : {}),
                    ...(generated.storyboardInput ? { storyboardInput: generated.storyboardInput } : {}),
                    ...(generated.cache ? { storyboardPromptCache: generated.cache } : {}),
                    ...(Object.keys(generated.storyboardDurations).length ? { storyboardDurations: generated.storyboardDurations } : {}),
                }}], Number(project.revision || 0));
                const refreshed = (result.project.nodes as Array<Record<string, unknown>>).find((item) => String(item.id || "") === nodeId) as AgentCanvasNode | undefined;
                const updated = refreshed && segmentsOf(refreshed).find((item) => String(item.id || "") === segmentId);
                if (!updated) throw new Error(`分镜提示词写入后读取失败:${segmentId}`);
                return { ok: true, unchanged: false, projectId, nodeId, segmentId, fingerprint: generated.fingerprint, subjectCount: generated.subjectCount, shotCount: generated.shotCount, shotIds: merged.shotIds, changedShotIds: merged.changedShotIds, established: merged.established, promptLength: generated.prompt.length, timings: { promptBuildMs, applyMs: Date.now() - applyStarted } };
            },
            h3_list_models: async (input) => {
                const query = modelCatalogReadSchema.parse(input);
                if (!context.comfyUi.modelCatalog) throw new Error("Backend 模型目录定向读取能力不可用，请更新服务");
                return context.comfyUi.modelCatalog(query);
            },
            h3_get_clip: async (input) => {
                const batch = Array.isArray(input.segmentIds);
                if (batch === (input.segmentId !== undefined)) throw Object.assign(new Error("segmentId 与 segmentIds 必须二选一"), { code: "INVALID_INPUT" });
                if (batch && (!(input.segmentIds as unknown[]).length || (Array.isArray(input.include) && input.include.some(value => value !== "runtime")) || input.taskId !== undefined || input.storageKey !== undefined)) throw Object.assign(new Error("批量读取仅支持保存摘要、fields 和 include:runtime；编译正文、参考和结果请使用单个 segmentId"), { code: "INVALID_INPUT" });
                const readOne = async (input: Record<string, unknown>, projectSnapshot?: Record<string, unknown>) => {
                    const include = new Set(Array.isArray(input.include) ? input.include.map(String) : []);
                    const { projectId, nodeId, segmentId, segment, revision, timings, snapshot, unchanged } = await readH3Clip(context, input, undefined, include.has("prompt") || include.has("references"), projectSnapshot);
                    if ((input.taskId !== undefined || input.storageKey !== undefined) && !include.has("result")) throw Object.assign(new Error("taskId/storageKey 必须与 include:result 一起使用，不能被总览查询忽略"), { code: "INVALID_INPUT" });
                    const result = include.has("result") ? await readClipResult(context, input, segment) : undefined;
                    const projected = unchanged || input.fields === undefined ? {} : projectNarrativeFields(segment, input.fields);
                    const bindings = resolveCharacterGroupBindings(referenceBindingsOf(segment).bindings, segment);
                    const runtime = runtimeValuesOf(segment);
                    const groups = recordOf(segment.h3CharacterGroups);
                    // 顶层统一状态：revision/status/resultStorageKey/runtimeTaskId 固定在顶层（旧字段不删），
                    // 并按段上 runtimeTaskId/parentTaskId 发现当前任务链（子任务+父任务+进度+最后活动）。
                    const discovered = await discoverClipTasks(context, segment).catch(() => ({} as Awaited<ReturnType<typeof discoverClipTasks>>));
                    const currentTask = recordOf(discovered.task);
                    const runtimeTaskId = String(segment.runtimeTaskId || currentTask.id || "");
                    const resultStorageKey = String(segment.resultStorageKey || "");
                    return {
                        ok: true,
                        ...(unchanged ? { unchanged: true } : {}),
                        projectId,
                        nodeId,
                        segmentId,
                        clipId: String(segment.id || ""),
                        targetId: h3TargetIdOf(segment) || null,
                        revision,
                        status: String(segment.status || "idle"),
                        resultStorageKey: resultStorageKey || undefined,
                        runtimeTaskId: runtimeTaskId || undefined,
                        ...(Object.keys(discovered).length ? { task: discovered.task, parentTask: discovered.parentTask, children: discovered.children, taskError: discovered.error } : {}),
                        segment: {
                            id: String(segment.id || ""), sourceShotId: String(segment.sourceShotId || ""), title: String(segment.title || ""), duration: segment.duration, taskMode: String(segment.taskMode || ""),
                            status: String(segment.status || "idle"),
                            progress: Number(segment.progress || 0),
                            runtimeTaskId: segment.runtimeTaskId,
                            resultStorageKey: segment.resultStorageKey,
                            hasResult: Boolean(segment.result || segment.resultStorageKey),
                        },
                        prompt: unchanged ? { unchanged: true } : { semanticLength: String(segment.prompt || "").length, compiledLength: snapshot ? snapshot.prompt.compiled.length : null, compiledAvailable: Boolean(snapshot) },
                        runtimeFieldCount: Object.keys(runtime).length,
                        referenceCount: snapshot ? snapshot.references.length : bindings.filter(binding => binding.enabled).length,
                        characterGroupCount: Object.keys(groups).length,
                        ...(unchanged ? {} : snapshot ? { issueCounts: issueCountsOf(snapshot.issues) } : { validationDeferred: true }),
                        timings,
                        ...projected,
                        ...(include.has("prompt") && snapshot ? { prompt: snapshot.prompt } : {}),
                        ...(include.has("references") && snapshot ? { references: snapshot.references, subjectMap: snapshot.subjectMap, characterGroups: snapshot.characterGroups } : {}),
                        ...(include.has("runtime") && !unchanged ? { runtime } : {}),
                        ...(result ? { result } : {}),
                    };
                };
                if (!batch) return readOne(input);
                const segmentIds = [...new Set((input.segmentIds as string[]))];
                const projectId = String(input.projectId || ""), nodeId = String(input.nodeId || "");
                if (!nodeId) throw Object.assign(new Error("批量读取（segmentIds）必须提供 nodeId；单段读取可省略 nodeId，按 segmentId 自动定位所在节点"), { code: "INVALID_INPUT" });
                const started = Date.now();
                const project = context.getCanvasH3Context ? await context.getCanvasH3Context(projectId, nodeId, undefined, undefined, { segmentIds, savedOnly: true }) : await context.getCanvasProject(projectId);
                const node = (project.nodes as AgentCanvasNode[] || []).find(node => node.id === nodeId);
                if (!node || !isH3Node(node)) throw new Error(`找不到 H3 画布节点:${nodeId}`);
                const available = new Set(segmentsOf(node).flatMap(segment => [String(segment.id || ""), h3TargetIdOf(segment)].filter(Boolean)));
                const items = await Promise.all(segmentIds.filter(id => available.has(id)).map(segmentId => readOne({ ...input, segmentId }, project)));
                return { ok: true, projectId, nodeId, revision: Number(project.revision || 0), requestedCount: segmentIds.length, returnedCount: items.length,
                    items, missingSegmentIds: segmentIds.filter(id => !available.has(id)), timings: { projectReadMs: Date.now() - started } };
            },
            h3_get_clip_prompt: async (input) => {
                if (input.view === "storyboard") {
                    // 结构化分镜基线：增量改写前先读它，才知道每一镜当前写了什么。
                    const { projectId, nodeId, segmentId, revision, timings, segment } = await readH3Clip(context, input, undefined, false);
                    const storyboard = recordOf(segment?.storyboardInput);
                    const shots = Array.isArray(storyboard.shots) ? storyboard.shots : [];
                    return {
                        ok: true, projectId, nodeId, segmentId, revision,
                        storyboard: {
                            established: shots.length > 0,
                            summary: String(storyboard.summary || ""),
                            openingDescription: String(storyboard.openingDescription || ""),
                            shots,
                            overallSoundscape: String(storyboard.overallSoundscape || ""),
                            nonDiegeticMusic: String(storyboard.nonDiegeticMusic || ""),
                        },
                        nextWrite: shots.length
                            ? { tool: "h3_write_storyboard_prompt", input: { projectId, nodeId, segmentId, shots: [{ id: String(recordOf(shots[0]).id || ""), description: "新的分镜描述" }] } }
                            : { tool: "h3_write_storyboard_prompt", input: { projectId, nodeId, segmentId, openingDescription: "开场总体描述", shots: [{ description: "第一镜描述" }], overallSoundscape: "整体声景", nonDiegeticMusic: "配乐" } },
                        timings,
                    };
                }
                const { projectId, nodeId, segmentId, revision, timings, snapshot } = await readH3Clip(context, input);
                const prompt = snapshot!.prompt;
                const semantic = prompt.semantic, compiled = prompt.compiled;
                const hash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
                if (!input.view || input.view === "summary") return {
                    ok: true, projectId, nodeId, segmentId, revision,
                    prompt: {
                        semantic: { characters: semantic.length, bytes: Buffer.byteLength(semantic, "utf8"), sha256: hash(semantic) },
                        compiled: { characters: compiled.length, bytes: Buffer.byteLength(compiled, "utf8"), sha256: hash(compiled) },
                    },
                    nextRead: { tool: "h3_get_clip_prompt", input: { projectId, nodeId, segmentId, view: "compiled", chunkBytes: 32768 } },
                    timings,
                };
                const view = input.view === "semantic" ? "semantic" : "compiled";
                const value = view === "semantic" ? semantic : compiled;
                const chunkBytes = Math.min(65536, Math.max(1, Number(input.chunkBytes) || 32768));
                const selection = JSON.stringify({ projectId, nodeId, segmentId, revision, view, sha256: hash(value) });
                let offset = 0;
                if (input.cursor) {
                    let cursor: Record<string, unknown>;
                    try { cursor = JSON.parse(decodeURIComponent(String(input.cursor))); } catch { throw new Error("INVALID_CURSOR"); }
                    if (cursor.selection !== selection) throw new Error("READ_CURSOR_EXPIRED: Clip 内容或版本已变化，请从当前版本重新读取");
                    offset = Number(cursor.offset);
                    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("INVALID_CURSOR");
                }
                const bytes = new TextEncoder().encode(value);
                if (offset > bytes.length || (offset < bytes.length && (bytes[offset] & 0xc0) === 0x80)) throw new Error("INVALID_CURSOR: 非 UTF-8 边界");
                let end = Math.min(bytes.length, offset + chunkBytes);
                while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
                if (end === offset && offset < bytes.length) throw new Error("CHUNK_TOO_SMALL: chunkBytes 无法容纳下一个字符");
                const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.slice(offset, end));
                const nextCursor = end < bytes.length ? encodeURIComponent(JSON.stringify({ selection, offset: end })) : null;
                return { ok: true, projectId, nodeId, segmentId, revision, view, sha256: hash(value), bytes: bytes.length, offset, text, nextCursor, timings };
            },
            h3_get_clip_references: async (input) => {
                const { projectId, nodeId, segmentId, revision, timings, snapshot } = await readH3Clip(context, input);
                return { ok: true, projectId, nodeId, segmentId, revision, references: snapshot!.references, referenceCount: snapshot!.referenceCount, bindings: snapshot!.bindings, bindingCount: snapshot!.bindingCount, enabledCount: snapshot!.enabledCount, ...(snapshot!.labelMapHash ? { labelMapHash: snapshot!.labelMapHash } : {}), characterGroups: snapshot!.characterGroups, subjectMap: snapshot!.subjectMap, issues: snapshot!.issues, timings };
            },
            h3_get_clip_runtime: async (input) => {
                const { projectId, nodeId, segmentId, segment, revision, timings } = await readH3Clip(context, input, undefined, false);
                const preview = input.view === "saved" ? undefined : await context.backend.previewH3Generation?.({ mode: 'video', operation: 'h3-run', projectId, nodeId, segmentId, skipCompleted: false });
                return { ok: true, projectId, nodeId, segmentId, revision, runtime: runtimeValuesOf(segment), ...(preview ? { ...preview.clips[0], planHash: preview.planHash, diagnostics: preview.diagnostics, ready: preview.ready } : {}), timings };
            },
            h3_get_node: async (input) => {
                const nodeId = String(input.nodeId || "");
                const projectId = String(input.projectId || "");
                const summary = context.backend.getCanvasH3NodeSummary ? await context.backend.getCanvasH3NodeSummary(projectId, nodeId) : undefined;
                const { project, node } = summary ? { project: summary, node: (Array.isArray(summary.nodes) ? summary.nodes : []).find(value => String((value as Record<string, unknown>).id || "") === nodeId) as AgentCanvasNode | undefined } : await getProjectNode(context, projectId, nodeId);
                if (!node) throw new Error(`找不到画布节点:${String(input.nodeId || "")}`);
                if (!isH3Node(node)) throw new Error(`节点 ${nodeId} 不是 MiniMax H3 节点`);
                return { projectId: String(input.projectId || ""), revision: Number(project.revision || 0), ...h3NodeSummary(node) };
            },
            h3_run_clip: async (input) => {
                const nodeId = String(input.nodeId || "");
                const projectId = String(input.projectId || "");
                const { node } = await getProjectNode(context, projectId, nodeId);
                if (!node) throw new Error(`找不到画布节点:${nodeId}`);
                if (!isH3Node(node)) throw new Error(`节点 ${nodeId} 不是 MiniMax H3 节点`);
                const result = await context.backend.canvasRunGeneration({
                    mode: "video",
                    operation: "h3-run",
                    projectId,
                    nodeId,
                    ...(typeof input.segmentId === "string" ? { segmentId: input.segmentId } : {}),
                    ...(typeof input.segmentIndex === "number" ? { segmentIndex: input.segmentIndex } : {}),
                    ...(typeof input.endSegmentId === "string" ? { endSegmentId: input.endSegmentId } : {}),
                    ...(typeof input.runFromCurrent === "boolean" ? { runFromCurrent: input.runFromCurrent } : {}),
                    ...(typeof input.skipCompleted === "boolean" ? { skipCompleted: input.skipCompleted } : {}),
                    ...(typeof input.forceRegenerate === "boolean" ? { forceRegenerate: input.forceRegenerate } : {}),
                    params: (input.params as Record<string, unknown>) || {},
                    ...(typeof input.expectedPlanHash === "string" ? { expectedPlanHash: input.expectedPlanHash } : {}),
                    ...(typeof input.idempotencyKey === "string" ? { idempotencyKey: input.idempotencyKey } : {}),
                });
                if (!result.task) throw new Error("Backend H3 运行未返回任务");
                return summarizeRuntimeTask(result.task);
            },
            h3_get_task: async (input) => {
                const taskId = String(input.taskId || "");
                const { task } = await context.backend.getTask(taskId);
                return summarizeRuntimeTask(task);
            },
            h3_cancel_task: async (input) => {
                const taskId = String(input.taskId || "");
                return summarizeRuntimeTask(await context.backend.cancelTask(taskId));
            },
            h3_reclaim_task: async (input) => {
                const taskId = String(input.taskId || "");
                return summarizeRuntimeTask(await context.backend.reclaimTask(taskId));
            },
            h3_status: async (input) => {
                // 轻量统一状态：一次返回 backend、engine/ComfyUI、队列与当前运行任务。
                // 任一子项不可用都记结构化错误码（SERVICE_UNAVAILABLE + status/kind），不返回空数据冒充就绪。
                const errors: Record<string, unknown> = {};
                const note = (key: string, cause: unknown) => { errors[key] = unavailableError(cause); };
                let backend: Record<string, unknown> | undefined;
                const healthApi = context.backend as unknown as { health?: () => Promise<Record<string, unknown>> };
                if (typeof healthApi.health === "function") {
                    try { backend = await healthApi.health(); }
                    catch (cause) { note("backend", cause); }
                }
                let queue: Record<string, unknown> | undefined;
                const listApi = context.backend as unknown as { listTasks?: (options?: Record<string, unknown>) => Promise<unknown[]> };
                if (typeof listApi.listTasks === "function") {
                    try {
                        const running = await listApi.listTasks({ status: "running", limit: 20 });
                        const queued = await listApi.listTasks({ status: "queued", limit: 50 });
                        const summarizeQueue = (rows: unknown[]) => (Array.isArray(rows) ? rows : []).map(row => summarizeRuntimeTask(row as import("../../runtime/types.js").RuntimeTask));
                        const runningTasks = summarizeQueue(running as unknown[]);
                        const queuedTasks = summarizeQueue(queued as unknown[]);
                        queue = { runningCount: runningTasks.length, queuedCount: queuedTasks.length, runningTasks, queuedTasks };
                    } catch (cause) { note("queue", cause); }
                }
                const clipTask: Record<string, unknown> = {};
                let scope: { projectId: string; nodeId: string; segmentId: string } | undefined;
                if (input.projectId && input.segmentId) {
                    try {
                        const { projectId, nodeId, segment } = await readH3Clip(context, { ...input, segmentId: String(input.segmentId) }, undefined, false);
                        scope = { projectId, nodeId, segmentId: String(segment.id) };
                        Object.assign(clipTask, await discoverClipTasks(context, segment));
                    } catch (cause) { note("clipTask", cause); }
                } else if (input.taskId) {
                    try {
                        const { task } = await context.backend.getTask(String(input.taskId));
                        clipTask.task = summarizeRuntimeTask(task);
                        if (task.parentTaskId) {
                            try { clipTask.parentTask = summarizeRuntimeTask((await context.backend.getTask(task.parentTaskId)).task); }
                            catch { /* 父任务不可读不影响子任务回执 */ }
                        }
                        clipTask.children = [clipTask.task];
                    } catch (cause) { note("task", cause); }
                }
                let comfy: Record<string, unknown> | undefined;
                try { comfy = await context.comfyUi?.status?.(errors.clipTask && !scope ? undefined : { h3: true, scope }); }
                catch (cause) { note("comfyui", cause); }
                const backendReady = !("backend" in errors) && (backend ? backend.ok === true : comfy?.ok === true);
                const readiness = comfy?.h3;
                const ready = backendReady && comfy?.engineConnected === true && !(errors.clipTask && !scope)
                    && (readiness === undefined ? comfy.connected === true : recordOf(readiness).ready === true);
                return {
                    ok: true,
                    ready,
                    ...(readiness !== undefined ? { readiness } : {}),
                    backend: backend ? { ok: Boolean(backend.ok), protocolVersion: backend.protocolVersion, node: backend.node, pid: backend.pid, url: (context.backend as { backendUrl?: string }).backendUrl } : { url: (context.backend as { backendUrl?: string }).backendUrl },
                    engine: comfy ? { connected: comfy.engineConnected === true, url: String(comfy.engine || ""), engine: comfy.engine ?? null } : undefined,
                    executor: comfy ? { connected: comfy.connected === true, url: String(comfy.url || ""), checkedAt: comfy.checkedAt, failedStage: comfy.failedStage, httpStatus: comfy.httpStatus } : undefined,
                    comfyui: comfy,
                    queue,
                    currentTask: clipTask.task,
                    parentTask: clipTask.parentTask,
                    children: clipTask.children,
                    ...(Object.keys(clipTask).length && !("task" in clipTask) ? { clipTask } : {}),
                    ...(Object.keys(errors).length ? { errors } : {}),
                };
            },
            h3_patch_clip_text: async (input, _context, request) => {
                const projectId = String(input.projectId || "");
                const segmentId = String(input.segmentId || "");
                const field = String(input.field || "prompt");
                if (!segmentId) throw Object.assign(new Error("segmentId 必填"), { code: "INVALID_INPUT" });
                if (!["prompt", "openingState", "endingState", "continuityIn", "continuityOut", "summary", "soundscape", "music"].includes(field)) throw Object.assign(new Error(`field 只支持标量文本字段，当前:${field}`), { code: "INVALID_INPUT" });
                const replacements = Array.isArray(input.replacements) ? input.replacements : [];
                if (!replacements.length) throw Object.assign(new Error("replacements 必须为非空数组"), { code: "INVALID_INPUT" });
                const read = await readH3Clip(context, input, request?.signal, false, undefined, field === "prompt");
                const segment = read.segment, revision = read.revision;
                const nodeId = String(read.nodeId || input.nodeId || "");
                if (input.expectedRevision !== undefined && (!Number.isInteger(Number(input.expectedRevision)) || Number(input.expectedRevision) !== revision)) {
                    throw Object.assign(new Error(`画布版本冲突：expectedRevision=${String(input.expectedRevision)}，当前 revision=${revision}`), { code: "REVISION_CONFLICT", expectedRevision: Number(input.expectedRevision), actualRevision: revision, projectId, nodeId, segmentId });
                }
                if (typeof segment[field] !== "string") throw Object.assign(new Error(`字段 ${field} 不存在或不是字符串`), { code: "INVALID_INPUT", field });
                // 逐项唯一命中校验：0 命中或多命中整批拒写（先全部校验，再一次性替换）。
                let nextText = String(segment[field]);
                const applied: Array<{ oldText: string; newText: string; index: number }> = [];
                for (const raw of replacements) {
                    const item = recordOf(raw);
                    const oldText = String(item.oldText ?? "");
                    const newText = String(item.newText ?? "");
                    if (!oldText || oldText === newText) throw Object.assign(new Error("replacements 每项需要非空 oldText 且与 newText 不同"), { code: "INVALID_INPUT" });
                    const first = nextText.indexOf(oldText);
                    const matches = first < 0 ? 0 : nextText.split(oldText).length - 1;
                    if (matches !== 1) {
                        throw Object.assign(new Error(`精确替换命中次数不符：field=${field}，oldText 命中=${matches}（要求唯一命中 1）`), {
                            code: "EDIT_TARGET_MISMATCH", field, expectedMatches: 1, actualMatches: matches,
                            details: { projectId, nodeId, segmentId, field, oldTextPreview: oldText.slice(0, 80) },
                        });
                    }
                    applied.push({ oldText, newText, index: first });
                    nextText = nextText.slice(0, first) + newText + nextText.slice(first + oldText.length);
                }
                const operationId = String(input.operationId || `h3-patch:${randomUUID()}`);
                const requestBody = { projectId, nodeId, segmentId, field, replacements, expectedRevision: revision };
                const identity = { tool: "h3_patch_clip_text", targetId: nodeId, projectId, request: requestBody };
                const existing = await context.backend.checkMcpCommandReceipt(operationId, identity, request?.signal).catch(() => ({ command: null }) as { command: Record<string, unknown> | null });
                if (existing.command?.status === "committed") return { ...recordOf(existing.command.receipt), replayed: true };
                if (existing.command?.status === "rejected") throw Object.assign(new Error(String(recordOf(existing.command.error).message || "命令已拒绝")), { code: String(recordOf(existing.command.error).code || "MCP_COMMAND_REJECTED") });
                const patch: Record<string, unknown> = { [field]: nextText };
                const formal = Boolean(recordOf(segment.productionClipProjection).targetId);
                // 直改熔断（正式制作 Clip）：经 targetClipMappings/productionClipProjection 反查确认属正式制作后，
                // 默认拒绝直改；显式 allowDirectClipEdit:true + reason（>=8 字）才放行。草稿 Clip 不受影响。
                if (formal && !(input.allowDirectClipEdit === true && typeof input.reason === "string" && input.reason.trim().length >= 8)) {
                    throw Object.assign(new Error("DIRECT_CLIP_EDIT_BLOCKED: 正式制作 Clip 的完整正文请通过 production_edit 的 set_director_clip_prompt 写入，保留源稿对白"), {
                        code: "DIRECT_CLIP_EDIT_BLOCKED",
                        suggestedAction: { tool: "production_edit", message: "用 set_director_clip_prompt 更新完整正文；覆盖已有内容须显式 allowDirectClipEdit:true + reason（>=8 字）。只有确需改变台词时才先修改源稿对白。" },
                        details: { projectId, nodeId, segmentId, field, targetId: String(recordOf(segment.productionClipProjection).targetId || "") },
                    });
                }
                if (formal) {
                    // 正式 Clip 正文只能经授权回写：以 readH3Clip 读到的 revision 做 CAS 基线，Backend 侧再校验归属。
                    patch.promptCustom = true;
                }
                if (field === "prompt") {
                    nextText = authoredPromptForWrite(compileReferenceSubmission(read.project, { ...segment, prompt: nextText }, { strictAuthoredReferences: true }), { projectId, nodeId, segmentId });
                    patch.prompt = nextText;
                }
                const operations = [{ type: "update_h3_segment", nodeId, segmentId, patch, expectedFields: { [field]: String(segment[field]) } }];
                const result = await context.backend.applyCanvasOperations(projectId, operations, revision, operationId, true, identity, request?.signal);
                // 回读校验：写入后的字段必须与预期文本一致，否则报错（不静默成功）。
                const refreshedNode = (Array.isArray(result.project.nodes) ? result.project.nodes : []).find((value) => String((value as Record<string, unknown>).id || "") === nodeId) as AgentCanvasNode | undefined;
                const refreshed = refreshedNode ? segmentsOf(refreshedNode).find((item) => String(item.id || "") === segmentId || h3SegmentMatchesId(item, segmentId)) : undefined;
                if (!refreshed || String(refreshed[field] || "") !== nextText) {
                    throw Object.assign(new Error("写入后回读校验失败：字段文本与预期不一致"), { code: "WRITE_VERIFY_FAILED", details: { projectId, nodeId, segmentId, field } });
                }
                return {
                    ok: true, applied: true, replayed: result.duplicated === true,
                    ...(formal ? { source: "direct_clip_edit" } : {}),
                    projectId, nodeId, segmentId, field, revision: result.revision,
                    operationId, replacementCount: applied.length,
                    replacements: applied.map(item => ({ oldText: item.oldText, newText: item.newText, index: item.index })),
                    promptLength: nextText.length,
                };
            },
            h3_cancel_clip_task: async (input) => {
                const projectId = String(input.projectId || "");
                const segmentId = String(input.segmentId || "");
                if (!projectId || !segmentId) throw Object.assign(new Error("projectId 与 segmentId 必填"), { code: "INVALID_INPUT" });
                const { nodeId, segment } = await readH3Clip(context, input, undefined, false);
                const discovered = await discoverClipTasks(context, segment);
                const child = recordOf(discovered.task);
                const parent = recordOf(discovered.parentTask);
                const childTaskId = String(segment.runtimeTaskId || "");
                const parentTaskId = String(segment.parentTaskId || child.parentTaskId || parent.id || (child.kind === "canvas-h3-run" ? child.id : ""));
                const scope = input.scope === "parent" ? "parent" : "child";
                const targetId = scope === "parent" ? parentTaskId : childTaskId;
                if (input.taskId && String(input.taskId) !== targetId)
                    throw Object.assign(new Error("Clip 的任务绑定已变化，未停止其他任务"), { code: "TASK_BINDING_CHANGED" });
                if (!targetId || scope === "child" && targetId === parentTaskId) {
                    throw Object.assign(new Error("该 Clip 当前没有可取消的子任务；整批停止请明确传 scope=parent"), {
                        code: "TASK_NOT_FOUND",
                        details: { projectId, nodeId, segmentId, runtimeTaskId: String(segment.runtimeTaskId || ""), parentTaskId, expected: { taskId: null, storageKey: String(segment.resultStorageKey || "") }, actual: { taskId: String(input.taskId || ""), storageKey: "" } },
                    });
                }
                let cancelled: ReturnType<typeof summarizeRuntimeTask>;
                try {
                    cancelled = summarizeRuntimeTask(await context.backend.cancelTask(targetId, { projectId, nodeId, segmentId, childTaskId, scope }));
                } catch (cause) {
                    const source = cause && typeof cause === "object" ? cause as Record<string, unknown> : {};
                    throw Object.assign(cause instanceof Error ? cause : new Error(String(cause)), {
                        code: typeof source.code === "string" ? source.code : undefined,
                        details: { projectId, nodeId, segmentId, scope, taskId: targetId, parentTaskId: parentTaskId || null, runtimeTaskId: String(segment.runtimeTaskId || ""), resultStorageKey: String(segment.resultStorageKey || "") },
                    });
                }
                return {
                    ok: true, cancelled: true, scope,
                    projectId, nodeId, segmentId,
                    task: cancelled,
                    parentTask: parent.id ? parent : undefined,
                    taskId: cancelled.id, parentTaskId: parentTaskId || undefined,
                    status: cancelled.status,
                };
            },
            h3_prepare_clip_updates: async (input) => {
                const projectId = String(input.projectId || ""), nodeId = String(input.nodeId || "");
                const files = context.backend.preparedH3Updates;
                if (!files) throw new Error("当前 Backend 未提供原生修改稿文件入口");
                const source = await files.readSource(String(input.filePath || ""), String(input.fileSha256 || ""));
                const { project, node } = await getProjectNode(context, projectId, nodeId);
                const revision = Number(project.revision || 0), segments = segmentsOf(node);
                const originalUpdates = readPreparedSource(source.value, projectId, nodeId, revision, segments);
                const original = buildH3BatchUpdates(project, node, originalUpdates);
                assertPreparedInvariants(source.value, original.entries.map((entry) => segments[entry.segmentIndex]), original.candidates);
                const selected = original.entries.map((entry, index) => selectCompactUpdate(segments[entry.segmentIndex], originalUpdates[index], original.operations[index].patch as Record<string, unknown>));
                const updates = selected.map((value) => value.update);
                const built = buildH3BatchUpdates(project, node, updates);
                if (JSON.stringify(built.candidates) !== JSON.stringify(original.candidates)) throw new Error("紧凑表达与批准修改稿不一致");
                const previewEntries = addPreparedPatchPreviews(built.entries, built.entries.map((entry) => segments[entry.segmentIndex]), built.candidates);
                // A single bounded diff list, not both the literal-edit preview and the patch preview.
                for (const entry of previewEntries) if (entry.editSummary) entry.editSummary = { ...entry.editSummary, previews: [], previewTruncated: true };
                const plan: PreparedH3Plan = {
                    formatVersion: 1, projectId, nodeId, revision, operationId: `h3-prepared:${randomUUID()}`,
                    operations: built.operations, entries: previewEntries,
                    previewItems: previewEntries.map((entry, index) => ({ ...entry, ...committedH3Fields(built.candidates[index], entry.updatedFields) })),
                    selection: selected.map((value, index) => ({ segmentId: built.entries[index].segmentId, fields: value.fields })),
                    sourceSha256: source.sha256, sourceBytes: source.bytes,
                    originalUpdateBytes: Buffer.byteLength(JSON.stringify(originalUpdates)), selectedUpdateBytes: Buffer.byteLength(JSON.stringify(updates)),
                };
                const preparedId = await files.save(plan as unknown as Record<string, unknown>);
                return { ok: true, applied: false, valueSource: "proposed", projectId, nodeId, preparedId, revision, count: plan.entries.length,
                    items: plan.previewItems, selection: plan.selection, sourceSha256: plan.sourceSha256, sourceBytes: plan.sourceBytes,
                    originalUpdateBytes: plan.originalUpdateBytes, selectedUpdateBytes: plan.selectedUpdateBytes };
            },
            h3_discard_clip_updates: async (input) => {
                const files = context.backend.preparedH3Updates;
                if (!files) throw new Error("当前 Backend 未提供原生修改稿文件入口");
                const preparedId = String(input.preparedId || ""), plan = await files.read(preparedId);
                if (plan.projectId !== input.projectId || plan.nodeId !== input.nodeId) throw new Error("冻结方案目标 projectId/nodeId 不符");
                await files.discard(preparedId);
                return { ok: true, discarded: true, preparedId, projectId: plan.projectId, nodeId: plan.nodeId };
            },
            h3_update_clips: async (input, _context, request) => {
                const projectId = String(input.projectId || "");
                const nodeId = String(input.nodeId || "");
                if (input.dryRun !== undefined && typeof input.dryRun !== "boolean") throw new Error("dryRun 必须为布尔值");
                if (input.preparedId !== undefined) {
                    if (typeof input.preparedId !== "string" || !input.preparedId || input.updates !== undefined) throw new Error("preparedId 与 updates 互斥，且必须为非空句柄");
                    if (input.operationId !== undefined) throw Object.assign(new Error("preparedId 已冻结其 operationId，不能覆盖"), { code: "INVALID_INPUT" });
                    const files = context.backend.preparedH3Updates;
                    if (!files) throw new Error("当前 Backend 未提供原生修改稿文件入口");
                    const plan = await files.read(input.preparedId) as unknown as PreparedH3Plan;
                    if (plan.projectId !== projectId || plan.nodeId !== nodeId) throw new Error("冻结方案目标 projectId/nodeId 不符");
                    if (input.expectedRevision !== undefined && input.expectedRevision !== plan.revision) throw new Error("expectedRevision 不能覆盖冻结方案 revision");
                    if (input.dryRun === true) {
                        const { project } = await getProjectNode(context, projectId, nodeId, undefined, request?.signal, h3ContextDependencies(plan.operations, nodeId));
                        if (Number(project.revision || 0) !== plan.revision) throw new Error(`画布版本冲突：expectedRevision=${plan.revision}，当前 revision=${String(project.revision)}`);
                        return { ok: true, atomic: true, dryRun: true, applied: false, valueSource: "proposed", projectId, nodeId, preparedId: input.preparedId,
                            revision: plan.revision, count: plan.entries.length, items: plan.previewItems };
                    }
                    // Exactly the frozen operations/revision/operationId: Backend resolves an old receipt before CAS.
                    // Never recompile a retry against a new reference map or silently rebase after a lost response.
                    const result = await context.backend.applyCanvasOperations(projectId, plan.operations, plan.revision, plan.operationId, true, undefined, request?.signal);
                    const refreshedNode = (Array.isArray(result.project.nodes) ? result.project.nodes : []).find((value) => (value as Record<string, unknown>).id === nodeId) as AgentCanvasNode | undefined;
                    if (!refreshedNode) throw new Error(`批量更新后读取失败:${nodeId}`);
                    const refreshed = segmentsOf(refreshedNode);
                    const items = plan.entries.map((entry) => {
                        const segment = refreshed.find((value) => value.id === entry.segmentId);
                        if (!segment) throw new Error(`批量更新后读取片段失败:${entry.segmentId}`);
                        // Preparation diffs stay in the preparation receipt, not in every commit/replay receipt.
                        return { segmentId: entry.segmentId, segmentIndex: entry.segmentIndex, updatedFields: entry.updatedFields, ...committedH3Fields(segment, entry.updatedFields) };
                    });
                    const continuationBoundary = await syncContinuationAfterCommit(context, projectId, refreshed, plan.entries, plan.operationId, request?.signal);
                    return { ok: true, atomic: true, dryRun: false, applied: true, valueSource: "committed", projectId, nodeId, preparedId: input.preparedId,
                        operationId: plan.operationId, replayed: result.duplicated === true, revision: result.revision, count: items.length, items,
                        ...(continuationBoundary ? { continuationBoundary } : {}) };
                }
                const operationId = String(input.operationId || "");
                if (!operationId) throw Object.assign(new Error("内联更新必须提供稳定 operationId"), { code: "INVALID_INPUT" });
                const requestBody = { ...input };
                delete requestBody.operationId;
                const identity = { tool: "h3_update_clips", targetId: nodeId, projectId, request: requestBody };
                const existing = input.dryRun === true ? { command: null } : await context.backend.checkMcpCommandReceipt(operationId, identity, request?.signal);
                if (existing.command?.status === "committed") return { ...recordOf(existing.command.receipt), replayed: true };
                if (existing.command?.status === "rejected") throw Object.assign(new Error(String(recordOf(existing.command.error).message || "命令已拒绝")), { code: String(recordOf(existing.command.error).code || "MCP_COMMAND_REJECTED") });
                let operations: Record<string, unknown>[];
                let revision: number;
                let entries: Array<Record<string, unknown>>;
                let candidates: H3Segment[];
                let receiptPreview: Record<string, unknown>;
                if (existing.command?.status === "prepared") {
                    const payload = recordOf(existing.command.payload);
                    operations = Array.isArray(payload.operations) ? payload.operations as Record<string, unknown>[] : [];
                    revision = Number(payload.revision);
                    entries = Array.isArray(payload.entries) ? payload.entries as Array<Record<string, unknown>> : [];
                    candidates = [];
                    receiptPreview = recordOf(existing.command.receipt);
                } else {
                const { project, node } = await getProjectNode(context, projectId, nodeId, undefined, request?.signal, h3ContextDependencies(input, nodeId));
                revision = Number(project.revision || 0);
                if (!Number.isInteger(input.expectedRevision) || Number(input.expectedRevision) < 0 || input.expectedRevision !== revision) throw Object.assign(new Error(`画布版本冲突：expectedRevision=${String(input.expectedRevision)}，当前 revision=${revision}`), { code: "REVISION_CONFLICT", expectedRevision: Number(input.expectedRevision), actualRevision: revision, projectId, nodeId });
                const batch = buildH3BatchUpdates(project, node, input.updates);
                operations = batch.operations;
                entries = batch.entries;
                candidates = batch.candidates;
                if (input.dryRun === true) {
                    const items = entries.map((entry, index) => ({ ...entry, ...committedH3Fields(candidates[index], Array.isArray(entry.updatedFields) ? entry.updatedFields.map(String) : []) }));
                    return { ok: true, atomic: true, dryRun: true, applied: false, valueSource: "proposed", projectId, nodeId, revision, count: items.length, items };
                }
                receiptPreview = {
                    projectId, nodeId, count: entries.length, segmentIds: entries.map(entry => String(entry.segmentId)),
                    updatedFields: [...new Set(entries.flatMap(entry => Array.isArray(entry.updatedFields) ? entry.updatedFields.map(String) : []))],
                    items: entries.map((entry, index) => {
                        const fields = Array.isArray(entry.updatedFields) ? entry.updatedFields.map(String) : [];
                        return { segmentId: String(entry.segmentId || ""), segmentIndex: entry.segmentIndex, updatedFields: fields, ...committedH3Fields(candidates[index] || {}, fields), ...(entry.editSummary ? { editSummary: entry.editSummary } : {}) };
                    }),
                    atomic: true, dryRun: false, applied: true, valueSource: "committed",
                };
                const frozen = await context.backend.prepareMcpCommand({ operationId, ...identity, payload: { operations, revision, entries }, receipt: receiptPreview }, request?.signal);
                if (frozen.status === "committed") return { ...recordOf(frozen.receipt), replayed: true };
                if (frozen.status === "rejected") throw Object.assign(new Error(String(recordOf(frozen.error).message || "命令已拒绝")), { code: String(recordOf(frozen.error).code || "MCP_COMMAND_REJECTED") });
                const payload = recordOf(frozen.payload);
                operations = Array.isArray(payload.operations) ? payload.operations as Record<string, unknown>[] : operations;
                revision = Number(payload.revision ?? revision);
                entries = Array.isArray(payload.entries) ? payload.entries as Array<Record<string, unknown>> : entries;
                receiptPreview = recordOf(frozen.receipt);
                }
                const result = await context.backend.applyCanvasOperations(projectId, operations, revision, operationId, true, identity, request?.signal);
                const committedNode = (Array.isArray(result.project.nodes) ? result.project.nodes : []).find((value) => (value as Record<string, unknown>).id === nodeId) as AgentCanvasNode | undefined;
                const continuationBoundary = committedNode
                    ? await syncContinuationAfterCommit(context, projectId, segmentsOf(committedNode), entries, operationId, request?.signal)
                    : undefined;
                const committed = await context.backend.getMcpCommandReceipt(operationId, request?.signal);
                if (committed.command?.status === "committed") return { ...recordOf(committed.command.receipt), projectId, revision: committed.command.committedRevision, replayed: result.duplicated === true, ...(continuationBoundary ? { continuationBoundary } : {}) };
                return { ...receiptPreview, ok: true, committed: true, operationId, replayed: result.duplicated === true, projectId, revision: result.revision, segmentIds: entries.map(entry => String(entry.segmentId)), ...(continuationBoundary ? { continuationBoundary } : {}) };
            },
            h3_set_video_model: async (input, _context, request) => {
                const projectId = String(input.projectId || "");
                const nodeId = String(input.nodeId || "");
                if (!projectId || !nodeId) throw new Error("projectId 和 nodeId 必填");
                if (!context.backend.get) throw new Error("当前 Backend 未提供读取 ai.config 的入口");
                const configResponse = await context.backend.get("/settings/ai-config", request?.signal) as { config?: unknown } | undefined;
                const { node } = await getProjectNode(context, projectId, nodeId, undefined, request?.signal);
                const built = buildH3SetVideoModelUpdates(segmentsOf(node), configResponse?.config, input);
                return handlers.h3_update_clips({
                    projectId, nodeId,
                    operationId: input.operationId, expectedRevision: input.expectedRevision, dryRun: input.dryRun,
                    updates: built.updates,
                }, context, request);
            },
            h3_episode_prerun: async (input, _context, request) => {
                const episodeId = String(input.episodeId || "").trim();
                if (!episodeId) throw new Error("episodeId 必填");
                const includeAll = input.includeAll === true;
                const path = `/drama/episodes/${encodeURIComponent(episodeId)}/prerun${includeAll ? "?includeAll=1" : ""}`;
                const hasBody = input.model !== undefined || input.targets !== undefined || input.execution !== undefined;
                if (!hasBody) {
                    if (!context.backend.get) throw new Error("当前 Backend 未提供 prerun 只读入口");
                    return context.backend.get(path, request?.signal);
                }
                if (!context.backend.post) throw new Error("当前 Backend 未提供 prerun 提交入口");
                if (input.execution !== undefined && input.targets === undefined) throw new Error("传入 execution 时必须同时提供 targets");
                return context.backend.post(path, {
                    ...(typeof input.model === "string" && input.model.trim() ? { model: input.model.trim() } : {}),
                    ...(includeAll ? { includeAll: true } : {}),
                    ...(input.targets !== undefined ? { targets: input.targets } : {}),
                    ...(input.execution !== undefined ? { execution: input.execution } : {}),
                }, request?.signal);
            },
            canvas_register_engine_model: async (input, _context, request) => {
                const name = typeof input.name === "string" ? input.name.trim() : "";
                if (!name) throw new Error("name 必填");
                if (!context.backend.post) throw new Error("当前 Backend 未提供 ai.config 登记入口");
                const body: Record<string, unknown> = { name };
                for (const key of ["channelId", "engineModel", "capability", "videoResolutions", "videoRatios", "maxAudios", "generateAudio"]) {
                    if (input[key] !== undefined) body[key] = input[key];
                }
                return context.backend.post("/settings/engine-models", body, request?.signal);
            },
            h3_move_clip: async (input) => {
                const projectId = String(input.projectId || "");
                const nodeId = String(input.nodeId || "");
                const segmentId = String(input.segmentId || "");
                const beforeSegmentId = typeof input.beforeSegmentId === "string" ? input.beforeSegmentId : "";
                const afterSegmentId = typeof input.afterSegmentId === "string" ? input.afterSegmentId : "";
                if (!segmentId) throw new Error("segmentId 必填");
                if (beforeSegmentId && afterSegmentId) throw new Error("beforeSegmentId 和 afterSegmentId 只能提供一个");
                const { project, node } = await getProjectNode(context, projectId, nodeId);
                if (!isH3Node(node as AgentCanvasNode)) throw new Error(`节点 ${nodeId} 不是 MiniMax H3 节点`);
                const segments = segmentsOf(node as AgentCanvasNode);
                const fromIndex = segments.findIndex((segment) => String(segment.id || "") === segmentId);
                if (fromIndex < 0) throw new Error(`找不到片段:${segmentId}`);
                const result = await context.backend.applyCanvasOperations(projectId, [{
                    type: "move_h3_segment", nodeId, segmentId,
                    ...(beforeSegmentId ? { beforeSegmentId } : {}),
                    ...(afterSegmentId ? { afterSegmentId } : {}),
                }], Number(project.revision || 0));
                const refreshed = (result.project.nodes as Array<Record<string, unknown>> | undefined)?.find((item) => String(item.id || "") === nodeId);
                const refreshedSegments = refreshed ? segmentsOf(refreshed as AgentCanvasNode) : [];
                const toIndex = refreshedSegments.findIndex((segment) => String(segment.id || "") === segmentId);
                if (toIndex < 0) throw new Error(`片段移动后读取失败:${segmentId}`);
                return { ok: true, projectId, nodeId, segmentId, fromIndex, toIndex, skipped: fromIndex === toIndex, revision: result.revision };
            },
            h3_delete_clip: async (input) => {
                const projectId = String(input.projectId || "");
                const nodeId = String(input.nodeId || "");
                const segmentId = String(input.segmentId || "");
                const { project, node } = await getProjectNode(context, projectId, nodeId);
                if (!isH3Node(node as AgentCanvasNode)) throw new Error(`节点 ${nodeId} 不是 MiniMax H3 节点`);
                if (!segmentsOf(node as AgentCanvasNode).some((segment) => String(segment.id || "") === segmentId)) {
                    return { ok: true, projectId, nodeId, segmentId, skipped: true, reason: "Clip 已不存在" };
                }
                const result = await context.backend.applyCanvasOperations(projectId, [{ type: "delete_h3_segment", nodeId, segmentId }], Number(project.revision || 0));
                return { ok: true, projectId, nodeId, segmentId, revision: result.revision };
            },
            h3_run_all_clips: async (input, _context, request) => {
                const projectId = String(input.projectId || "");
                const override = (input.params as Record<string, unknown>) || {};
                const onlyIds = Array.isArray(input.nodeIds) ? (input.nodeIds as string[]).map(String) : null;
                const startSegmentId = String(input.startSegmentId || "");
                const skipCompleted = input.skipCompleted === undefined ? true : input.skipCompleted === true;
                const runFromCurrent = input.runFromCurrent === undefined ? true : input.runFromCurrent === true;
                const project = await context.getCanvasProject(projectId);
                if (!project) throw new Error(`画布不存在:${projectId}`);
                const nodes = (Array.isArray(project.nodes) ? project.nodes as AgentCanvasNode[] : []).filter((node) => isH3Node(node) && (!onlyIds || onlyIds.includes(node.id)));
                if (startSegmentId && (nodes.length !== 1 || !segmentsOf(nodes[0]).some((segment) => segment.id === startSegmentId))) {
                    throw new Error("指定 startSegmentId 时必须精确选择一个包含该 Clip 的 H3 节点");
                }
                const result = await context.backend.canvasRunGeneration({ mode: "video", operation: "h3-run", projectId, nodeIds: nodes.map((node) => node.id), ...(startSegmentId ? { segmentId: startSegmentId } : {}), ...(input.endSegmentId ? { endSegmentId: String(input.endSegmentId) } : {}), runFromCurrent, skipCompleted, ...(typeof input.forceRegenerate === "boolean" ? { forceRegenerate: input.forceRegenerate } : {}), params: override, ...(typeof input.expectedPlanHash === "string" ? { expectedPlanHash: input.expectedPlanHash } : {}), ...(typeof input.idempotencyKey === "string" ? { idempotencyKey: input.idempotencyKey } : {}) });
                if (!result.task) throw new Error("Backend H3 批量运行未返回任务");
                if (input.waitForCompletion !== true) return summarizeRuntimeTask(result.task);
                // waitForCompletion=true：在 handler 内以 getTask 轮询到终态/待确认或超时后把 wait 合并回摘要（映射见 buildH3RunAllWait 注释）。
                // 超时不取消、不重提（canvasRunGeneration 只调用 1 次）；signal 断开只停止本轮等待、不取消任务（best-effort：等 poll 间隔结束或下次查任务后察觉）。
                const timeoutMs = clampH3WaitMs(input.timeoutMs, 60000, 1000, 1800000);
                const pollMs = clampH3WaitMs(input.pollMs, 2000, 250, 10000);
                const parentTaskId = result.task.id;
                // canvasRunGeneration 回的是 CanvasGenerationTask（status 枚举不含 awaiting_confirmation），轮询拿到的才是完整 RuntimeTask，故在此加宽并在合并摘要时转回 summarize 入参。
                let latest = result.task as unknown as import("../../runtime/types.js").RuntimeTask;
                let latestEvents: Array<import("../../runtime/types.js").RuntimeTaskEvent> = [];
                let pendingReason: "timeout" | "aborted" | undefined;
                const deadline = Date.now() + timeoutMs;
                for (;;) {
                    if (request?.signal?.aborted) { pendingReason = "aborted"; break; }
                    if (["succeeded", "failed", "cancelled", "awaiting_confirmation"].includes(latest.status)) break;
                    const remain = deadline - Date.now();
                    if (remain <= 0) { pendingReason = "timeout"; break; }
                    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, remain)));
                    if (request?.signal?.aborted) { pendingReason = "aborted"; break; }
                    const polled = await context.backend.getTask(parentTaskId);
                    latest = polled.task;
                    latestEvents = polled.events || [];
                }
                return { ...summarizeRuntimeTask(latest), wait: buildH3RunAllWait(latest, latestEvents, pendingReason) };
            },
        };
        return handlers;
    },
};