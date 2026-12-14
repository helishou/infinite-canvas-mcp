# 根治方案：结果由 Hermes 全权写回，backend 只探活标记

## 一、为什么前面五个方案都不对

前面五个方案（优雅重载、回执复用、进程分离、幂等化、混合）都在同一个错误框架里打转：**backend 派发任务后，必须等 Hermes 把结果返回给自己**。既然要等返回，就必然受制于"接收端会不会重载"，于是衍生出各种保活、复用、幂等的花招。

用户早在最初就点明了正确方向：让 Hermes 自己调用 MCP 回写，这边只探活会话，等回写完成就继续推进。真正的病根是——**backend 根本不该承担"接收并搬运结果"的职责**。答案已经在制作稿里了，backend 却还在等一条可能永远到不了的文本返回。

## 二、已查实的事实基础

1. `HERMES_WRITE_BACK` 提示词已存在（backend/src/index.ts），明确要求 Hermes 用 infinite-canvas MCP 读真值、写回 draft.director.source，不只在文本里描述结果。
2. 实测会话标题证明写回真的在发生："第10段 H3 r2v 提示词写回 draft.director.source"、"写回第4段MiniMax H3 r2v提示词"等，消息数 19-51，是完整执行过的回合。
3. 制作稿有 `production_source_lifecycle_events` 表，带 revision 字段，是天然的"写回完成"探活标记。
4. Hermes 是独立进程，重载不影响它；它把结果写进制作稿（持久化），不依赖 backend 的 ACP 连接是否还在。

## 三、方案设计

### 核心原则
把"结果真相源"从 backend 的内存/ACP 返回值，改为**制作稿本身（持久化）**。backend 派发后不再等文本返回，改为轮询制作稿的版本标记判断完成。

### 三态变简单了
- 制作稿版本前进（写回完成）→ job succeeded，推进下一阶段。
- 会话仍在跑、版本未动 → 等待，不重发。
- 会话异常终止、版本未动 → 重新派发。

三态判定全部基于持久化数据，重载前后完全一致。

### 具体流程
1. **派发**：backend 起 Hermes 会话，prompt 里带明确的完成标记（例如让 Hermes 写回后在制作稿写入一个约定的完成键，或写回后调用一个标记工具）。要求 Hermes 只管写回，文本返回可选。
2. **探活**：backend 的 job 轮询改为读 `production_source_lifecycle_events` / 制作稿 revision。版本达到预期即判定完成。
3. **恢复**：backend 重载后，recovery 不必 requeue 在途作业——直接查制作稿版本。写回了就标成功；没写回就看会话状态决定是否等待或重发。
4. **去掉的部分**：会话映射、recoverOutput、resultText 落盘、内容寻址键、幂等键——这些"如何把结果送回 backend"的机制全部不需要了，因为 backend 不再接收结果。

## 四、利弊分析

### 利
- **真根治**：结果在制作稿里，backend 重载完全不影响。不需要保活、复用、幂等、进程拆分。
- **大幅简化**：删掉这三天加的所有"结果回传"补丁，代码更干净，维护成本下降。
- **贴合用户原始意图**：让 Hermes 全权写回，backend 只探活。
- **省 token**：断连不再触发重跑，因为判定看的是制作稿而非文本返回。
- **不耦合 Hermes 内部**：不读 state.db，不用 recoverOutput 的私有结构。

### 弊 / 风险
- **完成标记要设计可靠**：需要一个明确的"这个任务写回完成"的信号。仅靠 revision 前进不够精确（别的操作也会推进版本）。方案：让 Hermes 写回时带一个任务专属标记（jobId 写进制作稿的约定字段或事件）。
- **写回失败的处理**：Hermes 写回失败时，版本不动，backend 需要区分"还在写"与"写失败"。靠会话状态 + 超时兜底。
- **改造面**：pipeline 的完成判定逻辑、Hermes 的写回 prompt、recovery 逻辑都要改。是一次结构改造，但比进程拆分小得多。
- **文本返回仍有其他用途**：某些链路（如分场大纲）可能仍需要文本做集间承接。这些链路可以保留文本返回，但它们是一次性任务、不参与流水线重跑，不受本问题影响。

## 五、验证标准
- 连续重载 backend 三次，在途写回任务不重复提交 LLM，制作稿最终版本正确。
- Hermes 会话数不再因重载而增长。
- token 消耗在重载场景下接近零。
- 三个阶段的完成判定全部基于制作稿版本，重载前后一致。

## 六、已定方案：C（专用 MCP 标记工具）

用户已选 C：新增轻量 MCP 工具 `production_mark_task_done`，Hermes 写回完成后调用它写进独立表，backend 轮询该表判定完成。

