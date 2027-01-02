import { H3_NARRATIVE_FIELDS, H3_TEXT_EDIT_FIELDS } from "./narrative-edits.js";

/** Shared MCP declarations: server and browser manifest advertise identical contracts. */
export const H3_UPDATE_CLIPS_TOOL = {
    id: "h3_update_clips",
    version: "1.3.0",
    name: "H3 批量更新片段配置",
    description: "一次原子事务更新同一 H3 节点的多个已有 Clip 保存稿。纯提示词局部增补/替换优先用内联精确 edits（field=prompt）并设 expectedMatches，避免重发整篇提示词；完整创意重写才传 patch.prompt。内联模式必填稳定 operationId 和 expectedRevision；响应未知时用相同 ID、基线和内容恢复回执，冲突不自动 rebase。已有修改稿文件继续用冻结 preparedId，不能覆盖其操作 ID。内联 updates 兼容完整 patch/精确 edits+expectedMatches；dryRun=true 不写入。只改保存稿，不生成或改运行历史。成功只返回目标 ID、变更字段和摘要。",
    inputJsonSchema: {
        type: "object",
        properties: {
            projectId: { type: "string", minLength: 1, description: "目标画布的精确 ID" },
            nodeId: { type: "string", minLength: 1, description: "目标 H3 节点的精确 ID" },
            operationId: { type: "string", minLength: 1, description: "内联提交必填的稳定 ID；preparedId 模式使用冻结方案内的 ID" },
            expectedRevision: { type: "integer", minimum: 0, description: "内联提交必填的读取 revision；与冻结方案内 revision 不符则拒绝" },
            dryRun: { type: "boolean", description: "true 只预检和预览，不落盘；省略/false 才提交" },
            preparedId: { type: "string", description: "h3_prepare_clip_updates 返回的冻结句柄；与 updates 互斥。句柄固定目标/revision/操作，不重传正文；重复提交同一句柄复用 operationId 取原事务回执，不自动 rebase" },
            updates: {
                type: "array", minItems: 1, maxItems: 100,
                description: "每个已有 Clip 一项，不重复 segmentId；patch/edits 至少一项，不能同时修改同一根字段",
                items: {
                    type: "object",
                    properties: {
                        segmentId: { type: "string", minLength: 1, description: "h3_get_node 返回的当前稳定 Clip ID" },
                        patch: { type: "object", minProperties: 1, additionalProperties: true, description: "本段配置增量；禁止 id、角色组、运行状态及结果字段" },
                        edits: {
                            type: "array", minItems: 1, maxItems: 100,
                            description: "精确、区分大小写、非正则替换，按输入顺序执行；timeline 次数为所选字符串列的总命中数。不自动改未指定字段或台词",
                            items: {
                                type: "object",
                                properties: {
                                    field: { type: "string", enum: H3_TEXT_EDIT_FIELDS },
                                    find: { type: "string", minLength: 1, description: "需替换的精确原文字串" },
                                    replace: { type: "string", description: "精确新文；空串表示删除该字串" },
                                    expectedMatches: { type: "integer", minimum: 1, description: "预期命中次数（正的安全整数），不符则整批拒绝" },
                                },
                                required: ["field", "find", "replace", "expectedMatches"], additionalProperties: false,
                            },
                        },
                    },
                    required: ["segmentId"],
                    anyOf: [{ required: ["patch"] }, { required: ["edits"] }],
                    additionalProperties: false,
                },
            },
        },
        required: ["projectId", "nodeId"],
        oneOf: [{ required: ["updates"] }, { required: ["preparedId"] }],
        allOf: [
            { if: { required: ["updates"] }, then: { required: ["operationId", "expectedRevision"] } },
            { if: { required: ["preparedId"] }, then: { not: { anyOf: [{ required: ["operationId"] }, { required: ["expectedRevision"] }] } } },
        ],
        additionalProperties: false,
    },
    annotations: { title: "H3 批量更新片段配置", readOnlyHint: false },
} as const;

