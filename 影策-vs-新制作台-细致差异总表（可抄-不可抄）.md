# 影策短剧生产 vs 画布新制作台 · 细致差异总表（可抄 / 不可抄）

> 研究范围：`E:/影策本地版/app`（影策短剧生产，Go 后端 + React 前端）与 `E:/无限画布/Infinite-Canvas-MCP`（本地画布新制作台 drama-studio + 后端管线 + 画布 H3）。
> 方法：两边源码逐行对照 + 截图交叉核查 + 测试/回执验证。结论只认代码与数据真值，截图只作线索；「看起来一样但不是同一真值」单列为陷阱。
> 状态：持续补全中（本节为第 1 批已亲自核实的证据；后续批量结论来自并行深挖并逐条复核）。

---

## 0. 判定标准（先定义，后面所有条目按此归类）

| 分类 | 定义 | 典型信号 |
|---|---|---|
| **可抄** | 影策有、本地缺，且本地已有等价真值源或可直接复用现成组件/API；抄过来是「接上已有能力」而非造数据 | 后端已有字段/op/路由；本地代码已有同源注释；只差 UI 呈现或一次映射 |
| **不可抄** | 抄了会变成假按钮/空壳/造数据，或依赖影策账号·计费·服务端 worker·跨副本 lease 等本地不存在的基座；或是产品级新子系统 | 本地无真值列、无消费方；需要新建 3D 数据模型/引擎；需要影策 DB 表结构 |
| **需核实** | 代码证据不足、或真值源存在但链路未接通，必须先跑一次实证才能定 | 有路由无调用方；字段在 schema 但写入端停摆 |
| **已对齐（已抄）** | 本地代码已按影策实现，且注释/测试明示对齐关系；不是差异，后续不要重复提 | 本地出现「对齐影策」「影策实测」等注释且有对应实现 |

补充原则（与工程约定一致）：**不把假设性风险当不可抄的理由**；**不因为 UI 长得像就判可抄**；真值缺失时宁可留空显示「—」，不编造等待原因、失败原因、版本号、时长。

---

## 1. 用户点名专项 · 亲自核实结论

### 1.1 「大封面 + 下方小造型缩略图条」——不是差异，本地已抄齐

- 影策：`web/src/pages/projects/studio/panels.tsx:243-292`
  - `:245-268` 大封面 `drama-cast-card-media`（`MediaThumb` + 生成失败/更新中/类型图标占位 + 锁定角标）
  - `:269-276` 名称与副标题（`item.lookName || item.name`；副标题为 `role || aliases || description`）
  - `:278-286` **造型小图条** `drama-cast-look-switcher`：`[item, ...cast.filter(look => look.parentId === item.id)]` 横排，每项 `<MediaThumb>` 或衣架占位，`aria-label=切换到${look.lookName || 基础造型}`
  - `:287-291` 声线预览在造型条**下方**
- 本地：`web/src/pages/drama-studio/studio-cast-panel.tsx:1948-1952` 注释原文「影策角色卡造型缩略图横排（在名称之下、音频之上）…无造型整行不渲染，不占位造假」，`data-studio-cast-look-switcher`；身份用 `characterImages[].id` / `storageKey` 精确匹配（`:197-202, :366, :997-1002`）
- 判定：**已对齐（已抄）**。用户纠正「影策卡里有小造型啊，多个造型的卡片就是这样」成立；早期「影策卡没有造型小图条」的判断是看图误判。两处图（大封面 + 小图条）在两边都存在，不存在「收敛成一处」的差异。

### 1.2 「形象就绪 / 形象待完善」文字摘要——在影策**素材库角色详情**有，短剧制作台 CastEditor 没有

> 本条曾误判为「影策没有」，经源码复核更正。两个页面要分开看。

- 影策**短剧制作台**详情右栏：`web/src/pages/projects/studio/panels.tsx:427-449` hero 图 + 占位叠层，文案只有 `参考图生成失败`（:441）/ `参考图生成中…`（:444）/ `尚未生成参考图：确认描述后点下方生成，或上传已有的形象图`（:446）；其下是 `锁定形象`（:453-456）、`别称与称呼`（:469）、`外貌描述`（:473）、`声线`（:487）、`声音样本`（:492）、造型区（:496）、`让引用它的剧情段视频重新生成` + `N 集 · N 段`（:497-506）。**这里没有文字摘要**。
- 影策**素材库角色详情**：`web/src/components/assets/asset-rich-cover.tsx:68-72` `characterAssetSummary(asset)` 原文 = `[role || appearance, visualStatus==="ready" ? "形象就绪" : "形象待完善", voiceName ? \`声音：${voiceName}\` : "未绑定声音"].filter(Boolean).join(" · ")`；用于 `web/src/pages/assets/asset-library-format.ts:40` 卡片副标题；详情页 `asset-library-panels.tsx:222-235` 在 hero 正下方单独一行「声音 / 未绑定声音」+ 右侧 `形象就绪|形象待完善` 徽标（ready 为绿色）。
- 本地：`web/src/pages/drama-studio/studio-looks-panel.tsx:439` 注释原文「不再派生『已生成/待生成/已锁定』文案徽标：影策卡片只有图 + 两行文字，锁定由缩略图角标表示」；资产详情右栏 `studio-cast-panel.tsx:2012-2027` 只有 busy/failed 一行叠层；全 `web/src` 搜 `visualStatus`/`形象就绪`/`形象待完善` **0 命中**。
- 判定：**可抄（派生实现）**。缺的不是「新文案」而是真值映射：本地已有 `deriveGenStatus()`（`studio-cast-panel.tsx:119-137`，storageKey/status → ready/failed/busy）与 `parseVoice()`（:139-147），可零后端新增拼出同样文案。若目标是影策素材库整页，则本地对应页缺失，需另核实。注意：在短剧制作台 CastEditor 里不加，那边影策本来就没有。

### 1.3 队列「失败原因 / 等待原因」列——本地真值已具备，显示是接入问题

- 本地等待原因真值链（已落地）：
  - `backend/src/canvas/channel-slot.ts:23-25` 文案模板原文：`渠道并发已满（${CHANNEL_KIND_LABEL[kind]} · 并发 ${limit}，前面还有 ${ahead} 个）`，其中 `CHANNEL_KIND_LABEL = { text:"文本", image:"图片", video:"视频", audio:"音频" }`（`:20`）
  - 写入：`:31-48` `recordWaitReason` 把 `waitReason` 写进 tasks / generation_logs 的 `params`，不新增列；`:51-60` `waitReasonHooks` 排队时写、拿到槽位后写空串清空；`:83-96` 只有真排队才写
  - 读取：`backend/src/server.ts:2141-2145` 从 `log.params.waitReason` 提到顶层；`backend/src/server/drama-production-routes.ts:151-174` 同时读 tasks 与 generation_logs（`ICBR1` 压缩 JSON 也解），`web/src/services/backend-api.ts:1297-1298` 前端类型 `waitReason?: string`
  - 失败原因：`backend/src/canvas/h3-runner.ts:1860-1869` / `video-dispatcher.ts:627-635` 的 `describeFailure`；画布节点 `errorDetails`
- 本地 UI 消费：`web/src/pages/drama-studio/index.tsx:3179-3199, 3493-3495`（队列详情显示「排队原因：{waitReason}」）；`studio-detail-panel.tsx:462, 504-571` 的 `videoWaitLabel` / `segmentCardState` 把等待原因取冒号/括号前短标签，完整原因放 detail；无真值则不编造（`studio-gap-c.test.ts:18-67`）
- 影策对照：`web/src/pages/projects/studio/segment-parts.tsx:95-97` 的资产态文案「参考图生成失败 / 参考图生成中 / 参考图未生成」；队列/作业状态来源由 yc-backend 深挖补充
- 判定：**可抄（且大部分已抄）**。注意约束：只有后端真的写了 `waitReason` 才显示，没有就留空——不能为了「有列」编造等待文案。

---

## 2. 已对齐（已抄）证据索引（避免重复提差异）

| 项 | 本地证据 | 对齐说明 |
|---|---|---|
| 角色卡造型小图条 | `studio-cast-panel.tsx:1948-1952` | 注释明示对齐影策；位置在名称下、音频上 |
| 造型缩略图规格 40×40 / radius8 / object-cover | `studio-looks-panel.tsx:1172` | 本地 `rounded-lg` 为 10px，专门改正为 8px 对齐 |
| 缩略图点击只放大预览、不触发卡片编辑 | `studio-looks-panel.tsx:1051` | 注释「影策 drama-look-thumb」 |
| 卡片不派生文字状态徽标 | `studio-looks-panel.tsx:439` | 按影策移除 |
| 造型页真值在画布节点 `metadata.characterImages[]` | `studio-looks-panel.tsx:28-30` | 不另建造型表 |
| 造型影响集按 `characterImages[].id` 精确反查 | `studio-looks-panel.tsx:787-892` | 对应影策按 look 精确反查 |
| 段提示词 `<Picture N>` 引用校验 | `studio-detail-panel.tsx:2231-2236, 4160` | 对齐影策 `referenceUsage` / `unmentioned` |
| 生成依据回执「随请求发送 N 张」 | `studio-detail-panel.tsx:3558-3560, 3664` | 对齐影策 SegmentReceipt |
| 一键全自动流水线 | `backend/src/drama/pipeline.ts` + `全自动流水线架构移植方案.md` | 已实证 55 job 入队 / 8 job succeeded |

---

## 3. 影策后端深挖 · 65 条差异（逐条 file:line，来自并行调查，已抽样复核）

> 证据根 `E:/影策本地版/app/backend`。判定口径见第 0 节。本地对应列仅写已确认的映射，未核实的标「需核实」，不臆测。

### 3.1 阶段机 / job 类型 / 调度（18 条）

- **D01 状态枚举全集**｜`internal/model/models_drama.go:12-62`：作品状态 `draft/running/paused/completed`（:13-16）、作品阶段 `bible/produce/done`（:18-20）、集阶段 `queued/script/prompts/review/video/render/done`（:23-29）、素材槽 `queued/draft/running/ready/failed/stale/skipped`（:37-43）、job 状态 `queued/running/succeeded/failed/canceled`（:45-49）、8 种 job kind：`bible/plan/cast_image/cast_extract/script/render/segment_prompt/segment_video`（:51-61）。**可抄**：本地 `pipeline` 已有 5 阶段，缺 cast_extract / 独立 prompts 两类 job 语义。
- **D02 阶段回退序号表**｜`drama_actions.go:164` `dramaStageOrder`；`:178-208` `episodeRewind.to()` 取最早阶段，`commit()` 只在回退时写 stage，有 `FinalResourceID` 即 `final_stale=true`。**可抄**：本地 `use-studio-data.ts:132` 无回退模型。
- **D03 调度常量**｜`drama_orchestrator.go:24-34`：tick 3s、lease 2min、20 作品/tick、12 集窗口、plan 批次 30000 字/12 章、bible 抽样 40000 字、两条暂停文案。**需核实**：本地单进程用内存计数，跨副本 lease 明确不抄。
- **D04 唤醒通道**｜`drama_orchestrator.go:36-67`：缓冲 1 的 `dramaWake`，仅 `inputJSON` 含 `drama_production` 且终态才唤醒。**可抄**（本地 pipeline 已有同类 wake）。
- **D05 租约粒度**｜`drama_orchestrator.go:98` `"drama:"+projectID`；`drama_tail_worker.go:84` `"drama-tail:"+resourceID`。**不可抄**（本地单进程）；尾帧去重键思路可借鉴。
- **D06 plan 幂等推导**｜`drama_orchestrator.go:488-598`：bible 只入 bible job；`PlanCursor` 批量 plan；造型等本体就绪；等待放行的集不占 12 集窗口（:557-560）；段提示词不受手动生图放行限制（:580-593）。**可抄**。
- **D07 单集 stage applier**｜`drama_orchestrator.go:639-721`：script→script job；prompts→全段 `dramaPromptReady` 才 review（:681-690）；review→`!mediaHeld&&!sampleBlocked&&!needsReview` 才 video（:694-699）；done 且 `FinalStale` 回退 video（:712-715）。**可抄**。
- **D08 尾帧/并行入队分叉**｜`drama_orchestrator.go:723-785`：尾帧模式每轮只提交下一段（:751-754 内 `return`），parallel 整集提交。**可抄语义**：本地 h3-run 整集等价 parallel，缺 tail 串行。
- **D09 派发优先级**｜`drama_dispatch.go:38-64`：`Bible=30_000_000, Plan=20_000_000, CastExtract=10_500_000, CastImage=10_100_000`；集内 `render=900>script=800>prompt=700>video=300`，`segmentSpan=299`；`episodePriority=(10000-min(max(number,1),9999))*1000+rank`。**可抄**（本地踩过 priority 方向坑）。
- **D10 四并发池**｜`drama_dispatch.go:11-33`：`text/image/video/render` 四池，标签 `{文字,参考图,段视频,成片合成}`。**可抄**。
- **D11 预算/并发闸门**｜`drama_orchestrator.go:795-876`：`committed=charged+held` 超限置 paused；提交异常按字串分流（:833 "同时排队或运行的任务最多"静默、:835 "积分不足"暂停、:838 "维护"return）。**可抄**。
- **D12 作业键去重**｜`drama_orchestrator.go:126-128` `kind|episodeID|shotID|castID`；`:464-479` 按 `r.active` 去重。**可抄**。
- **D13 markRunning 同步写槽位**｜`drama_orchestrator.go:878-893`：提交成功同时置 `prompt_status/image_status/video_status=running`（带 revision）。**可抄**。
- **D14 applier 分派表**｜`drama_orchestrator.go:897-917`：8 路 apply。**可抄**（本地缺 cast_extract applier）。
- **D15 failJob 按 kind 落错位置**｜`drama_orchestrator.go:395-432`：bible/plan→作品 paused + `PauseReason="作品改编失败："`；cast_image→`image_status=failed`；segment_prompt→`prompt_status=failed,prompt_error`；script/render→`episode.error`；segment_video→`video_status=failed,video_error`。**可抄**。
- **D16 已付费结果恢复**｜`drama_orchestrator.go:230-360`：`MediaRecoveryJSON` 非空、attempts < delays、20min 窗口→拉回重排队下载；`:313` "结果处理失败（保留原任务，重试不重复生成）："。**不可抄**（依赖影策 task/media-recovery）；本地重跑会重复计费是真差距。
- **D17 attempt 记录**｜`drama_orchestrator.go:434-462`：`DramaJobAttempt{TaskID,Status,Error,CostMicrocredits,At}`，状态可 `rejected`，最多 20 次，同 taskID 去重。**可抄**。
- **D18 bible 失败重试复用原任务**｜`drama_bible_recovery_test.go:10-50`：带成功 taskID 时只重放结果不再提交。**可抄**（重试不重复烧 token 语义）。

