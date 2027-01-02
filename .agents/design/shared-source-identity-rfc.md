# 共享角色来源歧义（CHARACTER_SHARED_SOURCE_AMBIGUOUS）根治 RFC

- 状态：提案 / 待评审（本轮只出方案，不改源码、不迁移数据）
- 日期：2026-12-26
- 范围：backend（drama production-edit、canvas 共享资产库、maintenance、迁移）、web（制作台异常恢复 UI）、canvas-agent 共享契约；不涉及 ComfyUI / 媒体字节 / 已发布归档分集
- 关联：`.agents/rules/canvas-contracts.md` 第 63–82、113 行；`backend/AGENTS.md`（数据迁移、MCP、运行现场、改动验收）；`backend/src/drama/production-edit/subjects.ts`、`backend/src/canvas/drama-asset-library.ts`、`backend/src/drama/production-character-guard.test.ts`

---

## 1. 问题与实测证据

第 6 集制作台 `create_manual_director_asset` 报 `HTTP 400 CHARACTER_SHARED_SOURCE_AMBIGUOUS：请明确选择共享角色节点`。这不是凤凌霄一条脏数据，而是"一份身份、多份派生副本，靠延迟同步 + 读取时/离线对账维持一致"的结构反复在不同入口冒头。

只读统计（`~/.infinite-canvas/runtime.sqlite`，`mode=ro`；共享画布 `production-shared-assets-fe5ca0b…`）：

| 事实 | 数值 / 内容 |
|---|---|
| `sharedAssetSource` 来源记录总数 | 206 |
| 其中 `shared-` 派生别名 | 90 |
| `sourceNodeId` 指向导演制作投影节点（`production-entity-…`）而非库源 | 14，跨 3 个共享画布 / 3 个剧目 |
| 投影指针中 `sharedAssetSource.assetId` 指向别名自身（不回指 canonical 资产）的脑裂记录 | 6 / 14 |
| 同一 `(sourceProjectId, sourceNodeId)` 挂多条 asset 记录（canonical 富记录 + 零引用别名）的组 | 26 |
| 共享画布非 look 角色节点 / 不同资产 ref / 同时有库节点+制作投影的资产 | 7 / 6 / 1（当前仅凤凌霄 `MANUAL_CHARACTER_mxnh1vmv`） |

凤凌霄在共享画布的双节点：

- 库源 `library-MANUAL_CHARACTER_mxnh1vmv`：`sharedLibraryAssetId=characterAssetId=MANUAL_CHARACTER_mxnh1vmv`，无 `productionAssetId`/PE；canonical 记录 `MANUAL_CHARACTER_mxnh1vmv`（source=studio）与库别名 `shared-ccea3de64…` 的 `sourceNodeId` 都指向它。
- 共享导演制作投影 `production-entity-bc1eaffd8a226f8ab764b425`：`productionAssetId=MANUAL_CHARACTER_mxnh1vmv`，`productionEntity={ownerKind:"canvas", ownerId:<共享画布>, entityId:"CHAR_MANUAL_CHARACTER_mxnh1vmv"}`，`productionLayoutUnitId=entity:character:CHAR_MANUAL_CHARACTER_mxnh1vmv`；投影别名 `shared-bcd31a89…` 的 `sourceNodeId` 指向它，且该别名 `assetId` 自指。

时序（created_at）：canonical 与库别名 2026-12-14 16:13:10/11（sn=library）；投影别名 16:31:13（共享制作稿投影同步延迟产生）。

解析逻辑分散：`backend/src` 内 `sharedSource/sourceNodeId/listSharedAssetRecordsForProject/canonicalSharedAssetIds/rebind` 相关匹配 414+ 处、60+ 文件（`drama-asset-library.ts`、`db.ts`、`drama/production-edit/*`、`drama/entity-nodes.ts`、`drama/auto-reference-bindings.ts`、`drama/pipeline-asset-image.ts`、`drama/import-work-assets.ts`、`canvas/generation-target.ts`、各 dispatcher、`maintenance/*`）。前端无候选/重绑出口：web 不识别该错误码、无"选择共享角色节点"UI、无 rebind 调用，制作台弹窗仅"复制详情"。

