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
