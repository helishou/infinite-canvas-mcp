# 共享来源审计与副本演练（P2a）

这些命令不会在启动、读取列表、打开画布或预检时运行。审计使用只读 SQLite 连接，不实例化 BackendDatabase，不迁移 schema，不调用引擎。没有默认 runtime.sqlite 路径。真实库修复（P2b）不是这些命令的功能。可显式开启 B 类历史投影映射的副本演练；默认仍只规划 A 类。

在仓库根目录，替换下面示例中的文件和剧目 ID：

```sh
pnpm shared-identity:audit --db /offline/source.sqlite --format json
pnpm shared-identity:plan --db /offline/source.sqlite --scope drama:my-drama --media-root /offline/media --output plan.json
pnpm shared-identity:prepare --db /offline/copy-v55.sqlite --scope drama:my-drama --media-root /offline/media --workspace /offline/rehearsal-001
```

audit 可汇总所有登记了共享画布的剧目；plan 一次只接受一个剧目。支持 schema 54/55 的只读审计，拒绝未知 schema；prepare 要求 v55 的隔离副本。根目录要用实际已授权的媒体根目录**绝对路径**；不写媒体文件。没有提供媒体目录、证据不完整、摘要/文件大小不匹配或文件越过该目录时不自动规划。目录已有、输出文件已存在、旧 schema 时不会覆盖原文件。prepare 不升级传入的库。按项目既有升级程序升级另一个副本，在该副本上再 prepare。

prepare 只读打开输入，使用 VACUUM INTO 建立包含 WAL 已提交数据的一致快照。验证 integrity_check 和 foreign_key_check，用快照创建独立工作副本、写入该副本专用标志；不会改输入数据库。新目录内保留校验过的备份、工作副本、manifest.json 和 plan.json。备份可能含私人剧集、任务等完整数据，只在本来获准的机器和目录内保管。

prepare 打印 planHash、backupHash。只接受刚生成的证据，不提供数据修复通用 SQL、任意数据库目标或强制覆盖入口：

```sh
pnpm shared-identity:apply --workspace /offline/rehearsal-001 --scope drama:my-drama --plan /offline/rehearsal-001/plan.json --expect-hash PLAN_HASH --backup BACKUP_SHA256
pnpm shared-identity:rollback --workspace /offline/rehearsal-001 --scope drama:my-drama --plan /offline/rehearsal-001/plan.json --expect-hash PLAN_HASH --backup BACKUP_SHA256
```

apply 与 rollback 均验证副本标记、目标路径、备份文件哈希、计划哈希、算法版本、作用域和备份上的独立重算；在 BEGIN IMMEDIATE 事务中按副本当前状态重算计划，不相信调用方传入的候选或 SQL。重复原样提交回读原结果。回滚仅删除本次实际新增的、带本计划证据的索引行，保留既有 canonical、alias、主体和实物节点。回滚后不得盲目重放 apply，重新建立演练副本。如果后续已有编辑、历史/回执写入或注册表变化，拒绝回滚，不覆盖新数据。恢复对照可单独只读打开快照，必要时复制至另一个新路径。绝不通过此工具还原正在运行的库。

## 如何读结果

- A：同一真实节点、相同剧目/类型、一致的明确规范身份且当前图片可核实。只在副本插入缺失的 canonical 与单跳 asset alias；绝不改变旧目录、资产编号或图片选择。计划中显示每一行。
- B：不同物理节点，正式制作源和实际绑定均可验证、当前全部内容与图片一致。列出活跃/冻结引用；对于有具体类型和地址的活跃位置，提供建议替换。在默认计划中只列建议。使用 `--include-projections` 的 plan 与 prepare 才可在空闲、明确归属、媒体等价且没有竞争权威的隔离副本中登记单跳 asset/node alias；正在排队、运行或归属不明的任务会阻止 B 类。原物理节点及旧目录行保留，不重写草稿或冻结输入；历史节点在界面显示只读来源链接，现有 live 消费方按确切权威来源解析，明确固定的历史图片选择仍读取原归档。未核实扩展仍需人工审阅，不能据此认定真实库可安全迁移。
- C：owner/kind/正式绑定、当前正文或媒体存在竞争，保留双方。
- D：源节点、目录、证明链或可核验媒体不全，保留快照。未知存储格式会列出 issues 而不写。仅有 sha、同名或近似造型不能证明同一角色。
- E：独立来源、单个正常节点、造型、消费引用不改。合法同名实体不因图像相同而合并。

每组包含来源组、规范/旧地址、媒体 storageKey/MIME/SHA、引用的表/行/字段/JSON Pointer、活跃或冻结分类；needsContext 表示未证明语义的命中，不是写入指令。盘点覆盖显式维护的 canvas、连接、草稿/发布/版本、任务、生产回执、快照等结构；未知/无地址的第三方扩展和外部系统不能据此宣布没有引用。发布、归档、冻结请求与媒体行不重写；同一份媒体清单不复制文件，也不触发 GC，演练期间须固定媒体，禁止独立 GC。在独立副本采用全表摘要反证意外业务变化，因此大库应预留备份磁盘和扫描时间，勿在在线请求中使用。本轮没有生产修复入口。

## 旧维护命令的兼容入口

`pnpm --filter @helishou/infinite-canvas-backend repair-dangling-shared-assets --db /offline/source.sqlite` 仍可盘点悬空、无法验证和过期的 missing 标志。旧 `--apply` / `--purge` 明确报错并退出；旧源不存在或当前无画布引用绝不是删除证明。

`node scripts/unify-shared-scene-assets.mjs --db /offline/source.sqlite` 仅盘点同一已确认场景节点上的多目录记录及未核实地址（也支持原 `DB_FILE` 环境变量）。不会挑选 canonical、改历史、关外键、重命名或删除记录。需要归并时使用上方完整证据审计与计划。P2a 默认只在准备好的副本登记 A 类别名；显式 `--include-projections` 可演练符合上述条件的 B 类单跳映射。计划算法 v2，旧计划须重新演练。不支持物理删除或生产库合并。无须安装旧写入工具。