---

## 2. 根因分层

1. **直接触发（已做局部修复）**：`manualCharacterSource`（`subjects.ts`）在共享画布按名找唯一来源节点，凤凌霄库源 + 制作投影两个同名非 look 节点使旧逻辑 `nodes.length !== 1` 直接判歧义。已改为：同名节点先按显式 canonical 资产 id（`productionAssetId || sharedLibraryAssetId || characterAssetId`）归组，同资产双视图不按数量误拒，再逐节点用 `sharedAssetSource` 四元组严格校验选源；异资产 id 或节点缺身份仍 `AMBIGUOUS`。回归测试 `production-character-guard.test.ts` 7/7 通过、backend `tsc --noEmit` 0 错。**这是读取时归并的一个入口点修复，不是结构根治。**

2. **写入侧结构根因（反复之源）**：共享素材节点同步器 `syncSharedCanvasAssetRecords`（`drama-asset-library.ts:48-69`）扫描共享画布的每个 character/scene/prop 节点并 upsert 来源记录，**不区分"资产库源节点"与"共享导演制作稿投影节点"**。
   - 别名 id 是确定性派生：`sharedNodeAssetId(dramaId, nodeId) = "shared-"+sha256(dramaId+"\0"+nodeId).slice(0,24)`（`drama-asset-library.ts:33`）。
   - 对库源节点，`preferredId=sharedLibraryAssetId` 命中 canonical（`MANUAL_…`），来源正确回指。
   - 对导演制作投影节点（`production-entity-…`，带 `productionEntity/productionLayoutUnitId`），同步器把它当成新的共享素材节点：找不到 `sharedLibraryAssetId` 对应记录时用 `sharedNodeAssetId(dramaId, 投影节点id)` 新建 `shared-<hash>`，并写 `sharedAssetSource={dramaId, assetId: 该shared别名自身, sourceProjectId, sourceNodeId: 投影节点id}`。于是产生 `sourceNodeId` 指向投影、`assetId` 自指的脑裂来源（14 条投影指针、6 条自指）。
   - 叠加资产库节点（`library-`）与共享导演制作稿（`ownerKind=canvas` 的独立 production：`character_registry/asset_cards/asset_plan` + 画布 `production-entity` 投影）在同一共享画布并存，形成"库身份 + 制作真值投影"双载体，靠事后 `sharedAssetSource` 指针与读取时 `canonicalSharedAssetIds` 归并、离线 maintenance 脚本（`repair-dangling-shared-assets`、`reconcile-shared-asset-consumers`、`deduplicate-media-paths`、`prune-production-receipts`）兜底。多副本 + 延迟/离线对账的模型不变，歧义、悬挂、引用失效就会换入口反复出现。

3. **交互/契约缺口**：错误码要求"明确选择共享角色节点"，但后端只抛字符串、不返回结构化候选，前端弹窗只有复制详情，没有选择器或重绑通道，歧义即死锁，只能靠后端归并补丁或 agent/直连数据处理。

契约其实已规定目标态：`canvas-contracts.md:65`（共享画布唯一节点为内容权威，正文/媒体/形象/声音从源节点派生）、`:74`（稳定实体 ID + 正式 owner 绑定，不按名称匹配；共享节点登记/主体/引用/本集节点同一事务）、`:76`（角色/场景/道具只有实体节点一个画布载体，`asset:<id>` 并入 `entity:<kind>:<id>`，`director.assets[assetId].nodeId` 与 `pictureBindings[].sourceNode` 指向同一实体节点；同一实体出现第二个图片节点即为缺陷）、`:78`（共享资产专属画布 + 独立制作记录，但不给同一对象另建制作真值）、`:81-82`（唯一内容源是共享画布节点，`sharedSource` 只存来源身份，只按稳定 sourceProjectId/sourceNodeId 对齐，不按名称猜，普通节点写入不得伪造共享身份）、`:69`（迁移先备份、按稳定资产 ID/唯一明确来源接入、不按名称合并、不移动既有共享节点、保留旧节点差异与未确认草稿）。

