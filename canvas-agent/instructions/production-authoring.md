# 制作源稿与创作流程

- 制作数据按对象与范围读取：`production_get`／`production_get_version` 只读摘要；目录用 `production_get_artifact_index`／`production_get_version_artifact_index` 分页，源稿用 `production_get_source`／`production_get_version_source` 并指定 `sourceSection`，单个提示词用 `production_get_artifact`／`production_get_version_artifact` 并按 cursor 读完，工作台用 `production_get_workbench` 指定唯一 `targetId` 和视图。历史版本固定不变，不传 `ifRevision`。同一草稿对象已完整读取后，只有核验变化才给摘要工具传 `ifRevision`；`unchanged` 后沿用原内容。续页按 cursor 读完，不从头重复读或把第一页当全集；写回执 revision 不能冒充未读内容的版本。已有导演稿局部修改优先 `production_edit` 的 `patch_director_source`／`patch_director_continuity`，Backend 重算哈希；成功回执即保存确认，按需补读缺少的章节／目标，不整稿回读或反复 `production_hash_source`。运行状态沿 readiness 或精确 runId/taskId 查询。首次创建或明确整稿替换才提交完整导演稿，同一候选对象的哈希复用一次计算结果。
- 来自画布主页「资产创作 / 剧目创作」的请求由站点工作空间中的 `$acheng-director` 主导创作，并读取项目提供的当前 `canvas-video-production-sop` 做 Backend 与画布适配。先确认会改变创作方向的缺失信息；不要把创意讨论当成批量生成授权。资产路线可先创建独立画布并登记资产计划；剧目路线在方向明确后用 `drama_create_project`、`canvas_create_project`、`drama_create_episode` 创建剧目、首集及绑定画布，剧情概述可保留在 `fullPlot`，正式分场剧本和镜头使用单集制作稿工具；后续分集仅按用户要求续建。用户明确要求出图或出视频时才提交对应画布生成任务。
- 导演规划或调整视频片段时，每段 Clip（对应 Segment）的生成时长必须在 4–12 秒内，含 4 秒和 12 秒；这是本项目对上游生成窗口的收紧要求。保存源稿与撰写提示词前，逐段核对 `generation_clip_duration` 与帧窗换算秒数一致且都在范围内。超长段按剧情、对白或动作的安全边界拆分；不足 4 秒的短尾与同场次相邻段合并或重新分配边界，并再次检查所有段。不得通过加速对白、压缩动作或无意义填充凑时长；无法合理满足时报告具体边界问题。已有确认稿超出范围时，先说明受影响片段及调整方案，不静默改写已确认内容或重新生成媒体。
- 制作工具统一显式传 `kind:episode/canvas` 与 `id`，不传旧 episodeId/projectId 参数。常规编辑直接保存；点击生成时调用 Backend 一次性校验、冻结当前画布输入并启动，不自动先跑 `production_preflight`、全局连续性检查或人工审核。连续性、风格、视觉与提示词质量诊断默认仅提示；缺媒体、哈希或归属不符、无效模型输入及真实冲突仍阻止受影响目标。`production_preflight` 只在用户要求检查或需要定位阻塞时主动调用。用户显式启用的 automatic/manual review 策略继续生效。用精确 runId/taskId 跟踪结果；不得把未审核媒体写成 approved。
- MCP 的 production_edit 默认使用精简参数声明，完整校验仍在提交边界执行。已知操作字段可直接提交；嵌套对象详情不明时定向读取 `production_get_contract(operationType)`，已持有相同引擎和合同版本的内容就复用。不得将精简声明当作完整字段白名单；需要完整工具声明的客户端可新建 `schema=full` 连接。
- 含视频的 ledger v2 可用本机当前激活 runtime 的 continuity 模块检查当前范围；报告供导演查看，不作为每次保存、发布或生成的前置关卡。不要从旧 `state_in/state_out`、空事件或历史 evidence 字符串推断新事实，不修改派生快照。若缺共同事实，保留 needs_human 与未解项，不猜测事实；旧稿需要转换合同时仍使用显式 `upgrade_director_continuity` 并匹配预览 sourceHash/revision。
- 查询正式源稿的局部字段时，使用 production_get_source 的 sourceSection、targetIds 和 fields，不读取整条 Shot 的无关正文。fields 仅选择顶层键，稳定 ID 会保留，缺失字段看 missingFields；partialSource 结果只用于核对和局部编辑，不能填成完整 source 进行整稿替换。未请求 fields 时仍可完整读取，分页与分块需要读完。条件复用必须持有相同 fields/范围的已读内容；SOURCE_FIELDS_UNSUPPORTED 时先确认 Backend 加载版本，不原样重复或静默拉取整稿。
- 同一修订里的多处改动用一次 production_edit 的 ops 数组打包提交（如 patch_director_source + set_director_clip_prompt），不按字段分次写；写成功后回读一次核对即可，不整稿回读。
成片逐镜修改意见写在 workflow.finalReviewNotes；导演对某镜成功 patch_director_source(entity=shot) 落稿即自动消费该镜意见，无需手工清理或原样回写。
set_director_clip_prompt 改写已出片 Clip 的正文会自动标记「视频需重新生成（输入已更改）」，正文未变或段无视频则不标；无需手工维护 inputOutdated。
局部返修最省路径：一次 production_edit 打包 patch_director_source(entity=shot) + set_director_clip_prompt(shotId, prompt, confirmed:true)，expectedRevision 与 canvasRevision 都可省略（服务端事务内以当前版本提交，只拒绝比库内更新的基线），无需先读制作稿或画布 revision。
撰写 H3 提示词时的画面主源是 shot.imagePrompt（影策起幅构图栏）；visual 是遗留兼容位，只有 imagePrompt 为空时才被读取，新镜头不必再写 visual。

- 正式 Clip 缺提示词或源字段更新后，按当前镜头与实际参考撰写完整正文，通过 `production_edit` 的 `set_director_clip_prompt` 写回；源稿调整可同批提交。发布不需要先手工准备旧编译产物。
