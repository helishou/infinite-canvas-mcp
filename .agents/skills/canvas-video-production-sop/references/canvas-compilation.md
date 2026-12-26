# 源稿、提示词与发布

触发：保存制作源稿、撰写提示词、发布或局部返修。先遵循[适配核心](acheng-canvas-adapter.md)。

分集与独立画布统一调用 `production_get/production_edit/production_publish`，显式传 `kind:episode/canvas` 与 `id`。正式写入用 `production_edit` 的结构化 `ops`，改镜与改词可以在同一事务提交；`set_director_production` 只用于首次整稿载入或用户明确要求整稿替换，且必须基于当前稿重建 source，不能当作普通返修入口。

新合同单镜头字段返修默认用 `production_get_source({sourceSection:"shots", targetIds:[shotId]})` 定向读取；该读取还回传目标的 `targetStatus` 与 `canvasInputs`。不要为了修改单个 Shot 读取 `clip_workbench`：完整工作包可能同时包含当前 Prompt 与导演基线，造成大段重复上下文。只有本次确实依赖工作台独有信息时才读取对应 `shot_workbench` 或 `clip_workbench`。修改仍通过一次 `production_edit` 提交。Subject 索引和图片绑定用 `upsert_director_subject`，解除无引用主体登记用 `delete_director_subject`；原角色登记用 `patch_director_source` 的 `character`，场景用 `environment`，道具用 `asset`。镜头摄影、动作、时长与对象使用修改 Shot，分镜图绑定用 `set_director_shot_keyframes`；连续性用 `edit_director_continuity` 修改唯一台账条目，Clip 重组用 `repartition_director_clips`。写入源稿后，按下一节写回受影响 Clip 的正文。沿写回执给出的原流程身份查询状态；阻塞只读定位字段，不换 ID 重跑。

只在操作类型、字段或字段约束未知时读取制作合同。查询具体操作时传 `operationType`；只有需要确认可写字段时加 `includePatchFields:true`，需要请求体时才加 `includeRequests:true`。不要用 `moduleId` 代替操作合同查询；它会额外读取模块说明文件，只有本次确实需要该模块方法说明时才读取。写对白前逐字对照正式源稿的 `utterances[].text`，不润色、不替换同义词；独立术语以其所属的正式源字段为准。

补完连续性账本（facts/initial/events/requirements/coverage）后，必须把 `coverage` 中 `explicit_hold`／`explicit_change` 行投影到对应镜头：有该 Subject usage 就写入 `continuityFactIds`，没有就写入该镜 `continuity_facts`；漏勾会产生 `CONTINUITY_FACT_NOT_SELECTED` 诊断。账本写入与镜头勾选属于同一次交付，不能只交账本。

修改 Shot 视觉时，在同一 `production_edit` 事务里复核该 Shot 的 `subject_usages[].continuityFactIds`：每条已选且与本镜画面／动作相关的事实，都要有符合本镜状态的 `hold/change` 要求；缺项且可由已登记事实、初态和事件确定时，把 Shot 修改和 continuity 修改一起提交。若事实对本镜不可见或不相关，应修正事实勾选；若状态依据不足，标为未决，不批量补“保持”或猜测变化。

新合同镜头增删、复制、排序、拆分和合并使用 `edit_director_shot`，与本镜未保存字段修改合并为一次提交。新增镜头分配稳定 ID；复制只复用摄影与对象设计，不复制对白、事件或关键帧。排序限定当前 Clip，跨 Clip 包装调整用 `repartition_director_clips`。拆镜指定局部整数帧；对白跨切点时默认按已有声音窗分配原文片段，保留逐字内容和声音总时长；textOffsets 仅用于明确调整默认切字位置。听者反应镜头显式选择反应安排，不能把画外说话者变成可见人物。合镜有不同摄影时明确选择摄影来源，有不同主要表演节拍时先设计承接，不能静默丢弃。删除镜头同时删除本镜独占的对白与台账事件，跨镜对白保留其他镜头部分并更新原文覆盖；依赖引用在同一事务清理，历史媒体保留。不要要求用户手动移交每条记录才能删除；删除后的上下游事实矛盾由连续性检查定位，不伪造补全。镜头时长修改同步裁剪既有 Subject 出现范围，完全位于删去时段的出现条目移除；关键帧、定时动作／声音与台账事件局部锚点同步适配时长，稳定 ID 不变。声音窗保留原速度，缩短到对白所需时长以下属于创作冲突，不能用加速或删字掩盖。删除唯一镜头自动删除其空 Clip，清理引用和新相邻边界；不要求再执行另一条删除命令。合镜保留两镜输入资产并集，拆镜和复制不留下错误的结果事件关联。