---

## 3. 目标与非目标

**目标**

- 一个共享角色/场景/道具在来源语义上只有一个稳定源节点身份；导演投影、分集 adopt、`SHARED_/shared-` 记录都是它的派生/兼容映射，不再产生 sourceNodeId 指向投影或 assetId 自指的独立来源。
- 来源解析收敛为单一领域函数，所有写入口（MCP production_edit、web ops、adopt/准备、rebind、图片/参考绑定、导入、生成目标、maintenance）复用，禁止各入口再写按名过滤/猜测。
- 任何残留歧义都有确定性用户出口：结构化候选 + 显式选择/重绑，而不是死锁弹窗。
- 存量分裂可在备份、事务、可回滚、不按名称合并、不移动共享节点的前提下收敛；已发布归档分集与在途任务/冻结输入不被改写。

**非目标（本期不做）**

- 不重写已发布/已归档分集（如 ep4 publishedVersion 7）的历史源稿与成片；归档只读。
- 不重跑成功生成任务、不直连 ComfyUI、不在迁移框架外直写 SQLite（只读诊断除外）。
- 不做全仓大重构/重命名运动；不删除用户唯一资产记录、媒体或未确认草稿。
- 不改变 H3 生成、媒体字节、计费/幂等回执语义。

---

## 4. 分期方案

### P0 — 止血与确定性出口（后端契约 + web UI，不迁移数据，风险低，可独立交付）

1. **结构化歧义响应（backend）**
   - 在 `CHARACTER_SHARED_SOURCE_AMBIGUOUS`（及相关共享来源解析失败）抛出/HTTP 400 响应中，除现有 `message`（保留原文案兼容旧前端/日志）外，增加机器可读体：
     ```json
     { "code": "CHARACTER_SHARED_SOURCE_AMBIGUOUS",
       "message": "请明确选择共享角色节点",
       "dramaId": "…", "name": "凤凌霄",
       "candidates": [
         { "sourceProjectId": "production-shared-assets-…", "sourceNodeId": "library-MANUAL_CHARACTER_mxnh1vmv",
           "assetId": "MANUAL_CHARACTER_mxnh1vmv", "dramaId": "…", "kind": "character",
           "name": "凤凌霄", "aliases": ["凌霄凤君"], "nodeRole": "library",
           "thumbnailStorageKey": "<定妆图 storageKey，可空>", "alreadyAdopted": false }
       ],
       "resolution": { "explicitOp": "create_manual_director_asset", "supportsRebind": true } }
     ```
   - 候选由统一解析函数（见 P1）在"归并后仍多源 / 无唯一 canonical"时产出：库源节点优先、带 `sharedLibraryAssetId`/定妆图、标注 `nodeRole=library|projection` 与是否已 adopt；投影别名（assetId 自指、sourceNodeId=production-entity）不作为首选 canonical，可作为"制作投影"次要项或不返回。
   - 路由/错误中间件把该结构放进 HTTP 400 body（现有 `request.ops.0 … 失败：CODE：中文` 文本格式保持，避免破坏复制详情与日志）。

2. **显式、幂等的提交/重绑通道（backend，复用既有能力）**
   - `create_manual_director_asset` 已支持 `assetPlan.sharedSource` 显式四元组与 `op.subject`（`subjects.ts` `createManualAsset`：`op.assetPlan.sharedSource || manualCharacterSource(...)`，sharedSource 分支做 `existingPlan`/`existingSource`/stableAssetId/`getAssetRecord` 来源占用校验）。前端选定候选后直接带显式 `sharedSource={dramaId,sourceProjectId,sourceNodeId,assetId}` 重提，跳过隐式按名猜。
   - 或对已存在 subject 用 `rebind_director_subject {subjectId, sourceProjectId, sourceNodeId}`（MCP `production_edit` 已有该 op；**实现前核对其 backend 处理函数、适用 owner=episode/canvas、expectedRevision 与幂等 operationId**）。
   - 保持 `expectedRevision`、幂等 `operationId`、不重复建档/不重复扣费；来源占用（assetId 已被其他 source 绑定）仍按现有校验拒绝并返回可读原因。