### 前提已验证
Hermes 会话可靠调用画布 MCP 工具（实测 tool 消息含 h3_get_clip / h3_get_node 且 success），故新增标记工具同样可靠。

### 精确实施步骤（六处改动）

1. **数据库**：新增表 `production_task_completion(job_id TEXT PRIMARY KEY, episode_id TEXT, stage TEXT, marked_at TEXT)`，写入 `database-schema.ts` 的迁移 DDL。backend 启动时建表。

2. **后端路由**：新增 `POST /drama/production/task-complete`，接收 `{jobId, episodeId, stage}`，upsert 到该表。放在 `server/drama-production-routes.ts`，与现有 production 路由同前缀。

3. **MCP 工具定义**（canvas-agent/src/drama/production-tools.ts）：
   - `productionToolSchemas` 加 `production_mark_task_done: identity.extend({ jobId: z.string().min(1), stage: z.enum([...]) }).strict()`。`identity` 已含 owner（episodeId 等）。
   - `executeProductionTool` 的 switch 加 `case "production_mark_task_done": return post(base + "/drama/production/task-complete", input)`。
   - `toolDescriptions` 加该工具说明（要求 Hermes 写回完成后调用）。
   - `productionToolNames` 由 `Object.keys(productionToolSchemas)` 自动包含，无需手改。

4. **Hermes 写回提示词**（backend/src/index.ts 的 HERMES_WRITE_BACK）：增加一条——"写回确认后，必须调用 production_mark_task_done 工具标记本任务完成，jobId 见任务描述"。派发时把 jobId 注入 prompt。

5. **pipeline 完成判定**（backend/src/drama/pipeline.ts）：
   - job 轮询/recover 改为先查 `production_task_completion` 表：有该 jobId 记录 → succeeded，推进下一阶段。
   - 无记录且会话仍在跑 → 等待；会话异常终止 → 重发。
   - 移除这三天加的 recoverOutput / 会话映射 / 幂等键（backend runner 里），因为不再依赖结果文本回传。

6. **验证**：
   - 单测：标记工具 upsert 幂等、pipeline 判定读表。
   - 实测：连续重载 backend 三次，在途写回任务不重复提交 LLM，制作稿版本正确，会话数不因重载增长。

### 边界与保留
- 分场大纲等仍需文本做集间承接的链路，保留文本返回，但它们不参与流水线重跑，不受影响。
- 写回失败（版本不动、无标记）由会话状态 + 超时兜底重发。
- 这是结构改造，改动六处，但比进程拆分小得多，且是根治：结果真相源在持久化标记表，backend 重载完全不影响。


## 七、复查发现的漏洞与修补（必须先看这一节再实施）

### 漏洞1：不是所有生成都走写回，标记工具覆盖不全
拆镜作业（script 阶段）有两步生成：`/script-proposal`（分场文本）和 `generateText`（拆镜）。`HERMES_WRITE_BACK` 只加在 canvas-text dispatcher 的 runner 上；`/script-proposal` 走 `proposeEpisodeScript`，不经过该 runner，不会收到写回提示词，也就不会调用标记工具。
**修补**：标记工具方案只适用于走 MCP 写回的步骤。script-proposal 已有自己的幂等回执（operationId + requestHash，drama-planning-routes.ts L446-456），无需标记表。实施时须逐步骤确认"哪步走写回、哪步走回执"，不能一刀切。

### 漏洞2：其实已有同类机制，标记表可能与既有回执重复
script-proposal 的回执机制（结果写进 operation receipt，连接中断按 operationId 取回）与标记表是同一原理，且已实现并验证过。canvas-text 链路也有 idempotencyKey 复用。
**修补**：实施前先盘清已有回执/幂等覆盖了哪些步骤，标记表只补"既没有回执、也没有幂等、且走 MCP 写回"的那部分。否则是重复造轮子，且两套机制并存易冲突。

### 漏洞3：标记工具调用本身可能失败，而失败点恰在重载窗口
标记工具是 backend 提供的 MCP 工具。若 backend 正在重载，MCP 服务短暂不可用，Hermes 写回后调用标记工具会失败——此时制作稿已写回，但标记没打成，backend 判定未完成、重发，导致重复写回。
**修补**：以制作稿版本为准的兜底判定不可省——标记缺失时，若制作稿 revision 已越过派发时的基线，仍判完成。标记表是主判据，revision 是兜底，二者缺一不可。

### 漏洞4：Hermes 未必可靠调用标记工具
Hermes 是模型，可能写完回忘记调标记工具，或调用参数出错。提示词要求不等于保证执行。
**修补**：不能把"完成判定"完全押在模型自觉调用上。必须配 revision 兜底 + 会话状态 + 超时三重判定。标记工具只是加速路径，不是唯一真相源。

