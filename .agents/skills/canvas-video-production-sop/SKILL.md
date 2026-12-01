---
name: canvas-video-production-sop
description: 使用当前激活的 Acheng Director 创作，在真实画布上保存制作源稿、编译提示词并按授权生产媒体；提供画布执行与恢复适配。不用于工程开发。
---

# Acheng 画布制作入口

开始或恢复制作先读[适配核心](references/acheng-canvas-adapter.md)，解析当前激活的 Acheng Skill，并按本次缺项加载其专业模块。创作合同、完整提示词与 partial/commit 由 Acheng 维护；画布承担正式存储和授权执行。已有确认内容直接复用，七模块不是强制顺序阶段，也不默认启动多代理。

开工第一条回复先读 `settings.productionStage` 并报出当前阶段，推进时用 `set_settings` 写回；越序可以，但要把被跳过的阶段记入 `done` 并在 `note` 写明依据。阶段定义、门禁与越序规则见[制作阶段与推进顺序](references/production-stage-order.md)。阶段缺失表示尚未初始化，按实际缺项补写即可，不因缺失拦截工作。

调度纪律以[原生 MCP 操作预算](references/native-mcp-operation-budget.md)为唯一共享来源：标准批次、批量读、原子批量写、批量等待、单一写入负责人、生成前门禁梯和恢复顺序都在那里维护。本 Skill 与各制作 Skill 只引用，不各自复述一套；域专属参数（图片图序与 manifestHash、H3 planHash 范围与 Motion Context 连续组）仍留在对应参考。

当本轮需要角色身份图时，先在“角色与素材”工作区生成或绑定必需图片，再开始依赖这些身份的镜头制作；只阻止实际消费缺失素材的目标。用户明确要求浏览器操作时，沿制作台页面操作，不切换到 MCP 或 Director Agent 执行同一生产任务。

制作台的「跟导演讨论」复用当前导演对话面板，把剧目或当前镜头的上下文交给导演引擎；不另起一套运行时，也不绕过正式制作写入。Hermes 线程判定、委派等待与产物采纳边界见[导演讨论与委派](references/acheng-canvas-adapter.md)。

续做或生产 H3 分集前，按目标 Shots 的 `scene_id`/`source_scene_id` 汇总实际使用场景，并逐一核对场景图闭环：正式 `asset_plan` 与 `asset_cards`、真实成功归档的图片媒体、`director.assets` 的 storageKey/sha256、对应场景 Subject 的图片绑定、Shot 的 `subject_usages`。场景文字登记或 `type=scene` 实体节点都不算场景图；单独生成了图、但没有绑定到 Shot 的图也不会进入 H3。默认先复用有效的正式场景图；缺失时补建场景资产并在用户授权后生成，再重编并应用受影响的 Clip。只有用户明确选择纯文字环境描述时才跳过图像锚点。场景图提示词要保留正式场景登记中的空间关系与稳定固定陈设，排除人物和临时剧情道具。加入新图不会授权重生成已有视频。

新合同常规返修先用 `production_get_source` 的 `sourceSection`/`targetIds` 定向读取目标字段，只有需要工作台独有信息时才读 workbench；再用一次 `production_edit` 提交修改并在同批登记受影响目标刷新，由 Backend 自动校验、编译、应用与同步；H3 编译前按[镜头画面、连续性与提示词可执行性复核 SOP](../acheng-director/references/120-precompile-shot-visibility-audit.md)复核并优化目标 Shot 的正式源字段，具体操作和兼容分支仅维护在[源稿编译与发布](references/canvas-compilation.md)。不手工维护正式 Prompt，不因页面改版迁移旧稿。

当角色身份、脸部或服装已有 Picture 绑定时，Prompt 用对应的 `<Picture N>` 及必要的职责（如 identity/outfit）指代参考；不要在 Subject 定义、retention 或 Shot 正文重复外貌与稳定形态，也不要追加否定式防错话术、身体部位清单或“无文字描述覆盖参考”等声明。外观/服装事实仅在结构化账本中有连续性用途时保留；若它只重复 Picture 已提供的稳定外观，不要将其挂入 Shot 的 `subject_usages` / `stateRequirements` 以投影进画面提示词。Shot 正文只写本镜可见的人物、动作、情绪变化、构图和摄影；不得用“不出现某形态/服装”提醒模型。修改后检查编译产物的 `subject_definitions`、`retention_analysis` 与 `detailed_description`，确认没有重复外观声明且 Picture 标签绑定仍完整。

当本轮新增或重写剧情镜头，或用户指出镜头表现、摄影、节奏不足时，必须先走[镜头与 Segment 设计入口](subskills/canvas-video-shot-design/SKILL.md)，深入使用当前激活的 Acheng `shots` 模块；不能只读 Clip 分段规则或只做编译前可见性清理。读模块要求的镜头编译核心合同与适用摄影决策，再逐镜确定叙事/情绪功能、画内主体关系、机位与景别、运动或有意静止、焦点路径、起幅与落幅、动作/对白的局部时间窗，以及与相邻镜头的视点和节奏关系。每次姿态或位置变化还必须完成 `acheng-shots` 的跨镜动作桥接检查：逐对核对上一镜可见尾态与下一镜起态；仰卧到坐起等变化须在画面内安排动作过程和足够的动作窗口，后镜从该过程的尾态继续。账本登记了状态变化，不代表画面已经呈现过渡。未完成此检查不得进入 120 复核或编译。跨 Clip 的可见空间状态另按[跨段空间锚定](references/spatial-anchor-continuity.md)逐边界取锚点：位置与朝向的权威是连续性账本——首镜的朝向／分区／动线／接触面／视线登记为 ledger fact 并挂 hold/change 与 `continuityFactIds`，正文只写画面左右与本镜动作、不复述账本段落；锚点按尾帧参考 → 人工位置截图 → 试跑定帧（本场首段没有前段可截时）→ 空间简图的顺序取用，站位图必须按 `blocking` 职责绑定（文件名带「位置／站位」），不得挂在身份或场景职责上，也不能替代账本；反打方向没有母图依据时报缺口，不越轴硬拍。运镜应由人物反应、信息揭示或动作路径驱动；静止镜头也要有明确的观看意图。形成整段有差异、有因果的摄影设计后，才执行 120 复核；随后用一次 `production_edit` 保存源字段并登记受影响目标刷新，编译、应用与翻译由 Backend 承接，Agent 只读回执与就绪，获授权后才提交媒体生成。不得把“增加复杂运动”当作表现力，也不得用生成结果代替上游镜头设计。