图片和关键帧选择使用完整 projectId/nodeId，不用节点名称或局部 ID 猜测来源。可选择当前画布智能图片节点及已正式采用的共享来源；未采用的其他项目图片不直接绑定。共享选择保留采用资产 ID，节点引用策略沿既有历史选择规则处理。创建或绑定节点不表示已生成图片，也不会提交媒体请求。

旧稿未启用新合同时，沿现有 `patch_director_source`、`patch_director_continuity` 和替换入口维护；返修刷新操作已退休。只在首次创建或用户明确整稿替换时提交完整导演稿。局部改动用目标 ops 保存，Backend 保留未涉及内容并重算哈希。

`patch_director_source` 的 `scene` 修改剧本场次 `script_scenes`，`environment` 修改参考投影使用的 `scene_registry`，`asset` 修改 `asset_plan`，`asset_card` 修改 `asset_cards` 的提示词与七步正文。环境文字返修须定向检查登记与资产卡中实际被消费的文字，不能把修改资产计划当作已更新环境正文。

新合同的场次分镜登记与整场替换使用 `replace_director_scene_storyboard`：在现有 `production_edit.ops` 中提交场次 ID、本场完整 Shots、Clip 及对应 shotInputs。剧本场次已登记但还没有镜头时，用同一操作建立首版分镜；新镜头使用正整数 `duration_frames`、同一叙事时间线和连续 `story_order`，并以 `source_scene_id` 或唯一环境／节拍明确归属本场。Backend 按场次位置确定顺序、顺延同一时间线后续镜头，并为新相邻 Clip 补齐默认边界。替换已有场次须保留原 Clip ID 集合，调整 Clip 分组用 `repartition_director_clips`，不要借整场替换重排分组。连续性事件和覆盖用同批 `patch_director_continuity` 保存。关键帧是可选输入，未选择时不影响 Clip 的写入；显式指定的关键帧按其合同校验。

按对象、snapshot、读取范围和 revision 复用已完整读取的内容；仅核验版本时携带 `ifRevision`，返回 `unchanged` 后继续使用原内容。不能把写回执的新 revision 当成尚未读过的数据版本，也不能把第一页当全集；续页沿原 cursor 完成，不带 ifRevision。冲突或版本改变时只补读任务涉及的章节／目标；任务状态使用 readiness 或精确 runId/taskId 查询。成功写回执已确认保存，nextRead 是缺字段时的入口，不要求保存后整稿回读。

故事模块产物按当前激活合同写入 `source.story`，节拍由 `story.beats` 消费；分场写 `script_scenes` 并关联真实 `scene_registry`。不自创 `story_beats` 等未被工作台和校验器消费的替代字段。首次新稿保存后回读实际字段归属；模块声明 committed 不代表验证 passed，依据 verifiedStatus 和真实证据区分保存与验收。

source 原样保存 Acheng production 数据。sourceHash 是递归键排序、无空白、UTF-8 JSON 的 SHA-256；MCP 提交完整源稿对象时使用 `production_hash_source`，脚本复用项目导出工具，不另写 canonical 算法或凭记忆拼哈希。artifacts 每项包含独立 prompt 字节、sha256、源哈希、参考标签/节点/storageKey/媒体哈希/职责及编译回执；draft 和 partial 不标 ready。历史 artifacts 和回执可读取，不用它们判断新稿已写入。在线制作写入 H3 正文，Backend 按当前输入校验。

### 新版制作台：撰写并保存 Clip 提示词