export const H3_PREPARE_CLIP_UPDATES_TOOL = {
    id: "h3_prepare_clip_updates", version: "1.0.0", name: "H3 载入修改稿文件",
    description: "通过 Backend 原生读取准备目录内的 JSON 修改稿，校验文件 SHA-256、目标、before 基线、revision 与整批引用。文件格式 {formatVersion:1,projectId,nodeId,expectedRevision,items:[{segmentId,before,update:{segmentId,patch或edits}}]}。按字段选择更小的精确 edits/patch，冻结原子操作后返回短 preparedId、有界差异和摘要；不写画布、不生成。主代理只审差异与问题，不重新抄写全文；用 h3_update_clips(preparedId) 预览/提交相同方案。默认准备目录为 Backend 用户的 Hermes cache/scratch，可用 INFINITE_CANVAS_PREPARED_UPDATES_ROOT 指定单一目录；不能读目录外文件。",
    inputJsonSchema: { type: "object", properties: {
        projectId: { type: "string", minLength: 1 }, nodeId: { type: "string", minLength: 1 },
        filePath: { type: "string", minLength: 1, description: "允许准备目录下 JSON 文件的绝对路径" },
        fileSha256: { type: "string", pattern: "^[a-f0-9]{64}$", description: "本地离线计算的原始文件字节 SHA-256；变动则拒绝" },
    }, required: ["projectId", "nodeId", "filePath", "fileSha256"], additionalProperties: false },
    annotations: { title: "H3 载入修改稿文件", readOnlyHint: false },
} as const;

export const H3_DISCARD_CLIP_UPDATES_TOOL = {
    id: "h3_discard_clip_updates", version: "1.0.0", name: "H3 清理冻结修改方案",
    description: "删除精确 preparedId 的 Backend 冻结文件；不删除原始修改稿、画布、媒体或事务回执。完成或明确放弃后清理，未知提交结果必须先按原句柄恢复回执并核对目标，不提前删除。",
    inputJsonSchema: { type: "object", properties: { projectId: { type: "string" }, nodeId: { type: "string" }, preparedId: { type: "string" } }, required: ["projectId", "nodeId", "preparedId"], additionalProperties: false },
    annotations: { title: "H3 清理冻结修改方案", readOnlyHint: false },
} as const;

export const H3_GET_CLIP_TOOL = {
    id: "h3_get_clip", version: "1.8.0", name: "H3 读取片段总览",
    description: "按 segmentId 读单段，或 segmentIds 批量读取同节点保存摘要、fields、include:runtime，二者二选一。projectId 用 production_get 的 canvasId，不是节点 ID 或后缀；segmentId 可为画布 Clip ID 或制作段 ID，返回 clipId（物理）、targetId（正式）、segmentId（请求值）。单段可省 nodeId 自动定位，返回实际 nodeId；批量须提供 nodeId。默认不编译正文或参考；按需 include:prompt/references/runtime/result，fields 指定叙事字段。ifRevision 未变时返回 unchanged 短回执；include:result 始终实时读。",
    inputJsonSchema: {
        type: "object",
        properties: {
            projectId: { type: "string" }, nodeId: { type: "string", description: "画布节点 id；单段读取省略时按 segmentId 自动定位" }, segmentId: { type: "string", minLength: 1, description: "画布 Clip ID 或制作段 ID（productionClipProjection.targetId）" },
            segmentIds: { type: "array", minItems: 1, items: { type: "string", minLength: 1 }, description: "与 segmentId 二选一；同一快照批量读取保存摘要、fields 和 include:runtime，去重并保持请求顺序；同样兼容制作段 ID" },
            include: { type: "array", items: { type: "string", enum: ["prompt", "references", "runtime", "result"] }, uniqueItems: true },
            ifRevision: { type: "integer", minimum: 0, description: "正文已完整读取时传入其画布 revision；未变化时只返回当前状态摘要和 unchanged:true，不重复返回正文。include:result 时忽略此条件。" },
            ifChanged: { type: "string", pattern: "^[a-fA-F0-9]{64}$", description: "上次同一范围读取返回的 contentFingerprint；内容未变只返回 unchanged:true 与指纹，不重复返回正文。按内容哈希判断，无关修订不会让它失效。" },
            taskId: { type: "string", minLength: 1, description: "include:result 时核对的精确历史/当前任务 ID；省略从 Clip 的结果记录解析" },
            storageKey: { type: "string", minLength: 1, description: "include:result 时核对的精确归档视频；必须属于此 Clip 和任务，不按目录最新文件猜测" },
            fields: { type: "array", minItems: 1, maxItems: H3_NARRATIVE_FIELDS.length, items: { type: "string", enum: H3_NARRATIVE_FIELDS }, uniqueItems: true },
        }, required: ["projectId"],
        oneOf: [{ required: ["segmentId"] }, { required: ["segmentIds"] }],
        if: { required: ["segmentIds"] },
        then: { required: ["nodeId"], properties: { include: { type: "array", items: { enum: ["runtime"] } }, taskId: false, storageKey: false } },
    },
    annotations: { title: "H3 读取片段总览", readOnlyHint: true },
} as const;

