---
name: infinite-canvas-production-pipeline
description: 维护 Infinite-Canvas-MCP 的剧集制作链路时使用（做剧制作台/流水线/托管整集相关改动、排查卡顿、跑校验），包含该项目的出片入口约定、托管能力的迁移边界、验证命令取舍和 CRLF 文件编辑注意事项。
---

# Infinite-Canvas-MCP 制作链路约定

## 出片入口只有全自动流水线

- 不做「流水线 + 托管整集」分工，生产入口统一为剧目级全自动流水线（改编拆镜 → 角色/场景参考图 → 提示词 → 逐段视频 → 成片）。
- 托管整集入口已从前端撤销：`studio-hosted-episode-queue.tsx` 已删除，「托管整集」按钮、本集托管进度面板、托管运行历史及 `hostedEpisode.*` 队列文案都不再渲染，队列栏只展示流水线作业队列。
- 后端 hosted 批次代码和接口暂时保留（约 25 个文件），但属于待迁移/待清理的遗留，不要再接回入口、不要再新建两边分工或互相占用检查，等确认后连同测试一起删。
- 托管里值得缩进流水线复用的能力：成片输入核验（`render-commit.ts` 中目前只在 `hosted` 分支调用的 `assertHostedInputs`，流水线 render 阶段未走）、只重试合成（流水线 `render` 已是独立 job）、单次运行覆盖视频模型/分辨率/画幅及全部重生成、段级进度视图、取消本集剩余作业。段级依赖顺序（`pipeline/video-dependencies.ts`）与已有成片复用（`pipeline/video-reuse.ts`、`workflow-reuse.ts`）两边已共用，无需再搬。建议先迁成片输入核验和段级进度视图，最后再删后端 hosted 代码。

## 验证与命令

- 别跑重量级校验当作常规检查：`hosted-episode.test.ts` 的公开 MCP 集成用例会起回环引擎并调真实 FFmpeg 生成 14 段、1080p 合成，要跑二十多秒；整包前端 `npx tsc --noEmit` 也很慢。这些会让用户觉得卡住。
- 平时只跑轻量单元测试和小范围命令（带 `timeout`、限定目录/文件）；需要跑重校验时先说明它慢且只针对相关改动跑一次。
- 不要用全仓 `grep -r` 扫描（会扫到 `node_modules` 并超时），限定到 `web/src`、`backend/src` 等目录。

## 编辑 CRLF 文件

- 该仓库 `core.autocrlf=true`，部分文件（如 `web/src/pages/drama-studio/index.tsx`）是 CRLF 行尾。直接用 `edit` 工具改会把整文件换行改成 LF，产生大面积无关 diff。
- 遇到这类文件：先 `git checkout -- <file>` 还原，再用 Python 以二进制模式（`open(...,'rb')`）按行读写、只替换目标片段，保留原有 `\r\n`；改完用 `git diff --stat` 确认只有目标行变化。
- 用 `file <file>` 或统计 CRLF/LF 数量确认行尾状态；Python 字节串字面量不能直接写中文，需要 UTF-8 编码后再匹配。