3. **制作台异常恢复 UI（web）**
   - 弹窗组件范围：`web/src/pages/drama-studio/studio-inbox-failures.ts`、`studio-detail-panel.tsx`、`use-studio-data.ts`（"本集异常/复制详情"所在链路；实现前定位确切组件与错误解析）。
   - 识别 `code=CHARACTER_SHARED_SOURCE_AMBIGUOUS`（或 body 含 candidates）：在"复制详情"旁增加"选择共享角色节点"，用 antd `List/Select` 展示候选（名称 + 别名 + 定妆缩略图 + 来源标签"共享库 / 制作投影" + 所属共享画布），选定后：
     - 若本集尚无该角色 subject → 用原 operationId 意图 + 显式 `sharedSource` 重提 `create_manual_director_asset`；
     - 若 subject 已存在但绑定歧义 → `rebind_director_subject` 到所选 `sourceNodeId`。
   - 无 candidates（真异资产同名且无法自动列源）时保留现有复制详情，不静默猜测；失败提示留在发起工作区，不把完整 HTTP/JSON 当唯一 UI（web AGENTS：诊断按当前对象、合并同因、给恢复入口、复用 `services/` 与 i18n `zh-CN/en-US`）。
   - 验收：第 6 集凤凌霄弹窗可选库源 `library-MANUAL_CHARACTER_mxnh1vmv` 并成功登记、revision 推进、不新建本地 `MANUAL_CHARACTER_*` 第二档案；真异资产同名仍列候选/拒绝；重复提交幂等；浏览器实测 + 相关 `web` 测试。

### P1 — 写入侧强归并 + 统一身份解析（backend 为主，中风险，停止新分裂）

1. **单一身份解析领域函数**：在共享资产库/制作编辑共享位置（建议 `drama-asset-library.ts` 或新建 `drama/shared-identity.ts`）实现
   `resolveSharedIdentity(db, { dramaId, projectId?, name?, sourceNodeId?, assetId?, subject? })`：
   - 优先级：显式 `sourceNodeId/assetId/sharedSource` ＞ 稳定资产 id 归并（`productionAssetId/sharedLibraryAssetId/characterAssetId` + canonical/`shared-`/`SHARED_` 别名经 `canonicalSharedAssetIds`）＞ 唯一 canonical 来源（库源节点优先，投影仅在其记录回指 canonical 时作为同来源视图）＞ 结构化多候选/歧义。
   - 返回 `{ status:"unique", source } | { status:"candidates", candidates } | { status:"none" }`，不抛字符串猜测；写入口在 `status=unique` 时继续，`candidates` 时走 P0 显式通道。
   - 收敛入口（逐个替换各自按名/候选过滤）：`manualCharacterSource`（subjects.ts，保留已加同资产归并作为该函数的一个调用方/测试）、`rebind_director_subject`、共享画布 adopt/准备（prepare/ensure）、`auto-reference-bindings.ts`、`drama/entity-nodes.ts`、`pipeline-asset-image.ts`、`import-work-assets.ts`、`canvas/generation-target.ts` 与 image/video/text dispatcher、MCP `production_edit`、maintenance 对账。禁止新增入口再写 `characterName === name` 式来源猜测（造型/look 仍须显式选择，不纳入同名归并）。

