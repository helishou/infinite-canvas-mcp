# Agent 正式工程操作索引 / Production Agent operations

先运行 `canvas capabilities` 获取当前安装 CLI 的操作目录。已知文件工程路径时使用 `canvas capabilities DIR`；已知稳定分集 ID 时使用 `canvas capabilities --episode ID` 核对数据库归属（Backend 需在线）。这不是远程版本探测；旧 Backend 缺新路由时应报告版本不匹配，不绕过正式入口。

操作一律以实际稳定 ID 为准；分集/段序号只用于显示。普通编辑禁止直接修改 SQLite、重写内部投影、重发相同 Prompt、逐段 HTTP 循环或固定等待。先预览、核对受影响范围；一次提交同一计划，网络中断后原样重试。**编辑不授权生成。**

| 意图 / Intent | 正式入口 |
|--|--|
| Inspect · 查项目/分集归属与范围 | [inspect-project](inspect-project.md) |
| Doctor · 工程健康检查与处置分类 | `canvas project doctor DIR`（只读） |
| Incremental Plan · 增量生成清单 | [incremental-generation](incremental-generation.md) |
| Explain · 解释某段实际 Picture 绑定来源 | `canvas refs explain DIR --episode ID --clip ID` |
| Compare / Pin / Inherit · 引用对照与显式固定 | `canvas refs compare DIR --asset ID --look ID`、`canvas refs pin/inherit DIR` |
| Batch Edit · 多文件编辑计划与回执 | [batch-edit](batch-edit.md) |
| History · 正式创作快照、缺失提示词恢复 | `canvas edit-history checkpoint/list/restore-preview/restore-apply DIR`（[文件工程](../folder-first-project.md)） |
| 批量换场景 | [replace-scene](replace-scene.md) |
| 切换角色造型、查看参考图使用范围 | [replace-look](replace-look.md) |
| Audit · 参考一致性汇总 | [audit-references](audit-references.md) |
| Checkout / Edit · 修改正文与镜头 | [edit-prompt](edit-prompt.md) |
| Repair · Agent 语义引用复核及批量编辑 | [review-reference-conflicts](review-reference-conflicts.md) |
| Review · 正式分段/历史媒体对账 | [reconcile-media](reconcile-media.md) |
| Generate · 生成与回捞 | [generate-video](generate-video.md) |
| Deliver · 选片交付 | [generate-video](generate-video.md)、[文件工程交付](../folder-first-project.md) |

## Agent 工作流收敛（正常生产任务）

- 创作与质量复核由 `director-assistant` 负责；工程操作由工程根目录 `AGENTS.md` 与 `canvas capabilities DIR` 说明；镜头质量、表演、特效和提示词方法只查 `director-assistant`；代码开发走 `canvas-h3-implementation`。
- 正常生产任务按「读 AGENTS.md → capabilities / project inspect → 预览 → 一次提交 → 校验（doctor / audit）」推进，≤ 3 次工程查询定位正式入口。
- 禁止在正常生产任务中：读 Backend 源码、grep `productionScriptGroups` / `set_director_production`、翻 scratch 目录、找历史临时脚本或报告、研究 SQLite 表结构、重写批量 Python 脚本、逐段 MCP 或 HTTP 循环、固定 sleep。只有正式入口确实出现缺陷时才切换工程诊断。
- 创作权由当前 Agent 持有：默认不启动 Hermes 拆镜、后台自动润色、二次 Prompt 创作、模型自动重排用户正文、后台自动补写对白，以及未授权的图片/视频生成。

文件工程根目录提供简短 `AGENTS.md` 自描述；`canvas project inspect DIR` 一次给出分集、资产和问题摘要，动态信息一律由正式命令读取。多文件批量编辑已通过 `edit preview/apply/verify` 与可恢复事务日志支持，角色默认造型、分集默认造型、场景环境与正文的批量改绑有高层操作；`refs compare/pin/inherit` 用于对照与显式固定。批量道具替换与全剧自动合并尚无对应的高层批量命令，不能宣称完成。`canvas project doctor DIR` 汇总结构、身份、引用、资产、历史媒体与未完成事务，默认只读，按可确定性修复 / 需要 Agent 创作复核 / 需要补充资产分类，不删除历史或清空绑定。保持既有身份、按语义确认歧义、重新离线校验，保留历史媒体。


### 审片与整集文件

制作台默认按当前正式分段的选定归档视频连续播放，缺段保留原编号并跳过。它不是新的合成文件，也不代表画面/对白验收已通过。普通流水线在正式选片齐全时即可收尾，后台自动合成默认为关闭（旧工作方式可通过 `IC_AUTO_FINAL_COMPOSE=1` 启用）。历史已合成 MP4 保留；需要独立 MP4 时按需合成，剪映草稿可直接消费选片。此前已登记、仍需恢复的合成请求，以及明确要求整集文件的交付/样片审批流程保留既有合同，不以连续播放冒充已交付。

- Folder production safety: `canvas generate plan DIR --episode EP` includes explicit dependency evidence and bounded independent review groups; `canvas folder batch-preview ... --select-if-unchanged` opts into conditional adoption. Use `canvas structure split-clip-preview DIR --request FILE` and `canvas structure split-clip-apply DIR --plan FILE --edit-only` for explicit shot-boundary Clip splitting. Read-only `canvas project media-usage DIR` / `canvas project gc-preview DIR` never remove files. See [folder-first project](../folder-first-project.md) for the structured prompt and recovery contract.

- Unattended folder production: review via `canvas production preview DIR --episodes ID,... --model MODEL`, save the result, then explicitly `canvas production start DIR --plan FILE --execution-only`. Use status/pause/resume/cancel with the returned plan ID; the Backend, not the Agent, advances dependencies. See [file project production](../folder-first-project.md#m1010-durable-unattended-production).

- Formal directing rules: `canvas rules inspect DIR --episode EP`, `canvas storyboard budget/context/audit DIR --episode EP [--clips ID,...]`. Database source context returns effective formal rules; read-only `GET /drama/episodes/EP/production/storyboard-audit` reports actual formal rhythm. Historical authoring policy remains unknown without evidence.