export const H3_GET_CLIP_RUNTIME_TOOL = {
    id: "h3_get_clip_runtime", version: "1.3.0", name: "H3 读取片段运行参数",
    description: "读取 Clip 参数。view=saved 只读保存值，不预览；省略或 effective 保持旧行为并预览实际运行输入。常规保存值也可用 h3_get_clip(include:runtime)。预览计划只能用于同一范围与参数。segmentId 兼容画布 Clip ID 与制作段 ID；nodeId 省略时自动定位。",
    inputJsonSchema: { type: "object", properties: { projectId: { type: "string" }, nodeId: { type: "string", description: "画布节点 id；省略或片段不在此节点时按 segmentId 自动定位" }, segmentId: { type: "string", description: "画布 Clip ID 或制作段 ID" }, view: { type: "string", enum: ["saved", "effective"] } }, required: ["projectId", "segmentId"] },
    annotations: { title: "H3 读取片段运行参数", readOnlyHint: true },
} as const;

export const H3_GET_CLIP_PROMPT_TOOL = {
    id: "h3_get_clip_prompt", annotations: { title: "H3 读取片段提示词", readOnlyHint: true },
    version: "1.3.0",
    name: "H3 读取片段提示词",
    description: "默认只返回 H3 Clip 语义/编译提示词长度与 SHA-256；用 view='semantic' 或 'compiled' 读取指定正文，默认每次 32 KiB，按 cursor 续读并按 sha256 核对。view='storyboard' 读取结构化分镜基线（开场描述、逐镜描述/切换/时长/绑定、声景与配乐），供 h3_write_storyboard_prompt 增量改写前核对；没有基线时 established=false。segmentId 兼容画布 Clip ID 与制作段 ID；nodeId 省略时自动定位。",
    inputJsonSchema: { type: "object", properties: { projectId: { type: "string" }, nodeId: { type: "string", description: "画布节点 id；省略或片段不在此节点时按 segmentId 自动定位" }, segmentId: { type: "string", description: "画布 Clip ID 或制作段 ID" }, view: { type: "string", enum: ["summary", "semantic", "compiled", "storyboard"] }, chunkBytes: { type: "integer", minimum: 1, maximum: 65536, default: 32768 }, cursor: { type: "string" } }, required: ["projectId", "segmentId"] },
} as const;

export const H3_GET_CLIP_REFERENCES_TOOL = {
    id: "h3_get_clip_references", annotations: { title: "H3 读取片段参考", readOnlyHint: true },
    version: "1.1.0",
    name: "H3 读取片段参考",
    description: "按需读取指定 H3 Clip 编译后的参考素材、角色组和引用预检问题。编写或修正正式正文前，按 subjectMap 的 id/name/ordinal/pictures 对齐主体和本段可编辑 Picture 编号；可用 {{subject:主体ID}}、{{picture:绑定ID}} 或 {{picture:pictureBindingId}}，由当前绑定解析；不要按出场顺序猜编号。合成分镜与合并场景后的最终提交槽位须读执行预览。segmentId 兼容画布 Clip ID 与制作段 ID（productionClipProjection.targetId）；nodeId 省略或片段不在所指节点时按 segmentId 自动定位，返回的 nodeId 为片段实际所在节点。绑定快照与提交生效媒体不一致时，issues 给出 binding_storage_key_overridden 警告说明覆盖来源。",
    inputJsonSchema: { type: "object", properties: { projectId: { type: "string" }, nodeId: { type: "string", description: "画布节点 id；省略或片段不在此节点时按 segmentId 自动定位" }, segmentId: { type: "string", description: "画布 Clip ID 或制作段 ID" } }, required: ["projectId", "segmentId"] },
} as const;


