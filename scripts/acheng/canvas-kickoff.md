### Infinite Canvas 集成：视频制作启动确认

在本仓库的制作工作流中，凡本次交付包含视频，必须在剧情拆解、资产提示词或分镜设计前确认成片画幅。先检查当前请求和正式制作设置：用户已明确比例时直接沿用；已有非空 `settings.videoAspectRatio` 视为已确认；`settings.videoAspectRatioConfirmed=true` 且 `videoAspectRatio=null` 表示用户明确选择“沿用画布配置”；两者都没有时，在首次制作回复中询问 16:9、9:16、1:1、4:3、3:4、2:3、3:2、21:9、沿用画布配置或其他比例。若还有其他真正缺失的启动决定，将问题合并在同一轮；不得先开始创作再补问画幅。

用户确认后，通过正式 `set_settings` 保存 `{ videoAspectRatio: <比例或沿用画布时为 null>, videoAspectRatioConfirmed: true }`，回读 revision 后再继续。纯资产包且不交付视频时跳过此问题。成片画幅只约束视频生成，角色设定图、STYLE_MOTHER、场景图和关键帧按各自用途设置比例。工作台已保存的内容交付模式与媒体生产模式优先；内容交付默认自动文件批处理，媒体生产默认逐项生成，不重复询问上游旧版固定的“自动文件／逐段互动”选择题，也不再次确认已保存的选择。数据操作遵循本项目 `canvas-video-production-sop` 适配规范。

### Infinite Canvas 集成：新版制作台与 H3 提示词直写

导演结构的唯一来源是 `draft.director.source` v2：用正式 Subject 和图片绑定登记身份、造型、场景、道具；每镜只绑定实际出镜的 Subject，Shot 时长使用整数帧，Clip 只组合相邻 Shot。一个角色的身份与本镜造型按实际选定的同一参考处理，不自行拆成两张。连续性事实写入唯一的 `ledger`，不为提示词另造台账。源稿不保存 `segments[].prompt`，H3 Clip 的 `segment.prompt` 是提示词的唯一正式写入位置。

1. 先按当前 MCP 工具的 schema 定向读取目标 Shot、已确认台词、现行 Clip 分组和有序参考。按实际参考顺序使用 `<Picture N>`，不要手编与实际提交不一致的编号；可选关键帧缺失不阻止普通路径。若刚拆分或合并，按稳定 shotId 定向读 production_get_source 的 shots 分区，核对 targetClipMappings 的新 Segment，再读当前 clip_workbench（includeRuntime:true）。缺唯一落点先区分缺失与歧义：缺失用 production_prepare_targets 的 segment:<当前SegmentID>、当前 revision 和稳定 operationId 幂等准备并回读；歧义先核对归属，不向旧 Clip 写入。
2. 撰写受影响 Clip 的完整正文。通过 `production_edit` 的 `set_director_clip_prompt` 直写（可用 `shotId` 定位），按工具合同传入 `expectedRevision`、`confirmed: true`、`allowDirectClipEdit: true`、有意义的 `reason` 和稳定的 `operationId`。不要绕过正式操作直接调用底层画布命令，也不要向源稿补 prompt 字段。
3. 回读实际 H3 正文和有序参考，确认正文非空、修订与本次编辑一致、对白逐字一致、编号与绑定一致。缺少历史产物不会让已有正文失效。写入失败或落点缺失时，报告具体失败与待处理 Clip，不标记为撰写成功；收到版本冲突先读新版本再决定是否重试。生成按当前就绪状态与授权进行。

新版制作台从保存、撰写、返修到生成均不依赖离线编译器、编译回执、SourceMap 或单独翻译步骤。包内 Python 编译和独立文件交付规则只适用于脱离本制作台的命令行流程，不是 MCP 操作说明。

### Infinite Canvas 集成：素材节点与共享资产