1. 重组后按稳定 Shot ID 调 `production_get_source(sourceSection:"shots", targetIds:[shotId])`，用返回的 `targetClipMappings` 定位当前 Segment。只用实际 Shot 顺序与范围，不从旧 Segment ID、段号、展示焦点或画布顺序猜新 ID。
2. 用 `production_get_workbench(view:"clip_workbench", targetId:当前SegmentID, includeRuntime:true)` 核对正式 H3 落点及有序参考。缺绑定时先调 `production_prepare_targets`，传 owner 的 kind/id、当前 expectedRevision、稳定 operationId 和 `targets:["segment:<当前SegmentID>"]`，再定向回读同一目标。已有唯一落点跳过准备；落点仍缺失或有歧义则停止该段写入，不能用旧节点代替。
3. 核对已确认台词与实际参考编号，用 `production_edit` 的 `set_director_clip_prompt` 直写本段完整正文；用已核实的 shotId 或一对 nodeId/segmentId 定位，传 confirmed:true、allowDirectClipEdit:true、有意义的 reason（至少 8 字）及外层稳定 operationId。分组未变时可同批保存目标 Shot 的局部修订。在线不另编译、应用或翻译。
4. 用同一 Clip 工作包的运行上下文（按 cursor 读完）核对实际 H3 正文、逐字对白及有序参考，而不是拿导演基线或历史回执当成写回。核对后再按就绪状态和独立的生成授权推进；准备或写词都不提交媒体任务。

旧编译刷新查询工具 `production_get_clip_refresh` 已下线；历史未结刷新回执仍可通过原 HTTP 只读接口 `GET <owner>/production/clip-refreshes/:operationId` 查询。新版制作编辑不再产生编译刷新回执，直接写画布参考/正文即可；历史编译回执仍可通过原 HTTP 只读接口查询。旧版场次自动任务与离线交付保留历史只读。部分成功时按目标判断，不能将整批标为可生成。

## 在线写入与可选离线产物

新版制作台由已保存的 Shot/Clip 同步 H3 节点，再将完整提示词写到对应 Clip。同步空节点不表示可以生成，实际媒体请求以当前参考、参数和就绪状态为准。在线没有手动编译或应用步骤。只有明确要求离线独立交付或模板验收时，才运行 `compile_assets.py` 或 `compile_h3.py`；按其输出的逐目标诊断核对，不伪造 ready。

场景图只有在 Shot 的 `subject_usages` 明确声明对应 Scene Subject 与 `referencePurpose: ["environment"]` 时才参与该 Shot 所属 Clip；`state_context` 用途未显式给出 `pictureBindingIds` 时按该 Scene Subject 的 `environment` 默认绑定解析，需要无图时写 `pictureBindingMode: "explicit"` 和空数组。不能只按 `scene_id` 或场次包自动推断场景图。写入后逐段核对 H3 `referenceBindings` 的源节点、`storageKey`、用途与顺序，并检查 `referenceSync`；画布连线或提示词中的场景文字不证明图片已进入模型输入。输入更新只使旧媒体对应旧输入，不自动重生成。

离线批次可在一次调用中重复指定多个 `--asset <id>` 或 `--segment <id>`，减少重复读取与审计；省略选项仍编译原有全量范围。`interactive_segment` 保持每次一个完整 Segment。批次索引记录选中目标，未选择目标不导出；缺失/未知 ID 明确失败。离线脚本不用于在线返修。

脚本不调用媒体模型。源稿、提示词、实际参考或镜头边界变化后重算受影响产物，已生成媒体不会自动重做。

## 历史后台回执

历史后台作业的排队回执不代表已成功；消费 `compilation.status`。`queued/running` 沿原 operationId 查询。`succeeded` 包括 `passed` 与 `passed_with_warnings`；后者可表示部分目标 ready、部分目标保留 draft。若有 target-scoped `blockingDiagnostic`，核对其 targetId 对应的目标状态；没有 ready 目标时 Backend 应返回 `blocked` 且不返回可应用 preparedId。`blocked` 先读一条诊断，再按需分页。`failed/interrupted` 不应用，按原 operationId 的 `nextAction` 与首条诊断恢复，不继续轮询同一终态。`PROMPT_EXTERNAL_CONTEXT` 表示模型提示词含“同上／沿用前段”等外部文字依赖，不表示缺少前段视频或连续性事实。按 targetId、shotId、path 和 matchedText 定向展开原字段；origin=compiler 时修编译器，不要求导演改创作稿。

相同有效编译输入、范围、参考内容身份和 runtime 的可定位源稿独立性阻塞，可跨操作 ID 返回原阻塞回执。`reused=true` 与 `reusedFromOperationId` 表示本次没有重跑编译器；同 operationId 的 `replayed` 仍表示原命令重放。不要把历史回执当成前置动作，也不要用换 ID 或扩大范围试错。旧回执没有定位信息时不猜字段，不把单独的 revision 或 sourceHash 变化作为问题已解决的证据。

