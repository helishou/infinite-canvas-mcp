# 无限画布正式工程导演规则

文件工程用稳定分集 ID：
- `canvas rules inspect DIR --episode EP`：正式规则和覆盖来源。
- `canvas storyboard budget DIR --episode EP`：目标与当前镜头数量、Clip 数、时长。
- `canvas storyboard context DIR --episode EP --clips ID,...`：按范围读创作上下文。
- `canvas storyboard audit DIR --episode EP --clips ID,...`：检查确定性冲突与节奏建议。
数据库工程使用现有 production_get_source 的 context，响应 directingRules 为有效规则，或 GET /drama/episodes/EP/production/storyboard-audit。
目标平均时长是预算而非每镜硬限制。正式规则优先，历史创作规则可能未知；不要据浏览器值重写历史。保持 Clip 生成边界与 Shot 表演镜头的区别，长对白优先采用真实跨镜时间归属，保持原话只出现一次。不删除历史媒体、不为平均数机械切镜。用已有结构编辑预览和 edit-only 批量事务，保存后审计，确定性错误修正，节奏偏差给明确解释。不得发起额外生成或模型调用来做只读审计。实际媒体质量另作核验。
