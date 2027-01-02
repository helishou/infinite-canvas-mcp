# M9 真实生产基线（文件工程）

验收对象：《政治理论通关指南 · 讲课稿故事版》的独立文件工程副本（由正式迁移入口生成，原数据库剧目保持不变，破坏性测试只在独立副本进行）。稳定剧目 ID 为 `KKYwOvOis7UQlt1EFeORA`，四个稳定分集 ID 见 `project.json`，不依赖集数或标题。

## 工程实测结构

| 项目 | 实测值 |
|---|---:|
| 分集 / 正式 Clip / 正式镜头 | 4 / 235 / 254 |
| 资产 | 45（角色 20、场景 17、道具 8） |
| 归档图片 | 174 个，约 94.9 MB |
| 归档视频 | 146 个，约 1212.9 MB |
| 历史选片 | 122 条，均带 SHA-256；第 1、2 集各 60、62 条，第 3、4 集 0 条 |
| `formatVersion` | 2（含可证明的非默认 Picture 顺序） |
| `migration.json` | `sourceUnchanged: true`、`mediaSubmitted: false` |

## 现有只读入口实测（0 次生成、0 次后台文字模型）

| 命令 | 耗时 | 结果 |
|---|---:|---|
| `canvas capabilities DIR` | ~0.6s | `offlineEdit: true`、`multiFileAtomicEdit: false`、`mediaSubmitted: false` |
| `canvas project validate DIR --offline` | 0.657s | `valid: true`，0 blocking issues；每 Clip 有历史数字 Picture 与语义引用待复核提示 |
| `canvas refs audit DIR --episode EP`（4 集各一次） | ~0.6s/集 | 4 集均 `ok: true`、`issueCount: 0`；`selectedClips` 60/62/0/0 |
| `canvas project find --title 政治理论通关指南` | ~0.6s | 命中 4 个稳定分集 ID |

## 当前能力缺口（M9 起点）

- `capabilities` 明确 `multiFileAtomicEdit: false`；`docs/agent-operations/index.md` 明确角色替换、批量道具替换、跨多文件原子改绑尚无高层命令。
- 没有面向文件工程的 `project inspect DIR` 统一摘要入口，Agent 需要自己逐个查询分集与资产。
- `refs explain` / `refs compare` / `edit preview|apply|verify` / `project doctor` 尚不存在。
- 现有 `refs preview/apply`、`refs scene-preview/scene-apply`、`refs audit`、`refs usage`、`project validate` 可作为 M9 的复用基础，不另起一套实现。

## 测量口径

- 工程性能指标（定位查询、预览、提交、校验）与 Agent 阅读图片、语义判断、创作时间分开统计。
- 未授权生成与后台文字模型调用必须为 0；1、2 集已有历史选片与 146 个归档视频在全部编辑验收中保持不变。
