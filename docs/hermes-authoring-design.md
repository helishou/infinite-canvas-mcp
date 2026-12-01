# Hermes 创作驱动层设计（分镜 / 拆集）

> 目标：把剧目「拆集」「分镜拆镜」两步从「一次性 LLM 输出 JSON → 编译回写」改为
> **Hermes 多轮会话 + MCP 工具回写**，原生加载 Acheng Skill、可多轮穷尽思考；
> 监视进程只看真实数据判定完成，严苛按影策 stage 推进。模型固定 hy4-flash-free。
> 实验范围：第1、2集；第3集不动。

## 1. 为什么改

- 现有 `runScript`（`pipeline.ts:1248-1470`）走 `POST /script-proposal` + `generateText`（Hermes `structured()` 一次性 JSON），
  silent 会话不会自动加载技能，只能把 SKILL.md 文本拼进 prompt；模型常不遵守结构，产出「节拍 N」低质镜头。
- `HermesAgent.run()`（`hermes-agent.ts:316`）才是真会话：原生 MCP + 技能、多轮、`agent_done` 事件。
- 回写工具已存在：`production_edit`（`production-tools.ts:30`）可写正式稿，`canvas_apply_ops` 可写画布。

## 2. 总体结构（新增文件，不改现有调用链）

```
backend/src/drama/hermes-authoring.ts       驱动层（作业、会话、多轮、监视、回写）
backend/src/server/drama-hermes-routes.ts   HTTP 入口（start/status/resume）
backend/src/index.ts                        挂载驱动 + startLoop + reconcileStartup
canvas-agent/src/agent/hermes-agent.ts      （复用 run()/startThread/run 的现成实例）
```

驱动层构造依赖：`stores`、`events`、`settings`、一个**独立** `HermesAgent`（与交互/子代理分开，
各用一个 ACP 客户端实例；全局串行闸保证不并发 prompt）。

## 3. 作业模型（持久 RuntimeTask）

kind = `drama-hermes-author`，两种 step：`grouping`（拆集）/ `storyboard`（分镜）。
task.input 冻结：`dramaId`、`episodeId`（grouping 可空）、`step`、`model=hy4-flash-free`、
`expectedRevision`、`sourceHash`（章节正文/分场文本的指纹）、`threadId`（会话绑定）、`round`、`gate`。
task.result：`workerThreadId/turnId`、`rounds[]`（每轮 prompt/结论/回写摘要）、`validation`、`nextAction`。

返回给调用方（对齐子代理范式）：`nextAction: canvas_wait_tasks`、`readResult`，
前端队列/详情照现有机制轮询。

## 4. 执行流程（每一步）

1. **前置门禁**（影策 stage）：grouping 需要 topic/outline 就绪；storyboard 需要本集 fullPlot（分场）就绪。
   不达标 → 拒绝启动，写明缺什么。
2. **建/续会话**：`startThread(cwd, model, silent=false)`（首轮）或 `load(threadId)`（续轮）；
   cwd 用有 `.agents/skills` 的工作区；model 显式 hy4-flash-free（避免备用会话默认模型顶掉）。
3. **发一轮**（`HermesAgent.run`）：
   - 提示词：影策该步骤的产出目标 + 「原生加载 `<skill>` 技能，按其方法穷尽思考」
     + 「**必须通过 MCP 工具写回**：`production_edit` 写正式稿，`drama_update_episode` 写 synopsis；
       不要只在对话里输出 JSON」+ 本集原文/场次/真值清单（只读 getter）。
   - 不注入 SKILL.md 正文（按你的选择：仅原生加载）。
   - 回调记录 threadId/turnId 到 task.result（可恢复）。
4. **等终态**：`run()` 返回即一轮结束（内部 `agent_done`）。串行闸释放。
5. **数据校验（监视进程的核心）**：读真实数据源，不看对话文本：
   - grouping：`GET /drama/.../planning` 的 episodes/chapterIds 覆盖全部章节、planDone、
     commitGroupingBatch 已落库。
   - storyboard：本集 `fullPlot` 非空；`productionStage` 到 shots/keyframes；
     `productionSceneEntries` 每场有正式 `shots`+`segments`；镜头标题非「节拍 N」、
     `imagePrompt`/`videoPrompt`/`shotSize` 有值；`production/readiness` 无 blocker；段时长 4–15s。
   - 校验通过 → 调现有 `promoteToCanvas`（发布→编译→应用→准备→sync-clips），标 succeeded。
   - 不通过 → 构造「修正轮」prompt（列出具体缺陷 + 当前草稿快照），在同一 thread 发下一轮（上限 3 轮）。
6. **完成信号**：只有数据校验 + promote 成功才算 succeeded；对话说「完成」不算。

## 5. 监视进程