### 漏洞5：与既有 MAX_ATTEMPTS_HARD 死循环红线冲突
pipeline 已有 `MAX_ATTEMPTS_HARD = 6`（attempt 超限强制终态）。标记表方案若让作业长期停在"等标记"状态，attempt 不会推进，会卡在等待而非触发红线。
**修补**：等待标记必须有超时，超时后走现有 requeue/attempt 逻辑，让硬上限仍能兜底。不能引入一个不受 attempt 约束的无限等待态。

### 漏洞6：jobId 注入 prompt 的可靠性
标记工具需要 jobId，而 jobId 要由 backend 注入 prompt。若 prompt 构造处遗漏或 Hermes 转述错 jobId，标记会写到错误的 job，导致误判完成。
**修补**：jobId 不从模型回传取，而从 MCP 调用的会话上下文取（backend 派发时把 jobId 绑定到该会话，标记工具用会话上下文里的 jobId，不接受模型传参）。这样杜绝模型传错。

### 结论
方案 C 的方向对，但"标记表是唯一真相源"不成立。正确结构是：**制作稿 revision 为主判据（稳定、客观），标记工具为加速信号（模型调用、可能失败），既有回执/幂等为已有步骤的现成方案，attempt 硬上限为最终兜底**。四者分工，缺一不可。原方案把它简化为"轮询标记表"是过度简化，实施前必须按此修正。


## 八、实测验证（2026-11-29 盯第二集重跑）——推翻部分假设

盯第2集改编分镜重跑（script job task=144a73ce...，09:41 起）的两分钟采样 + 深挖，得到硬事实：
1. 写回其实成功：会话（章节分镜草案写回 #6）消息明确 "Write-back is verified byte-for-byte (revision 145→146)"，制作稿被改。不是写回失败。
2. 会话陷入自我校验循环：反复"分块打印最终 JSON、逐字节校验"，因 stdout 上限被打断就重分块重打。msg=67、input_tokens=194K、54s 前仍在 receiving stream response。这是 #6 会话，前几次可能同样卡过。
3. 完成信号未回填：task progress 卡 0.05 达 7 分钟，job 空等；`await client.prompt()` 因会话不结束而不返回。

### 对方案的修正
- 方案 C 的标记工具假设"会话写回后会调用标记工具"——实测证伪：会话在写回后陷在自检循环，走不到标记那一步。标记表不能作为完成判定的唯一依赖。
- 真正的两个修复点（比标记表更小更直接）：
  1. 给 Hermes 写回 prompt 加硬约束：写回成功后立即结束回合，禁止逐字节打印/分块校验最终 JSON（这是 token 黑洞）。对应 HERMES_WRITE_BACK 增加"写完即返回简短确认，不要打印或复核完整内容"。
  2. 完成判定不等 prompt() 返回：backend 主动轮询制作稿 revision，越过派发基线即判完成、推进作业。会话即使还在自检也不阻塞流水线。
- 这两点都不需要先做标记工具；标记工具可作为后续加速信号，但不能是完成判定的前置。


## 九、端到端实测最终结果（2026-11-29 盯第二集重跑）

实施 WRITE_BACK_FINISH_RULE（写回成功即结束、禁止逐字节校验/字数补足/格式微调/分块打印），build + 重启 backend（PID 42936，含新代码）后，全程实测：

### 全局状态（终态快照）
- 全剧目：57 succeeded、26 queued（24 segment_video + 2 render，正常队列）、1 running（第1集 segment_video）、7 failed。
- tick 正常（last_tick_at 持续更新），流水线在推进，"无限死循环"不再发生。
- 7 个 failed：6 个是第二集 segment_prompt 的 HERMES_POOL_BUSY（修复生效前后池争抢期熔断），1 个历史第10集 404。这 6 段需人工重试，不自愈，但不影响其余流程。

### 修复效果的量化
- 修复后会话（12个）：平均 msg 28.5、token 111K。
- 修复前 1 小时（27个）：平均 msg 35.6、token 118K。
- msg -20%、token -6%：有改善但幅度有限，不能称根治。收尾约束能压掉一部分尾部校验，但压不过 skill 里强制的质量校验指令。

### 诚实的结论
- "无限死循环/反复重跑"已消除：这是最核心诉求，实测达标（tick 正常、57 成功、无重复入队）。
- token 浪费显著缓解但未根除：质量校验指令（用户要求保留）决定了会话必然多轮；在不改 skill 的前提下，只能压尾部冗余，压不掉主体校验开销。
- 残留 6 个失败段是修复生效前的历史熔断，人工重试即可，不代表当前缺陷。

### 关键教训（再次验证）
多次因"局部 ep id / 单张表 / 半段代码"误判全局（写回失败? revision 停 30? 计数泄漏?）——每一次都是看全就推翻。结论必须以全局多源数据交叉验证，不能凭单点下判断。
