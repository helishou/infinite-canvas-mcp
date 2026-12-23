---
name: infinite-canvas-production-pipeline
description: 维护 Infinite-Canvas-MCP 的剧集制作链路时使用（做剧制作台/流水线/整集托管/自动合成相关改动、排查卡顿、跑校验），包含该项目的出片入口与托管边界、整集运行实现约定、Windows 测试噪音、验证命令取舍和 CRLF 文件编辑注意事项。
---

# Infinite-Canvas-MCP 制作链路约定

## 出片入口只有全自动流水线

- 不做「流水线 + 托管整集」分工，生产入口统一为剧目级全自动流水线（改编拆镜 → 角色/场景参考图 → 提示词 → 逐段视频 → 成片）。
- 托管整集入口已从前端撤销：`studio-hosted-episode-queue.tsx` 已删除，「托管整集」按钮、本集托管进度面板、托管运行历史及 `hostedEpisode.*` 队列文案都不再渲染，队列栏只展示流水线作业队列。
- 后端 hosted 链路也已清理干净：`backend/src` 不再有 hosted 相关文件、字段、路由、表（原托管引擎、渲染、H3、事件、测试共 15 个文件已删；`production.ts`、`render-commit.ts`、`canvas-agent` MCP 契约同步收口，工具目录基线更新为 full 160 / production 95）。共享的批次/暂停/继续/retire 机制仍保留给其他在用路径，别一起删。前端/文档还留有一批托管残留死代码（可清、未清）：`web/src/i18n/hosted-episode.ts` 仍被 `locales/zh-CN.ts`、`en-US.ts` import；`use-studio-data.ts` 的 `toggleBatch` 和 `index.tsx` 的 `changePipeline` 批次分支仍调 `pause/resumeProductionBatch`；`backend-api.ts` 里的 `ProductionBatch`、`startProductionRun`、`retryHosted*` 等；`docs/episode-hosting.md`；`pending-test` 的「队列与整集托管」旧条目。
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