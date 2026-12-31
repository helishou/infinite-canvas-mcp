---
AIGC:
  Label: "1"
  ContentProducer: 001191340100MA8QP9WJ5400000
  ProduceID: cade3997-1846-462b-a836-4ab184faa42a:a98a7e17-194e-4d5b-ab0d-87ba52c8b593
  ReservedCode1: ""
  ContentPropagator: 001191340100MA8QP9WJ5400000
  PropagateID: cade3997-1846-462b-a836-4ab184faa42a:a98a7e17-194e-4d5b-ab0d-87ba52c8b593
  ReservedCode2: ""
---
# M9 阶段验收报告（M9.0–M9.3）

验收对象：《政治理论通关指南 · 讲课稿故事版》的独立文件工程副本（原数据库剧目 `KKYwOvOis7UQlt1EFeORA` 与独立工程均保持原样；破坏性测试在硬链接副本上完成）。全部测试 0 次生成、0 次后台文字模型、0 次 MCP 写入。

## 基线（M9.0）

4 个稳定分集、235 个正式 Clip、254 个正式镜头、45 个资产（角色 20 / 场景 17 / 道具 8）、174 张归档图片、146 个归档视频、122 条带 SHA-256 的历史选片。`project validate --offline` 与 4 集 `refs audit` 全部通过、0 blocking issues。详见 [m9-baseline.md](m9-baseline.md)。

## 已交付能力

| 阶段 | 成果 |
|---|---|
| M9.1 | 工程自描述 `AGENTS.md`；`canvas project inspect DIR`（摘要 / `--episode` / `--asset` / `--issues`）；`canvas refs explain DIR`；`capabilities` 与操作索引同步 |
| M9.2 | `canvas edit preview/apply/verify` 多文件编辑计划（角色默认造型、分集默认造型、场景环境、批量正文）；跨文件可恢复事务日志与逐文件备份、幂等回执、精确依赖冲突、中断恢复 |
| M9.3 | `canvas refs compare/pin/pin-apply/inherit/inherit-apply`；引用分层、画外音排除与显式固定保留的回归测试 |

## 真实工程实测

| 项目 | 结果 |
|---|---:|
| `project inspect DIR` 一次查询耗时 | ~0.68s，直接给出 4 集 / 45 资产 / 问题摘要 |
| 45 段批量预览（只读，热缓存） | 2.4s（冷启动首次 4.9s） |
| 45 段批量提交（硬链接副本） | 5.1s，45 文件一次提交，回执 `ok: true`、`diverged: []` |
| `edit verify` | 0.9s |
| 预览 + 提交 + 验证合计 | 8.4s（目标 ≤ 15s） |
| 45 段历史选片与归档媒体 | 45/45 保留，原工程文件字节未变 |
| `folder-*.test.ts` 回归 | 43 通过、0 失败、2 项 Windows 符号链接权限跳过 |

## 仍待后续阶段处理

- M9.4 Agent 创作工作流收敛（技能清单与本文档同步推进，尚未在真实多 Agent 会话中验收）。
- M9.5 画布与文件工程同步、M9.6 增量编译与生成、M9.7 制作台功能对齐、M9.8 `project doctor` 与健康恢复、M9.9 独立 Agent 盲测。
- 批量道具替换与全剧自动合并仍无对应高层命令；`capabilities` 与操作索引已如实标注，不宣称完成。

## M9.4 / M9.8 / M9.9 续期验收

- `canvas project doctor DIR`：只读整合结构、身份、镜头、资产、历史媒体、未完成事务与连续性检查，按可确定性修复 / Agent 创作复核 / 缺失资产分类，不删历史、不清绑定；真实工程 6/6 通过、0 findings，新增 2 个回归测试。
- Agent 工作流收敛：`docs/agent-operations/index.md` 与工程 `AGENTS.md` 明确 director-assistant 创作入口、正式查询路径和禁止行为；`capabilities` 暴露 doctor / inspect / explain / compare / pin / inherit / batchEdit。
- 独立上下文盲测：T1 纯正文 45 段、T2 场景批量替换 23 段、T3 pin/inherit、T6 事务中断恢复与幂等均通过，0 生成、0 绑定丢失、0 选片变化；详见 [m9-blind-test.md](m9-blind-test.md)。

## M9.5 / M9.6 / M9.7 续期验收

- **M9.5 画布同步核对（无需改代码）**：`folder-project-routes.ts` 的 revision 仅由正式源文件与媒体哈希组成，忽略 `.canvas/transactions` 临时文件；`web/src/pages/folder-project/index.tsx` 3 秒轮询与 focus 刷新保留当前分集/文件/选中，`mergeFolderSource` 自动合并不相干字段、同字段返回 409 就地冲突，`FOLDER_SESSION_EXPIRED` 自动按目录与项目身份重开。后端路由测试 4/4 通过，覆盖外部修改刷新、独立字段合并、同字段冲突、重开读取最新。
- **M9.6 增量生成清单**：新增只读 `canvas generate plan DIR --episode ID [--clips ID,...]`，按执行时的 Clip 输入签名（提示词、镜头、参考图、尾帧边界）与历史选片证据，互斥分类 `reusable / submit / waiting-tailframe / missing-reference / blocked`；真实工程 4 集总耗时 ~1–2s/集，0 生成、0 Backend 请求。模型/尺寸/路由仍由 `folder batch-preview/run` 的 `expectedHash` 精确校验；历史视频永不因输入变化被清空。新增回归测试 1 个。
- **M9.7 制作台功能对齐核对（不做大规模 UI 重构）**：连续性账本（`snapshot.continuity` + `folderContinuity`）、视觉复核（`FolderReviewPanel`）、高级生成参数与批量/全集执行（`FolderBatchExecutionPanel` + `FolderExecutionService.previewBatch/runBatch`）、选片版本与采纳（`folder history/adopt`）、剪映草稿（`folder handoff` / `folder-delivery.ts`）、字幕（`folder-subtitles.ts`）均已有正式实现，保持现有结构。
- **M9.7 方向纠正与 M9.0/M9.1 首批落地**：曾误在 `web/src/pages/folder-project/index.tsx` 上堆砌「原版外壳」，231 行改动已全部撤回，中英文 i18n 临时键同步还原。正确架构「换存储，不换制作台」已完成第一批：
  - `DramaStudioPage` 不再按 `?source=folder` 分流到 `FolderStudio`；数据库与文件工程都进入同一个 `DramaStudioInner` + `WorkbenchCanvas` 组件树。
  - 新增 `studio-project-source.tsx`（`StudioProjectProvider` / `useStudioProjectSource`）与 `use-studio-data.ts` 数据分流缝；`useDatabaseStudioData` 行为完全不变。
  - 新增 `folder-studio-adapter.ts` + `folder-studio-data.ts`：文件工程快照直接映射原版制作台视图模型（分集、资产、制作稿、选片），提示词保存经 `saveFolder` 写回正式文件，不导入数据库副本。
  - 依赖清点见 [m9-studio-data-inventory.md](m9-studio-data-inventory.md)；适配器单测 1/1、web typecheck 通过、Vite 编译相关模块 200。
  - **尚未对齐**：`studio-detail-panel.tsx`、`studio-assets-tab.tsx` 等子面板仍有直接数据库 API 调用，原版生成/交付/连续性/版本管理适配器待 M9.2–M9.3；浏览器交互验收待用户交还浏览器控制后执行。
- **最终回归**：canvas-agent `folder-*.test.ts` 48 项（46 通过、0 失败、2 项 Windows 符号链接权限跳过）；Backend folder 路由 4/4 通过；真实工程 `project doctor` 6/6 通过、0 findings。