## 批次复核与回执复用

每场或本次选定范围定稿后，集中复核时长、逐字对白、镜头与表演、声音、参考职责及连续性。不在每项局部修改后重做整项目复核。撰写 H3 提示词前必须在 Shots 画面/摄影、表演/动作和 Continuity 定稿后，执行[120 镜头画面、连续性与提示词可执行性复核](../../acheng-director/references/120-precompile-shot-visibility-audit.md)，再用一次 `production_edit` 保存最终源稿并写回受影响 Clip 的正文。该检查逐 Shot 对照画框与动作必需可见证据，核对动作时长、摄影字段、音画及描述的一致性，并限制 `subject_usages[].continuityFactIds` 为本镜可见且相关的事实；画外事实仍保留在 ledger，不纳入该镜 Prompt。缺口回到对应字段 owner 修正，不用批量“不变”、扩大景别、拆镜或补造事件掩盖。源内容含混时先修正式源字段，再按实际镜头与参考撰写完整提示词。连续性检查仍覆盖相关 timeline 的 facts、initial、events、requirements、逐剧本块 coverage 和相邻 Segment 边界；时长与边界仍按适配核心和 Clip 参考执行。

| 变化 | 复核及更新范围 |
|---|---|
| 某段提示词源字段 | 该目标；涉及初态、尾态或声音承接时包括受影响边界及依赖目标 |
| 镜头、动作、帧窗或结尾状态 | 所属时间线中受影响镜头及依赖其状态的后续目标 |
| 资产文件、版本或引用绑定 | 实际消费该资产的目标及受影响依赖 |
| 跨场事实或剧情顺序 | 完整相关时间线及受影响跨场边界 |
| 内容及依赖未变 | 查询正式目标状态，复用仍有效的回执和产物 |

检查上下文可以包含上游和后续镜头，但不因此扩大提示词更新、发布或生成范围。定稿范围内合并已识别缺项，只重新撰写确有变动的 Clip。

复用核对哈希关联，不要求不同对象的哈希数值相等：产物登记的 sourceHash 对应其有效源稿，Clip 正文哈希及有序参考映射对应有效产物，任务冻结输入对应本轮有效目标。同时核对回执适用范围、revision、编译版本和实际参考媒体版本。sourceHash 未变不是单独的复用依据；revision 改变也不由 Agent 自行判定全部失效或手工改回执，以 Backend 的目标有效性和诊断为准。历史产物保留原编译版本，新编译请求使用当前激活版本。

在线保存后的准备、直写和回读按上文「新版制作台：撰写并保存 Clip 提示词」执行。需要批量视图时读就绪状态，单段只回读本段，不额外查询整集。素材和媒体生成另沿运行参考处理。

需要提前收集缺项或预览影响时调用 `production_preflight`，显式传 `kind:episode/canvas`、`id`、`action: edit/publish/generate` 与原正式 `request`。已有自动预检且输入和状态未变时，不额外调用同一预检来重复证明就绪。预检只读，返回 revision、当前激活引擎、已识别缺项的 `code/path/targetId/message/severity`、阻塞运行及 `nextActions`。计划稿缺项可保存；发布和生成按各自阶段检查，人工批次复核不替代这些正式检查。

`*_start_production_run` 在 HTTP MCP 与页面内 Agent 中自动执行同一预检。返回 `status: blocked` 表示条件检查完成、本次没有执行编译或提交媒体，不等于已经生成或得到 preparedId；按 `preflight.diagnostics` 一次补齐已识别缺项，再按 `nextActions` 回读精确对象、运行和任务。相同源稿/revision/运行状态没有变化时，不重复同一请求，不通过换 runId、幂等键或暂停绕过占用。`replayed: true` 的有效预检只允许恢复原幂等回执，不授权新生成。预检通过后正式提交仍重新检查 revision、幂等与媒体归属；网络、引擎故障或提交竞态仍作为真实失败处理，按返回的稳定代码和下一步恢复。

局部返修先用 sourceSection/targetIds 读取目标与 targetStatus；占用时按原运行及 nextAction 处理。新制作台按“修改源字段并撰写受影响 Clip → 保存正文 → 核对写回与就绪 → 授权生成”推进。运行恢复见[运行与恢复](canvas-production-runs.md)。