2. **修写入侧分裂（结构根因）**：共享素材节点同步器 `syncSharedCanvasAssetRecords`（`drama-asset-library.ts:44-70`）扫描共享画布节点时区分节点角色：
   - 带 `metadata.productionEntity` / `productionLayoutUnitId`，或 id 前缀 `production-entity-`（**实现前核对投影节点 id 生成规则与 nodeRole 标记，优先用显式 metadata 而非 id 前缀猜测**）的，是共享导演制作稿的布局投影，不是新的共享素材源。
   - 投影节点归并到其 `productionAssetId`/`productionEntity.entityId` 对应的库源节点 canonical 记录：**不得**对投影调用 `sharedNodeAssetId(dramaId, projectionNodeId)` 派生独立 `shared-` 来源，**不得**写 `sourceNodeId=投影节点` 或 `assetId` 自指的 `sharedAssetSource`。`sharedAssetSource.sourceNodeId` 的合法值是库源节点（`library-` / 带 `sharedLibraryAssetId` 的源）；投影与源的关系用 `productionAssetId/entityId/layoutUnit` 表达，不伪造共享来源身份（契约 82：普通节点写入不能伪造共享身份）。
   - 库源节点同步维持现有 `preferredId=sharedLibraryAssetId` → canonical 优先、`sharedNodeAssetId` 兜底别名的行为；同一源的 canonical + 零引用别名仍由 `canonicalSharedAssetIds` 归并读取。

3. **事务内幂等与删除清理**：库节点 / 共享制作稿 / 投影 / 别名 / 分集 adopt 与 `pictureBindings` 在同一 Backend 事务创建或移除（契约 67、74）；删除共享源时同事务做引用检查与别名/投影清理（`director-asset-delete.ts`、`deleteDramaAsset` 别名清理分支），不再遗留零引用 `shared-`、投影指针与自指来源。幂等 operationId/receipt 保证重试不重复建档。

4. **不变量测试（临时 db，不碰真实用户库）**，扩展 `production-character-guard.test.ts` / `drama-asset-library.test.ts`：
   - 一个共享资产在共享画布至多有一个"被 `sharedAssetSource` 指向的源节点"；投影节点不产生独立来源记录。
   - `sharedAssetSource.sourceNodeId` 必须是库源节点，不得为 `production-entity-*`；别名记录 `assetId` 必须回指 canonical/源资产，不得自指（现有 6/14 自指为非法态）。
   - 库源 + 制作投影双节点同资产归并为唯一来源（已加凤凌霄用例）；异资产同名仍 `AMBIGUOUS`/返回 candidates；造型/look 不被同名归并。
   - adopt / rebind / 删除的幂等、引用检查、别名清理与 revision/回执；重复 op 不产生第二资产或重复扣费。
   - 同步器对"先库+canonical、后投影"（凤凌霄 16:13→16:31 时序）与"投影先于库"两种顺序结果一致。

5. **存量巡检与可选修复**：新增/扩展 maintenance 为 `reconcile-shared-source-identity`（默认 **dry-run 只读报告**：投影指针、自指别名、一资产多源、双节点、零引用别名）；`--apply` 显式授权才写，写前自动备份。可复用 `repair-dangling-shared-assets.ts` / `reconcile-shared-asset-consumers.ts` 的扫描与回执框架。修复按稳定资产 ID / 唯一明确来源接入，**不按名称合并、不移动既有共享节点、保留未确认草稿与旧节点差异**（契约 69）；无法唯一映射的进隔离报告，不丢弃、不猜并。

### P2 — 身份模型终态 + 版本化迁移（大，跨包，需明确授权、备份、灰度）

