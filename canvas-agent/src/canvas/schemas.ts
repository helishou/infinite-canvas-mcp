import { directorSubagentSchema, directorSubagentDescription } from "../agent/delegation.js";
import { productionToolNames, productionToolSchemas, productionToolDescriptions } from "../drama/production-tools.js";
import { nodePatchSchema } from "./edit-validation.js";
export { validateNodeUpdate, validateH3Edit, validateH3Metadata } from "./edit-validation.js";
import { z } from "zod";
import { productionWorkspaceSchemas, productionWorkspaceDescriptions, productionWorkspaceToolNames } from "../drama/production-workspace-contract.js";
import { dramaOutlineDetailSchema, dramaTopicSchema, productionEditSchema, productionOperationSchema, productionPreflightSchema, productionContractQuerySchema, productionCompileSubmissionSchema, productionApplyCompilationSchema, productionReadSchema, type ProductionOperation } from "../drama/production-contract.js";
import {
  collaborationDescriptions,
  collaborationSchemas,
  collaborationToolNames,
  isSmartCanvasNodeType,
} from "./collaboration-contract.js";
export {
  textTargetSchema,
  textSuggestionInputSchema,
  type CanvasTextSuggestion,
} from "./collaboration-contract.js";

const recordSchema = z
  .record(z.unknown())
  .describe(
    "任意键值对 JSON 对象，例如 params/metadata/patch。键名因工具而异：canvas_update_node.patch 是节点字段子集。",
  );
const canvasProjectSchema = z.object({
  projectId: z
    .string()
    .optional()
    .describe(
      "画布 ID，不传则作用于当前 activeProject。若当前无活动画布且不传此参数，工具会报错。",
    ),
});
const positionSchema = z.object({
  x: z.number().describe("画布世界坐标 X，正数向右"),
  y: z.number().describe("画布世界坐标 Y，正数向下"),
});
const nodeTypeSchema = z
  .string()
  .min(1)
  .refine(isSmartCanvasNodeType, "MCP 仅允许创建 config、loop 或智能插件节点；普通内容与素材节点不能通过 MCP 创建。")
  .describe(
    "智能节点类型。内置智能生成使用 config，H3 使用 minimax-h3:video；普通 text/image/video/audio 节点不能通过 MCP 创建。",
  );
const smartNodeMetadataSchema = z.object({ smart: z.literal(true) }).passthrough();
const mcpNodePatchSchema = nodePatchSchema.omit({ type: true });
const generationModeSchema = z
  .enum(["text", "image", "video", "audio"])
  .describe(
    "生成模式：text=大模型生成文本，image=文生图/图生图，video=文生视频/图生视频，audio=语音/音频生成。",
  );

/** Canvas Agent 对外提供的工具名称。 */
export const toolNames = [
  ...collaborationToolNames,
  "site_navigate",
  "canvas_list_projects",
  "canvas_inspect",
  "canvas_next",
  "canvas_get_state",
  "canvas_get_selection",
  "canvas_export_snapshot",
  "canvas_apply_ops",
  "canvas_create_node",
  "canvas_create_config_node",
  "canvas_create_generation_flow",
  "canvas_generate_text",
  "canvas_generate_image",
  "canvas_generate_image_batch",
  "canvas_generate_video",
  "canvas_generate_audio",
  "canvas_set_generation_references",
  "canvas_update_node",
  "canvas_move_nodes",
  "canvas_resize_node",
  "canvas_delete_nodes",
  "canvas_connect_nodes",
  "canvas_select_nodes",
  "canvas_image_input_manifest",
  "canvas_image_ops",
  "canvas_run_generation",
  "canvas_task_status",
  "canvas_task_cancel",
  "canvas_wait_tasks",
  "canvas_h3_confirmation",
  "generation_get_status",
  "mcp_observability_report",
  "mcp_get_command_receipt",
  "models_list",
  "h3_get_node_materials",
  "comfyui_status",
  "comfyui_get_task",
  "comfyui_cancel_task",
  "workbench_image_get_config",
  "workbench_image_generate",
  "workbench_video_get_config",
  "workbench_video_generate",
  "prompts_search",
  "assets_list",
  "assets_get",
  "assets_add",
  "assets_upsert_batch",
  "drama_get_project",
  "drama_list_episodes",
  "drama_set_active_project",
  "drama_get_episode",
  "drama_create_episode",
  "drama_update_episode",
  "drama_delete_episode",
  "drama_get_planning",
  "drama_stage_status",
  "asset_spec_get",
  "asset_spec_update",
  "drama_update_planning",
  "production_get_contract",
  "production_get_continuity",
  "production_check_continuity",
  ...productionWorkspaceToolNames,
  ...productionToolNames,
  "director_subagent",
  "production_compile",
  "production_get_compilation",
  "production_apply_compilation",
  "production_translate_compiled_prompts",
  "production_diagnose_bindings",
  "production_diagnose_clips",
] as const;
export type ToolName = (typeof toolNames)[number];

export const canvasOpSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("add_node"),
      nodeType: nodeTypeSchema.optional(),
      id: z.string().optional(),
      title: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      position: positionSchema.optional(),
      metadata: smartNodeMetadataSchema,
    })
    .passthrough()
    .describe(
      "添加一个智能节点。可省略 id 由后端分配。例：{ type: 'add_node', nodeType: 'config', title: '图片生成', x: 200, y: 100, metadata: { smart: true, generationMode: 'image', prompt: '古风女主立绘' } }",
    ),
  z
    .object({
      type: z.literal("update_node"),
      id: z.string().describe("目标节点 ID，必填"),
      patch: mcpNodePatchSchema
        .optional()
        .describe("节点字段子集，如 { x: 300, y: 200, title: '新标题' }"),
      metadataDelete: z.array(z.string().min(1)).optional(),
      metadata: recordSchema
        .optional()
        .describe("按字段合并 metadata；节点基础字段放 patch，插件字段放 metadata"),
    })
    .strict(),
  z
    .object({
      type: z.literal("move_h3_segment"),
      nodeId: z.string().describe("目标 H3 节点 ID，必填"),
      segmentId: z.string().describe("要移动的 Clip 稳定 ID，必填"),
      beforeSegmentId: z.string().optional().describe("移动到此 Clip 前面；与 afterSegmentId 二选一"),
      afterSegmentId: z.string().optional().describe("移动到此 Clip 后面；与 beforeSegmentId 二选一"),
    })
    .passthrough()
    .describe("按稳定 ID 原子调整 H3 Clip 顺序；省略 beforeSegmentId/afterSegmentId 时移动到末尾。"),
  z
    .object({
      type: z.literal("delete_node"),
      id: z.string().optional().describe("单个节点 ID；与 ids 二选一"),
      ids: z
        .array(z.string())
        .optional()
        .describe("多个节点 ID 数组，与 id 二选一"),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("delete_connections"),
      id: z.string().optional(),
      ids: z.array(z.string()).optional(),
      all: z
        .boolean()
        .optional()
        .describe("是否删光画布全部连线；true 时省略 ids"),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("connect_nodes"),
      id: z.string().optional(),
      fromNodeId: z.string().describe("源节点 ID"),
      toNodeId: z.string().describe("目标节点 ID"),
      role: z
        .string()
        .optional()
        .describe(
          "连线角色，常见：reference（参考）/ prompt（提示词）/ control（控制）",
        ),
      order: z.number().optional().describe("当同一对节点多条连线时的顺序"),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("select_nodes"),
      ids: z
        .array(z.string())
        .describe("要选中的节点 ID 数组，传空数组会清空选区"),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("run_generation"),
      nodeId: z.string().describe("要触发生成的配置/媒体节点 ID"),
      mode: generationModeSchema.optional(),
      prompt: z
        .string()
        .optional()
        .describe("可选覆盖提示词；不传则用节点当前的 prompt 输入"),
      referenceNodeIds: z
        .array(z.string())
        .optional()
        .describe("参考节点 ID 列表；会替换节点当前的媒体参考连线"),
      params: recordSchema.optional(),
      idempotencyKey: z.string().optional(),
      resultPolicy: z
        .enum(["replace-active", "append"])
        .optional()
        .describe("replace-active=替换当前激活结果；append=追加新结果"),
    })
    .passthrough(),
]);

