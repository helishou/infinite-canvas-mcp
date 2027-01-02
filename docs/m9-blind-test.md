---
AIGC:
  Label: "1"
  ContentProducer: 001191340100MA8QP9WJ5400000
  ProduceID: a93b0f32-382e-4728-ac7e-622d2ae19d33:29834b3d-e5c6-4e05-8249-5e7d7abd0044
  ReservedCode1: ""
  ContentPropagator: 001191340100MA8QP9WJ5400000
  PropagateID: a93b0f32-382e-4728-ac7e-622d2ae19d33:29834b3d-e5c6-4e05-8249-5e7d7abd0044
  ReservedCode2: ""
---
# M9.9 独立上下文盲测报告

验收对象：《政治理论通关指南 · 讲课稿故事版》独立工程副本（4 集、235 Clip、45 资产、122 条历史选片）。测试在临时硬链接副本上执行，原工程与原数据库均未被修改。执行者只使用工程 `AGENTS.md` 与 `canvas capabilities / project inspect / project doctor / refs / edit` 正式入口，未阅读 Backend 源码、未翻 scratch 或历史临时脚本、未逐段调用 MCP、未固定等待。全程 0 生成、0 后台文字模型、0 图片/视频生成费用。

## 发现效率（≤ 3 次工程查询定位）

| 命令 | 热态耗时 |
|---|---:|
| `canvas capabilities DIR` | 0.59s（跨 shell 冷启动偶发 ~28–31s，热态 <1s） |
| `canvas project inspect DIR` | 0.71s |
| `canvas project doctor DIR` | 0.59s |

3 次查询给出全部 4 个稳定分集 ID、资产数量、0 个阻断问题与 6 项健康检查；不需要启动制作台或 Backend。

## 场景结果

| 场景 | 结果 | 关键指标 |
|---|---|---|
| T1 纯正文 45 段 | 通过 | `edit preview` 1.13s、`apply` 2.79s、`verify` 0.72s；45 文件一次提交；45/45 段 `refs explain` 前后完全一致；选片与媒体 0 变化；`doctor.ok=true`、`auditIssues=0`、`mediaSubmitted=false` |
| T2 场景环境批量替换 | 通过 | 23 段受影响，仅改 1 个叙事场景文件；人物与道具绑定 23/23 完整保留；选片与媒体 0 变化；`doctor.ok=true`、`auditIssues=0` |
| T3 引用固定与继承 | 通过 | `refs pin` / `inherit` 各 1 次文件写入；`refs compare` 0 冲突；`doctor.ok=true` |
| T6 事务中断恢复与幂等 | 通过 | 模拟部分写入后 `project doctor` 检出 `PENDING_TRANSACTION`；同一份 preview 重跑 `edit apply` 1.12s 恢复一致终态，`verify.ok=true`，再次重放为 `already-applied`，`doctor.ok=true` |

说明：T1 的端到端墙钟时间包含 90 次用于逐段核对绑定的 `refs explain` 子进程调用；核心编辑链路（preview + apply + verify）为 4.64s，满足 ≤ 15s 目标。

## 与 M9 量化指标对照

| 指标 | 结果 |
|---|---:|
| 正常任务阅读源码次数 | 0 |
| 依赖历史临时脚本 | 0 |
| 编辑期间后台文字模型调用 | 0 |
| 编辑期间图片、视频生成 | 0 |
| 逐段 MCP 写入 | 0 |
| 固定等待 | 0 |
| 纯正文修改导致绑定丢失 | 0 |
| 未授权历史选片变化 | 0 |
| Agent 定位正式操作入口 | 3 次工程查询 |
| 45 段确定性批量修改及验证 | 4.64s（核心链路） |
| 离线编辑后手动同步 | 0 次 |
| 工程中断恢复后数据丢失 | 0 |

未覆盖：M9.9 测试七（真实生成授权后的整集生产与剪映交付）按约定不在本轮执行；批量道具替换与全剧自动合并仍无高层批量命令，见 [操作索引](agent-operations/index.md)。