1. **单一源身份与确定性派生（落实契约 65/76/78/81/82）**
   - 一个共享角色在共享画布只有一个稳定源节点身份；明确"资产库视图 `library-`"与"共享导演制作稿投影 `production-entity-`"主从：投影是纯派生布局，不持有独立 canonical 资产身份/来源记录；或在评估布局/H3/制作稿/web/插件影响后，将两视图物理合一（`director.assets[assetId].nodeId` 与 `pictureBindings[].sourceNode` 指向同一实体/源节点，契约 76）。共享资产专属画布保留独立制作记录，但不另建与库身份并行的"制作真值"（契约 78）。
   - 投影 node id / entityRef / `productionLayoutUnitId` / `SHARED_<proj>_<node>` 资产 id 由源 node id + 作用域按固定规则**确定性派生/可重算**（`sharedNodeAssetId` 已是 `dramaId+nodeId` 的 sha256；`production-entity-<hash>` 与 `entity:<kind>:<id>` 的生成规则在实现前核对 `drama/entity-nodes.ts`、`drama/production-layout*`、`production-canvas.ts`：若为随机 hash，改为可重算派生或维护一张不可变源→投影映射表），消除"随机 id + 事后 sharedAssetSource 指针缝合"。
   - `sharedAssetSource` 唯一指向源节点；`shared-`/`SHARED_` 仅保留为 asset 记录 id 的兼容映射，不再产生 sourceNodeId=投影 或 assetId 自指的来源。读路径 `canonicalSharedAssetIds` 归并在迁移完成前保留为兼容兜底，但不再新写分裂数据。

2. **存量版本化迁移**
   - 走现有版本表/迁移框架（`schema_migrations`、`director_source_migrations`、`drama_asset_versions`、`episode_production_versions`、`canvas_production_versions`；注意 `PRAGMA user_version=0`，版本不由 user_version 维护，**实现前核对 `db.ts` 迁移注册与当前最高版本**；backend 约定最低升级基线 schema 52、52→53 为"已验证备份后事务内一次性收敛"范式）。
   - 迁移对象：14 条投影指针（3 共享画布/3 剧目，含 6 自指别名）、90 条 `shared-` 别名、26 组一源多记录、凤凌霄等库+投影双节点，以及分集 `asset_plan[].sharedSource` / `pictureBindings[].sourceNode` 中指向投影的引用。
   - 流程：备份 `runtime.sqlite` 与媒体/资产目录 → 在备份副本/临时库演练并校验行数与来源四元组 → 事务内迁移（投影来源归并到库源 canonical、自指别名回指或降级为兼容别名、双节点保留不移动但来源唯一、分集引用重指源节点）→ 版本行 + 迁移回执 + 校验报告；无法唯一映射的隔离列出、保留旧记录与草稿，不按名称合并、不移动共享节点（契约 69、113）。提供回滚备份与旧版本读取边界；不在真实用户库"试迁移"。

3. **跨包与运行现场**
   - 共享契约在 canvas-agent（`shared-asset-reference`、`production-contract`、MCP `production_edit`/`rebind_director_subject` schema）改动后，先构建 canvas-agent `dist`，backend 经 `@basketikun/canvas-agent` 消费；web 与内置 H3 插件适配候选 UI/新字段。MCP schema 改动需完全退出并重启 Hermes 才生效。
   - :17370 为 `dev-backend-watch.mjs`（dev 监听，空闲保护重载）：不批量杀进程、不跑会清理旧服务的 `dev:local` 探活；共享包 dist 重建后确认消费进程重载与 ready 日志。`start`/dist 消费路径才需重建 Backend dist 并经常驻代理加载。

4. **灰度**：只读巡检报告 → dry-run 迁移 → 备份后单共享画布/单剧目灰度（凤凌霄所在 `fe5ca0b…` 或最小 `3a3b9f33…`）→ 校验来源/引用/制作稿/图片绑定与第 6 集 adopt → 全量；保留回滚备份。

---

## 5. 兼容性、风险与验收

