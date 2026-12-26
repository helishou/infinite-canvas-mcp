# 旧制作稿迁移：值班手册

只在最新的 `dot/canvas-next` 上验证，使用隔离数据库及同版本服务。不要将旧数据删除作为迁移步骤。分集、独立制作画布分别标记；区分旧稿、双写、已统一和有冲突。备份含剧本，保存在维护机器的受限目录，不上传到 GitHub。

1. 使用 `pnpm --filter @helishou/infinite-canvas-backend director-source-storage --rehearse`。记录 owner kind/id、制作稿 revision、关联画布和 canvasRevision；没有画布时用 `none`。损坏的发布稿、悬空画布、镜像冲突都保留原数据并单独处理。
2. 旧稿可尝试用 `--rehearse --kind episode --id <id> --candidate-out <new.json>` 导出候选。仅当已有完整 v2 主体/账本语义且镜头帧窗可无损重构时自动导出；含缺失/未映射语义的旧稿须人工准备 v2 文件。此步骤不会写数据库。
3. 正式执行前停写或安排维护窗口，确认没有排队、运行、暂停或待审核任务。先在已有的数据库副本执行同一命令，确认镜头、Clip、参考顺序、提示词、选片、版本历史和导入/导出。数据库备份不等于媒体备份；真实迁移前要确认原媒体可读取，并保留媒体目录、独立测试恢复备份。
4. 迁移单个 owner：`--apply --kind episode --id <id> --expected-revision <N> --expected-canvas-revision <M|none> --operation-id <idempotency-id>`，旧稿另加 `--source-file <reviewed.json>`。程序先验证 SQLite 快照完整性，再在同一个事务核对两个版本、任务状态、保存和回读。客户端断线，先查原操作回执，不换 ID 重试。
5. 同一操作成功后，用回读报告核对每段的 Clip 位置、提示词指纹、参考身份和原选片。分批实施；上一批失败或发现新差异即停手，其他剧目不继续。
6. `--rollback --kind episode --id <id> --operation-id <idempotency-id> --recovery-out <new-file>`。仅无后续写入、未改变关联状态的 v2 镜像去重可直接恢复为一个更高版本。旧台账、旧格式转换、发生附带变更或并发写入时，只输出恢复副本，不重写协作历史或后来回执。已回滚的操作号不可重复执行。