const generationOptionsSchema = z.object({
  model: z
    .string()
    .optional()
    .describe("模型 ID，例如 krea2/qwen-image/h3；不传用工作台当前默认"),
  size: z
    .string()
    .optional()
    .describe(
      "图像/视频尺寸或比例，例如 '1024x1024'、'16:9'；具体可选值先调 workbench_*_get_config",
    ),
  quality: z.string().optional().describe("质量档位，例如 'standard'、'high'"),
  count: z.number().optional().describe("生成张数，1-4"),
  seconds: z.string().optional().describe("视频时长，例如 '6'、'10'"),
  vquality: z.string().optional().describe("视频清晰度，例如 '720p'、'1080p'"),
  generateAudio: z
    .string()
    .optional()
    .describe("视频是否同时生成音轨，'true' / 'false' 字符串"),
  watermark: z
    .string()
    .optional()
    .describe("是否带水印，'true' / 'false' 字符串"),
  audioVoice: z
    .string()
    .optional()
    .describe("TTS 声线 ID，例如 zh-CN-XiaoxiaoNeural"),
  audioFormat: z.string().optional().describe("音频格式，例如 'mp3'、'wav'"),
  audioSpeed: z.string().optional().describe("语速倍率，'1.0' 为正常"),
  audioInstructions: z
    .string()
    .optional()
    .describe("TTS 情感/口吻提示，例如 '平静叙述'"),
  params: recordSchema.optional(),
  idempotencyKey: z.string().optional(),
  resultPolicy: z.enum(["replace-active", "append"]).optional(),
});

const generationFlowSchema = z.object({
  prompt: z.string().describe("生成提示词，必填"),
  title: z.string().optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  referenceNodeIds: z
    .array(z.string())
    .optional()
    .describe("参考节点 ID 数组，按此顺序连线；空数组=无参考"),
  reuseNodeId: z
    .string()
    .optional()
    .describe(
      "复用已有生成节点：传入节点 ID 后不新建节点，只把本次的提示词、模型、尺寸与 params 写到这个节点上再重跑。生成失败、想换参数继续调同一张图时必须用它，不要重复创建节点。",
    ),
});

const imageBatchItemSchema = generationFlowSchema
  .omit({ reuseNodeId: true })
  .extend({
    key: z
      .string()
      .min(1)
      .describe("调用方业务键；用于把返回的 taskId/nodeId 对回原始条目"),
  })
  .merge(generationOptionsSchema);

const assetUpsertItemSchema = z.object({
  id: z.string().optional().describe("稳定资产 ID；传入后重复调用执行更新而不是新增"),
  kind: z.string().min(1).describe("资产类型，例如 character、scene、image、text"),
  title: z.string().min(1).describe("资产标题"),
  coverUrl: z.string().optional(),
  tags: z.array(z.string()).optional(),
  folderId: z.string().nullable().optional(),
  dramaId: z.string().nullable().optional(),
  canvasSource: z.object({ projectId: z.string().min(1), nodeId: z.string().min(1) }).optional().describe("加入剧目资产库的来源节点；普通素材节点转为共享引用，智能生成只共享当前产物"),
  data: recordSchema.describe("资产业务数据；可保存 images、outfit、colorCard 等结构化字段"),
  note: z.string().nullable().optional(),
  source: z.string().nullable().optional(),
  metadata: recordSchema.optional(),
});

/** 提交类工具的等待折叠参数（P7b）：一次调用完成「提交 → 等待 → 核验」收口。
 *  只提供折叠能力，不改变提交、并发、队列与超时语义。 */
const waitFoldSchema = {
  waitForCompletion: z
    .boolean()
    .optional()
    .describe("true=由 MCP 内部等到本次提交的全部任务终态，返回 wait.status(succeeded|partial|timeout|needs_confirmation)、outputs、pending、blocked；默认 false，提交后立即返回 taskId"),
  timeoutMs: z
    .number()
    .int()
    .min(1000)
    .max(1800000)
    .optional()
    .describe("waitForCompletion=true 时的最长等待时间，默认 60000ms；超时返回 pending 与进度比例，原任务保留不重提"),
  pollMs: z
    .number()
    .int()
    .min(250)
    .max(10000)
    .optional()
    .describe("waitForCompletion=true 时的轮询间隔，默认 2000ms"),
};

