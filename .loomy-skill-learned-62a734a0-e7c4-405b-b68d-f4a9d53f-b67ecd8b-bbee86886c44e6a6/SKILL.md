---
name: infinite-canvas-production-pipeline
description: 维护 Infinite-Canvas-MCP 的剧集制作链路时使用（做剧制作台/流水线/整集托管/自动合成相关改动、排查反复重载/503、段莫名变成待重新生成、提示词喊叫不出声、卡顿、跑校验），包含该项目的出片入口与托管边界、整集运行实现约定、inputOutdated 语义与排查路径、短视频提示词改稿约定、Windows 测试噪音、验证命令取舍和 CRLF 文件编辑注意事项。
---

# Infinite-Canvas-MCP 制作链路约定

## 出片入口只有全自动流水线

- 不做「流水线 + 托管整集」分工，生产入口统一为剧目级全自动流水线（改编拆镜 → 角色/场景参考图 → 提示词 → 逐段视频 → 成片）。
- 托管整集入口已从前端撤销：`studio-hosted-episode-queue.tsx` 已删除，「托管整集」按钮、本集托管进度面板、托管运行历史及 `hostedEpisode.*` 队列文案都不再渲染，队列栏只展示流水线作业队列。
- 后端 hosted 链路也已清理干净：`backend/src` 不再有 hosted 相关文件、字段、路由、表（原托管引擎、渲染、H3、事件、测试共 15 个文件已删；`production.ts`、`render-commit.ts`、`canvas-agent` MCP 契约同步收口，工具目录基线更新为 full 160 / production 95）。共享的批次/暂停/继续/retire 机制仍保留给其他在用路径，别一起删。前端/文档还留有一批托管残留死代码（可清、未清）：`use-studio-data.ts` 的 `toggleBatch` 和 `index.tsx` 的 `changePipeline` 批次分支仍调 `pause/resumeProductionBatch`；`backend-api.ts` 里的 `ProductionBatch`、`startProductionRun`、`retryHosted*` 等；`docs/episode-hosting.md`；`pending-test` 的「队列与整集托管」旧条目。
- 托管能力已明确不再往流水线搬（用户判断没啥好搬的），不要再提议或补做迁移。P1/P2 增强大多判为不必要（暂停/取消操作条、细粒度事件、段级进度、Codex 主动唤醒、多集连跑等），已确认搁置，等实际用起来觉得疼再做，别主动再提。

## 整集全自动托管在现有流水线上扩展

- 用户要求基于原有调度系统改造，不另创一套。整集一次登记、自动合成、进度查询（`status?view=episode_progress`）、事件、成片核验都落在 `pipeline.ts` / `pipeline-store.ts`。
- `episode_progress` 必须按当前正式分镜段逐段汇总，不是只能看整集登记批次：有段级视频作业的段读作业状态，没作业的段读制作稿 `state.videoStatus`，与段级队列同一套状态映射（含 `stale`）。没有整集登记批次（render payload 无 `episodeRun`/`renderTargets`）时也要返回进度，此时 `source: "episode"`；有登记批次时带 `operationId` 且 `source: "episode_run"`。不要只统计某个 `operationId` 的作业；整集跑完后因重拆/改稿变成过期的段要如实报 `stale`，前端把过期也计为「需处理」。只有分集不属于该剧目、或取不到制作稿/没有正式段时才返回 null（别把 null 当「没跑过」）。该方法为 async，路由要 await。
- 排查「进度像没跑过」时先看 `episodeProgress` 的取数口径和段级队列/制作稿是否一致，而不是当成没登记整集。
- 约定：同一 `operationId` 重放返回原回执、不重复建作业；参数不同但复用编号要拒绝；本集已有在途生成或合成任务时拒绝新登记；从未启动过流水线的剧目跑完整集后要回到未开始状态，不能留下 `completed` 调度行；段失败发 `production.run.blocked`，合成成功发 `production.run.completed`。
- 整集分辨率要按剧目画幅换算：复用管道已有的 `prepareVideoResolution`（缺省取 `draft.settings.videoAspectRatio`），并让路由、MCP `generate_episode` 和前端 API 接受可选 `aspectRatio`；只传 `resolution="1080p"` 会把竖屏剧目按 16:9 换算。
- 相关测试在 `backend/src/drama/pipeline-episode-run.test.ts`。
- 带任务重启后的整集恢复已有单元测试（2 个用例）：用同一个 SQLite 文件和全新的 `DramaPipeline` 实例重开模拟进程重启，再按 `rebuildRuntimeState → reconcileRunningJobs → recoverStaleRunning → dispatch` 跑一遍；断言已完成段整行不变且不再被查询/重生成、带 `task_id` 的在途段不回队列不重派（含超出 45 分钟僵尸回收 TTL 也不改派）、停机期间引擎已完成的任务只按原任务回执收敛、重启后只继续下一段与合成、同一 `operationId` 重放从回执表读回原回执且作业表不变。仍未覆盖：合成任务在途时重启的恢复（`renderRecoveryTaskId`）、真实引擎/HTTP 与 `tick()` 定时链路端到端。
- 核心目标（一句指令 → 后台跑完 → 自动合成 → 重启不重跑）在 P0 已闭环；P1 剩余项（整集专用暂停/查看异常/取消剩余操作条、细粒度 clip/recovery 事件、blocked 事件接入 Agent、段级进度明细）和 P2（Codex 桌面主动唤醒、全剧多集连跑、`autoCompose`/`notifyOn` 等示例字段）属可选增强，未做。