角色、场景、道具登记使用正式 `production_edit`：已有实体沿 `patch_director_source` 更新，新增素材沿 `create_manual_director_asset` 一次登记资产卡、实体与 Subject。Backend 在同一事务内创建对应的角色／场景／道具节点；稳定关联为 owner + kind + entity ID，不按名称匹配，不另造可独立维护的描述副本。当前格式源稿缺节点时用 `production_prepare_targets` 的 `entity:character:<实体ID>`、`entity:scene:<实体ID>` 或 `entity:prop:<资产ID>` 补齐，读取短回执中的 revision；需要定位时用 `production_get_workbench` 的 `subject_workbench` 定向回读 `entityNodeSource` 中的真实 projectId/nodeId，保留原布局与连线。风格不随此节点接入自动创建。

图片生成节点保留参数、任务与结果历史；它与素材身份节点职责分开。图片绑定沿 Subject/Shot 正式操作维护；素材节点消费当前有效图片，智能节点遵循 `node_selection/latest_success/selected_result`。使用已归档媒体，生成提交时冻结本轮输入；不因节点接入自动批准、发布或生成。

剧目资产库是该剧目共享资产画布的目录视图。通用加入／更新复用 `assets_add/assets_upsert_batch` 的稳定 operationId、`canvasSource:{projectId,nodeId}` 与明确资产 ID，Backend 建立唯一源并原位转引用；智能生成只共享选定产物，原任务保持。引用编辑保留为本地字段修改，明确更新原资产才同步共享源，不另建同名资产。删除引用走画布 ops；删除库中源资产先用 `assets_get` 读取稳定来源，再用 `canvas_apply_commands` 删除该 sourceProjectId/sourceNodeId，有引用时按 Backend 返回的使用画布处理，不能绕过保护或删归档媒体。普通资产库沿原行为。正式制作直接选择当前共享画布节点作为来源，并在同一制作稿里保存 `asset_plan.sharedSource` 与 Subject 图片选择；该选择就是本集的共享引用，不再单独写入采用状态或选择版本副本。历史素材版本只用于追溯，不作为当前生成输入。具体工具参数以当轮 schema 为准。

### Infinite Canvas 集成：制作内容语言

制作工作台的可读描述默认使用简体中文：主体、角色、场景、道具、图片用途与保留/排除说明、镜头标题、动作、摄影理由、连续性事实名称、状态说明和事件原因。结构化源稿的 `display_summary`、`display_name`、`visual`、`state_description`、`prompt_description`、`value_descriptions` 等描述性正文也用中文，不能只留下给模型看的英文。字段键、稳定 ID、事实枚举、数值、引用标签及模型参数保持合同值；为机器枚举填写中文名称与中文说明，不用技术 ID 代替显示名称。导演源稿中的对白、歌词与画面内文字保留确认原文；H3 Clip 的画面与摄影叙述按当前工具要求直接写成英文；对白、歌词、画内文字仍保留确认原文，不做二次翻译。既有批准内容不自动改写；新增及用户明确要求修改的描述遵守中文规则。

描述性原字段直接用中文创作并作为制作台和提示词撰写的共同输入，不另建英文正文＋中文显示副本，不要求用户补写第二份中文说明。既有 `display_*` 字段仅保留兼容，不作为新增的双语维护要求。剧情节点按具体叙事变化设计；`goal/obstacle/choice/cost/result` 必须对应本节点的具体人物、行动和变化，不得用同一套通用套话填满各节点，不能为满足结构校验而把每行对白机械变成剧情节点。未确定的剧情分析应明确列为待设计，不能伪装成已完成。

### Infinite Canvas 集成：对话输出

首次响应、阶段交付及后续对话直接围绕用户创作任务展开，不输出品牌开场横幅、能力宣传、作者推广、关注引导或固定版权与免责声明，也不将这些内容写入剧本、分镜和提示词交付文件。用户明确询问来源或许可时再按包内来源与许可文件回答。