镜头表写定或返修后、进 120 复核前，跑一次景别分布体检：

```bash
python -B -X utf8 scripts/acheng/framing-balance.py <production.json> [--json]
```

它只读 `camera.framing`，不读正文、不猜叙事。中景 MS > 40%、近景 MCU/CU/ECU < 20%、全集无 EWS/WS/FS、单一景别 > 50%、某段 ≥3 镜全同景别，都会告警。**告警是提示不是门禁**——先处理或写明为什么不处理，再进 120 复核。项目未声明 `storyboard_policy.version: 1` 时 framing 允许缺省，此时脚本只报 `FRAMING_MISSING`，分布检查不适用。

所有最终 H3 编译提示词在生成前都必须经过已配置的翻译 LLM；镜头描述和指令转为英文并轻度润色，对白、歌词及画面中可见文字保留原文，包括门牌、标识、字幕、道具文字和手机/电脑/系统界面，无论是否加引号。新制作台在编译应用后自动完成这一步，不重复调用；只有独立编译／回执恢复路径且本次没有自动翻译时，人工流程使用场次页的翻译按钮，MCP/Agent 使用 `production_translate_compiled_prompts`。跳过 SHA-256 缓存命中项，其余提示词按顺序每批最多 3 个请求模型，全部完成后一次写回。编译未通过或翻译未完成时不得提交对应 Clip 生成。

批量制作与返修按变化影响范围推进：[编译参考](references/canvas-compilation.md#批次复核与回执复用)规定目标级编译、复核和回执复用，[运行参考](references/canvas-production-runs.md#目标清单与失败恢复)规定依赖调度、完成判定与定点恢复。先读短状态确定缺项，批量提交已授权且 ready 的独立目标，连续组按 Clip 参考执行；不把恢复变成整项目重新创作、检查或生成。对话以画布源稿为准，只展开发生变化或报错的目标内容。

制作过程中发现问题时，立即按[问题自动记录](references/agent-problem-log.md)记入当前制作项目根目录的 `.agentproblem/问题记录.md`；返修沿原问题追加，不另建重复项。记录问题不扩大生成授权，也不替代画布中的正式制作数据。

| 当前工作 | Acheng 模块 | 本次按需读取的画布参考 |
|---|---|---|
| 剧情、关系、伏笔 | story | 保存源稿、决定或切换工作区时读[工作台与布局](references/canvas-workspace.md) |
| 阶段推进、顺序核对、越序判定 | 当前创作模块 | [制作阶段与推进顺序](references/production-stage-order.md) |
| 角色、场景、道具、关键帧；空间设计 | assets / scene-design | 登记图片参考、共享素材或生产图片时读[图片生产](references/canvas-image-production.md)；共享归属见[工作台](references/canvas-workspace.md) |
| 镜头与 Segment 规划 | shots | 新分镜或摄影表现返修必经[镜头与 Segment 设计入口](subskills/canvas-video-shot-design/SKILL.md)；按其要求读取模块核心与适用摄影决策；分段时读[Clip 规格与连续性](references/canvas-clip-production.md) |
| 段间位置（左右／朝向／动线／接触面／视线）、反打方向 | shots / continuity | [跨段空间锚定](references/spatial-anchor-continuity.md) |
| 表演、动作、特效与巨构 | performance / effects | 涉及 Segment 边界时读[连续性](references/canvas-clip-production.md#连续性边界) |
| 编译或局部返修 | model / continuity | [镜头画面、连续性与提示词可执行性复核](../acheng-director/references/120-precompile-shot-visibility-audit.md)、[源稿编译与发布](references/canvas-compilation.md)，视频另读 Clip 参考，图片另读图片参考 |
| 准备节点、导航、共享资产 | 当前创作模块 | [工作台与布局](references/canvas-workspace.md) |
| 提交、跟踪或恢复媒体任务 | 当前创作模块 | [运行与恢复](references/canvas-production-runs.md)，加本次图片或 Clip 参考 |
| 制作中发现问题或返修 | 当前创作模块 | [问题自动记录](references/agent-problem-log.md) |
| 成片回看、整集验收、汇总返修 | 当前创作模块 | [成片回看清单](assets/film-review-checklist.md)、[问题自动记录](references/agent-problem-log.md) |
| 更新引擎、离线导出 | 无新增创作模块 | [维护与离线工具](references/acheng-canvas-maintenance.md) |

仅提示词、单张试跑、指定片段或逐项确认沿用用户范围。生成须有用户授权；准备节点、编译和发布均不表示已生成。真实画布操作遵守[生产操作边界](../../rules/h3-production.md)，数据保护遵守[画布数据契约](../../rules/canvas-contracts.md)。

旧子 Skill 保留兼容路由。历史玩法和模板仅在用户确需该内容时按小节读取，不作为另一套创作流程或默认规格。