## 续接素材口径（尾帧 / 视频续接）

- 用户口径：改了提示词或参数不代表上一段成片失效。上一段的选中成片只要视频归档还在，**过期**（`inputOutdated`）、**从历史版本选回**（`unverifiedFormalHistoryTake`）、**上一次重拍失败**（`status` 为 error/failed/cancelled）都仍可当作本段尾帧或视频续接素材，只出提醒不阻断；别再以这些理由把接续段卡住。
- 仍然阻断的只有：上一段本次还在生成（queued/loading/running）、只有待确认的一采（`firstPassReady` / `awaiting_confirmation`）、没有选中成片、或选中视频归档不存在。上一段重拍 failed 且没留下任何可用成片时，接续段才报「等待第 N 段重试」。
- 落点三处：`backend/src/canvas/h3-boundary-source.ts`（`h3SourceMediaProblem` / `h3SourceMediaWarning`）、`backend/src/drama/pipeline/video-dependencies.ts`（`previousReady`）、`backend/src/drama/pipeline/gates.ts`（上一段 failed 分支只在 `previousReady` 为假时阻断）。测试：`pipeline-video-dependencies.test.ts`、`production-canvas.test.ts`、`h3-*.test.ts`。
- 例外：Motion Context 原生潜空间续写仍要求输入一致（`inputOutdated !== true && !unverifiedFormalHistoryTake`，且有 `resultStorageKey`）。
- 放宽的只是「拿上一段成片做续接素材」；段能否跳过/是否还需重拍的判定（`h3SegmentCompleted`）仍要求输入不过期，stale 段照样要重拍，别一起放宽。
- 整集里段重试用尽成终态 failed 后不会自动重试；本轮 render 作业还带着 `episodeRun` 排队时，再登记整集会报「本集已有生成或合成任务，请在原队列中继续」，要先停掉在跑段、清掉这个 render 作业再重新登记。

## 并发会话/merge 引发的假死循环（503 BACKEND_RELOADING）

- 前端/后端起不来、dev watcher 反复重载、网关一直答 503 BACKEND_RELOADING，先看 `git log` / `git status`：同一仓库可能有另一个 Codex 会话在持续 `merge: pull remote changes` 和自动提交，会把已定稿的 hosted 清理回退，后端一加载就崩、watcher 每次文件变动再 reload → 失败重来。
- 回退痕迹与修复：`backend/src/db.ts` 重新 import 已删的 `./drama/hosted-run-notices.js` 并执行 `HOSTED_RUN_NOTICE_SCHEMA`（启动 ERR_MODULE_NOT_FOUND）、`finalFromProduction` 变回 `private`（TS2341）；`web/src/pages/drama-studio/index.tsx` 重新 import 已删的 `studio-hosted-episode-queue` 并用 `hostedEpisode.openQueue`；`studio-detail-panel.tsx` 丢了 `EpisodeRunBanner`（TS2552）；`zh-CN`/`en-US` 少了 `studioLayout` 的 `episodeRun*`、`episodeQueued`、`cutDuration` 等 13 个 key。从 merge 前的提交（`git show <commit>:<file>`，可用 `git log -S` 找）取回原版片段补回即可，改 CRLF 文件按下面的二进制方式。
- 修完跑 backend 与 web 的 `tsc --noEmit`，再确认 `17370/health` 正常、3001/8188/8300 在监听。另一会话未停时这些修复还可能在下次 commit/merge 被再次冲掉，要告诉用户。