export const toolInputSchemas = {
  ...collaborationSchemas,
  site_navigate: z.object({
    path: z.string().optional().describe("通用页面路径。进入制作对象时请优先使用 production 结构化目标。"),
    production: z.object({
      kind: z.enum(["canvas", "episode", "scene"]).describe("制作对象类型：独立画布项目、剧目分集或剧目制作场次。"),
      id: z.string().min(1).describe("Backend 返回的真实制作对象 ID。"),
      workId: z.string().min(1).describe("当前正式 currentWork 的稳定 workId，用于防止打开过期或错误阶段。"),
      runId: z.string().min(1).optional().describe("当前目标的生产 runId；用于并行运行时精确呈现所选批次。"),
    }).optional().describe("进入 Acheng 制作工作台/画布的结构化目标；网页会读取 Backend 正式展示状态并生成路由。"),
  }),
  canvas_list_projects: canvasProjectSchema.extend({
    keyword: z.string().optional().describe("按标题模糊搜索"),
    episodeId: z
      .string()
      .optional()
      .describe(
        "可选分集 ID 过滤；不传 = 全部。画布通过分集绑定，不再直接传剧目 ID",
      ),
    page: z.number().optional().describe("页码，从 1 开始；默认 1"),
    pageSize: z.number().optional().describe("每页数量，默认 20，最大 100"),
  }),
  canvas_inspect: canvasProjectSchema.extend({
    view: z.enum(["context", "full"]).optional().describe("context 只读项目与真实选区，不读取模型目录；省略保持完整检查"),
    nodeLimit: z
      .number()
      .int()
      .min(1)
      .max(200)
      .optional()
      .describe("最多返回多少个节点摘要，默认 30，最大 200；节点较多时按需指定更大的 limit"),
  }),
  canvas_next: canvasProjectSchema.extend({
    view: z
      .enum(["compact", "full"])
      .optional()
      .describe("默认 compact 只返回阶段、账本、阻断项计数和唯一裁决；full 额外返回每个 Clip 的判定明细"),
    nodeId: z
      .string()
      .optional()
      .describe("只评判这一批 H3 节点；省略时评判画布上全部 H3 节点"),
  }),
  canvas_get_state: canvasProjectSchema.passthrough().extend({
    projection: z.enum(["summary", "media", "generation", "full", "trim"]).optional().describe("仅配合 nodeIds；显式轻量投影不返回正文、参考或历史；省略＝裁剪式完整节点（styleTemplates/tasks 与逐段 results 历史以计数代替并标 metadataTrimmed），要全部 metadata 传 full"),
    includeConnections: z.boolean().optional().describe("仅配合 nodeIds；显式 projection 默认不带连线，旧请求默认包含"),
    view: z.enum(["index", "graph"]).optional().describe("默认 index：全部节点的 ID、类型、标题及生成模式；graph：节点布局摘要和连线"),
    ifRevision: z.number().int().min(0).optional().describe("只用于指定 projectId 的默认完整节点目录；revision 相同则返回 unchanged"),
    ifChanged: z.string().regex(/^[a-f0-9]{64}$/i).optional().describe("上次同一范围读取返回的 contentFingerprint；内容未变只返回 unchanged 短确认，不重复返回正文。与 ifRevision 的区别：按内容哈希而非 revision 判断，无关修订不会让它失效"),
    nodeIds: z
      .array(z.string())
      .optional()
      .describe(
        "只取这些节点及其相关连线（省略 projection 时为裁剪式完整节点，重历史字段以计数代替）；超出输出上限时返回节点摘要并标记 metadataTruncated。传 nodeIds 时忽略分页参数",
      ),
    nodeOffset: z.number().int().min(0).optional().describe("目录/图关系分页起点；返回 nextNodeOffset 时用该值继续读取"),
    nodeLimit: z.number().int().min(1).optional().describe("本次节点数上限；默认 100 条。返回 nextNodeOffset 时用它继续分页，全部读取必须读到 nextNodeOffset 缺失"),
  }),
  canvas_get_selection: canvasProjectSchema.passthrough().extend({
    view: z.enum(["summary", "full"]).optional().describe("默认 summary 只返回选中节点的 id/type/title；需要节点正文或 metadata 时传 full，或使用 canvas_get_state(nodeIds) 定向读取"),
  }),
  canvas_export_snapshot: canvasProjectSchema.passthrough(),
  canvas_apply_ops: canvasProjectSchema.extend({
    projectId: z.string().min(1).describe("必填目标画布 ID"),
    operationId: z.string().min(1).describe("本次编辑的稳定 UUID；响应未知时用同一 ID 和完全相同请求恢复回执"),
    expectedRevision: z.number().int().min(0).describe("读取编辑基线的项目 revision；无关字段自动合并，同字段按服务端提交顺序以后写入者为准"),
    ops: z
      .array(canvasOpSchema)
      .min(1)
      .describe(
        "操作数组，至少 1 个；type 决定其余字段。例：[{ type: 'add_node', nodeType: 'config', title: '图片生成', position: { x: 100, y: 100 }, metadata: { smart: true, generationMode: 'image', prompt: '古风角色立绘' } }, { type: 'connect_nodes', fromNodeId: 'n1', toNodeId: 'n2' }]",
      ),
  }),
  canvas_create_node: canvasProjectSchema.extend({
    nodeType: nodeTypeSchema,
    title: z.string().optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    width: z.number().optional(),
    height: z.number().optional(),
    metadata: smartNodeMetadataSchema.default({ smart: true }),
  }),
  canvas_create_config_node: canvasProjectSchema
    .extend({
      id: z
        .string()
        .optional()
        .describe("可选的智能节点 ID；批量流程用它保证创建与运行指向同一个节点"),
      prompt: z
        .string()
        .optional()
        .describe("生成提示词；直接写入智能节点元数据，不创建额外文字节点"),
      mode: generationModeSchema.optional(),
      title: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      autoRun: z
        .boolean()
        .optional()
        .describe("true=创建后立即触发一次生成；false=仅创建占位"),
    })
    .merge(generationOptionsSchema),
  canvas_create_generation_flow: canvasProjectSchema
    .extend({
      ...generationFlowSchema.shape,
      prompt: z
        .string()
        .optional()
        .describe("生成提示词；image 模式仅当前工作流要求提示词时必填"),
    })
    .extend({
      mode: generationModeSchema.optional(),
      autoRun: z.boolean().optional(),
    })
    .merge(generationOptionsSchema),
  canvas_generate_text: canvasProjectSchema
    .extend(generationFlowSchema.shape)
    .merge(generationOptionsSchema),
  canvas_generate_image: canvasProjectSchema
    .extend({
      ...generationFlowSchema.shape,
      prompt: z
        .string()
        .optional()
        .describe("生图提示词；仅当前工作流要求提示词时必填"),
    })
    .merge(generationOptionsSchema)
    .extend(waitFoldSchema),
  canvas_generate_image_batch: canvasProjectSchema.extend({
    defaults: z
      .record(z.unknown())
      .optional()
      .describe("批量公共生成参数；条目字段优先"),
    items: z
      .array(imageBatchItemSchema)
      .min(1)
      .max(32)
      .describe("批量生图条目；同一画布内由 Backend 串行提交以避免 revision 冲突"),
    ...waitFoldSchema,
  }),
  canvas_generate_video: canvasProjectSchema
    .extend(generationFlowSchema.shape)
    .merge(generationOptionsSchema),
  canvas_generate_audio: canvasProjectSchema
    .extend(generationFlowSchema.shape)
    .merge(generationOptionsSchema),
  canvas_set_generation_references: canvasProjectSchema.extend({
    nodeId: z.string().describe("目标生成节点 ID，必填"),
    referenceNodeIds: z
      .array(z.string())
      .describe(
        "新的参考节点 ID 数组；会先清空节点现有的图片/视频/音频参考连线，再按本数组顺序重新连；传空数组可清空全部参考",
      ),
  }),
  canvas_update_node: canvasProjectSchema.extend({
    id: z.string().describe("目标节点 ID，必填"),
    patch: mcpNodePatchSchema
      .optional()
      .describe("节点字段子集，如 { x: 300, y: 200, title: '新标题' }"),
    metadata: recordSchema
      .optional()
      .describe("按字段合并 metadata；节点基础字段放 patch，插件字段放 metadata"),
  }).strict(),
  canvas_move_nodes: canvasProjectSchema.extend({
    items: z
      .array(
        z.object({
          id: z.string().describe("节点 ID，必填"),
          x: z.number().optional().describe("绝对坐标 X；与 dx 二选一"),
          y: z.number().optional().describe("绝对坐标 Y；与 dy 二选一"),
          dx: z.number().optional().describe("相对偏移 X；与 x 二选一"),
          dy: z.number().optional().describe("相对偏移 Y；与 y 二选一"),
        }),
      )
      .min(1)
      .describe(
        "移动项数组；每项可单独选 绝对坐标(x/y) 或 相对偏移(dx/dy)，混用时以绝对坐标优先",
      ),
  }),
  canvas_resize_node: canvasProjectSchema.extend({
    id: z.string().describe("节点 ID"),
    width: z.number().describe("新宽度"),
    height: z.number().describe("新高度"),
    freeResize: z.boolean().optional().describe("true=不受最小尺寸约束"),
  }),
  canvas_delete_nodes: canvasProjectSchema.extend({
    ids: z
      .array(z.string())
      .min(1)
      .describe(
        "要删除的节点 ID 数组，至少 1 个；同时会删除这些节点的全部连线",
      ),
  }),
  canvas_connect_nodes: canvasProjectSchema.extend({
    connections: z
      .array(
        z.object({
          fromNodeId: z.string().describe("源节点 ID"),
          toNodeId: z.string().describe("目标节点 ID"),
          role: z
            .string()
            .optional()
            .describe("连线角色，例如 'reference' / 'prompt' / 'control'"),
          order: z.number().optional().describe("同对节点多条连线时的顺序"),
        }),
      )
      .min(1)
      .describe("连线数组，每项含 fromNodeId/toNodeId 必填"),
  }),
  canvas_select_nodes: canvasProjectSchema.extend({
    ids: z.array(z.string()).describe("要选中的节点 ID 数组；空数组=清空选区"),
  }),
  canvas_image_input_manifest: canvasProjectSchema.extend({
    nodeId: z.string().describe("待生成的图片节点 ID"),
    referenceNodeIds: z.array(z.string()).optional().describe("可选的新参考节点顺序；省略时按当前连线预检"),
    characterImageKeys: z.record(z.array(z.string())).optional().describe("按 character 节点 ID 明确选中的图片 storageKey 列表"),
  }),
  canvas_image_ops: z.object({
    op: z
      .enum(["pixel_diff", "colors", "crop"])
      .describe("本地计算类型：pixel_diff=逐像素比较两图并给出差异率/最差区域；colors=统计主色与占比；crop=按区域裁剪并输出 PNG。"),
    storageKey: z.string().min(1).describe("Backend 媒体库中的图片 storageKey；来自生成结果、assets_get 或画布节点活动媒体。"),
    compareKey: z.string().min(1).optional().describe("pixel_diff 的对照图 storageKey；尺寸不同时贴合到主图分析区域。"),
    region: z
      .object({
        left: z.number().describe("左边界，0-1 相对整图宽度"),
        top: z.number().describe("上边界，0-1 相对整图高度"),
        width: z.number().describe("区域宽度，0-1 相对整图宽度"),
        height: z.number().describe("区域高度，0-1 相对整图高度"),
      })
      .optional()
      .describe("可选分析区域，使用 0-1 归一化坐标；越界部分按图片尺寸钳制。省略=整图。"),
    colorCount: z.number().int().min(1).max(24).optional().describe("colors 返回的主色数量上限，默认 8。"),
    threshold: z.number().int().min(0).max(255).optional().describe("pixel_diff 的像素差异阈值（0-255 平均通道差），默认 8。"),
    grid: z.number().int().min(1).max(32).optional().describe("pixel_diff 的最差区域网格，默认 8x8。"),
    includeHeatmap: z.boolean().optional().describe("pixel_diff 是否输出灰度热力图；结果为 PNG 并写入媒体库。"),
  }),
  canvas_run_generation: canvasProjectSchema.extend({
    nodeId: z.string().describe("要触发生成的配置/媒体节点 ID，必填"),
    segmentId: z
      .string()
      .optional()
      .describe("仅对 H3 多分镜节点有效，指定要跑的 segment；不传则跑全部分镜"),
    mode: generationModeSchema.optional(),
    prompt: z
      .string()
      .optional()
      .describe("可选覆盖提示词；不传则用节点当前的 prompt 输入"),
    referenceNodeIds: z
      .array(z.string())
      .optional()
      .describe(
        "参考节点 ID 列表；会替换节点当前的媒体参考连线；想保留旧参考请用现有节点连线",
      ),
    characterImageKeys: z.record(z.array(z.string())).optional().describe("按 character 节点 ID 指定实际图片；角色有多张图片且未设置节点选择时必须提供"),
    expectedReferenceManifestHash: z.string().optional().describe("canvas_image_input_manifest 返回的参考清单指纹；提交时不一致则拒绝生成"),
    params: recordSchema
      .optional()
      .describe(
        "生成参数对象，因模型而异：例如 h3 模型可含 steps/cfg/sageAttention/seed；先查 H3 工作台当前默认值",
      ),
    idempotencyKey: z.string().optional(),
    resultPolicy: z
      .enum(["replace-active", "append"])
      .optional()
      .describe("replace-active=替换当前激活结果；append=追加新结果"),
  }),
  canvas_task_status: canvasProjectSchema.extend({
    taskId: z.string().optional().describe("精确查询任务 ID；传入后不再按画布过滤"),
    taskIds: z.array(z.string()).max(32).optional().describe("批量查询多个任务的状态与产物；一次调用替代逐个轮询，收口时优先用它"),
    nodeId: z.string().optional().describe("只查询某个画布节点的生成任务"),
    limit: z.number().int().min(1).max(100).optional().describe("最多返回多少条，默认 10"),
  }),
  canvas_task_cancel: z.object({
    taskId: z.string().min(1).describe("要取消的 Backend 画布任务 ID；会取消对应父任务及其执行子任务"),
  }),
  canvas_wait_tasks: z.object({
    taskIds: z
      .array(z.string().min(1))
      .min(1)
      .max(32)
      .describe("要等待的 Backend taskId 数组"),
    timeoutMs: z
      .number()
      .int()
      .min(1000)
      .max(1800000)
      .optional()
      .describe("最长等待时间，默认 60000ms；回执带 progress（完成数/总数/比例）与 pendingTaskIds，可据此决定是否继续等，未完成任务保留不重提"),
    pollMs: z
      .number()
      .int()
      .min(250)
      .max(10000)
      .optional()
      .describe("轮询间隔，默认 2000ms"),
  }),
  canvas_h3_confirmation: z.object({
    taskId: z.string().min(1).describe("原始 H3 父任务 ID；不创建新父任务"),
    action: z.enum(["confirm", "keep_first_pass", "discard"]).describe("由用户明确选择：精修二采、保留一采或放弃整个未完成运行"),
    segmentId: z.string().min(1).describe("当前待确认的 Clip ID"),
    expectedRevision: z.number().int().min(0).describe("从任务 confirmation.revision 读取的决议版本；二采失败后需重新读取"),
    postpassParams: z.record(z.unknown()).optional().describe("仅 confirm 使用；当前二采专属参数，Backend 会按允许字段冻结"),
  }),
  generation_get_status: canvasProjectSchema.extend({
    scope: z
      .enum(["all", "canvas", "image", "video"])
      .optional()
      .describe("过滤来源；不传则返回全部"),
    taskId: z.string().optional().describe("精确查询某个工作台任务 ID"),
    nodeIds: z
      .array(z.string())
      .optional()
      .describe("查询画布上的节点生成状态"),
    segmentIds: z
      .array(z.string())
      .optional()
      .describe("仅对 H3 节点：按分镜 ID 过滤"),
    limit: z.number().optional().describe("每来源最多返回多少条，默认 5"),
  }),
  mcp_observability_report: z.object({
    traceId: z.string().optional().describe("读取单次脱敏事件链；不能与聚合筛选同时传入"),
    from: z.string().optional().describe("聚合起始日期 YYYY-MM-DD，按本地日历日包含边界"),
    to: z.string().optional().describe("聚合结束日期 YYYY-MM-DD，按本地日历日包含边界"),
    tool: z.string().optional().describe("只统计指定工具"),
    view: z.enum(["summary", "full"]).optional().describe("默认 summary；full 含逐日和工具转换明细"),
  }),
  mcp_get_command_receipt: z.object({ operationId: z.string().min(1).describe("查询本次写入使用的稳定 operationId") }),
  models_list: z.object({
    capability: z
      .enum(["image", "video", "text", "audio"])
      .optional()
      .describe("按模型能力过滤；不传返回全部"),
    model: z
      .string()
      .optional()
      .describe("按模型 id（channelId::name）或名称精确查询；传了只返回这一个模型"),
    detail: z
      .enum(["compact", "params"])
      .default("compact")
      .describe("compact 只给模型摘要与参数个数；params 附带每个可调参数的定义（id、标签、类型、默认值、取值范围、选项）"),
    page: z.number().int().min(1).default(1),
    pageSize: z.number().int().min(1).max(100).default(20).describe("每页最多返回 100 个模型"),
  }),
  h3_get_node_materials: canvasProjectSchema.extend({
    nodeId: z.string().describe("H3 视频节点 ID，必填"),
    segmentId: z
      .string()
      .optional()
      .describe("仅返回该分镜的历史；不传则返回节点全部历史"),
    limit: z.number().optional().describe("最多返回多少条历史，默认 50"),
  }),
  comfyui_status: z.object({}).passthrough(),
  comfyui_get_task: z.object({
    taskId: z.string().describe("ComfyUI 任务 ID"),
    view: z.enum(["summary", "full"]).default("summary").describe("summary 只返回状态摘要；full 返回完整任务与事件历史"),
  }),
  comfyui_cancel_task: z.object({
    taskId: z.string().describe("ComfyUI 任务 ID"),
  }),
  workbench_image_get_config: z.object({}).passthrough(),
  workbench_image_generate: z.object({
    prompt: z
      .string()
      .optional()
      .describe("生图提示词；run=true 时必填"),
    model: z
      .string()
      .optional()
      .describe("模型 ID，例如 'krea2'、'qwen-image'；不传用当前默认"),
    quality: z
      .string()
      .optional()
      .describe("质量档位，例如 'standard'、'high'"),
    size: z
      .string()
      .optional()
      .describe(
        "尺寸/比例，例如 '1024x1024'、'1:1'、'16:9'；具体可选值先调 workbench_image_get_config",
      ),
    count: z.number().optional().describe("生成张数，默认 1"),
    run: z
      .boolean()
      .optional()
      .describe("true=新建画布并立即提交生成；false=仅应用参数并打开首页生图模式；默认 true"),
  }),
  workbench_video_get_config: z.object({}).passthrough(),
  workbench_video_generate: z.object({
    prompt: z.string().describe("视频提示词，必填"),
    model: z.string().optional(),
    size: z.string().optional(),
    seconds: z.string().optional().describe("时长，例如 '6'、'10'"),
    resolution: z.string().optional().describe("分辨率，例如 '720p'、'1080p'"),
    generateAudio: z.boolean().optional().describe("是否同时生成音轨"),
    watermark: z.boolean().optional().describe("是否带水印"),
    run: z.boolean().optional().describe("true=新建画布并立即提交生成；false=仅应用参数并打开首页视频模式；默认 true"),
  }),
  prompts_search: z.object({
    keyword: z.string().optional().describe("关键词模糊搜索标题与正文"),
    category: z.string().optional().describe("分类过滤"),
    tags: z
      .array(z.string())
      .optional()
      .describe("标签过滤数组，例如 ['古风','人物']"),
    page: z.number().optional(),
    pageSize: z.number().optional(),
  }),
  assets_list: z.object({
    kind: z
      .enum(["all", "text", "image", "video", "audio"])
      .optional()
      .describe("素材类型过滤；all=全部"),
    keyword: z.string().optional().describe("关键词模糊搜索"),
    page: z.number().int().min(1).optional(),
    pageSize: z.number().int().min(1).optional(),
  }),
  assets_get: z.object({ id: z.string().min(1).describe("assets_list 返回的精确素材 ID") }),
  assets_add: z.object({
    dramaId: z.string().optional().describe("目标剧目；存在时保存到该剧目的唯一共享资产画布"),
    canvasSource: z.object({ projectId: z.string().min(1), nodeId: z.string().min(1) }).optional(),
    operationId: z.string().min(1).describe("本次素材新增的稳定 UUID；响应未知时用同一 ID 和完全相同请求恢复回执"),
    kind: z.enum(["text", "image"]).describe("text=纯文本素材；image=图片素材"),
    title: z.string().describe("素材标题，必填"),
    content: z.string().optional().describe("kind=text 时必填，文本内容"),
    imageUrl: z
      .string()
      .optional()
      .describe("kind=image 时必填，图片地址或 dataURL"),
    tags: z
      .array(z.string())
      .optional()
      .describe("标签数组，例如 ['角色','谢临渊']"),
    source: z.string().optional().describe("素材来源说明"),
    note: z.string().optional().describe("备注"),
  }),
  assets_upsert_batch: z.object({
    operationId: z.string().min(1).describe("本次完整批次的稳定 UUID；响应未知时用同一 ID 和相同批次恢复回执"),
    items: z
      .array(assetUpsertItemSchema)
      .min(1)
      .max(100)
      .describe("要幂等写入的完整资产数组；传稳定 id 可更新已有资产"),
  }),
  drama_get_project: z.object({
    dramaId: z.string().min(1).optional().describe("剧目 ID；省略时读取当前网页活动画布所属剧目"),
    view: z.enum(["summary", "full"]).default("summary").describe("summary 返回项目身份、标签和大纲/简介预览；full 返回完整项目资料"),
  }),
  drama_list_episodes: z.object({
    dramaId: z
      .string()
      .min(1)
      .optional()
      .describe("剧目 ID；省略时列出当前网页活动画布所属剧目的分集"),
    page: z.number().int().min(1).default(1),
    pageSize: z.number().int().min(1).max(100).default(20).describe("每页最多返回 100 集；只含身份、标题、梗概和画布 ID"),
  }),
  drama_set_active_project: z.object({
    dramaId: z.string().min(1).optional().describe("要固定的剧目 ID；省略时恢复跟随网页当前活动画布所属剧目"),
  }),
  drama_get_episode: z.object({
    episodeId: z.string().min(1).describe("分集 ID"),
    view: z.enum(["summary", "full"]).default("summary").describe("summary 返回分集身份、标题、梗概和画布 ID；full 额外返回完整剧情"),
    canvasView: z.enum(["ref", "full"]).default("ref").describe("view='full' 时的画布内容：ref 只返回画布 id、revision、节点/连线数并指向 canvas_get_state；full 内联整张画布，大画布可能超过单次输出上限"),
    fullPlotChunkBytes: z.number().int().positive().max(65536).default(32768).describe("view='full' 时完整剧情的分块大小，默认 32768 字节"),
    fullPlotCursor: z.string().optional().describe("用上次返回的 fullPlotChunk.nextCursor 续读完整剧情"),
  }),
  drama_create_episode: z.object({
    dramaId: z
      .string()
      .min(1)
      .describe("剧目 ID；来自 drama_create_project 返回的 folder.id"),
    episodeNumber: z
      .number()
      .int()
      .min(1)
      .describe("分集编号，从 1 开始；同一剧目不可重复"),
    title: z.string().optional().describe("分集标题；不传时默认「第 N 集」"),
    synopsis: z
      .string()
      .optional()
      .describe("分集剧情/梗概，独立保存于分集实体"),
    fullPlot: z.string().optional().describe("旧剧情概述；正式分场剧本使用 production_edit(kind:episode,id)"),
    canvasId: z
      .string()
      .nullable()
      .optional()
      .describe("绑定的画布 ID；不传或 null 表示暂不绑定；一画布只能绑定一集"),
  }),
  drama_update_episode: z.object({
    episodeId: z.string().min(1).describe("分集 ID"),
    episodeNumber: z.number().int().min(1).optional().describe("新的分集编号"),
    title: z.string().optional().describe("新的分集标题"),
    synopsis: z.string().optional().describe("新的分集剧情/梗概"),
    fullPlot: z.string().optional().describe("旧剧情概述；正式分场剧本使用 production_edit(kind:episode,id)"),
    canvasId: z
      .string()
      .nullable()
      .optional()
      .describe("新的画布 ID；传 null 解除绑定"),
  }),
  asset_spec_get: z.object({
    assetId: z.string().min(1).optional().describe("资产 ID；传它读单个资产的设定卡"),
    dramaId: z.string().min(1).optional().describe("剧目 ID；传它列出该剧目下所有角色/场景/道具设定卡的完成度"),
  }),
  asset_spec_update: z.object({
    assetId: z.string().min(1).describe("资产 ID"),
    kind: z.enum(["character", "scene", "prop"]).describe("资产类型：角色 / 场景 / 道具"),
    spec: z.record(z.unknown()).describe("只传要改的字段；按类型的字段见工具说明"),
    wantPrompt: z.boolean().optional().describe("true 时顺手按该类型的技能模板拼出提示词一起返回"),
  }).strict(),
  drama_stage_status: z.object({
    dramaId: z.string().min(1).optional().describe("剧目 ID；省略时取当前活动剧目"),
  }),
  drama_get_planning: z.object({
    dramaId: z.string().min(1).optional().describe("剧目 ID；省略时读取当前活动剧目"),
    includeSourceScript: z.boolean().default(false).describe("是否一并返回原剧本全文；默认只返回字节数，避免大稿撑爆输出"),
  }),
  drama_update_planning: z.object({
    dramaId: z.string().min(1).optional().describe("剧目 ID；省略时写入当前活动剧目"),
    expectedUpdatedAt: z.string().min(1).optional().describe("读取时拿到的 updatedAt；不匹配说明别的窗口改过，写入会被拒绝"),
    sourceScript: z.string().max(400000).optional().describe("原剧本全文（与「原剧本」页签同一字段）；传空串清空"),
    outline: z.string().max(400000).optional().describe("全剧故事线正文（「大纲」页签的故事线，与 folder.outline 同一字段）"),
    topic: dramaTopicSchema.partial().optional().describe("选题卡字段；只传要改的键，其余保持原值"),
    outlineDetail: dramaOutlineDetailSchema.partial().optional().describe("大纲补充段：时空背景、角色名单、三幕与节奏、结局和卡点；只传要改的键"),
    outlineModel: z.string().max(200).optional().describe("这部剧后续生成大纲用的模型 ID"),
  }).strict(),
  drama_delete_episode: z.object({
    episodeId: z.string().min(1).describe("分集 ID；删除分集不会删除绑定画布"),
  }),
  production_get_contract: productionContractQuerySchema,
  ...productionWorkspaceSchemas,
  ...productionToolSchemas,
  director_subagent: directorSubagentSchema,
  production_compile: productionCompileSubmissionSchema.omit({ director: true }).extend({ kind: z.enum(["canvas", "episode", "scene"]), id: z.string().min(1) }),
  production_get_compilation: z.object({ kind: z.enum(["canvas", "episode", "scene"]), id: z.string().min(1), operationId: z.string().min(1), view: z.enum(["status", "targets", "diagnostics"]).default("status"), offset: z.number().int().nonnegative().default(0), pageSize: z.number().int().positive().max(50).default(20) }).strict(),
  production_apply_compilation: productionApplyCompilationSchema.extend({ kind: z.enum(["canvas", "episode", "scene"]), id: z.string().min(1) }),
  production_translate_compiled_prompts: z.object({ kind: z.enum(["canvas", "episode"]), id: z.string().min(1), expectedRevision: z.number().int().nonnegative(), operationId: z.string().min(1), targetIds: z.array(z.string().min(1)).min(1) }).strict(),
  production_diagnose_bindings: z.object({ kind: z.enum(["canvas", "episode", "scene"]), id: z.string().min(1), pageSize: z.number().int().positive().max(50).default(20), cursor: z.string().optional() }),
  production_diagnose_clips: z.object({
    projectId: z.string().min(1),
    nodeId: z.string().min(1).optional(),
    nodeIds: z.array(z.string().min(1)).min(1).optional(),
    offset: z.number().int().nonnegative().default(0),
    pageSize: z.number().int().positive().max(1000).default(200),
  }),
} satisfies Record<ToolName, z.AnyZodObject>;