/** Jointly prepare the final candidate, avoiding transient broken prompt/reference numbering. */
export const H3_PREPARE_CLIP_TOOL = {
    id: "h3_prepare_clip", version: "1.0.0", name: "H3 原子准备片段",
    description: "一次准备同一 Clip 的正文配置、角色选择与参考绑定；只编译最终候选，全部通过才在现有 ops 事务保存，失败不留中间状态、不生成。纯提示词局部增补/替换请改用 h3_update_clips 的精确 edits；本工具会继承并重新写入运行参数，适用于参数/参考/角色准备或完整配置、完整提示词重写。dryRun=true 返回预览且零写入；expectedRevision 防过期基线，提交期间 revision 变化整笔拒绝、不自动 rebase。可明确 inheritFromSegmentId 沿用已完成片段参数；省略兼容现有最近已完成段继承行为，正文和时长只按 patch 指定值修改。characters 只接受当前 character 节点中真实服装 storageKey，普通图片不能充当服装。",
    inputJsonSchema: {
        type: "object",
        properties: {
            projectId: { type: "string", minLength: 1, description: "精确画布 ID" },
            nodeId: { type: "string", minLength: 1, description: "精确 H3 节点 ID" },
            segmentId: { type: "string", minLength: 1, description: "当前 Clip 稳定 ID" },
            expectedRevision: { type: "integer", minimum: 0, description: "读取基线；不符则不提交" },
            dryRun: { type: "boolean", description: "true 仅编译最终候选，零画布写入" },
            inheritFromSegmentId: { type: "string", minLength: 1, description: "显式已完成继承来源；不存在或未完成则拒绝" },
            patch: { type: "object", minProperties: 1, additionalProperties: true, description: "正文/配置增量；不能改 id、角色组、参考绑定或 Backend 运行字段" },
            referenceBindings: { type: "array", description: "完整非角色参考绑定；必须有稳定 id 和 assetId，角色绑定由角色组派生", items: { type: "object", additionalProperties: true } },
            characters: { type: "array", minItems: 1, description: "当前 Clip 的已有角色选图，不创建角色", items: {
                type: "object", properties: {
                    characterNodeId: { type: "string", minLength: 1 },
                    selectedOutfitStorageKeys: { type: "array", minItems: 1, items: { type: "string", minLength: 1 }, uniqueItems: true },
                    subjectId: { type: "string", minLength: 1 }, voiceEnabled: { type: "boolean" },
                }, required: ["characterNodeId", "selectedOutfitStorageKeys"], additionalProperties: false,
            } },
        }, required: ["projectId", "nodeId", "segmentId"],
        anyOf: [{ required: ["patch"] }, { required: ["characters"] }, { required: ["referenceBindings"] }, { required: ["inheritFromSegmentId"] }],
        additionalProperties: false,
    },
    annotations: { title: "H3 原子准备片段", readOnlyHint: false },
} as const;

/** Model catalog discovery uses the same wire contract in native MCP and browser declarations. */
export const H3_LIST_MODELS_TOOL = {
        id: "h3_list_models", annotations: { readOnlyHint: true },
        version: "2.0.0",
        name: "H3 列出模型",
        description: "默认返回模型分类数量；view: entries 必须指定 categories 和 pageSize，可用 query/cursor 筛选续读。view: full 显式读取完整目录。",
        inputJsonSchema: { type: "object", properties: { view: { type: "string", enum: ["summary", "entries", "full"], default: "summary" }, categories: { type: "array", minItems: 1, items: { type: "string", enum: ["models", "loras", "textEncoders", "videoVaes", "audioVaes", "nanfeng"] } }, query: { type: "string" }, pageSize: { type: "integer", minimum: 1 }, cursor: { type: "string" } },
            allOf: [{ if: { properties: { view: { const: "entries" } }, required: ["view"] }, then: { required: ["categories", "pageSize"] },
                else: { not: { anyOf: ["categories", "query", "pageSize", "cursor"].map(key => ({ required: [key] })) } } }] },
    };