- **旧前端/旧文案**：HTTP 400 `message` 与 `request.ops.0 … CODE：中文` 文本保留，新增结构化 `code/candidates` 为增量字段；旧 `shared-`/`SHARED_` id 与 `canonicalSharedAssetIds` 读归并在 P2 迁移前持续兼容，不一次性删除别名。
- **已发布/在途**：归档分集（ep4 publishedVersion 7）不重开不回写；在途任务冻结输入、Prompt/分镜/时长/历史快照不改写（契约 82、107）；不重跑成功任务、不主动 `/free` 模型缓存。
- **幂等与回执**：显式 sharedSource/rebind/迁移/修复均带 operationId/版本/回执，重复请求恢复原结果，不重复建档、扣费或迁移。
- **验收矩阵**：
  - 单测：`node --import tsx --test src/drama/production-character-guard.test.ts src/canvas/drama-asset-library.test.ts`（及受影响 maintenance/entity-nodes 测试）；backend `tsc -p tsconfig.json --noEmit`。
  - web：`corepack pnpm --filter infinite-canvas run test -- <精确文件>` 注意根 `scripts/test.mjs` 会枚举全 workspace，精确单测按 `development-verification.md`；`pnpm run build`/HMR 后浏览器在第 6 集实测弹窗候选选择→登记成功→刷新/重开一致。
  - 数据：巡检数字前后对比（投影指针 14→0、自指 6→0、一源多记录/双节点来源唯一）；迁移仅在备份副本演练 + 回执/回滚验证，真实库迁移需单独授权与备份确认。
  - 现场：核对 :17370 命令行/PID/ready 与重载日志，不杀在跑媒体或 Agent 回合。

## 6. 实现前必须核对的清单（不猜）

1. `rebind_director_subject` 的 backend 处理函数、适用 owner（episode/canvas）、subjectId/sourceProjectId/sourceNodeId 校验、expectedRevision 与幂等回执；MCP `production_edit` schema 与 web ops 是否同一入口。
2. `production-entity-<hash>` 节点 id 与 `entity:<kind>:<id>` layoutUnit 的生成是否确定性（`drama/entity-nodes.ts`、`drama/production-layout-geometry.ts`、`drama/production-canvas.ts`、canvas-agent `shared-asset-reference`）；投影节点是否已有可靠 `nodeRole`/`productionEntity` 标记可供同步器识别，避免用 id 前缀误判。
3. 共享素材同步器 `syncSharedCanvasAssetRecords` 的全部调用方与 `SHARED_<proj>_<node>` / `shared-<hash>` 别名在 adopt、`pictureBindings`、`referenceBindings`、H3 `registerH3ReferenceAssets`、图片归档中的消费方，确保"投影不建独立来源"不打断既有跨集引用与媒体身份。
4. 前端"本集异常/复制详情"确切组件与 production ops 错误解析（`studio-inbox-failures.ts` / `studio-detail-panel.tsx` / `use-studio-data.ts`），以及现有 antd 候选/缩略图模式（可参考 `components/prompts/canvas-cover-picker.tsx` 的节点+storageKey 候选）。
5. `db.ts` 迁移注册、当前最高 schema/迁移版本与 `schema_migrations`/`director_source_migrations`/`drama_asset_versions` 职责；52→53 事务迁移与备份/回滚范式；媒体与 `runtime.sqlite` 备份位置和校验方式。
6. 凤凌霄所在共享画布 `fe5ca0b…` 与另两个（`b71a0291…` 5 条、`3a3b9f33…` 8 条）投影指针/自指别名的逐资产归属，作为 P1 巡检与 P2 迁移的真实样本（只读导出，不按名称合并）。

## 7. 分期交付与回滚

- **P0**：后端结构化候选 + 显式 sharedSource/rebind 通道 + web 选择弹窗。独立可上线、可回滚（前端隐藏选择器即退回复制详情，后端增量字段不破坏旧端）；直接消灭"歧义死锁只能找 agent/改库"。
- **P1**：统一 `resolveSharedIdentity` 并收敛入口；同步器停止为导演投影写独立/自指来源；事务清理 + 不变量测试 + dry-run 巡检/可选 `--apply` 修复。新数据不再分裂，存量由备份后的维护修复收敛；每步独立测试与回执。
- **P2**：身份模型终态（单一源身份 + 确定性派生 + 投影/库视图主从或合一）+ 版本化备份迁移 + canvas-agent/web/插件跨包与灰度。工作量与风险最大，需单独授权、备份、迁移演练与灰度窗口；已发布归档与在途任务不回写。