export const toolDescriptions: Record<ToolName, string> = {
  ...collaborationDescriptions,
  site_navigate:
    "在已连接的 Infinite Canvas 网页中跳转页面；没有已连接网页时会返回 BROWSER_NOT_CONNECTED，先连接网页。Acheng 制作使用 production={kind,id,workId,runId?}，网页会按当前 Backend 正式工作目标打开导演工作区或实际媒体节点/Clip；不要凭聊天文字或自行拼路由选择阶段。其他页面可继续使用 path，例如 /prompts、/assets、/config；首页生成模式用 /?mode=image 或 /?mode=video（旧 /image、/video 会自动重定向到首页）。对 Backend 的制作读写可直接使用原生工具，不需要为了调用工具先打开画布。",
  canvas_list_projects:
    "列出用户全部画布（仅标题、创建/更新时间、节点数、连线数，不含完整数据），支持 keyword 搜索和 page/pageSize 分页。制作时返回的 id 默认配合 site_navigate 的结构化 production 目标进入统一导演工作台；只有用户明确要求画布媒体操作时才打开 /canvas/:id。",
  canvas_inspect:
    "选择画布或读取选区用 view:context，仅返回项目与真实选区，不读模型目录；省略 view 保持完整检查。已知节点 ID 直接定向读取或操作。",
  canvas_next:
    "一次判明当前画布的生产阶段和唯一下一步：返回 stage（identity/scene/clip-plan/clip-run/deliver）、settled 账本、blockers（含分级与处置）、唯一 nextAction、需要人眼确认的锚点，一次项目快照内派生，不逐项读取。只给建议，不自动执行、不替代提交前预检与人工确认；nextAction 已可执行时直接照做，不要再自行逐个查状态。",
  canvas_get_state:
    "读取当前画布。projectId 未指定时优先使用本会话固定画布或浏览器聚焦画布；两者都没有且全库只有一张画布时，自动将它设为本会话活动画布。多张画布时需显式指定 projectId 或先选择活动画布。默认按 100 个节点分页返回目录摘要（id/type/title/generationMode）；用 nextNodeOffset 继续读取到末页。view: graph 同样分页读取布局和相关连线。已知 nodeIds 时用 projection:summary/media/generation 读取基本信息、活动媒体或保存配置，不含正文/历史；显式投影默认不带连线，可用 includeConnections 开启。省略 projection 保持完整节点与相关连线。完整目录读完后可用 projectId + ifRevision 复查是否变化。H3 时间线用 h3_get_node 读取稳定 Clip ID。",
  canvas_get_selection: "读取当前网页画布选区。默认只返回选中节点摘要；需要完整节点正文时传 view='full'，或按返回的 nodeIds 用 canvas_get_state 定向读取。",
  canvas_export_snapshot: "导出 Backend 权威画布固定快照，返回 SHA256、字节数与鉴权下载路径；布局查看使用 canvas_get_state。",
  canvas_apply_ops:
    "批量操作画布。projectId、operationId、expectedRevision 必填；expectedRevision 是请求基线，不是全局写锁。无关字段自动合并，同字段按服务端提交顺序以后写入者为准。响应未知时保留原请求，用 mcp_get_command_receipt 查询。MCP 的 add_node 只允许智能节点，普通 text/image/video/audio 节点会被拒绝。H3 Clip 内容请使用专用工具；运行状态与结果仍由 Backend 管理。",
  canvas_create_node:
    "创建智能插件节点。内置生成请用 canvas_create_config_node；插件智能节点可用本工具创建，例如 nodeType='minimax-h3:video'。普通 text/image/video/audio 节点由 MCP 禁止创建。",
  canvas_create_config_node:
    "创建智能生成节点：mode + prompt + 生成参数保存在同一个智能 config 节点；可选 autoRun=true。支持 text/image/video/audio 模式，不创建普通媒体或文本节点。例：{ mode: 'image', prompt: '古风女主立绘', size: '1024x1024', autoRun: false }",
  canvas_create_generation_flow:
    "创建智能生成节点并添加参考连线。提示词、参数和结果保存在智能节点中，不创建普通文本节点；mode 不传则默认生图，autoRun=true 立即触发。",
  canvas_generate_text:
    "创建文本生成流程并立即触发（autoRun=true 强制）。例：{ prompt: '为《婚书未烬》写一段 30 秒短剧开场独白，120 字以内' }。重跑请传 reuseNodeId 复用原节点。",
  canvas_generate_image:
    "创建图片生成流程并立即触发。提示词默认可省略，当前工作流声明必填提示词时仍需传入。生成失败、想换参数继续调同一张图，或只是想重跑时，传 reuseNodeId=已有节点 ID 就地改写并重跑，不要为每次尝试新建节点。",
  canvas_generate_image_batch:
    "批量创建并提交图片生成流程。Backend 在 MCP 内部串行处理画布 revision，并一次返回每项的业务键、节点 ID 和 taskId；可用 waitForCompletion=true 让 MCP 内部统一轮询，不再编写外部 JSON-RPC/轮询脚本。",
  canvas_generate_video:
    "创建视频生成流程并立即触发。例：{ prompt: '...', size: '16:9', seconds: '6', referenceNodeIds: [...] }。重跑同一段请传 reuseNodeId 复用原节点，不要新建。",
  canvas_generate_audio:
    "创建音频生成流程并立即触发。可传 audioVoice/audioInstructions 控制声线与情感。重跑同一段请传 reuseNodeId 复用原节点。",
  canvas_set_generation_references:
    "替换指定生成节点的参考资源。会删除该节点现有的图片、视频、音频等参考输入，保留文本提示词输入，再按 referenceNodeIds 的顺序重新连接；适合第二次生成或重做分镜时清理旧参考图。例：{ nodeId: 'n-h3-1', referenceNodeIds: ['n-char-1', 'n-outfit-2', 'n-scene-1'] }",
  canvas_update_node:
    "更新节点基础字段用 patch，插件字段用 metadata；metadata 按字段合并。MCP 不通过 update_node 更改节点类型，新增生成节点请使用智能节点工具。例：{ id: 'n1', patch: { title: '沈昭宁小传', x: 300 } }",
  canvas_move_nodes:
    "移动一个或多个节点。每项支持 绝对坐标(x/y) 或 相对偏移(dx/dy)，二选一；不传则保持原位。例：{ items: [{ id: 'n1', x: 500, y: 300 }, { id: 'n2', dx: 50, dy: 0 }] }",
  canvas_resize_node: "调整节点尺寸。例：{ id: 'n1', width: 400, height: 300 }",
  canvas_delete_nodes: "删除指定节点及相关连线。例：{ ids: ['n1', 'n2'] }",
  canvas_connect_nodes:
    "批量追加连接节点。connections 是数组，每项含 fromNodeId/toNodeId 必填，可选 role（reference/prompt/control）和 order。需要替换生成节点参考图时使用 canvas_set_generation_references，不要直接追加到旧参考输入上。",
  canvas_select_nodes: "设置当前选中节点；空数组=清空选区。",
  canvas_image_input_manifest: "只读预检图片生成的实际输入顺序和 storageKey；角色有多张图时必须明确选图。返回指纹供 canvas_run_generation 锁定输入。",
  canvas_image_ops:
    "纯本地图像计算，不调用视觉模型、不建任务、不绑定画布。op=pixel_diff 比较两张图的像素差异（差异率、平均/最大差值、最差网格、可选热力图），常用于首尾帧、接缝、重绘验收；op=colors 统计主色 hex/rgb/占比；op=crop 按区域裁剪并存回媒体库，返回的 storageKey 可用 agent_view_image 直接回看。输入只接受 Backend 媒体库 storageKey，不接受 URL 或本地路径。",
  canvas_run_generation:
    "触发指定节点生成。图片模式提交前解析真实参考图；多图 character 节点须通过 characterImageKeys 或节点已有选择指定具体图片，可传 expectedReferenceManifestHash 锁定预检清单。referenceNodeIds 会替换现有媒体参考连线；H3 节点可用 segmentId 单跑某分镜。预检返回 ready=false 时先修复 blockingIssues，不要重提同一输入。",
  canvas_task_status:
    "即时查询 MCP 发起的画布生成任务。优先传 taskId 精确查询；传入 taskId 后忽略 projectId/nodeId 等过滤条件。不传 taskId 时默认使用当前活动画布，可用 nodeId 缩小范围。运行中任务建议使用 canvas_wait_tasks 等待收口；本工具用于即时查看，不会提交或重试任务。",
  canvas_task_cancel:
    "取消指定 Backend 画布任务，并通过 Backend 统一取消其执行子任务。仅 queued/running 可取消；先用 canvas_task_status 按 taskId 确认状态。用于明确放弃本任务或清理已确认错误的排队任务；不取消其他任务。返回简短终态摘要。",
  canvas_wait_tasks:
    "按原 taskId 有界等待 Backend 任务，tasks 返回最后已观察到的状态和进度；直接使用回执，不必立即重复查状态。timedOut=true 表示本轮等待结束，pendingTaskIds 和 next 给出原任务的继续等待入口；确需新的进展时再查，不要重新提交生成。awaiting_confirmation 表示等待人工确认，先查看一采再由用户选择操作。",
  canvas_h3_confirmation:
    "处理 H3 一采暂停任务：必须先查看一采并由用户明确选择确认二采、保留一采或放弃整个运行。沿用原父 taskId。",
  generation_get_status:
    "查询当前活动网页的生成任务状态。默认返回画布、生图工作台和视频工作台最近任务；可用 scope 过滤来源，用 taskId 查询工作台任务，用 nodeIds 查询画布节点。H3 节点可用 segmentIds 过滤分镜。要看 H3 历史输入快照（prompt/refs/params），用 scope='video' + nodeIds + segmentIds。",
  mcp_observability_report:
    "读取脱敏 MCP 诊断。默认返回聚合摘要，可用 from/to/tool 筛选，view=full 查看逐日和工具转换明细。传 traceId 只读取单次事件链，不能同时传聚合筛选。",
  mcp_get_command_receipt: "按原 operationId 查询简短状态（found/status）；后台翻译会返回 queued、translating、applying、committed 或 retry_required。拒绝时附 errorCode。",
  models_list:
    "分页列出可用于生成的模型及其能力；默认每页 20 项，支持按能力筛选，也可用 model 精确取一个模型。detail='params' 会同时返回该模型可调的自定义参数定义（参数 id、标签、类型、默认值、取值范围、下拉选项），把这些 id 作为 canvas_generate_image / canvas_generate_video 的 params 键名传回即可覆盖默认值；批量查看时建议先用 compact 拿到 paramCount，再用 model + detail='params' 逐个取详细定义，避免输出过长。",
  h3_get_node_materials:
    "读取 H3 视频节点的历史运行产物（视频 url/storageKey/segmentId/createdAt），按时间倒序去重。可选 segmentId 仅返回该片段的历史。替代老的 metadata.materials 与 segments[i].results[].params 字段——这两类从画布 schema 迁出（v4/v5）后不再随 canvas_get_state 返回，模型要看历史需要主动调用本工具。需要 prompt / refs / comfy params 等输入快照用 generation_get_status({scope: 'video', nodeIds, segmentIds})。",
  comfyui_status: "检查本地 ComfyUI 连接和系统状态。",
  comfyui_get_task: "默认只读取本地 ComfyUI 任务状态摘要；需要完整任务和事件历史时传 view='full'。",
  comfyui_cancel_task: "取消本地 ComfyUI 任务。",
  workbench_image_get_config:
    "需要已连接的 Infinite Canvas 网页来读取生图当前默认参数和可选项（模型、质量、尺寸/宽高比、张数范围）；网页未连接时先连接再调用。",
  workbench_image_generate:
    "新建一张画布，按需设置 model、quality、size（如 1:1 或 1024x1024）、count 并提交 Backend 生图任务（run 默认 true），随后跳转到该画布；run=false 只应用参数并打开首页生图模式。run=true 时 prompt 必填。生成为异步过程，提交后返回 taskId 与 projectId，可用 generation_get_status 查询状态。",
  workbench_video_get_config:
    "读取视频生成的当前默认参数和可选项（可用模型、尺寸/比例、时长、清晰度/分辨率、是否生成声音与水印）。",
  workbench_video_generate:
    "新建一张画布，填入提示词并按需设置 model、size、seconds、resolution、generateAudio、watermark，提交 Backend 视频任务（run 默认 true），随后跳转到该画布；run=false 只应用参数并打开首页视频模式。生成为异步过程，提交后返回 taskId 与 projectId，可用 generation_get_status 查询状态。",
  prompts_search:
    "搜索提示词库（第三方提示词合集），支持 keyword、category、tags 过滤和 page/pageSize 分页，返回标题、提示词、分类、标签、封面等。tags 传 string 数组，例如 ['古风','人物']。",
  assets_list:
    "分页列出「我的素材」摘要，默认第 1 页、每页 20 条。支持 kind、keyword、page、pageSize；筛选与分页在 Backend 存储层完成，不返回内联媒体和完整文本。用 assets_get({id}) 精确读取单项详情。",
  assets_get: "按 assets_list 返回的精确 ID 读取一项素材完整详情。",
  assets_add:
    "向「我的素材」新增素材。必填 operationId；响应未知时用原 ID 和相同内容恢复回执。kind=text 用 content，kind=image 用 imageUrl。成功只返回 assetId 和哈希摘要；详情用 assets_get 按 ID 读取。",
  assets_upsert_batch:
    "使用稳定 operationId 原子写入一批素材，失败时整批回滚。重试必须使用相同 ID 和相同内容；成功只返回资产 ID、数量和哈希摘要，不重复返回素材正文。",
  drama_get_project: "默认读取剧目摘要（身份、标签、简介和大纲预览）；需要完整资料时传 view='full'。省略 dramaId 时读取网页当前活动画布所属剧目。分集为空不代表剧目不存在；剧目 ID 不能传给 production_get 的 episode/canvas。",
  drama_list_episodes:
    "分页列出剧集摘要，按 episodeNumber 升序；不返回旧版 fullPlot。默认每页 20 集，使用 drama_get_episode 按 ID 读取单集；省略 dramaId 时使用网页当前活动画布所属剧目。",
  drama_set_active_project:
    "设置当前活动剧目。传 dramaId 会固定本 MCP 会话的剧目；不传则解除固定并跟随网页当前活动画布所属剧目。",
  drama_get_episode:
    "默认读取单个分集摘要（身份、标题、梗概和画布 ID）。view='full' 时完整剧情按默认 32 KiB 分块返回，使用 fullPlotChunk.nextCursor 续读并核对 SHA-256；画布默认按 canvasView='ref' 只返回 id、revision、节点/连线数并指向 canvas_get_state。确需内联整张画布时显式传 canvasView='full'，大画布可能超过单次输出上限。",
  drama_create_episode:
    "创建剧目下的一集。synopsis 和 fullPlot 分别保存梗概与完整剧情；可选绑定一个已有画布。",
  drama_update_episode:
    "更新分集梗概、完整剧情或画布绑定。传 canvasId=null 可解除绑定，不会删除画布或分集剧情。",
  asset_spec_get:
    "读角色/场景/道具设定卡。传 assetId 读单个（含缺哪些字段、生成的提示词）；传 dramaId 列出该剧目全部资产设定卡的完成度。三类字段不同：角色 age/gender/identity/personality/appearance/motivation/conflict/arc/tags/relationships；场景 lighting/landmarks/styleNotes；道具 material/sizeNote/styleNotes。",
  asset_spec_update:
    "写设定卡（合并，不清空其他字段）：assetId + kind + spec。角色字段 age、gender、identity、trueIdentity、personality、appearance、motivation、conflict、arc、tags[]、relationships[{name,relation}]；场景 lighting、landmarks、styleNotes；道具 material、sizeNote、styleNotes；三类都可带 negativePrompt。wantPrompt=true 时返回按该类型模板拼好的提示词（角色三视图 / 场景空镜主图 / 道具大特写+2×2 四角度）。写前先按对应技能文件写，不要凭空编造设定。",
  drama_stage_status:
    "读剧目六段阶段（选题 → 大纲 → 剧本 → 资产 → 分镜 → 视频）的派生状态：每段完成度、缺口清单、下一步该做什么、该读哪份技能文件。预约前四段看剧目字段，资产/分镜/视频看每集既有的 productionStage 游标。开工前先读它，按 next 里的动作顺序推进，不要跨段抢做；阶段游标由制作操作推进，不要手工改。",
  drama_get_planning:
    "读取剧目级策划真值：选题卡、全剧故事线、大纲补充段（时空背景/角色名单/三幕/结局）、原剧本字节数，以及「选题→大纲→剧本」三步各自的完成度（剧本会列出还没写的集号）。省略 dramaId 时读当前活动剧目；需要原剧本全文时传 includeSourceScript=true。只是读，不生成。",
  drama_update_planning:
    "写剧目级策划：sourceScript（原剧本）、outline（全剧故事线）、topic（选题卡）、outlineDetail（时空背景/角色名单/三幕/结局）、outlineModel。只传要改的键，其余保持原值；网页同页签刷新即可看到。写入前先 drama_get_planning 拿 updatedAt 作 expectedUpdatedAt，冲突会被拒绝而不是覆盖别处的修改。这里只存文本，不生成内容；要生成用剧目页的 outline-proposal / script-proposal。",
  drama_delete_episode:
    "删除分集记录；不会删除其绑定的画布，画布会变成独立资产。",
  production_get_contract: "查询本机当前激活引擎的制作合同。默认仅返回如何查询、可用 operationType/moduleId 和引擎身份；传 operationType 读取单操作 schema、示例和前置条件，传 moduleId 只返回模块说明及文件摘要。读取模块正文时从 module.nextRead 复制 moduleId/moduleFile，默认按 32 KiB 用 cursor 分块。只有传精确 operationType 时才能追加 includeRequests/includePatchFields/includeSourceContract。runtimeId 已弃用且不选择执行版本。",
  ...productionWorkspaceDescriptions,
  ...productionToolDescriptions,
  director_subagent: directorSubagentDescription,
  production_compile: "后台编译 Backend 已保存的 Acheng 正式制作稿；不传入或覆盖导演源稿。operationId 必填，可用 scope.targetIds 一次编译多个目标，立即返回持久短回执。传 apply:true 时编译成功由 Backend 作业自动应用，轮询 applyStatus 直到 applied 或 failed，无需再拿 preparedId 调 apply；不传则 succeeded 后自行应用 preparedId。blocked 是终态，先读取首条 blockingDiagnostic 并按 targetId/shotId/path 定位；只有确需完整诊断时再分页读取。来源为 compiler 时修编译器，不改创作稿。相同有效输入换 ID 会复用原回执，不重跑；输入或运行条件改变后再编译。超时沿原 ID 查询。不编辑、发布或生成媒体。",
  production_get_compilation: "按 owner 和原 operationId 查询后台编译状态及应用回执；也可传 production_edit 的 operationId 一次汇总该编辑登记的多个 Clip 定向返修、引用同步和翻译状态。默认返回短状态、首条 blockingDiagnostic 和 nextAction；诊断/目标列表按 offset 分页，默认每页 20 条、最多 50 条。queued/running 沿原 ID 查询，blocked/failed 不继续轮询同一终态；reusedFromOperationId 保留原阻塞身份。只读，不重跑编译。",
  production_apply_compilation: "用精确 preparedId 原子接入 Backend 编译产物；沿用冻结的 expectedRevision/operationId，重复调用恢复原回执，源稿或绑定冲突拒绝覆盖。保存草稿，不发布或生成。",
  production_translate_compiled_prompts: "把指定且当前有效的正式 H3 编译提示词交给已配置翻译模型。expectedRevision 是读取基线；只要目标的编译提示词哈希、节点归属和当前 H3 提示词快照未变，无关制作稿修订不会阻断翻译写回。调用立即返回 queued；用同一 operationId 调用 mcp_get_command_receipt 查看 translating/applying/committed/retry_required 状态。超时或进程重载后重复提交完全相同的请求可恢复原操作，不创建第二次翻译。跳过 SHA-256 缓存命中项；画面描述、镜头/表演指令和发声指导（声线、情绪、语速、音量、停顿、画外音等）翻成英文并轻度润色；实际对白、歌词，以及画面中可见的门牌、标识、字幕、道具文字、手机/电脑/系统界面和提示文字都保留原文，无论是否加引号。对白标记外的中文发声指导即使复述对白片段也必须翻译，不能因为邻接对白而保留。目标输入实际变化时整批拒绝写入。不改导演源稿、不发布、不生成媒体。",
  production_diagnose_bindings: "分页只读核对源资产版本、草稿/发布绑定、节点活动媒体、归档字节哈希与消费者；integrity 段另巡检共享资产副本（SHARED_ASSET_COPIED_LOCALLY）、同主体重复绑定（SUBJECT_PICTURE_DUPLICATED）与片段重复参考（DUPLICATE_REFERENCE_MEDIA）。默认每页 20 条、最多 50 条，用 cursor 续读。",
  production_diagnose_clips: "只读逐段对照 H3 Clip 现场正文与当前权威编译产物：已发布且有编译正文时以发布稿为基线（baseline=published），否则以当前制作稿为基线（baseline=draft）；返回状态（一致/不同/无法比较）、两侧归一哈希、导演源哈希、任务状态与只读下一步。一次调用完成排障。nodeId 与 nodeIds 同时出现时以 nodeIds 为准。默认最多返回 200 行，超出时给出 nextOffset。正文「不同」可能来自译文或人工编辑，保持信息级，不单独代表失败；生成是否放行由就绪与执行入口的同一派生新鲜度判定（当前产物有效且现场 Clip 已应用该产物），不以正文相等为前提。",
};