export const H3_SET_VIDEO_MODEL_TOOL = {
    id: "h3_set_video_model",
    version: "1.0.0",
    name: "H3 整组切换视频模型",
    description: "一次原子事务把一个 H3 节点上全部或指定 Clip 切换到某个已在画布设置(ai.config)登记的视频模型，并按档位写入分辨率：自动解析模型渠道与引擎工作流名，写 selectedVideoModel、selectedVideoModelFieldValues 和对应宽高/画幅/像素量，保留其他模型的历史字段。只改保存稿，不提交生成。dryRun=true 只预览；提交需稳定 operationId 与 expectedRevision，整笔拒绝不自动 rebase，响应未知时用相同参数恢复回执。",
    inputJsonSchema: {
        type: "object",
        properties: {
            projectId: { type: "string", minLength: 1, description: "目标画布的精确 ID" },
            nodeId: { type: "string", minLength: 1, description: "目标 H3 节点的精确 ID" },
            model: { type: "string", minLength: 1, description: "完整模型标识（渠道::模型名），如 engine-local::MAGI-2；必须已在画布 ai.config 登记" },
            resolutionTier: { type: "string", enum: ["480p", "720p", "900p", "1080p", "default"], description: "短边档位；default 清除档位跟随模型默认；省略不改档位" },
            aspectRatio: { type: "string", description: "画幅，如 16:9 / 9:16；省略沿用各 Clip 当前画幅（缺省 16:9）" },
            megapixels: { type: "number", exclusiveMinimum: 0, description: "像素量（MP）；省略按档位换算" },
            width: { type: "integer", minimum: 1, description: "工作流显式宽度；与 height 同时提供时覆盖档位换算" },
            height: { type: "integer", minimum: 1, description: "工作流显式高度；与 width 同时提供时覆盖档位换算" },
            segmentIds: { type: "array", items: { type: "string", minLength: 1 }, description: "限定 Clip ID；省略为节点全部 Clip" },
            dryRun: { type: "boolean", description: "true 只预检和预览，不落盘" },
            operationId: { type: "string", minLength: 1, description: "稳定幂等操作 ID；响应未知时原样重试恢复回执" },
            expectedRevision: { type: "integer", minimum: 0, description: "读取时的画布 revision；变化则整批拒绝" },
        },
        required: ["projectId", "nodeId", "model", "operationId", "expectedRevision"],
        additionalProperties: false,
    },
    annotations: { title: "H3 整组切换视频模型", readOnlyHint: false },
} as const;

export const H3_EPISODE_PRERUN_TOOL = {
    id: "h3_episode_prerun",
    version: "1.0.0",
    name: "H3 整集生成体检",
    description: "只读体检一集正式 Clip 的目标模型工作流、参考槽、分辨率档位、时长与续写提示；不创建任务、不扣费。不传 targets/execution 时等价于 GET prerun（可加 includeAll 检查全部 Clip）；传 targets 与 execution 时按正式提交前预检返回 planHash 和逐段问题。",
    inputJsonSchema: {
        type: "object",
        properties: {
            episodeId: { type: "string", minLength: 1, description: "分集 ID" },
            includeAll: { type: "boolean", description: "包含已完成/未过期的 Clip，默认只查需要体检的 Clip" },
            model: { type: "string", description: "覆盖本次体检使用的画布模型标识" },
            targets: {
                type: "array", minItems: 1,
                items: { type: "object", properties: { nodeId: { type: "string", minLength: 1 }, segmentId: { type: "string", minLength: 1 } }, required: ["nodeId", "segmentId"], additionalProperties: false },
                description: "精确的体检目标（画布节点 + Clip）",
            },
            execution: { type: "object", description: "正式提交前的执行参数：skipCompleted / forceRegenerate / executionOnly / manualSavedInput / params；传入时必须同时提供 targets", additionalProperties: true },
        },
        required: ["episodeId"],
        additionalProperties: false,
    },
    annotations: { title: "H3 整集生成体检", readOnlyHint: true },
} as const;

export const CANVAS_REGISTER_ENGINE_MODEL_TOOL = {
    id: "canvas_register_engine_model",
    version: "1.0.0",
    name: "登记画布引擎模型",
    description: "在画布 ai.config 的指定渠道（默认 engine-local）登记或更新一个模型条目：设置 engineModel（引擎侧模型名/工作流，用于把画布模型路由到 Tela 预设等）、能力、视频分辨率档位与画幅。只合并该模型条目，不删除其他渠道或模型；保存后立即对生成与体检生效。",
    inputJsonSchema: {
        type: "object",
        properties: {
            channelId: { type: "string", description: "渠道 ID，默认 engine-local" },
            name: { type: "string", minLength: 1, description: "画布模型显示名，如 MAGI-2" },
            engineModel: { type: "string", minLength: 1, description: "引擎侧模型名/工作流名，如 magi2" },
            capability: { type: "string", enum: ["video", "image", "text", "audio"], description: "模型能力，新建默认 video" },
            videoResolutions: { type: "array", items: { type: "string", minLength: 1 }, description: "支持的视频分辨率档位，如 [\"480p\"]" },
            videoRatios: { type: "array", items: { type: "string", minLength: 1 }, description: "支持的画幅，如 [\"16:9\"]" },
            maxAudios: { type: "integer", minimum: 0, description: "最大音频参考数" },
            generateAudio: { type: "boolean", description: "是否支持生成音频" },
        },
        required: ["name"],
        additionalProperties: false,
    },
    annotations: { title: "登记画布引擎模型", readOnlyHint: false },
} as const;