- 常驻循环（`setInterval`，复用 pipeline 的 tick 或独立 loop）：扫描 `queued/running` 的 author 作业，
  串行驱动；`run()` 期间用 `active` 集合去重。
- 恢复：`reconcileStartup()` 把重启后悬空的 running 作业标 failed（可读原 thread，不自动重跑），
  用户可从队列手动续。
- 可观测：task.result.rounds[] 里每轮的 threadId/turnId/校验摘要/回写摘要；
  事件总线 publish `task.updated`，队列详情用现有 `canvas_wait_tasks` 机制查看。
- 并发：全局串行（一个 `runHermesSerial` 队列），多集排队；不并行 prompt。

## 6. 步骤门禁（严苛按影策）

- 用 `dramaStageStates`（`stage-contract.ts:81`）判定前置；
  grouping 完成写回后 storyboard 才能启动；storyboard 数据校验通过后 assets/prompts/video/render 才依次放行。
- 每步完成由监视进程**写** `productionStage`（`set_settings` op），不靠作业自报。
- 第3集排除在实验范围外：门禁与调度只处理第1、2集。

## 7. 与现有代码的关系

- 不改 `pipeline.ts` 的 runScript 主链（它仍服务非实验集与既有数据）。
- 新驱动层通过 **HTTP 自调用**复用现成真写入口：`production_edit`、`drama_update_episode`、
  `/drama/:id/stage`、`/production/readiness`、`promoteToCanvas` 所需路由。
- Hermes 会话通过 MCP 工具写回，与驱动层的 HTTP 读校验是两条独立通道，互不覆盖真值。

## 8. 验证方式（打通阶段）

1. 第1集 storyboard 作业启动 → Hermes 会话日志可见原生加载 `drama-05-board`；
2. 会话里出现 `production_edit` 工具调用；
3. 监视进程读到正式稿镜头从「节拍 N」变成有画面描述、`imagePrompt` 非空；
4. `promoteToCanvas` 成功、stage 推进到 shots；
5. 第2集同样流程；第3集数据/作业零变化。
6. 全程不换模型（hy4-flash-free）。

## 10. 实测结果（第1、2集，hy4-flash-free）

- 第1集 storyboard 作业：Hermes 会话原生加载 `drama-05-board`，多轮（含修正轮）后产出 15 镜/12 段并写回；
  镜头标题「揭榜赴山/晓行夜宿/擦肩对视…」，imagePrompt 具体，取代旧「节拍 N」。
- 第2集 storyboard 作业：一轮产出 38 镜/35 段写回；标题「牵袖入洞/红烛缠绵…」，imagePrompt 具体。
- 第3集未纳入实验范围，制作稿 revision/镜头零变化。
- 关键修复点：写回必须 (1) 用正式 `script_scenes[].id` 作 sceneId，(2) `environmentOfScene` 的键是 shots[].scene_id，
  (3) 重拆镜批次开头用 `set_director_production` 清空 shots/segments/utterances 以绕开「保留原 Clip ID 集合」契约。
- grouping（拆集）分支代码已备，但当前剧目 topic/outline 未完成且 planDone 锁定，未触发以免破坏既有3集。
- **画布同步（编译已砍掉）**：分镜写回走 `production/ops` 的自动投影（production.ts 的 clipInputOperations），
  但重拆镜时旧段因 `manuallyChanged`/`materializeClipIds` 门槛成为孤儿残留。驱动层 `writeBack` 末尾用
  `retireOrphanCanvasSegments` 显式删除「targetId 不在新 source.segments[].id 集合、且无在跑任务」的旧段，
  实现完全替换。注意 clipGroups 是派生字段不落库，activeTargetIds 必须读 `source.segments`。
  实测第1集 retired 12（画布 12 段新分镜）、第2集 retired 24（画布 35 段新分镜），均完全替换成功。
- **参考图链路**：Hermes 按 drama-05-board 输出的是角色/道具/场景**名字**，而绑定链路只认已登记 asset ID。
  新增 `hermes-reference-map.ts` 把名字按 character_registry/asset_cards/asset_plan/scene_registry 白名单转 ID
  （别名也算），写回时填进 shot.characters / shotInputs.assetIds / sceneAssetId。
  实测第1集 15 镜全部带上实体/道具/场景 ID，`deriveSegmentReferenceBindings` 对某段派生出 4 张参考图
  （场景+角色+2 道具，storageKey 有效、warnings 空）。段绑定在 prompts 阶段由该函数派生，分镜写回阶段只需备好结构化引用。

## 9. 待你确认的边界

- 监视修正轮上限（暂定 3）；
- 是否允许驱动层在校验失败时自动发修正轮（你选了「自动多轮追问」）；
- 第1、2集历史分镜数据会被 Hermes 新产出覆盖（你已授权为实验品）。
