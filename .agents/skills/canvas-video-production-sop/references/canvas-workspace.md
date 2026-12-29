# 工作台与布局

触发：开始制作、保存源稿或用户决定、导航、准备节点、采用共享资产。先遵循[适配核心](acheng-canvas-adapter.md)。

导演工作台提供概览、剧本、主体与图片（旧稿为角色与素材）、分镜、连续性、生成与交付、设置与历史。页面按当前对象集中编辑，图片历史仅浏览，正式选用沿 Backend 操作。镜头分镜图绑定智能图片节点，图片卡片定位精确 projectId/nodeId；连续性视图查询同一 ledger，不另创建显示台账。七模块仍是内部职责，不是固定生产关卡。

恢复剧目规划先用 `drama_get_project` 核对剧目本体与已保存决定，再用 `drama_list_episodes` 查分集。空分集目录不代表剧目不存在；剧目 ID 不可当作 episode/canvas 传给 `production_get`。没有分集且用户已明确开始本集制作时，沿正式创建与绑定操作建立第一集。 已知分集 ID 时直接读 production_get 摘要中的 canvasId，再用它作为 H3 projectId；canvasId 为空时查绑定，禁止从 H3 节点后缀推导或按名称猜测。画布 revision 与制作 revision 分别保存，h3_get_clip 回执 clipId 是物理段，targetId 是制作段。

进入剧目直接打开全页制作工作台并选择分集；剧目管理、共享资产和画布是明确入口，不自动把工作台跳转成画布弹窗。画布用于节点原位迭代、历史查看和授权媒体生产。普通画布不自动进入制作 SOP，旧稿不自动迁移；布局变化不重排已有节点或生成媒体。

创意对话确认对象后，先保存 brief 与 `workflow.currentWork`，回读 Backend `workflow/readiness`，再通过 `site_navigate({ production: { kind, id, workId, runId? } })` 呈现正式画布目标；无节点时打开对象编辑面板。需要节点时用 `production_prepare_targets` 幂等准备 entity/asset/frame/segment，不把准备或跟随视为生成授权。推进同一制作沿用 workId；待决定项绑定源哈希，用户答复先保存再继续，不凭聊天文字或同名节点推断导航位置。

角色、场景、道具通过正式源稿保存与 `create_manual_director_asset` 登记后，Backend 在同一事务创建对应类型的素材节点；名称与说明在制作台和节点间双向写回当前源稿。用稳定实体 ID 与 owner 定位，不按名称合并，不由 Skill 手工构造 `metadata.productionEntity`。旧稿缺节点时调用 `production_prepare_targets`，targets 使用 `entity:character:<角色ID>`、`entity:scene:<场景ID>`、`entity:prop:<道具资产ID>`，复用回执 revision；需要定位时用 `production_get_workbench` 的 `subject_workbench` 读取 `entityNodeSource` 中的真实 projectId/nodeId。风格不随此接入自动创建；图像生成器保留任务、参数与历史，不用替换生成器来建立素材身份。

剧目共享素材库保存不可变媒体版本。通用加入／更新用 `assets_add/assets_upsert_batch` 的 operationId、明确资产 ID 与 `canvasSource` 接入唯一共享源，引用局部编辑不自动提交共享；删除源资产先用 `assets_get` 读取稳定来源，再用 `canvas_apply_commands` 删除共享源节点，有引用时保留数据并处理 Backend 返回的使用画布。登记、共享或采用媒体版本不自动标为 `approved`；技术可用且归属匹配的 `generated` 版本也可采用。

为每项资产在源稿中保存 `canvas_scope`：全剧可复用的风格母图、主要角色、常驻场景和道具设为 `shared`；单集造型、镜头关键帧和临时构图设为 `episode`。新制作按实际复用范围决定，不按资产名称猜测。缺少此字段的旧稿沿原分集生产路径兼容。共享素材在共享画布登记带真实来源、storageKey 和哈希的媒体版本；不要求先写审核证据。分集可采用同剧目下技术可用的版本，并在 Backend 事务中保留版本、原节点和任务来源。共享画布拒绝本集关键帧与视频 Clip，分集只使用已采用到本集的共享版本。新版本传播后只刷新实际输入变化的目标；相同字节和绑定只改变归属时保留媒体有效状态。冲突时回读当前版本与更新原因，再沿原 adoption ID 恢复。画布权威和版本边界见画布数据契约，跟随与手动接管见画布交互约束。

早期 brief 和 partial 可保存，且不要求先创建全部画布节点。首次需求使用 `set_director_brief` 写入 `source.brief`；常见场景、风格策略、资产、Shot 与 Segment 编辑使用 `patch_director_source`，只改声明的源字段并保留其他 Acheng 字段；边界用 `set_director_boundary`，工作模式、稳定 workId、currentWork 和待决定事项用 `set_director_workflow`，旧合同资产节点映射用 `bind_director_asset`；新合同图片绑定只通过 Subject 或 Shot 关键帧绑定维护，不单独再写资产节点映射。完整模块回包仍可使用 `set_director_production`，但常见 UI 编辑不能整稿覆盖。`currentWork` 绑定源 revision/hash；用户决定卡绑定同一 workId 和源哈希，答复先保存再交回导演。

变更阶段时沿用同一 workId，更新 `workflow.currentWork` 后回读 readiness 展示投影，再使用结构化 `site_navigate` 呈现当前目标。

通过 `production_get_readiness` 查询缺项、待审核项、可执行范围和正式 `presentation`。默认摘要的 `firstBlockedTarget` 优先列出受阻 Segment；列表页仍按原顺序读取。退役的 Clip 不再作为导航落点，用当前 Shot 分组定位，不假定原工作游标仍有效。已就绪分支可独立推进。普通页面跳转保留原 `path` 入口。源字段、实际参考或边界变化后按[在线 Clip 写回流程](canvas-compilation.md#新版制作台撰写并保存-clip-提示词)检查受影响目标。发布只冻结正式 revision，不提交生成。

### 制作画布布局

布局位置由 Backend 持久化的整批布局计划决定，Skill 不自行计算坐标、不在节点创建后批量补排。正式目标登记后调用 `production_prepare_targets`，并读取布局回执中的 planHash、算法版本和创建／复用／冲突计数。网页 API 保留完整 `layoutReceipt`，MCP 使用短回执；需要节点身份时只读当前目标工作包（Subject 使用 `entityNodeSource`）或定向画布内容，不能把短回执中的计数当作节点 ID。资产按用途进入资产区；剧本、该场次的镜头图片与提示词及 H3 Clips 节点位于各自场次区域。新 Segment 按正式剧本场次归属分配 H3，同场次的 Segment 共用一个物理 H3 节点，不能按环境/场景资产 ID 合并多个叙事场次；跨场次 Segment 在准备前拆分。旧稿已有明确 H3 绑定时保留原映射，并通过布局诊断显示跨场或多节点情况，不静默重绑。缺少参考、待审核或尚未生成的目标也预留位置，依赖状态和生成完成顺序不改变坐标。

Backend 将已有节点的真实位置与尺寸作为固定锚点，新目标只在所属区域分配空位；用户移动/调整的节点不被挪动。保存文案、审核状态或任务进度不触发布局变化；新增目标只扩展其预留位置。只有布局回执报告身份或占位冲突时，按正式目标 ID 和诊断继续处理，不按名称猜关联，也不以普通画布 ops 覆写编译位置。用户明确要求整理当前画布时，才另行按指定范围执行整理。