### 3.2 提示词撰写（9 条）

- **D19 ScriptPrompt 单次直出结构**｜`internal/production/prompts.go:269-335`：`ScriptContext` 含 `CastSummary/PropSummary/SceneSummary/Segment/SourceFormat/Skill`；输出 `{shots:[{scene,characters,looks,props,speaker,dialogue,action,shotSize,camera,durationSeconds,transition,imagePrompt,videoPrompt,sourceQuote}],cast:[...],episode?}`（:311-315, :326-328）；素材规则 :260-266。**可抄**：本地 `proposeEpisodeScript` 明令「不要写镜头/对白」是根因。
- **D20 BiblePrompt 抽样**｜`prompts.go:90-148`：角色≤24、道具≤20、场景≤16（:103）；`SampleNovel` 默认 40000 字，前 3/4 完整保留 + 12 个均匀节选（:114-147）；`chapterHeading` 写 `[序号]`（:150-156）。**可抄**：本地无全书圣经抽样建档。
- **D21 后补设定 prompt**｜`prompts.go:158-190`："原文没写清外貌时 appearance 必须留空，不要凭名字或身份编造"。**可抄（需收紧）**：本地 `buildAssetExtractPrompt` 无原文留空约束。
- **D22 技能注入**｜`prompts.go:81-88` `structuredSkillBlock`，上限 `MaxWritingSkillRunes=16000`；三段独立技能槽 `BibleSkill/ScriptSkill/PromptSkill`（`drama_types.go:145-173`）。**可抄**：本地 `assetExtractModel` 是死配置。
- **D23 段提示词系统提示词**｜`segment_writer.go:10-15`：要求具体到站位/朝向/表情/语气/道具归属/运镜/时间片动作，禁止空泛。**可抄**。
- **D24 段撰写模板全文**｜`segment_writer.go:29-97`：篇幅行、技能块、表演/运镜禁止项、固定 6 栏目输出（:43-74）、独立段与上段承接分支、尾帧收势（:75-78）、7 条硬规则（含「参考图N」固定写法、台词逐字、时间码 0.01 秒）、上一段结尾、机械素材稿附尾。**可抄**。
- **D25 自动精简模板**｜`segment_writer.go:99-131`：目标 `max(maxChars*9/10,1)`，"不截断（会丢末尾镜头和台词）"，5 项必保 / 3 项优先删。**可抄**。
- **D26 参考图 token 规范**｜`segment_writer.go:133-185`：正则 `@?参考图\s*([0-9]+)`、`NormalizeReferenceTokens`、`RewriteReferenceTokens` 一次替换避免 1→2 误链、`UnknownReferenceTokens` 越界检测、`CleanWrittenPrompt` 去 ``` 与「第一行：」。**可抄**（本地 `<Picture N>` 可对接但编号语义不同）。
- **D27 机械稿 SegmentVideoPrompt**｜`segment_prompt.go:151-326`：段头承接/参数行、首帧四分支（含 `FirstFrame` "首帧即第N段视频最后一帧"）、空间轴线、角色/道具/声音、逐镜头时间片 `segmentClock`、末镜收势；`shotLens` 85/50/35/24/16mm；`cameraMoves` 三档。**可抄**。

### 3.3 资产 / 参考图 / 锁定 / 音色（8 条）

- **D28 DramaCast 真值字段全集**｜`models_drama.go:88-128`：造型三字段全空继承作品画风（:100-103）、`VoiceInstructions`、`VoiceProfileID`+`VoiceSampleResourceID`、`ParentID/LookName/LookFromChapter/LookToChapter`、`Importance`、`ImageResourceID/ImageStatus/ImageVersion/Locked/Position`。**可抄**（本地 `subject_registry` 缺声音样本与造型章节范围）。
- **D29 即时建档 resolve**｜`drama_orchestrator.go:1173-1193` `applyScriptShots` 未命中即建 DramaCast 并写 hint 的 Appearance/Voice；`:1194-1226` `resolveLook` 按镜头指定造型→本集章节默认造型→新建；`:1269-1278` 置 stage=prompts。**可抄**。
- **D30 后补提取 job**｜`drama_late_assets.go:22-74`：只挑无外貌非造型行；`submitCastExtract` 用 LateAssetPrompt + ≤40 条镜头摘要。**可抄**。
- **D31 只填空不覆盖**｜`drama_late_assets.go:165-213`：仅空字段才写，`NormalizeName(appearance)!=NormalizeName(name)` 防把名字当外貌；`createLateLooks` 去重。**可抄**。
- **D32 参考图调度闸门**｜`drama_orchestrator.go:516-549`：仅 `ImageStatus=queued` 或（`""`+已放行）才生成；无外貌不编造；造型等本体 ready，本体失败/删除 `failCastLook`。**可抄**。
- **D33 图生图造型链**｜`drama_orchestrator.go:1791-1824`：造型 `operation="image_to_image"`（本体 `text_to_image`），资产图统一 16:9（:1823）。**可抄**（本地造型是画布 metadata，无底图链）。
- **D34 锁定真语义**｜`drama_editing.go:431-497`：上传/画布采用即 locked=true，取消排队 job，写 `DramaTake{Prompt:dramaTakeUploadPrompt|dramaTakeCanvasPrompt}`，可 restyle 使下游视频过期；视频请求硬约束 `drama_segment_video.go:227-230` "已锁定形象：五官/发型/服装…以图为准"。**可抄**。
- **D35 音色随段**｜`models_drama.go:107-112` + `drama_segment_video.go:303-379`：按别名解析说话人，旁白跳过，造型归本体；参考音频仅 `reference_to_video` 且有图时发，尾帧首帧段不发。**可抄**（本地无声音样本随 H3 请求链路）。

### 3.4 review 放行门（5 条）

- **D36 三档定义**｜`drama_types.go:131-143`：`mediaMode=manual|auto`，`reviewMode=sample|every|auto`；:213-241 非法值默认 every/auto，并发默认 4/上限 16。**可抄**。
- **D37 门控谓词三函数**｜`drama_orchestrator.go:618-637`：`assetsReleased()=!manual||production.AssetsReleased`；`mediaHeld(e)=manual&&!e.MediaReleased&&stage∈{prompts,review,video}`；`sampleBlocked(e)=sample&&!SampleApproved&&e.Number!=1`；`needsReview(e)=every&&!e.Approved`。**可抄**。
- **D38 approve 双分支**｜`drama_actions.go:210-248`：sample 只有第 1 集且 stage=done、有 FinalResourceID、!FinalStale 才写 sample_approved；否则要求全段 promptReady 写 approved+stage=video。**可抄**。
- **D39 跨集闸门**｜`drama_segment_video.go:55-56` 等待「等待确认第 1 集样片」；`:431-433` 提交时 sampleBlocked 直接 skip。**可抄**。
- **D40 媒体放行 API**｜`drama_routes.go:129-135` `POST /dramas/:id/media/release`；真值 `production.AssetsReleased` + `episode.MediaReleased`。**可抄**。

### 3.5 视频生成（8 条）

- **D41 尾帧硬首帧**｜`drama_segment_video.go:141-157`：`Operation="image_to_video"`，上段 `TailFrameResourceID` 作 `FirstFrameResourceID`，`role="first_frame"`，容量 MaxImages-1；`:152` "首帧图为上一段视频的最后一帧。"**可抄语义 / 不可抄实现**：H3 需真首帧键帧，本地现为软 motion_reference。
- **D42 提示词正文拼装**｜`drama_segment_video.go:488-505`：`prompt=Header+"\n\n"+(VideoPromptOverride||VideoPrompt)`；metadata `videoEditOperation`、`dramaReferenceBindingsKey`、`videoStartFrameNodeId="first-frame"`。**可抄**。
- **D43 时长校准**｜`drama_segment_video.go:520-528`：优先 `resource.DurationMs`，`seconds=ceil(ms/1000)`；`:463-465` PromptSeconds≠Seconds 拒绝提交。**可抄**。
- **D44 超长提示词二次闸**｜`drama_segment_video.go:489-498`：提交时再核 PromptMaxChars；手写超限报错，模型版超限清 prompt_status 退回重写（不截断）。**可抄**。
- **D45 尾帧抽取**｜`drama_segment_video.go:743-780`：`ffmpeg -sseof -1 -i input -an -update 1 tail.png`；`drama_tail_worker.go:9-18` 并发 4、lease 8min、失败缓存 256。**不可抄**（依赖 Go worker/ffmpeg 服务端）。
- **D46 尾帧异步不阻塞**｜`drama_orchestrator.go:646-666` + `drama_segment_video.go:551-579`：`dramaSyncDeferred/dramaPendingTail`，作业保持运行下轮重入；暂停也回写。**需核实**。
- **D47 take adopt/restore**｜`drama_canvas.go:331-581`：cascade 仅尾帧模式且用户显式要求；`reuseTake=true` 不新建 take 不级联；按 segment CAS 写 video_resource_id/seconds/tail_frame="" 并用实测时长。**可抄**（本地仅做「恢复模型版提示词」）。
- **D48 后处理失败重放**｜`drama_segment_video.go:584-649`：只看最近一次视频 job、原 task 必须 succeeded，只重放结果不重新生成不重复扣费。**可抄（真能力）**。

### 3.6 render / 成片 / 导出（7 条）

- **D49 时间线装配**｜`drama_orchestrator.go:1883-1913`：`renderProject{Version:2,Tracks:[video]}`，`DirectMedia.StorageKey="resource:"+id`，按实测时长；`dramaSegmentSourceDurations`（:1916-1945）。**可抄**（本地前端 concat 无落库 timeline）。
- **D50 成片回写 CAS**｜`drama_orchestrator.go:1386-1404`：先写 `DramaTake{Kind:"final"}`，再 `UpdateDramaEpisodeIfRevision` 写 final_resource_id/subtitle_srt/final_stale=false/duration_ms/stage=done/error=""。**可抄**。
- **D51 final_stale 触发点全集**｜`drama_actions.go:192-208`（rewind）/`:250-274`（重新改编）/`:276-317`（手动合成）、`drama_editing.go:484-488`（换图/restyle）、`drama_orchestrator.go:712-715`（stale 时 done→video）。**可抄**。
- **D52 字幕轨**｜`timeline_render_plan.go:139,174-200` 从 `clip.Kind=="subtitle"` 拼 SRT 写 SubtitleSRT；剪映侧另有 `dramaSegmentCaptions`（`drama_export.go:253-275`）与 `台词字幕.srt`（:236-238）。**可抄**。
- **D53 剪映草稿导出**｜`drama_export.go:185-250`：revision 指纹校验（:201-203）、缺段/过期显式 allow（:207-212）、`draft_content.json+draft_info.json+draft_meta_info.json`、字幕、导入说明。**可抄（真能力）**。
- **D54 资产包**｜`drama_export.go:403-464`：格式 `yingce.drama-asset-package` v1、≤500 集、清单 ZIP 首项、8GB 上限、按设定/集/段/镜头分层。**可抄（真能力）**。
- **D55 下载口径**｜`handler/drama_routes.go:34-46` 校验后才写响应头；成片走通用 `/resources/:id/file`。**需核实**（未见独立成片下载路由）。

### 3.7 队列 / 状态 / 失败与等待文案（6 条）

- **D56 作业级等待文案全表**｜`drama_dispatch.go:77-88`："制作已暂停："+reason / "制作已暂停" / "制作未在运行，点“继续制作”后开始"；`:134` "等待账号空位：同时排队或运行的任务已达 %d 个上限（含画布等其他任务），有任务完成后自动提交"；`:142` "等待作品空位：%s同时生成 %d 个已满，完成一个后提交"；`:144` "…前面还有 %d 项排队"。**可抄**。
- **D57 段视频级等待文案全表**｜`drama_segment_video.go:45-74`："等待本集剧本完成" / "本集尚未放行生图" / "等待确认第 1 集样片" / "等待上一段视频生成（需要它的最后一帧）" / "等待本段视频提示词撰写完成" / "等待补全后出现角色、道具或场景的外貌" / "等待参考图生成："+名称串；`:390-399` "生成失败/生成中/未生成"；`drama_service.go:937-943` "排队中，等待调度提交"。**可抄**（必须引用真值，禁止造词）。
- **D58 上游进度文案**｜`drama_types.go:517` "候车 · 前面 3 条"；`drama_service.go:771-789` 仅 running+taskID 才有；`repository_drama_canvas.go:66-68` 来源注释。**可抄**。
- **D59 Inbox 文案**｜`drama_service.go:456-539`："第 N 集视频提示词待审阅"、"第 N 集："+error、"N 集剧本与分镜已就绪"、"制作已暂停"、"参考图生成失败"、"第 N 集 · 第 M 段"；sample 模式追加 "第 1 集样片待确认"。**可抄**。
- **D60 失败原因生成位置**｜`drama_orchestrator.go:936` "作品圣经解析失败："、`:1054` "分集规划解析失败："、`:1084` "分集失败："、`:1099` "分镜脚本解析失败："、`:1131` "分镜导入失败："、`:539` "角色本体参考图生成失败，请先重试本体"、`:601-612` "角色本体已被删除，无法生成造型参考图"；`drama_late_assets.go:112` "新设定解析失败："；`drama_segment_video.go:733` "读取段视频超时（180秒）"、`:764` "抽取尾帧失败："；`drama_canvas.go:601-610` 三种采用失败；`drama_service.go:498` "参考图生成失败"。**可抄（文案+落点）**。
- **D61 队列详情可见字段**｜`drama_types.go:502-561`：`Wait/ProviderStage/Attempt/AttemptsJSON/TaskID/CostMicrocredits`；`drama_service.go:601-603` 参数白名单（size/imageResolution/quality/count/videoSeconds/vquality/videoGenerateAudio，不回显密钥）；:686-756 详情视图。**可抄**。

### 3.8 本地未实现的真能力（4 条）

- **D62 CAS 乐观锁贯穿**｜`UpdateDramaSegmentRevision/UpdateDramaCastRevision/UpdateDramaEpisodeIfRevision` + `ErrDramaJobChanged`（`drama_orchestrator.go:826-829`, `drama_task_persistence_test.go:12-47`）。**需核实**（本地有 revision CAS，但 pipeline job 与画布采用是否同一 CAS 未确认）。
- **D63 结构化提示词模板系统**｜`internal/prompts/prompt_template_defaults.go:13,95,157-160,264`：`OperationCharacterExtract`、服务端固定 `ChapterAssetsJSONSchema`（运营模板/用户不可覆盖）、`ValidatePromptTemplateResult`。**可抄（真能力）**：本地无对应。
- **D64 台词逐字核对**｜`drama_editing.go:499-535` `dramaDialogueCheck`：章节被多集共用时不核对，否则 `SourceDialogueLines` 逐句比镜头台词，结果进 `DramaEpisodeDetail.DialogueCheck`。**可抄（真能力）**。
- **D65 预算与画布统一口径**｜`drama_canvas.go:619-667`：`dramaCanvasSpent/dramaTotalSpent/dramaBudgetExhausted/ensureDramaCanvasBudget`，画布精修花费计入短剧预算。**需核实**（本地是否打通）。

**小计**：65 条 = 可抄 55 / 不可抄 4 / 需核实 6。优先级：D29 / D23-D26 / D37-D39 / D50-D52 是「顺序一致」本质缺口；D45 / D55 / D63 / D64 是影策独有真能力。

---

## 4. 本地前端深挖 · 20 条（含对两份基线报告的关键校正）

> 重要校正：基线 `影策-vs-新制作台-完整差距与补全方案.md` 中「假按钮 / 假设置 / publishedVersion 当成片」三项**当前源码均已修复**，不再列为差异。以当前源码为准。

### 4.1 六个指定核实点

- **L01 角色卡造型缩略图条**｜本地 `studio-cast-panel.tsx:1905,1916,1941-1946,1951-1965`：大封面 `data-asset-cover` + 名称副标题 + `data-studio-cast-look-switcher`（每枚 `h-10 w-12`，点它 `openCastLook` 切造型 tab）+ 音频行；影策 `panels.tsx:243-292` 同结构。**一处真差异**：影策 `:280` 是 `[item, ...looks]`，**缩略图条含本体「基础造型」**；本地 `studio-cast-panel.tsx:939` 明确「归并真图去掉本体（第一张）」。判定：**可抄（细节）**，卡结构本身已对齐、不应收敛成一处。
- **L02 形象文字摘要**｜见第 1.2 节（已更正）：影策在素材库角色详情有，制作台没有；本地缺 `visualStatus/voiceName` 但有 `deriveGenStatus`/`parseVoice` 可派生。判定：**可抄（需先定页面口径）**。
- **L03 队列行列与失败/等待原因**｜本地 `index.tsx:3201-3215` 7 列 `[状态图标|kind|title|statusText|time|cost|chevron]`，`:3179-3183` `waitNote = status==="queued" && job.waitReason ? ... : ""`，`statusText = waitNote || jobError || jobStatusText(status)`；`:3213-3214` 花费列写死「—」（title「后端暂未提供按作业计费字段」）。影策 `queue-bar.tsx:86-104`（已逐行复核）同 7 列：图标 / kind / 标题（running 时内嵌 `providerStage`）/ **专门的错误-等待槽（同一个 `drama-job-error` span，`is-wait` 修饰，error 与 wait 二者互斥，见 :93-101）** / 时间 `finishedAt||startedAt||createdAt` / **真实 `costMicrocredits` 积分** / 箭头。本地第 4 列是 `statusText = waitNote || jobError || 状态文案`，错误/等待**合进状态文案**，不是独立槽。判定：**可抄 2 项 / 需核实 1 项**：①`providerStage` 本地未消费；②花费列需后端按作业计费真值；③专属错误/等待槽属排版差异，本地真值已显示，不是空/假。
- **L04 段卡状态标签**｜本地 `studio-detail-panel.tsx:462-465` `videoWaitLabel = wait.split(/[:：（(]/)[0]`；`:517-588` `segmentCardState` 字段与优先级；`PROMPT_WRITE_WAIT="排队撰写中：等待前一段提示词撰写完成"`（:514）；影策 `segment-parts.tsx:17-45` `wait.split(/[：（]/)[0]` 同 6 态同优先级。判定：**已对齐，不可再抄**；本地是超集（多 ASCII 分隔、多 H3 分支），且无真值不编造（`studio-gap-c.test.ts:37-38`）。
- **L05 假按钮/假设置现存点**｜已修复：`index.tsx:2895-2904` 确认按钮→`handleBannerApprove`（:1182-1185）真调 approve；`:2876-2885`→`releaseDramaPipelineMedia`；`:2517-2528`→真流水线；`:956` 一键全自动真接口。仍弱：`studio-detail-panel.tsx:3017-3019` 缺 `onApproveVideo` 时退化为只开画布，`:3027` 文案「放行通过；即将在画布中按段生成视频」偏乐观（真写库但需人再操作）；`index.tsx:3213-3214` 花费列诚实占位。localStorage（`:671-694`）是纯本地 UI 偏好，`studio-settings-tab.tsx:97-115,747-757` 明确标注并真注入 pipelineOpts；`publishedVersion` 已不再冒充成片（`use-studio-data.ts:433-439`、`index.tsx:176-198,454-481`、`studio-detail-panel.tsx:4399-4412`）。判定：**放行文案可改；其余不可再抄**。
- **L06 任务中心/生成日志未消费真值**｜任务中心 `canvas-task-center.tsx:301-343` 有子任务分组、executor、`awaiting_confirmation` 首采预览、恢复动作、进度；制作台只按 runtimeTaskId 查 generation_logs（`index.tsx:763-801`）。generation_logs 已消费 model/inputCounts/references/durationMs/prompt/error/outputs/params/taskMode（:3595-3619），未消费 `waitReason`、`source`、`workflow`、`promptId`、`params.actualSubmission/generationSettings`（日志弹窗已渲染 `canvas-generation-log-dialog.tsx:159-183`）。判定：**可抄（细化回执，零后端）**。

### 4.2 基线之外的新细差异（14 条）

| # | 维度 | 本地证据 | 实际行为 | 对照影策 / 判定 |
|---|---|---|---|---|
| 7 | 面包屑 | `index.tsx:2359-2385` 返回箭头 + `<select>`；:2350-2354 `WorkspaceViewSwitcher` | 无文字面包屑、无跳 `/projects` 链接 | 基线称已改跳 `/projects`，源码无此链接。**需核实** |
| 8 | 集格 tone 六态 | `index.tsx:200-257` `EpisodeTone` 含 review 但 `episodeTone()` 永不返回（注释 :200-203） | 待审橙格不出现 | 影策 stage=review 橙格；本地无 review 真值源。**不可造** |
| 9 | 阶段 pips 文案 | `index.tsx:440-481` 4 段「剧本/段提示词/视频/成片」；`headStageLabel` 只出排队/改编/撰写/生成/完成 | 无「等待审阅」「合成成片」 | 影策 7 阶段；本地无对应 stage。**需核实** |
| 10 | 段卡失败原因源 | `use-studio-data.ts:161,653-654`（画布 errorDetails，过滤 `[object Object]`）；`studio-detail-panel.tsx:548-549` 优先 errorDetails→videoError→「详见生成日志」 | 有真值显示原文，无则诚实兜底 | 影策专用 video_status 字段；本地无表。**不可抄（代理已合理）** |
| 11 | 队列时间格式 | `index.tsx:300-309` 当天 HH:MM、跨天 MM-DD（丢秒） | 队列行无秒 | 影策 `job-detail.tsx:40-47` HH:MM:SS / MM-DD HH:MM。**可抄（纯展示）** |
| 12 | 队列错误/等待列 | `index.tsx:3209-3210` title 列 + statusText 合并 error/wait | 一列显示 | 影策独立 `drama-job-error` 列。**可抄（低优先）** |
| 13 | 尝试记录编号 | `index.tsx:3536-3540` 缺 attempt 时按数组长度回推「第 N 次」，区分历史/本轮 | 无真值仍能编号 | 影策 `job-detail.tsx:132-133` 按 taskId+index；本地更谨慎。**不可抄** |
| 14 | 造型卡操作入口 | `studio-looks-panel.tsx:1075-1089` 卡上仅编辑/生成/删除；素材库/上传在右栏 :900-908 | 需点卡后在右栏选图 | 影策 `cast-looks.tsx:156-191` 每行都有素材库/自定义图 + 状态文案第三行（:142-153）。**可抄（低价值）** |
| 15 | 造型状态文字 | `studio-looks-panel.tsx:439` 移除徽标；无图只 `<Shirt>`（:1059） | 无图造型卡无说明文字 | 影策 `cast-looks.tsx:142-153`「已保存，待生成或上传」等；本地真值已有 `im.storageKey/locked/imagePrompt`。**可抄** |
| 16 | inbox 失败分类 | `studio-inbox-failures.ts:68-82` 用 platform+segment_id 代理分类 | cast_failed/segment_failed/episode_error | 影策用 `drama_casts.image_status`/`drama_segments.video_status`；本地无表。**不可抄** |
| 17 | 成片过期真值 | `use-studio-data.ts:214-227` `deriveFinalStale`（inputOutdated 或段视频晚于合成），不读只写不更新的 stale；UI `studio-detail-panel.tsx:4516-4519` | 修改后正确提示旧成片 | 影策 `final_stale` 语义一致。**已实现，不可再抄** |
| 18 | 段提示词回执 | `index.tsx:3594-3603` `data-studio-queue-receipt`：模型/实发/附图/耗时/提示词；`studio-detail-panel.tsx:476-480` 未附图 tooltip | 队列详情有真值回执 | 影策 SegmentReceipt 同源。**可抄：下沉到段卡（部分已有）** |
| 19 | 按集核查真值 | `studio-audit-usage.ts:4-10` issue 由 h3 artifact.references + assets.storageKey 派生；UI `studio-assets-tab.tsx:123-166` | 真值派生、无图不显示缩略图 | 影策用 `request.references`；本地无该字段。**不可抄** |
| 20 | 章节/新建/拆镜入口 | `studio-chapter-picker.tsx:135-141,202-204`；`new-drama-page.tsx:90-94` 明确「本地契约没有、因此不渲染」影策资产方案模板正文 | 章节真值只有 `productionPlan.sourceScript`，超限不静默截断 | 影策严格按「第 N 章」；本地兜底切字数。**不可抄（无契约真值）** |

**小计**：20 条 = 可抄 9 / 不可抄·已实现 6 / 需核实 5。真正仍缺的是影策专属真值字段：`visualStatus`、`providerStage`、`costMicrocredits`、review stage、任务级回执。

---

## 5. 内置技能 / SOP 深挖 · 34 条（含两处方向性反转）

> 路径简写：`Y/` = `E:/影策本地版/app/`，`L/` = `E:/无限画布/Infinite-Canvas-MCP/`。

### 5.1 关键结构性事实

- 影策内置技能 **73 个顶层目录**：短剧生产直接相关 21、通用创作方法约 30、第三方/垂类约 22。核心是 `Y/backend/builtin/影策短剧制作工作流`（SKILL.md + 13 个 references）、`影视剧作工坊`（13 模块 200+ 文件）、`h三-视频提示词套件`、`seedance-二-五-导演工艺`、`seedance-提示词工程`、`分镜语法`（26 卡）、`剧本工业化机器`、`短剧实战手册`（25 卡）。
- 本地 `.agents/skills` 49 目录，其中 16 个 `yc-*` 是影策迁移副本；但 `yc-short-drama-workflow/SKILL.md:13` 只搬总纲、references 全缺，`yc-film-screenwriting/SKILL.md` 只有总纲。
- **技能是否真被调用（分两条链路）**：影策通用画布 Agent 在用——`Y/backend/internal/app/cloud_agent_policy.go:110-113`、`cloud_agent_skill_catalog.go:133-190`、`cloud_agent_tools.go:188-189`（`skill_read_file`/`skill_search`）、`Y/internal/prompts/agent-system-policy.md:26`；影策自动化短剧流水线**条件性在用**——`drama_orchestrator.go:1495/1685/1776` 只读用户三槽位 `PromptSkill/BibleSkill/ScriptSkill`（`drama_models.go:1056-1067`），全仓 grep `影策短剧制作工作流|yingce-short-drama-workflow` 零命中（仅测试常量 `yingshi-drama-workshop`），`builtin/embed.go:10` 只是 `//go:embed all:*`。本地反而更强制：`L/backend/src/drama/pipeline.ts:998/1567/2267` 有默认 slug 并真注入；`hermes-authoring.ts:236-249` 原生加载不拼 SKILL.md 正文。

### 5.2 34 条差异（判定摘要）

| # | 维度 | 影策证据 | 本地证据 / 差异 | 判定 |
|---|---|---|---|---|
| 1 | 技能包形态 | `Y/影策短剧制作工作流/SKILL.md:101` 指向 13 个 reference | `L/.agents/skills/yc-short-drama-workflow/SKILL.md:13` 逐段照搬正文但目录仅 1 文件 | **需核实**（补全需逐文件确认版权，保留 attribution） |
| 2 | 技能元数据 | frontmatter 有 `skillId/version/sortWeight/showcaseMedia` | 本地用 `tier/stage/license/redistribution/source` | **不可抄**（本地无 Go catalog 消费） |
| 3 | 发现机制 | `cloud_agent_skill_catalog.go:20-32` 目录预算 5%、按 UseCount/SortWeight、70% 后只列名 | `hermes-agent.ts:471-488` 扫 SKILL.md | **不可抄**；可借鉴渐进披露 |
| 4 | 提示词注入 | `agent-system-policy.md:26` 创作前查技能 | 本地 pipeline 直接拼方法要点 | **不可抄** |
| 5 | 注入量 | `segment_writer.go:25` `MaxWritingSkillRunes=16000` 全文 | `L/backend/src/drama/pipeline.ts:163` `slice(0,1900)` 抽要点 | **需核实**（1900 字可能丢硬规则；可做全文模式但需预算验证） |
| 6 | 技能 vs JSON 权威 | `prompts.go:87` 冲突以 JSON 为准 | 本地 drama-05-board 的 JSON 由技能定义 | **不可抄** |
| 7 | 默认技能 | `drama_models.go:1056` 未配置即 nil | `pipeline.ts:998` 有兜底 slug（drama-01/02/05/06） | **不可抄**（本地默认必有约束，方向相反） |
| 8 | 技能失败 | `drama_models.go:1061` 不可读直接报错 | `pipeline.ts:1013` 只 warn 继续 | **需核实** |
| 9 | 阶段状态机 | `references/state-machine.md:6-19` 13 阶段 | `stage-contract.ts:80-114` 六段派生 | **不可抄** |
| 10 | 资产锁定门禁 | `state-machine.md:28` ASSETS_LOCKED 前只维护草分镜 | `canvas-video-production-sop/SKILL.md:18` 锁真实媒体引用 | **不可抄**（本地更细） |
| 11 | 一次性偏好表单 | `SKILL.md:49-60` 最多 6 项合并问 | `acheng-director/SKILL.md:31,139` 只问画幅/交付 | **可抄（仅原则）**：缺项合并一轮问、推荐值可解释 |
| 12 | 剧情保真 | `SKILL.md:83-85` 不许增删换序；悬疑锁线索顺序/公平性/主观视角；秘密心理不外化 | `drama-05-board/SKILL.md:25-29` 只保台词逐字 | **可抄**：补两条到 `drama-04-script` |
| 13 | 黑白多宫格板 | `SKILL.md:36`、`state-machine.md:29` BOARDS_READY 硬门禁 | 16 格 + storyboard_policy，非硬门 | **需核实**（`production_get_readiness` 已门控，不叠第二道） |
| 14 | 产物命名 | `artifact-schemas.md:5-17` SRC-01/EVT-001/BIB-01… | `production-contract.ts:50` 稳定 entity/subject/segment ID | **不可抄** |
| 15 | 角色卡创建 | `canvas-execution.md:21` `canvas_create_character` | `create_manual_director_asset` | **不可抄** |
| 16 | 连续性账本结构 | `continuity-rules.md:60` FRAME-CONTINUITY-01，11 字段 | `80-continuity-ledger.md:22` 带 ID/frame/before/after/reason 事件流 + `continuity_v2.py` | **不可抄（本地更严）** |
| 17 | 空间词白名单 | `continuity-rules.md:15` 固定词表 + 摄影轴线 | `20-storyboard-compiler.md:41` 归一化 [x,y]/深度层/身体方向/视线目标 | **不可抄**（本地字段化更强） |
| 18 | **132 运镜** | 全文 75 行无 132；`影视剧作工坊-08-运镜设计` grep `132|白模|previs_id` **零命中** | `20-storyboard-compiler.md:49-51` 001–132 + `data/camera-moves.json` + 132 MP4 哈希 | **不可抄（方向相反：本地独有）** |
| 19 | **双时长** | `platform/03-即梦视频生成模式与提示词规格.md:92`「写秒数即可，不要写帧数」；G3 扫帧数即 FAIL | `20-storyboard-compiler.md:7` 帧为权威、秒为显示值；`production-contract.ts:463` 正整数 duration_frames | **不可抄（真规则冲突）** |
| 20 | H3 模式数 | `h3-prompt-six-section.md:28` 4 模式 | `70-minimax-h3-compiler.md:15-21` 5 模式含 Ref2VA | **不可抄（本地更全）** |
| 21 | H3 六段结构 | 六段名 | 同名且写进 `prompt-sections.ts:14` | **等价，无需抄** |
| 22 | 保留关系标记 | `fully_preserved/partially_preserved/...` | `comfyui2api/src/server/llm.ts:340` 同词表 | **等价** |
| 23 | 对白语言 | `<d>[Language] 原文</d>` | `111-h3-final-format-pass-v4.md:50`、`drama-05-shot-h3/SKILL.md:163` 同 | **等价** |
| 24 | 气闸段 | `h3-prompt-six-section.md:101-132` `segment_role:"airlock"`：不写时间码、忽略对白、禁 first_frame、1–15s | 无 airlock，靠跨镜动作桥接/关闭 tail-frame | **需核实**；若抄落到 `storyboard-write.ts` 并先对齐 duration_frames |
| 25 | 首尾帧/参考互斥 | `h3-continuity.md:28` 两通道不同请求 | 独立 FL2VA / Ref2VA 模式 | **等价（文案不同）** |
| 26 | 跨镜衔接枚举 | `h3-continuity.md:34-45` 每镜必写衔接策略二选一，拿不准选变形桥 | `continuityIn/Out` + ledger 事实投影 | **可抄（仅「拿不准用弱锚」启发）**，不新增第二字段 |
| 27 | H3 参数 | `h3 SKILL.md:50-52` 未说不传 size、videoSeconds 必须字符串 | `pipeline.ts:2424` 真下发 aspectRatio+megapixels、duration 数值 | **不可抄**（模型接入不同） |
| 28 | Seedance 2.5 素材锁表 | `sd25-asset-lock-table.md:28` 五列含「do not inherit」，每人只绑一个身份源 | 有 identity/outfit 职责，无显式「不继承」列 | **可抄**：补进 `drama-05-shot-h3/SKILL.md:173` 作「借/不借声明」 |
| 29 | 时序审计六律 | `sd25-timing-audit.md:29` 总长守恒、事件密度、台词容量含听+理解+呼吸+反应、先果后因、一拍一运镜 | `pacing.ts` 有节奏约束但未逐条对齐反应帧/因果 | **可抄**：写入 `drama-05-board/SKILL.md` |
| 30 | 13 项连续性锁 | `sd25-continuity-locks.md:29` 含主体尺度/受保护源片 | 账本覆盖伤势/弹药/权属/破坏/位置，缺上述两项 | **可抄（选相关项）**，落到 `80-continuity-ledger.md` |
| 31 | Seedance 八段公式 | `seedance-8block-formula.md:29` 含转场特效栏 | H3 六段无独立转场栏 | **需核实**（仅真要写 Seedance prompt 才有意义） |
| 32 | 工坊脚本边界 | `影视剧作工坊/SKILL.md:18-23` 明确不运行包内 .py | 本地 acheng scripts 由 Backend 真执行并有验收报告 | **不可抄**；可借鉴「没跑脚本不得报 PASS」 |
| 33 | 九格故事板旁路 | `SKILL.md:47` 仅用户明确要求才读，不自动并入 13 级主链 | 16 格 + storyboard_policy.version=1 | **不可抄**（格数/契约不同） |
| 34 | 360°补角 / 喂尾巴 | `13-场景360度覆盖.md:37` 首帧完全一致、顺时针恒速；`03-续接与延展.md:50` 成片最后 3–4 秒回喂 | `20-storyboard-compiler.md:43` 4 秒走 270°；`character-flash-pv` 默认关 tail-frame | **需核实**；「3–4 秒回喂」**不可抄**（与本地帧窗/独立 Clip 合同冲突） |

### 5.3 特别核查结论

1. **连续性账本：概念重合、实现不等价**。影策是建议性单行账本（11 字段）；本地是带 ID/frame/before/after/reason 的事件流 + 伤势 null/0/1/2、弹药守恒、破坏 Level 0–3、跨 Segment 重放、三层投影与 `CONTINUITY_FACT_NOT_SELECTED` 阻断 + 确定性校验脚本。影策只能作字段清单参考。
2. **132 运镜：不在影策，本地独有且更强**。唯一近似是 `sd25-mode-select.md:29` 的 `clay-renderer（3D 白模）` 模式名，不是编号库。
3. **双时长：规则相反**。影策要求秒、扫帧即 FAIL；本地要求帧为权威、秒派生。抄会破坏本地合同与验收脚本。
4. **纯文案等价项**：H3 六段字段名、保留标记词、`<d>[语言]</d>`、首尾帧与参考互斥、轴线/左右/服装/道具的连续性意图——不需迁移。

**小计**：34 条 = 等价/不可抄（含反向更强）约 22、可抄 6、需核实 6。

---

## 6. 数据契约 / 提示词格式深挖 · 40 条（原报告称 41 条，正文仅列到 40，按实际条目计）

> 最重要结论：**字段同名不等于同真值**。三个坑：`generation_logs.durationMs` 是生成耗时不是视频时长；`publishedVersion` 是制作稿发布计数不是视频 Vn；影策「人物优先」的参考图编号与本地 `[scene, character, prop]` 的 `<Picture N>` 不是同一编号体系。

### 6.1 A 组 · ID 与稳定身份（1–7）

| # | 维度 | 影策证据 | 本地证据 / 差异 | 判定 |
|---|---|---|---|---|
| 1 | 段 ID | `models_drama.go:200` UUID 32hex；`service.go:497`/`kernel/util.go:12-17` crypto/rand | `E01-SEG01`/`SEG001` + Canvas `clip-xxx` + `productionClipProjection.targetId`（`drama-production-segment-state.test.ts:25`、`use-studio-data.ts:1469-1472`） | **不可抄**（照抄会让 generation_logs 查询归零） |
| 2 | 集 ID | `models_drama.go:130-133` 32hex + `(ProjectID,Number)` 唯一索引 | `production-${kind}-${sha256(24)}`（`production-canvas.ts:37`） | **不可抄** |
| 3 | 镜头 ID | `models_drama.go:163-167` 32hex，与文本无关 | `stableId("shot",...title,visual)` FNV-1a 12 位（`chapter-storyboard.ts:205-215,352`），改正文即换 ID | **不可抄**（回执/跨刷新语义不同） |
| 4 | 造型 ID | 造型是 DramaCast 同表行，`ParentID/LookName/ImageVersion/Locked` | `pictureBindings[]` + `production-entity-*` 节点（`clip-inputs.ts:459-480`） | **不可抄** |
| 5 | take/版本 ID | `DramaTake.ID` 32hex + 持久 `Version`（`models_drama.go:234-245`） | `generation_logs.id` + `Vn` 按 startedAt 临时编号（`use-studio-data.ts:258-281,1521-1556`） | **语义差异（需决策）** |
| 6 | 作业 ID | `DramaJob.ID` + `AttemptsJSON` TaskID | operationId/workId/runId/taskId 跨层 + `production_task_bindings.task_id` | **不可抄** |
| 7 | 展示编号定位 | `Number/SegmentIndex` 0-based UI+1 | `source_order_1_based` + `targetId/targetName/clipNumber/shotNumber/shotInClip` 三选一互斥（`production-numbering.ts:62-87`） | **纯格式差异（可换算）**；名称定位本地独有，不可回抄 |

### 6.2 B 组 · 时长单位与真值（8–15）

| # | 维度 | 影策证据 | 本地证据 / 差异 | 判定 |
|---|---|---|---|---|
| 8 | 单镜时长 | `DramaShot.DurationMs` 毫秒 + `segmentClock(ms)`（`segment_prompt.go:138-149`） | `duration_frames` + `duration_seconds` 派生，fps 24 默认 | **纯格式差异（可换算）** |
| 9 | 秒值展示 | `secondsLabel(ms)` 四舍五入 0.1s | `framesToSec` 按制作稿 fps，废弃 f>100 启发式 | **纯格式差异** |
| 10 | 单镜上限多口径 | relaxed 3–6s / 情绪 8s / `fitDialogue` 60s | 同时存在 demand 6s、提示 5s、H3 硬 15s、编译 4–15s 四个上限 | **语义差异（需决策）**：不是同一真值 |
| 11 | 段时长 | `SnapVideoSeconds(DurationMs, profile.Durations)` | `storyboardShots.reduce(duration)` 帧求和 | **纯格式差异** |
| 12 | 实测时长校准 | `resource.DurationMs`→`seconds=ceil(ms/1000)`（`drama_segment_video.go:520-528`） | `media_files.duration_ms` 优先，帧/fps 兜底（`studio-version-duration.ts:1-24`） | **可抄（口径一致）** |
| 13 | **`durationMs` 陷阱** | `DramaTake.DurationMs`=视频时长 | `generation_logs.durationMs`=**生成耗时**；视频时长取 `outputs[].durationMs` 或帧数（`use-studio-data.ts:1531-1532`） | **不可抄（语义差异）** |
| 14 | **`publishedVersion` 陷阱** | 版本真值在 `DramaTake.Version` | `publishedVersion` 是制作稿发布计数，用于派生 stage | **不可抄（语义差异）** |
| 15 | 单段上限来源 | `profile.maxSeconds()` 随模型能力变 | 固定 15s 编译硬限、规划收紧 10s | **语义差异（需决策）** |

### 6.3 C 组 · 画幅/尺寸/分辨率（16–19）

| # | 维度 | 影策证据 | 本地证据 / 差异 | 判定 |
|---|---|---|---|---|
| 16 | 画幅真值 | `settings.AspectRatio`→`profile.screen()`→Size/Resolution，5 档（`drama_models.go:608-609,876-903`） | `videoAspectRatio` 正则 N:N + 节点/BASE 默认值兜底 | **纯格式差异**；影策按模型能力拒绝，本地按默认值兜底 |
| 17 | 分辨率派生 | 短边档位字符串直接下发 `Resolution` | 480p/720p/1080p→短边像素→megapixels→`estimateH3Dimensions`→size+resolution | **语义差异（需决策）** |
| 18 | 横竖固定标签 | `768p竖/768p横` + 方向解析（`drama_models.go:905-939`） | `canonicalH3AspectRatio` 归一化 9:16/16:9 | **纯格式差异** |
| 19 | 参考图画幅容差 | `dramaRatioTolerance=0.18`、按像素总量取 16 倍数、不退方图（`drama_models.go:611-619`） | ref2va 只按 aspectRatio+megapixels，无独立画幅/容差概念 | **无本地真值（不可抄）** |

### 6.4 D 组 · 提示词装配（20–27）

| # | 维度 | 影策证据 | 本地证据 / 差异 | 判定 |
|---|---|---|---|---|
| 20 | 六段式结构 | 中文【视觉与首帧】等 6 段（`segment_prompt.go:151-326`） | H3 六裸标题 subject_definitions / summary / retention_analysis / detailed_description / overall_soundscape / non_diegetic_music（`llm.ts:326-345`） | **语义差异**：都六段但信息结构不对等 |
| 21 | 引用语法 | `参考图N`、可 `@参考图1`，越界校验 | `<Picture N>/<Subject N>/...`，`alignPromptPictures` 做转换 | **纯格式差异（已有转换函数）** |
| 22 | `subject_definitions` | 无该段，外貌写在【角色与参考图】 | 每个追踪对象一行 `<Subject N>`，纯身份图不得单列 `<Picture N>` | **语义差异（真能力差异）** |
| 23 | 参考图说明 header | 运行时拼 `request.Header`（首帧/名字/锁定/声音），再加正文前 | `<Picture N>` 编译期固化，`remapPromptPicturesByBinding` 按身份重排 | **语义差异（需决策）** |
| 24 | 字符预算/自动精简 | `budget=PromptMaxChars-header-2`，目标×9/10，超限自动精简≤2 次，下限 300 | 只有 `ref2vaMaximumWords:2900` 诊断上限，无自动精简 | **无本地真值（不可抄）** |
| 25 | 风格/钩子注入 | Style/VisualRules/Language 进段头，Hook/Cliffhanger 进拆镜 | `buildChapterDemandPrompt` 写 stylePrompt/hook/cliffhanger/sceneHints | **可抄（已对齐）** |
| 26 | 字幕声明 vs 字幕轨 | 段提示词写「无字幕/画面不出现字幕」，字幕存 `SubtitleSRT` 并生成轨 | H3 正文无此句，字幕是剪映独立 text 轨 | **语义差异（需决策）** |
| 27 | `characterPromptBlocks` | 无对应概念 | 生成时刻输入快照历史字段，已迁 generation_logs | **不可抄（历史快照）** |

### 6.5 E 组 · 资产引用与绑定（28–33）

| # | 维度 | 影策证据 | 本地证据 / 差异 | 判定 |
|---|---|---|---|---|
| 28 | 段引用集合 | `ReferenceCastIDsJSON/ReferenceImagesJSON/AudioCastIDsJSON`（用户选择集合） | 从 shot.characters/scene_id/assetIds 派生 `deriveSegmentReferenceBindings` | **语义差异（需决策）** |
| 29 | **参考图顺序反转** | 按镜头出场、人物优先 | 固定 `[scene, character, prop]` 全局去重 | **语义差异**：`<Picture 1>` 指向不同对象，纯换 token 会错配 |
| 30 | 数量上限 | `MaxImages` 含首帧，`ReferenceLimit`≤20 | `MAX_H3_REFERENCE_IMAGES=9` 硬截断，但插件文档称 ref2va 不限 | **需核实本地真实上限** |
| 31 | Locked 硬约束 | `Locked` + 提交时「以图片为准」文字 | 无 locked 字段，靠 `provides/enabled` 区分 | **无本地真值（不可抄）** |
| 32 | 声音样本 | `VoiceProfileID/VoiceSampleResourceID`、`参考音频N`、尾帧段不混用 | `autoVoiceGroupIds/voiceOverrides/voiceReferenceNotes`、`role:source_audio` | **纯格式差异**；均仅 ref2va/reference_to_video 允许音频 |
| 33 | 造型章节范围 | `LookFromChapter/LookToChapter` | `resolveChapterLookMedia` 按 chapter_ids_json→index 选图 | **可抄（已抄）** |

### 6.6 F 组 · take / 版本 / adopt / restore（34–37）

| # | 维度 | 影策证据 | 本地证据 / 差异 | 判定 |
|---|---|---|---|---|
| 34 | 来源枚举 | `pipeline|upload|canvas` | 多一个 `restore` | **纯格式差异** |
| 35 | restore/adopt 数据形态 | `RestoreDramaSegmentTake{TakeID,ExpectedRevision}` 不新建版本不级联 | `select_director_result` + `restore_h3_output` + `adopt_director_fields`，同时写制作稿 revision 与画布 Clip | **语义差异（不可抄）** |
| 36 | 当前版本指针 | `VideoResourceID` + `Take.Current` | `clip.resultStorageKey/results[]/selectedResult` | **纯格式差异** |
| 37 | 失败/等待列 | `DramaJobView.Wait/VideoWait` 固定文案 | `tasks/generation_logs.params.waitReason` + `describeFailure`/`errorDetails` | **可抄（已有真值）** |

### 6.7 G 组 · 成片 / 续接（38–40）

| # | 维度 | 影策证据 | 本地证据 / 差异 | 判定 |
|---|---|---|---|---|
| 38 | 尾帧续接 | `TailFrameResourceID` + `FirstFrameResourceID/FirstFramePending` + `image_to_video`，段不带参考音频 | boundary `{from,to,tailFrame,motionContext}` + `tailFrameContinuation/Anchor`，尾帧与 Motion Context 互斥 | **语义差异（需决策）** |
| 39 | Motion Context | 只有尾帧一种衔接 | 独立 AV latent 传递 | **不可抄（影策无对应）** |
| 40 | 成片与过期 | `FinalResourceID` + `FinalStale`（任何段改动置 stale） | `finalResource.storageKey→media_files.duration_ms` 派生，`publishedVersion` 仅发布计数 | **语义差异（不可抄）** |

**小计**：40 条 = 纯格式差异（可换算）14 / 语义差异（需决策）21 / 无本地真值（不可抄）5。

---

## 7. 影策前端深挖 · 40 条独立差异（含对第 1 节的再次确认）

> 四个专项目均已复核：①造型小图条在制作台基础角色卡（本体也占一格），造型 tab 卡与素材库卡没有；②`形象就绪/形象待完善` 在素材库档案右栏，不在制作台设定右栏；③队列失败/等待是**同一个专属 span 内二选一**（:93-101，error 优先、wait 次之），不是两列——已逐行读源码纠正；④`videoWaitLabel` 在 `pages/projects/studio/segment-parts.tsx:17-20`，本地已移植且正则更宽。

### 7.1 卡片 / 造型 / 封面（5）

- **U01 角色卡信息层级**｜影策 `panels.tsx:269-276`：造型卡副标题=`父名 · imageStyleName||沿用作品风格`，本体卡=`role||aliases||description||—`；本地 `studio-cast-panel.tsx:1908-1910,1941-1945` 对齐。**已对齐**。
- **U02 素材库角色卡封面双层**｜影策 `asset-rich-cover.tsx:37-66`：`scale-125 object-cover opacity-45 blur-2xl` 底 + `object-contain p-2` 立绘 + 首字空态 + `voiceName` 声音胶囊；本地 `pages/assets/index.tsx:1255` 只有单层 `object-cover`。**可抄**（本地有 coverUrl/voiceName 真值）。
- **U03 素材库卡摘要/角标/试听条**｜影策 `asset-library-cards.tsx:75,112-114,190-205`、`asset-rich-cover.tsx:232-258` 试听条含拖动进度 + aria-valuetext；本地 `pages/assets/index.tsx` 无试听/方舟角标。**可抄（试听）/需核实（方舟角标依赖账号体系）**。
- **U04 多妆造管理**｜影策 `cast-looks.tsx:70-125`（`MAX_LOOKS`、造型名占位、五官沿用本体、重新生成需解锁确认）；本地 `studio-looks-panel.tsx` 等价。**已对齐**。
- **U05 造型章范围/状态**｜见本地 L14/L15；影策 `cast-looks.tsx:142-191` 每行有素材库/自定义图入口与状态文案，本地在右栏。**可抄（低价值）**。

### 7.2 状态文案 / 叠层 / 摘要（4）

- **U06 段卡失败原因内联**｜影策 `storyboard.tsx:95,127-135` 卡头 AlertCircle hover 给 promptError/videoError/warning；本地 `studio-detail-panel.tsx:3229` 等价。**已对齐**。
- **U07 段弹窗失败/等待块**｜影策 `segment-dialog.tsx:240-261`「视频已生成，后处理失败」+「重新处理只针对这条已生成的视频，不会重新生成或扣费。」；本地 `:4208-4218` 等价。**已对齐**。
- **U08 未附图原因**｜影策 `segment-parts.tsx:93-102` 七种原因文案，显示为 `未附图：${...}`；本地 `studio-detail-panel.tsx:472-501` 对齐。**已对齐**。
- **U09 画布角色卡就绪绿点**｜影策 `canvas-character-reference-node.tsx:44-95` `visualReady = metadata.characterVisualStatus === "ready"` + 右上绿点 + i18n「形象就绪/形象待完善」；本地无该字段与指示。**需核实**本地画布角色节点 metadata 是否落 `characterVisualStatus`。

### 7.3 Tab / 导航 / 阶段条（6）

- **U10 四主视图**｜影策 `detail.tsx:59,443-460` 制作/项目资产/待处理(红计数)/设置；本地 `index.tsx:115-118` 对齐。**已对齐**。
- **U11 项目资产二级分段**｜影策 `detail.tsx:503-511` 资产库/按集核查；本地 `studio-assets-tab.tsx` 有 audit 子视图。**已对齐**。
- **U12 剧集三 tab**｜影策 `detail.tsx:641-654` 剧本/分镜/成片；本地 `index.tsx:120-126` 对齐且多 5 个辅助 workspace。**已对齐**。
- **U13 资产四 tab + 四筛选**｜影策 `panels.tsx:82,152-157`；本地 `studio-cast-panel.tsx:1798` 对齐。**已对齐**。
- **U14 StagePips**｜影策 `drama-shared.tsx:9-14,117-160`（剧本/段提示词/视频/成片 + "提示词 3/8""已修改·待重新合成"）；本地 `index.tsx:440-500` 已移植。**已对齐**。
- **U15 顶部横幅组**｜影策 `detail.tsx:667-731` 暂停/剧本就绪/确认样片/样片等待/遇到问题横幅；本地 `studio-review-banner.ts` 等诚实化改写。**需核实**放行门语义（本地不伪装确认）。

### 7.4 队列 / 任务中心（4）

- **U16 队列统计与预算冻结**｜影策 `queue-bar.tsx:30-67`：运行中/排队/已完成/待重试+「全部重试」、预算 meter usage≥0.9 变 warn、`已用 X · 冻结 Y / Z 积分`；本地 `index.tsx:3264-3278` 只有 spent/limit，**无冻结 held**。**可抄（需后端 heldMicrocredits）**。
- **U17 队列筛选/空态**｜影策 `queue-bar.tsx:70-82,107-111`；本地 `index.tsx:3158-3167,3219-3223` 文案一致。**已对齐**。
- **U18 作业详情弹窗 AttemptCard**｜影策 `job-detail.tsx:67-244`（N 次/状态/stage、模型/积分、PARAM_LABEL、错误块带复制、提示词 details、文本/视频/图片结果）；本地 `index.tsx:3472-3630` 等价。**已对齐**。
- **U19 providerStage 直显**｜影策 `queue-bar.tsx:91`、`segment-parts.tsx:39-40` 显示渠道上游真实阶段；本地队列行无，段卡用 `upstreamStage`。**可抄（需后端透传）**。

### 7.5 段编辑弹窗（15）

- **U20 弹窗外壳**｜影策 AppModal `min(1360px, calc(100vw - 48px))`、不可点遮罩关闭；本地 Modal+自绘头。**需核实**（行为差异）。
- **U21 头部 eyebrow**｜影策 `segment-dialog.tsx:136-142`「第 N 集 · 第 M 段/总 · 镜头 X–Y」+「总时长 Xs」；本地 `:3518` 只显示「N 镜」。**可抄**（真值 cards[].shots.position 已有）。
- **U22 精修三模式**｜影策 `:145-159` previs「3D 导演台」/ timeline「动画时间轴」/ canvas「自由画布」；本地是普通 button 直开画布。**不可抄（previs/timeline 产品级新子系统）**；「自由画布」项可抄。
- **U23 主栏区块顺序**｜影策 Toolbar→ReferenceBoard→SegmentPrompt→SegmentReceipt→镜头列表；本地生成条/参考/回执/镜头/提示词。**需核实**（纯排版）。
- **U24 工具栏模型/时长/画幅/分辨率**｜影策 `:336-349` 有「本段换模型」标记；本地 `:3892-3909` 无。**可抄**。
- **U25 工具栏按钮与禁用提示**｜影策 `:350-386` 复制的是 `[request.header, videoPrompt].join("\n\n")`、五条 hint；本地有分开的「复制提交全文」按钮。**可抄（部分已对齐）**。
- **U26 生成依据回执**｜影策 `:391-440` ReceiptRow 固定行（实发 N/M 张、首帧来源、生成方式 `图生视频（上一段尾帧作首帧）`、时长、画面/声音 warn、模型、提示词状态）；本地 `:3555-3630` 后端聚合版。**已对齐**。
- **U27 设定名高亮**｜影策 `:442-459` `HighlightCast()` 按 castById 名字长度≥2 生成正则 `<mark>`；本地段弹窗无。**可抄**（改动点 `studio-detail-panel.tsx:3715-3735`）。
- **U28 镜头卡字段与操作**｜影策 `:462-571` 景别+运镜+转场、场景、画面、动作、运动、对白、对话/动作镜头 chip、0.0s–3.0s、「与小影讨论/插入/删除/编辑」；本地 `:3715-3770` 对齐。**已对齐**。
- **U29 镜头编辑表单**｜影策 `:770-851` 台词→说话人→时长(1–60 step .5)→景别/运镜/转场三 Select→动作→起幅→原文引用；本地 `:1102-1240` 对齐。**已对齐**。
- **U30 参考图编号校验**｜影策 `/@?参考图\s*(\d+)/g` + 报错文案；本地 `<Picture N>` 口径。**需核实**（两套语法不能混用；见第 6 节 #21/#29）。
- **U31 提示词编辑器细节**｜影策 `:595-755` 尺寸 260/560、资产类型颜色图例、提交头 chips + 缩略图 Popover 放大、失焦保存提示与字数；本地 `:347-410` 有 rich 编辑与失焦保存，**缺前缀缩略图 Popover 与字节计数**。**可抄（部分已对齐）**。
- **U32 参考资产面板**｜影策 `segment-references.tsx:36-436`（标题「本段资产·N 项·随请求发送 M 张」、项目资产/素材库/上传/按集核查、缩略图条、首帧说明、顺序上下移、二级搜索菜单）；本地 `:3796-3855` 大致对齐。**已对齐（形态）**。
- **U33 音色开关**｜影策 `segment-references.tsx:152-172,219-245`（音色开/关、CastVoicePreview、恢复自动音色、保存音色选择）；本地 `:3909` reference-policy details。**可抄（需核实音色真值字段）**。
- **U34 TakeList 版本记录**｜影策 `take-list.tsx:14,28-135` V{version}+来源胶囊+时长/模型+相对时间、仅预览不切换、`设为当前` Popconfirm 文案；本地 `:4240-4298` 对齐。**已对齐**。

### 7.6 分镜页 / 资产 / 成片（6）

- **U35 段卡封面优先尾帧**｜影策 `storyboard.tsx:53-58,139-153`；本地 `:3192-3220` 对齐。**已对齐**。
- **U36 镜头预览数量**｜影策 `SHOT_PREVIEW=3` + 「还有 N 镜」；本地 `:3332-3350` 对齐。**已对齐**。
- **U37 批量选择与快捷键**｜影策 `storyboard.tsx:296-344`（⌘A/Esc/J/K/方向/Shift/X/空格/Enter + 批量工具条 + 快捷键提示条）；本地 `:3050-3100` 对齐。**已对齐**。
- **U38 资产门控横幅**｜影策 `panels.tsx:229-240`「参考图还没有生成…」+「生成全部参考图」；本地 `studio-cast-panel.tsx:984` 对齐。**已对齐**。
- **U39 素材档案结构化字段**｜影策 `asset-library-panels.tsx:183-194` `CHARACTER_PROFILE_FIELDS` 10 项（剧情身份/外貌特征/体型姿态/服装造型/性格气质/标志道具/一致性要求/语言口音/声音年龄感/音色气质）+ `<dl>` 展示；本地 `pages/assets/index.tsx:1365-1372` 只有声音名+描述。**可抄（部分字段本地无存储）**。
- **U40 成片胶片条与 3D 导演台**｜影策 `final-view.tsx:11-122` 胶片条按实测 videoSeconds 点击跳转 + finalStale 提示 + 合成/下载/剪映；本地 `:4484` 对齐。**已对齐**。previs（`previs-modes.ts:35-37` 摆场/动画、`canvas-previs-workbench.tsx` 2061 行）**不可抄**。

**小计**：40 条 = 已对齐约 20 / 可抄约 11 / 不可抄 1（previs/timeline 含 U22）/ 需核实约 8。

---

## 8. 本地后端深挖 · 85 条（含多处基线过时校正）

> **基线校正**：`finalResourceId`/`final_stale`、`prompts`/`assets` 阶段、真审批闸门、字幕轨、剪映导出在当前源码**均已实现**；`finalResource.stale` 字段存在但**全仓无翻 true 链路**，真判定靠 `inputOutdated` + 时间对账。waitReason 有**两套独立系统**：渠道排队写 `params.waitReason`（落库、ICBR1 压缩、拿槽位即清空），流水线闸文案只在 `status()` 现算不落库。

### 8.1 A 组 · 阶段机 / 队列 / job / 幂等 / 并发 / pause / 事件日志（21）

- **A1 八段枚举**｜`pipeline.ts:167`：queued/script/assets/prompts/review/video/render/done（比影策多 assets、prompts 两段）。**可抄（超集）**。
- **A2 只 5 类 job**｜`pipeline.ts:170-181`，review 是闸门不建作业。**可抄**。
- **A3 严格依赖图**｜`STAGE_REQUIRES`（:184-190）、`plan()` :1196、`jobAllowed()` :1249-1253 只认上游 succeeded。**可抄**（正是基线根因 1 的修复）。
- **A4 调度常量**｜`pipeline.ts:73-93`：TICK 3s、LEASE 2min、HTTP 600s、TASK 1h、STALE_JOB 45min、POLL 1.2s、DEFAULT_POOL 4、GLOBAL 16、MAX_JOBS/TICK 32、MAX_ATTEMPTS 3/6。**可抄**。
- **A5 阶段卡死墙钟**｜`STAGE_STALL_MS`（:197-204）script/assets 18min、prompts 20min、video 60min、render 40min，超时抛 `JOB_STALLED`。**可抄（本地增强）**。
- **A6 幂等入队**｜`pipeline-store.ts:124-134` dedupe_key 命中即 false。**可抄**。
- **A7 原子领取**｜`pipeline-store.ts:137-159` CAS `WHERE status='queued'`，迟到写不复活。**可抄**。
- **A8 四池口径差异**｜`POOL_OF_KIND`（:206-212）assets 归 text 池，图片并发在 job 内独立 worker；影策是 text/image/video/render 四池。**需核实**（计数口径不同）。
- **A9 dispatch 选型修复**｜`pipeline.ts:1225,1232` `queued.find(jobAllowed && pool<limit)` + `claimById`，priority 早阶段值大。**可抄（已修基线卡死坑）**。
- **A10 闸门四层**｜`pipeline.ts:1238-1262`：budgetHeld / retryAt / 上游 succeeded / needsReview·mediaHeld。**可抄**。
- **A11 硬上限熔断**｜`pipeline.ts:1269-1279` attempt>6 抛 `ATTEMPT_LIMIT_EXCEEDED`。**可抄（增强）**。
- **A12 runToken 迟到防护**｜`pipeline.ts:1282-1283,1304,1320,1358`。**可抄（增强）**。
- **A13 失败三分支**｜`DEPENDENCY_NOT_READY_CODES`（:109-116）不消耗 attempt 且 30s 重试；`RESOURCE_BUSY_PATTERN`（:124）熔断；其余 requeue。**可抄（增强）**。
- **A14 退避**｜`pipeline.ts:1397-1401`：5s / 30s / 2min。**可抄**。
- **A15 重启对账**｜`pipeline.ts:1368-1395` running job 查 `/tasks/:id` 终态集合并重排。**可抄（增强）**。
- **A16 事件日志表**｜`database-schema.ts:803-812` + `pipeline-store.ts:357-364`（1000 字截断、倒序 100）。**可抄**。
- **A17 pause/resume 真语义**｜`pipeline.ts:2871-2885` 不取消已派发任务；`assertNotPaused()`（:2921）是 no-op。**可抄**。
- **A18 审批持久化**｜`pipeline-store.ts:107-121`、`pipeline.ts:2811-2824,2843-2855`，真值是制作稿 `reviewApproval.approvedAt`，每 60s 对账。**可抄**。
- **A19 三级重试**｜`pipeline.ts:2935-2986`：retryFailed / retryJobManually / cancelJobManually；render 有 recoveryStorageKey 时不重合成。**可抄（增强）**。
- **A20 作业真值投影**｜`pipeline.ts:3011-3071`：jobs[] 含 durationMs/runtimeTaskId/attempts/retryExhausted/waitReason。**可抄**。
- **A21 按集原子重置**｜`pipeline-store.ts:274-305`、`pipeline.ts:2382-2423` rescript。**可抄**。

### 8.2 B 组 · 每阶段后端能力（21）

- **B1 script 真链**｜`pipeline.ts:1451-1474` script-proposal + :1497-1501 synopsis/fullPlot 分离。**可抄**。
- **B2 章节真值**｜`pipeline.ts:1483-1495` 只读 chapters，失败不回退整份 sourceScript（防跨集复制）。**可抄（修复）**。
- **B3 拆镜 LLM + 严格解析**｜`:1575-1605` buildChapterDemandPrompt + parseChapterDemand 拒绝假分镜；`:1646-1665` planChapterStoryboard。**可抄**。
- **B4 技能/长期规则注入**｜`:990-1001` slug 兜底 drama-01/02/05/06；`:1449/1569/1820/2123` learnedRulesCompact。**需核实**（生态不同）。
- **B5 重拆镜原子写回**｜`:1666-1697` 同批 unshift 清空 director + replace storyboard，整批 CAS。**可抄**。
- **B6 script 画布同步**｜`:2613-2626` ensure→publish→sync-clips（allowBlocked/allowEmptySegment）。**可抄（本地架构）**。
- **B7 assets 真能力**｜`:1717-2033`：计划复用、LLM 兜底提取、跨集身份归一、create_manual_director_asset 建档、真实出图、幂等跳过。**可抄（基线核心缺口已补齐）**。
- **B8 参考图提示词方案**｜`:1940-1961` view_layout→asset-spec 模板变量与来源日志。**可抄**。
- **B9 声线共享回写**｜`:1967-1994` characterVoiceDescription。**可抄（增强）**。
- **B10 prompts 真 LLM 撰写**｜`:2275-2283` buildSegmentWriterPrompt(outputFormat:"h3-six-section") + cleanWrittenPrompt + condensePromptToLimit（≤3 次）。**可抄（基线 P1 已落地）**。
- **B11 提示词写回唯一入口**｜`:2317-2341` update_h3_segment patch + expectedRevision CAS，真值在 H3 段不是 artifacts.prompt。**可抄**。
- **B12 video 多节点遍历**｜`:2467-2538` 过滤所有含 segments 的 H3 节点 + h3-run runFromCurrent/skipCompleted。**可抄（本地架构）**。
- **B13 剧目级画幅下发**｜`:2424-2464` dry_run 实测 `params_ignored=['aspectRatio','megapixels']`，改下发 width/height。**可抄（实证）**。
- **B14 render 真调用**｜`:2542-2607` video-concat → waitTask → 写 finalResource。**可抄**。
- **B15 video-concat 真实现**｜`server/agent-runtime-routes.ts:17-30`。**可抄**。
- **B16 文本生成真调用**｜`:2635-2675` mode:text + yieldTextPoolWhile。**可抄（增强）**。
- **B17 5 类 job 都有实现**｜`:1405-1423` execute switch，无「只有路由没实现」。**可抄**。
- **B18 MCP 侧能力**｜`mcp.ts:535,543-564` + `studio-tools.ts:19-36` 6 个 studio 工具（pipeline_status/control/rescript/restyle_impact/apply/legacy_clips）。**可抄（本地超集）**。
- **B19 MCP 缺口**｜`mcp.ts` 无 jianying/final-recompose/segment-state 工具，仅 HTTP 可用。**需核实**（能力暴露差）。
- **B20 项目级草稿路由不存在**｜`drama-planning-routes.ts` 无 GET/PUT draft；草稿真值在 episode_productions.draft_json。**不可抄（有意为之）**。
- **B21 Hermes 实验驱动**｜`hermes-authoring.ts:17-20` 硬编码 ALLOWED_DRAMA_IDS 单一剧目。**不可抄（实验范围）**。

### 8.3 C 组 · waitReason / 失败原因链（13）

- **C1 渠道排队唯一模板**｜`channel-slot.ts:20-25`。**可抄**。
- **C2 写入点**｜`channel-slot.ts:31-60,70-100`，统一一处、无散落写点。**可抄**。
- **C3 dispatcher 注入**｜text :189/234、image :263/431、video :153/236、audio :74/94；`h3-runner.ts:788` 只有 taskId 无 logId（H3 段排队不写 generation_logs）。**可抄（记差异）**。
- **C4 存储与压缩**｜`database-schema.ts:264-288,550-561`、`json-storage.ts:5-42` ICBR1 Brotli，≥1024 字节才压缩；读取必须 `storedJsonText()`。**可抄**。
- **C5 清空时机**｜`channel-slot.ts:58,96` 拿槽位后、执行前写空串；空串是真实清空态。**可抄**。
- **C6 读取①顶层**｜`server.ts:2141-2152` summary 裁剪前提顶层 waitReason。**可抄**。
- **C7 读取②segment state**｜`drama-production-routes.ts:85-94,151-175,42-53` 兼容明文 JSON 与 Brotli；只读副本不改 draft。**可抄（增强）**。
- **C8 读取③优先级**｜`segment-state.ts:299-303` 段级渠道真值优先、集级 job/run 兜底；`:248-272` 防集级话术冒充段级真因。**可抄**。
- **C9 流水线闸文案（第二套）**｜`pipeline.ts:3109-3125`（投影 `:3184`）：`等待上游：${required}` / `等待重试` / `等待审阅` / `等待媒体放行`；只在 status() 现算，不落库。**可抄**。
- **C10 测试夹具文案**｜`segment-state-route.test.ts:59,78`「等待 assets 阶段完成」等**仅测试注入，生产代码不产出**。**不可抄（会造假真值）**。
- **C11 失败序列化**｜`h3-runner.ts:1865-1902` describeFailure（[object Object] 等）；`engine-client.ts:12` 措辞略异。**可抄**。
- **C12 失败分类**｜`h3-runner.ts:1920-1927` 六类 classifyH3Failure；`text-dispatcher.ts:606-609` 渠道连接失败三模板。**可抄**。
- **C13 失败写入追溯**｜`pipeline-store.ts:188-221` error 截 2000 字 + appendAttempt 留 20 条，requeue 不丢失败原因。**可抄**。

### 8.4 D 组 · finalResource / final_stale（8）

- **D1 真值位置**｜`final-composer.ts:14,26-29` `workflow.finalResource`，不是独立列。**可抄**。
- **D2 两处写入**｜`pipeline.ts:2593-2596`、`final-composer.ts:230-234` set_director_workflow，零 schema 变更。**可抄**。
- **D3 stale 真相**｜`final-composer.ts:31-49` `stale` 只在合成当时写 false，**全仓无翻 true 链路**；真判定 = inputOutdated 或 generation_log 时间 > final.at+1000ms。**可抄（关键纠偏）**。
- **D4 逐段视频收集**｜`:53-69` 当前 storageKey 优先，results[] 倒序兜底，Set 去重（防同段重复进 concat）。**可抄**。
- **D5 render 准入**｜`:76-98` + `pipeline.ts:2566-2568` `RENDER_SEGMENTS_NOT_READY: 本集 N 段中 M 段未出片、K 段已过期`。**可抄**。
- **D6 自动重合成**｜`index.ts:280-304` 订阅 task.completed（kind canvas-h3-run/canvas-video）→ `recomposeIfStale`；clientTaskId 用 videosFingerprint sha256 前 16 位去重。**可抄（超集）**。
- **D7 成片时长真值**｜`production.ts:3486-3507` finalResource.storageKey→media_files.duration_ms。**可抄**。
- **D8 render 恢复点**｜`pipeline.ts:2586-2589`、`pipeline-store.ts:347-354`，避免二次烧算力。**可抄（增强）**。

### 8.5 E 组 · take / adopt / restore / legacy / segment state（8）

- **E1 逐 clip 版本表**｜`database-schema.ts:831-848` `clip_video_versions`，`clip-video-versions.ts:36-92` 捕获/upsert。**可抄（本地特有）**。
- **E2 快照无逐 clip 成片**｜`clip-video-versions.ts:4-9`：快照 h3 clip 只有 id/kind/targetId/prompt/sha256/…，唯一成片地址是整集 finalResource。**不可抄**（影策 take 语义无法从快照推导）。
- **E3 版本 restore**｜`production.ts:4313-4332` 保留 sharedReview 等运行态。**可抄**。
- **E4 adopt 真值**｜`production.ts:6243-6265`、`pipeline-asset-image.ts:189,342` 共享 adopt + writeThrough。**可抄**。
- **E5 legacy clips 只读**｜`studio-tools.ts:25,36`：不建归属、不提供设为当前。**不可抄（有意为之）**。
- **E6 归档视频恢复**｜`production.ts:3910,4766-4856,4934` 单独提交 restore_h3_output。**可抄（本地特有）**。
- **E7 段状态真值字段全集**｜`drama-production-routes.ts:42-53,58-83,132-145`。**可抄**。
- **E8 segment-state 派生不改库**｜`segment-state.ts:275-282` + 测试 :80-82。**可抄**。

### 8.6 F 组 · 尾帧 / 参考图 / 字幕 / 剪映（9）

- **F1 尾帧是软参考**｜`h3-runner.ts:1783-1805` role=`motion_reference`、返回 `taskMode:"ref2va"`，注释「A reference image is not a forced first/last keyframe」；影策是 `image_to_video` 硬首帧。**不可抄（需 H3 引擎改造）**。
- **F2 尾帧 prompt 注入**｜`h3-runner.ts:2024-2033` 英文 H3 提示三处注入，语义等价但语境不同。**不可抄直用**。
- **F3 开关真值**｜`pipeline.ts:2085-2092,2322-2326`（source.boundaries 挂在 from，下一段按 to 消费）+ `h3-runner.ts:1808-1826`。**可抄**。
- **F4 编译期尾帧锚点**｜`clip-inputs.ts:782-795` `role:"continuity_anchor"`。**可抄**。
- **F5 参考图绑定派生**｜`segment-reference-bindings.ts:130-299`（CATEGORY_ORDER、上限 9、storageKey 去重、无真图跳过）。**可抄**。
- **F6 名字→ID 白名单**｜`hermes-reference-map.ts:41-78,103-121`，解决分镜早于建档时引用被丢弃。**可抄**。
- **F7 字幕轨真实现**｜`jianying-export.ts:448-592` 从 utterance_refs 投影 SRT，不是语音识别。**可抄（纠正基线）**。
- **F8 剪映导出真实现**｜`jianying-export.ts:224-363,615-806` + 路由 `drama-production-routes.ts:474-511`。**可抄（本地超集）**。
- **F9 分镜格是派生视图**｜`storyboard-track.ts:3-13,33-97,173-184`，唯一 owner 是制作稿 shot.keyframes[]。**可抄（增强）**。

### 8.7 G 组 · 反向差异（本地有、影策无，5）

- **G1 全自动编排器**｜`pipeline.ts:813` + 13 条路由 + runToken/stall/熔断。**不可抄给影策（方向相反）**。
- **G2 预算闸门**｜`pipeline.ts:539-566,968-983` 达限自动 pause。**本地超集**。
- **G3 资源占用熔断 + 长期规则注入**｜`pipeline.ts:124,1340-1346,1449...`。**本地超集**。
- **G4 生产任务占用绑定表**｜`database-schema.ts:453-459`、`native-generation.ts:131-218` 防 H3_CLIP_OCCUPIED 累加到硬上限。**不可抄给影策**。
- **G5 幂等回执 + CAS 体系**｜`production-runner.ts:74,660,727,868`、`project-ops.ts:274`。**本地超集**。

**真实文案清单（去重）**：①`渠道并发已满（文本|图片|视频|音频 · 并发 N，前面还有 M 个）`；②`等待上游：script|assets|prompts|video`；③`等待重试`；④`等待审阅`；⑤`等待媒体放行`；⑥`引擎错误对象未能解析（[object Object]）；请查引擎 :8300 / ComfyUI :8188 日志确认真实失败原因`（另一版措辞）；⑦`未知错误`/`未知错误（${name}）`；⑧`无法连接文本模型渠道（${target}）：TLS 握手失败…`；⑨审批 `样片完成后才能确认样片`、`所有剧情段视频提示词就绪后才能确认`；⑩`JOB_STALLED`/`ATTEMPT_LIMIT_EXCEEDED`/`RESOURCE_BUSY_CIRCUIT`/`PIPELINE_MODEL_MISSING`/`RENDER_NO_VIDEO`/`RENDER_SEGMENTS_NOT_READY`。**「等待 assets 阶段完成」「渠道排队中」等只见于测试夹具，不是生产文案。**

**小计**：85 条 = 可抄 66 / 不可抄 13 / 需核实 6。

---

## 9. 截图 + 代码交叉核查 · 36 条（含对第 4/7 节的纠错）

> 截图：`yingce-*.png`、`ours-*.png`、`probe-*.png`、`epaudit-*.png`、`audit-yingce-filter.png`。`solid_zoom.png`/`hole_zoom.png`/`options_zoom.png` 是抽象几何示意图，**不是 UI 截图**，不参与判定。波形条是设定图烘焙内容（影策 `cast-voice.tsx:68-84` 无波形组件），不是 UI 差异。

### 9.1 明细（截图 → 代码 → 判定）

| # | 截图证据 | 代码证据（影策 / 本地） | 差异 | 判定 |
|---|---|---|---|---|
| V01 | 影策崇良卡 4 格大图 + 小造型条；本地崇良卡大图 + 2 缩略 | `panels.tsx:245,278-286` / `studio-cast-panel.tsx:1916,1951-1965` | 两处图两侧都有 | **已对齐，不可抄** |
| V02 | 影策造型 tab 卡只有一张图 | `panels.tsx:149,278`（parentId 卡不满足 switcher 条件） | 造型 tab 本来一处图 | **不可抄** |
| V03 | 影策封面 4 格 + 蓝波形 | `cast-voice.tsx:68-84` / `studio-cast-panel.tsx:1901-1904` 注释 | 素材烘焙，不是拼图 UI | **不可抄** |
| V04 | 点缩略图右栏形态 | `panels.tsx:281 onFocus` / `studio-cast-panel.tsx:1001-1007`、`studio-looks-panel.tsx:1145-1156` | 影策进可编辑 CastEditor，本地进 StudioLooksPanel | **需核实** |
| V05 | 影策缩略条约 8 张 vs 本地 2 张 | `panels.tsx:280 [item,...looks]` / `studio-cast-panel.tsx:940 .slice(1)` | 影策含本体首图，本地剔除 | **需核实（倾向可抄细节）** |
| V06 | 缩略图视觉一致 | `MediaThumb resourceId` / `<img src=asCardThumb>` | 授权签名 vs 直链 | **不可抄** |
| V07 | 影策副标题「崇良 · 沿用作品风格」 | `panels.tsx:272-274` / `studio-cast-panel.tsx:1907-1910` | 角色/造型副标题口径 | **可抄（字段已对齐）** |
| V08 | 两侧「无音频」；有音频时文案 | `cast-voice.tsx:82` / `studio-cast-panel.tsx:1979,1985` | 试听文案不同 | **可抄** |
| V09 | 右栏 hero 三句叠层 | `panels.tsx:436-448` / `studio-cast-panel.tsx:2012-2026` | 完全一致 | **已对齐** |
| V10 | 卡片失败遮罩 | `panels.tsx:254-255`「更新中…」/ `studio-cast-panel.tsx:1930`「生成中…」 | 一词之差 | **可抄** |
| V11 | 影策全局资产库角色摘要 | `asset-rich-cover.tsx:68-73`、`asset-library-panels.tsx:234` / 本地零命中 | 缺 visualStatus + 摘要文案 | **可抄** |
| V12 | 影策角色封面模糊底 + voiceName 胶囊 | `asset-rich-cover.tsx:37-65` | 资产库封面形态缺失 | **需核实** |
| V13 | 影策 `Character · vN` | `asset-library-panels.tsx:218` / 本地资产页无 | 版本号显示缺失 | **可抄** |
| V14 | 影策右栏 380px vs 本地 320px | `drama.css:1883-1915` / `studio-cast-panel.tsx:1865` | 1024–1280 差 60px，且本地无堆叠断点 | **需核实** |
| V15 | 资产子 tab 2 vs 3 | `detail.tsx:503-511` / `studio-assets-tab.tsx:830-831` | 本地多版本记录与对比 | **不可抄（本地扩展）** |
| V16 | 本地顶栏新建/选剧集/提取设定 | 影策 `detail.tsx:414-497` 无 | 本地特有入口 | **不可抄** |
| V17 | 资产包菜单 2 vs 4 项 | `detail.tsx:467-470` / `index.tsx:2166-2173` | 多交付包/剪映草稿 | **不可抄** |
| V18 | 本地「…」更多菜单 | `index.tsx:2176-2192` | 全自动/重试/工具子菜单 | **不可抄** |
| V19 | 核查页本地多「刷新」 | `studio-assets-tab.tsx:309-312` / `project-asset-audit.tsx:160-173` | 手动刷新入口 | **不可抄** |
| V20 | 队列提示「请求详情 vs 作业详情」 | `queue-bar.tsx:82` / `index.tsx:3167` | 一词之差 | **可抄** |
| V21 | 队列错误/等待展示 | `queue-bar.tsx:93-101` / `index.tsx:3179-3210` | 影策专属 span（互斥），本地并入状态；能力均已具备 | **不可抄（已补齐）** |
| V22 | 等待话术来源不同 | `drama.ts:282-283`（DramaJob.wait）/ `channel-slot.ts:24`、`pipeline.ts:2998` | 两套口径 | **需核实** |
| V23 | 队列花费列 | `queue-bar.tsx:103` 真积分 / `index.tsx:3214` 固定「—」 | 后端无按作业计费字段 | **需核实** |
| V24 | 队列类型标签 | `job-detail.tsx:11-20`（8 种）/ `index.tsx:329-337` | kind 枚举不同 | **不可抄（数据模型）** |
| V25 | 队列详情弹窗 | `job-detail.tsx:105-135` / `index.tsx:3493-3511` | 本地多排队原因/作业标识/尝试次数 | **不可抄（本地扩展）** |
| V26 | 资产筛选空态 | `panels.tsx:295-299` / `studio-cast-panel.tsx:1861,1897` | 文案不同 | **可抄** |
| V27 | 核查页空态 | `project-asset-audit.tsx:245` / `studio-assets-tab.tsx:403-405` | 空态副文案/清除按钮 | **可抄** |
| V28 | 参考图横幅 | `panels.tsx:229-239`「生成全部参考图」/ `studio-cast-panel.tsx:1870-1884`「一键准备全部参考图」 | 按钮与说明文案 | **可抄** |
| V29 | 阶段 pips 4 段 | `drama-shared.tsx:9-14` / `index.tsx:440-446` | 完全一致 | **已对齐** |
| V30 | 阶段文案 | `drama-shared.tsx:18-26`（7 态）/ `index.tsx:454-468` | 本地缺等待审阅/合成成片 | **可抄** |
| V31 | 段卡状态 | `segment-parts.tsx:42-43` / `studio-detail-panel.tsx:579-584` | 本地多「（输入已更改）」 | **可抄** |
| V32 | 段卡生成依据 chips | `segment-parts.tsx:109-117` / `studio-detail-panel.tsx:3249-3282` | 已对齐 | **不可抄** |
| V33 | 暂停横幅 | `detail.tsx:672-675` / `index.tsx:2849-2851` | 基本一致 | **不可抄** |
| V34 | 队列筛选/空态 | `queue-bar.tsx:71-81,110` / `index.tsx:3160-3167,3221` | 已对齐 | **不可抄** |
| V35 | 核查页 issue 徽章 | `project-asset-audit.tsx:18,51` / `studio-assets-tab.tsx` | 同口径 | **不可抄** |
| V36 | 顶部已用积分/统计 | `queue-bar.tsx:33-66` / `index.tsx:3229-3279` | 本地口径更宽 | **不可抄** |

### 9.2 截图侧两个最重要的更正

1. 影策角色卡**确实有**小造型缩略图（`panels.tsx:278-286`），「只有一处图」只成立于造型 tab 与素材库卡；早期看图判断不成立。
2. 本地队列行**现在已显示** `waitReason`（`index.tsx:3179-3210`），来源是 Backend `generation_logs.params.waitReason` 提顶层的真实文案，不是编造；影策是 `DramaJob.wait`，两套话术不同但能力对齐。

---

## 10. 冲突裁决、去重原则与最终统计

### 10.1 并行报告之间的冲突裁决（已逐条回源码确认）

| 冲突 | 裁决 | 证据 |
|---|---|---|
| 影策队列错误/等待是「两独立列」还是「一个 span 二选一」 | **一个 span 二选一**（`is-wait` 修饰）；本地则并入 statusText | `queue-bar.tsx:93-101` 逐行读取 |
| `characterAssetSummary` 影策有没有 | **有，但在全局资产库角色详情/卡片摘要，不在短剧制作台右栏** | `asset-rich-cover.tsx:68-72`、`asset-library-panels.tsx:222-235` vs `studio/panels.tsx:425-458` |
| 「假按钮/假设置/publishedVersion 当成片」是否仍存在 | **已修复，不再是差异** | `index.tsx:2895-2904,1182-1185,2876-2885,2517-2528`；`use-studio-data.ts:433-439`；`studio-detail-panel.tsx:4399-4412` |
| 本地是否无 finalResource / final_stale / 字幕轨 / 剪映导出 | **均已实现**；但 `finalResource.stale` 全仓无翻 true 链路，真判定靠时间对账 | `final-composer.ts:14,26-49,230-234`、`jianying-export.ts:448-806`、`pipeline.ts:2593-2596` |
| waitReason 是不是一套系统 | **两套**：渠道排队落库 params（ICBR1，拿槽位清空）；流水线闸文案只在 status() 现算 | `channel-slot.ts:31-60`、`pipeline.ts:3109-3125` |
| 「等待 assets 阶段完成」是不是生产文案 | **不是，仅测试夹具** | `segment-state-route.test.ts:59,78` vs `pipeline.ts` 真实文案清单 |
| 132 运镜 / 双时长是影策能力吗 | **不是，均本地独有或规则相反** | 影策 `continuity-rules.md` 全文无 132；`即梦视频生成模式与提示词规格.md:92` 要求写秒不写帧 |
| 契约报告称 41 条 / UI 报告称 42 条 | 正文实际只列到 40，**按 40 条计** | 各报告正文编号核对 |

### 10.2 去重原则

同一差异被多路报告命中时，按「**一处主条目 + 其他批次作证据索引**」计数，不重复计入统计。典型合并：队列列（L03/U16-U19/FOCUS-3/V20-V23）、造型条（L01/U01/V01-V05）、形象摘要（L02/FOCUS-2/V11-V13）、尾帧（D41/F1/V38）、参考图顺序（#21/#29/U30）、final_stale（L17/D50-D51/D3/D6）。

### 10.3 各批次自报体量（未严格去重，仅作研究深度证据）

| 批次 | 条目 | 可抄 | 不可抄（含已对齐/反向） | 需核实 |
|---|---:|---:|---:|---:|
| §1 用户点名专项 | 3 | 2 | 1 | 0 |
| §3 影策后端 | 65 | 55 | 4 | 6 |
| §4 本地前端 | 20 | 9 | 6 | 5 |
| §5 技能 SOP | 34 | 6 | 22 | 6 |
| §6 数据契约 | 40 | 14 | 5 | 21 |
| §7 影策前端 | 40 | 11 | 21 | 8 |
| §8 本地后端 | 85 | 66 | 13 | 6 |
| §9 截图交叉 | 36 | 11 | 19 | 6 |
| **合计** | **323** | **174** | **91** | **58** |

> 严格去重后独立差异约 **200–230 条**（各批次对同一能力重复命中较多）。判定总数不是「要做的事」，而是「研究覆盖面」；真正可执行项见 10.4/10.5。

### 10.4 可抄清单（按性价比排序，去掉已实现项）

**A. 零后端、纯文案/纯呈现（立刻可做）**
1. 卡片失败遮罩「更新中…」→「生成中…」（V10）；队列提示「作业详情」→「请求详情」（V20）。
2. 资产筛选/核查页空态文案对齐（V26/V27）；参考图横幅「一键准备全部参考图」→「生成全部参考图」或并列（V28）。
3. 阶段文案补「等待审阅 / 合成成片」（V30，仅当真值存在时显示，不可造）。
4. 队列时间格式 HH:MM:SS（L11）；有音频时试听文案（V08）；角色/造型副标题口径（V07）。
5. 素材库角色摘要 `形象就绪/形象待完善/未绑定声音` + `Character · vN`（V11/V13，可由角色是否有主图 + voiceName 派生，**先确认目标页面**）。
6. 素材库角色封面「模糊底 + object-contain + 首字空态 + 声音胶囊」（V12/U02）；音频试听拖动条（U03）。
7. 段弹窗 eyebrow「第 N 集 · 第 M 段 · 镜头 X–Y」+ 总时长（U21）；设定名 `<mark>` 高亮（U27）；「本段换模型」标记（U24）。

**B. 需后端小字段/透传（中等代价）**
8. 队列专属错误/等待槽 + `providerStage` 显示（L03/U19）；预算「冻结 held」（U16）、按作业花费 `costMicrocredits`（V23）。
9. 造型缩略条含本体首图（V05，需产品确认，本地当前有意 `slice(1)`）；缩略图点击目标面板形态（V04）。
10. 参考图编号/顺序口径统一（第 6 节 #21/#29/U30）——**不可只做 token 换算**，人物优先与场景优先会让 `<Picture 1>` 指向不同对象。
11. 技能注入从 1900 字摘要扩为可按阶段全文（第 5 节 #5，需预算验证）；Seedance 素材锁表「不继承列」、时序审计六律、连续性锁项筛选（#28/#29/#30）。

**C. 顺序/语义层（基线核心，本地当前已落地，列为「保持」而非「待做」）**
12. 资产先行建档 + LLM 段提示词 + 真放行门 + 成片落库（D29 / D23-D26 / D37-D39 / D50-D52）；本地已由 `pipeline.ts` 五阶段作业实现（§8 B7/B10/A18/D2），不要把旧基线当待办重做。

#### 10.4 执行状态（2026-11-28 更新）

- **已改（A 组）**：①卡片遮罩「生成中…」→ 影策口径「更新中…」（无图只留占位）；队列提示「作业详情」→「请求详情」；②资产筛选/核查空态文案对齐（参考图横幅按钮名**保留**「一键准备全部参考图」——本地动作只准备生成节点、不直接出图，改名会造假）；③阶段文案「等待审阅/合成成片」只在流水线真有 review/render 作业时显示（`headStageLabel` 增真值 hint）；④队列时间改 HH:MM:SS / MM-DD HH:MM；试听文案「有音频 · 试听/暂停试听」；角色卡副标题回退别名/描述；⑥素材库角色卡形象/声音摘要、模糊底+object-contain 封面+首字空态+声音胶囊（i18n 已同步 zh-CN/en-US），版本 `Character · vN` 因本地无版本真值未做；原生 `<audio controls>` 已带拖动进度；⑦段弹窗镜头正文真名高亮 + 「本段换模型」标记（eyebrow 与总时长经核实**早已实现**）。
- **已改（B 组零后端部分）**：⑧队列第 4 列改为独立错误/等待槽（error 优先、wait 仅 queued 且有真 waitReason、其余留空），状态改由图标表达；`providerStage` / `heldMicrocredits` / `costMicrocredits` 因后端 status 不下发对应字段未做，花费列继续诚实显示「—」。
- **暂缓（需产品/真值决策，不造数据）**：⑨造型条是否补本体首图与点击目标面板形态；⑩参考图编号/顺序统一（人物优先 vs 场景优先，不可只换 token）；⑪技能全文注入（1900→16000 字需预算验证）与 Seedance 规则补入专有/第三方许可技能文档。⑫属「保持」不是待做。
- **验证**：web tsc 31 条基线错误不变、编辑文件零错误；定向 Node 测试在本沙箱 spawn 失败（EPERM），浏览器实测已写入 pending-test 中英文，CHANGELOG Unreleased 已记一条。

### 10.5 不可抄清单（抄了会变成假数据/空壳/破坏契约）

1. **previs 3D 导演台 / 动画时间轴**（U22/U40）：本地无 PrevisScene 模型与 3D 引擎，产品级新子系统。
2. **132 运镜索引、双时长规则**：本地独有 / 与影策规则相反，抄会破坏 `duration_frames` 合同与验收脚本。
3. **影策 ID 体系与 DramaTake 表语义**（第 6 节 #1-#6/#35）：本地段身份靠 `targetId→clip` 映射查日志，照抄会让 generation_logs 查询归零。
4. **服务端 4 池 / 跨副本 lease / 付费任务恢复 / ffmpeg 尾帧 worker**（D03/D05/D16/D45）：本地单进程 + 画布 H3 驱动，架构不同。
5. **硬首帧 `image_to_video`**（F1）：本地 role=`motion_reference` 软锚点，改真首帧需 H3 引擎改造，不是 UI 能补的。
6. **账号/计费/技能市场/方舟认证角标**：依赖影策账号体系，本地无真值。
7. **测试夹具里的等待文案**（C10）：「等待 assets 阶段完成」「渠道排队中」生产代码不产出，抄即造假。
8. **在制作台 CastEditor 右栏加形象摘要**：影策那里本来没有，只应加到全局资产库角色详情。
9. **本地已有的超集能力**（版本记录与对比、更多菜单、剪映导出、MCP studio 工具、任务级回执）：反向不可抄给影策。

### 10.6 需核实清单（必须先跑实证/确认口径）

> **深度说明已另文完成**：[10.6与剩余10.4-深度说明.md](<10.6与剩余10.4-深度说明.md>) 对下列 9 条与 10.4 剩余暂缓项逐条给出影策现状 / 本地现状 / 阻塞根因 / 方案代价 / file:line 证据。新增关键结论：9 张参考图是 H3 硬限且本地已对齐（`h3-data.ts` 的「不限」是过期 UI 逻辑）；airlock 只有文档、无编译器实现；技能有效截断是 `pipeline.ts:156-164` 的 1900 而非 `segment-writer.ts` 的 16000；流水线闸文案实际在 `pipeline.ts:3081-3102`（旧记录的 :2992-3009 有误）。

- 造型条本体首图、点击目标面板形态（V04/V05）
- `visualStatus` 摘要目标页面（制作台 or 全局资产库）
- `costMicrocredits` / `heldMicrocredits` / `providerStage` 后端是否可下发
- 本地 H3 参考图上限以哪处为准（9 硬截断 vs 插件文档不限）
- 影策 `segment_role:"airlock"` 气闸门是否要引入（需先对齐 duration_frames）
- 影策全文技能注入（16000 字）vs 本地 1900 字摘要的收益/成本
- 1024–1280 断点右栏宽度与堆叠行为
- 两套等待话术是否统一（DramaJob.wait vs channel/pipeline waitReason）
- MCP 侧 jianying/final-recompose/segment-state 工具是否暴露

---

## 11. 结论

- 研究覆盖：**8 批、323 条原始条目**，严格去重后约 200–230 条独立差异，每条均落到双方源码 file:line；用户点名的 3 个 UI 问题已用源码 + 截图双重核实（其中 2 个早期结论被纠正）。
- **形态层**基本对齐；**能力层**本地已从「画布手动分步」追到「五阶段真作业 + 成片落库 + 字幕/剪映」，基线报告多处过时。
- 真正剩下的可抄项以**文案/字段映射**为主（约 20 项高性价比），**不可抄项**集中在账号体系、服务端编排、3D 导演台、ID/take 数据模型与规则冲突，**需核实项**集中在真值字段是否下发与产品口径。
- 最重要的防坑：同名不同真值（`durationMs`、`publishedVersion`、`finalResource.stale`）、参考图编号体系反转、测试夹具文案不是生产文案。