## 排查段「莫名要重新生成」（inputOutdated）

- 制作台里已成功的段变成待重新生成，多是画布 H3 段 `inputOutdated=true`，视频并没有丢。置 true 的来源：改提示词/分镜、批量切换视频模型（`studio-clip-video-models:*`、`batch-model-switch-*`，同一批操作会对每段追加 `{"inputOutdated":true}`，切回原模型也会）、以及前一段新成片落库时对启用了 `tailFrameContinuation`（`tailFrameAnchor` 指向上一段）的接续段标过期。某段自己重拍成功会在同批操作把它清回 false。
- 查证：`runtime.sqlite` 的 `canvas_operation_batches.operations_json` 是 brotli 压缩（`zlib.brotliDecompressSync(Buffer.from(v).subarray(5))`），过滤 `update_h3_segment` 看 `patch.inputOutdated/prompt/status/selectedVideoModel` 与 `operation_id`；`generation_logs` 按 `segment_id` 列每次 attempt 的模型、起止与状态；当前状态读 `/canvas/projects/<id>` 的 `metadata.segments`（status、inputOutdated、selectedVideoModel、resultStorageKey）和 `/drama/episodes/<id>/production` 的 `source.segments.state.videoStatus`。
- 用户想保留旧片时，把模型切回原模型也会再置一次过期，这是当前逻辑，不要当成输入没变。

## 改段提示词让喊叫/对白有声

- H3 六段正文里的发声要写进 `<d>[Chinese] …</d>` 台词标签；只在散文里写 “cries out / cries out again” 模型没有可念的台词，只会出一声很轻的短呼。`overall_soundscape` 也要写明音量、嗓子撕裂等质感，并明确不被环境音压住。
- 用 `production_edit` 的 `set_director_clip_prompt` 原子补丁（`replacements:[{oldText,newText}]`，每个 `oldText` 须在当前 Clip 正文唯一命中否则 EDIT_TARGET_MISMATCH；与整段 `prompt` 互斥；可只传 `shotId`），只改提示词、不动分镜表和台词真值。写回后该 Clip `promptCustom=true`、`inputOutdated=true`，制作稿 revision +1。

## 本机连接 Backend MCP 实测

- 直接连本机 Backend 的 Streamable HTTP 入口 `http://127.0.0.1:17370/mcp?profile=full`，Bearer token 从 `C:/Users/wxy/.infinite-canvas/backend.json`（`url`/`port`/`token`）读取，别把 token 写进代码或记录。验活可看 `/health`（`/api/health` 是 404）。
- Studio 工具（`drama_pipeline_control` 的 `generate_episode`、`drama_pipeline_status` 的 `episode_progress`）只在 `full` 画像里；`production` 画像（95 个工具）没有它们，整集生成/查整集进度要用 `full`（160 个工具）。
- 用这条连接可直接对运行中的 backend 实测改动后的返回，比只看单测更容易发现 null/字段口径问题。

## 验证与命令

- 别跑重量级校验当作常规检查：整包前端 `npx tsc --noEmit` 很慢，会让用户觉得卡住；起引擎/真实 FFmpeg 的集成测试也慢。平时只跑轻量单元测试和小范围命令（带 `timeout`、限定目录/文件）；需要跑重校验时先说明它慢且只针对相关改动跑一次。
- 不要用全仓 `grep -r` 扫描（会扫到 `node_modules` 并超时），限定到 `web/src`、`backend/src` 等目录。
- Windows 上 `pipeline-render-recovery.test.ts` / `pipeline-render-selection.test.ts` 的 `t.after` 清理临时目录可能报 `EPERM`（SQLite 占用），用例断言本身都跑过了，属环境噪音，不是改动导致。

## 编辑 CRLF 文件

- 该仓库 `core.autocrlf=true`，部分文件（如 `web/src/pages/drama-studio/index.tsx`）是 CRLF 行尾。直接用 `edit` 工具改会把整文件换行改成 LF，产生大面积无关 diff。
- 遇到这类文件：先 `git checkout -- <file>` 还原，再用 Python 以二进制模式（`open(...,'rb')`）按行读写、只替换目标片段，保留原有 `\r\n`；改完用 `git diff --stat` 确认只有目标行变化。
- 用 `file <file>` 或统计 CRLF/LF 数量确认行尾状态；Python 字节串字面量不能直接写中文，需要 UTF-8 编码后再匹配。