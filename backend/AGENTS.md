# Backend 开发约定

继承[根约定](../AGENTS.md)。凡涉及画布、任务、媒体绑定、引用或同步，先读[数据契约](../.agents/rules/canvas-contracts.md)。

## 职责与入口

- `src/server.ts` 与 `src/server/` 提供 HTTP；`src/mcp.ts` 提供共享 MCP；`src/canvas/` 管画布业务；`src/stores/` 与 `src/db.ts` 管持久化；`src/workflows/`、`src/comfyui/`、`src/runtime/` 管执行。
- 路由负责入参、鉴权和响应，业务复用既有 service/store。MCP、网页与后台任务共享逻辑，不各造一套任务、节点位置或结果回填。
- Backend 消费 `@basketikun/canvas-agent` 的导出契约。修改共享 schema/operation/reference 逻辑时检查生产者、校验、持久化、广播与读取端，不只改一个类型声明。
- 查询在存储层做项目过滤和分页，不先截断固定数量再在内存中过滤并宣称结果完整。
- 活动画布的项目头、节点和连线分表保存；完整原始快照沿 `stores/canvas-project-storage.ts` 读取，业务投影仍由原有 service 负责。维护扫描及内容指纹必须包含有序节点与连线，不能把 `canvas_projects.data_json` 项目头当作完整画布。当前读写只支持拆表布局，不在业务路径探测或回退到整图 JSON。
- 任务输入/参数、生成日志参数、画布操作历史使用当前 TEXT/Brotli，制作回执写 Brotli BLOB；通用 JSON 沿 `json-storage.ts`，回执沿 `receipt-storage.ts`。SQL JSON 查询先经 `stored_json_text` 解码，引用保护、历史指纹和脱敏不能把 BLOB 直接转字符串。格式变化更新 schema 版本；最低升级基线为 schema 52，更早库先用上一版完成升级。52→53 在已验证备份后事务内一次性收敛 gzip 和旧回执，解码旧格式仅留在迁移/离线维护边界；正常读写拒绝旧 gzip。后续容量维护沿统一 repack 入口，不保留会重新写入旧编码的命令。

## 数据、媒体与执行

- SQLite 是业务权威；媒体在 Backend 媒体目录。数据目录读取实际配置，不根据仓库位置、历史本机路径或端口猜。
- 文件、目录和存储格式迁移：先备份，复制后校验，确认索引与文件一致再切换；保留原文件，不因字段冗余就直接删掉用户唯一记录。
- 通用任意文件资产复用媒体与资产记录；保留文件名/MIME/扩展名/字节数/storageKey，按所属项目隔离。清理前检查共享关系。
- ComfyUI 安装目录只承载执行缓存；设置它不得改 MEDIA_DIR。输入按需准备，输出归档回 Backend。
- AI Key 随渠道配置存 SQLite，浏览器和 Backend 均可能按执行器读取使用；日志脱敏，不把密钥放 URL 或对外宣称只驻留某一端。
- 用户自定义脚本留在浏览器沙箱，不能搬到 Node 用 new Function/vm 执行；任务创建、认领、终态和结果权限见数据契约。
- H3 保留模型缓存时，同一工作流的成功任务不得主动调用全局 `/free` 清空执行缓存；切换工作流时在下一次提交前统一请求释放模型与内存；明确关闭缓存或任务失败时再清理。原生 Loader 复用只在节点 schema 声明支持时传入，采样与解码的显存释放仍执行。验证复用、关闭、失败及不支持该能力的节点。

## MCP 与运行现场

- 新增或修改 MCP 工具遵循[MCP 工具契约](../.agents/rules/mcp-contracts.md)；方法与验证见[工具开发指引](../.agents/skills/canvas-h3-implementation/references/mcp-tool-development.md)。

- 外部客户端连接常驻 Backend `/mcp` Streamable HTTP。session 上下文隔离，插件声明轮询由 Backend 统一维护；stdio 仅兼容。
- HTTP session 在进程内存中，服务重载后须让客户端重新初始化；不要误判成项目数据丢失，也不要为每个会话新建业务 Backend。
- `dev` 与 `dev:watch` 使用带空闲保护的开发重载器，监听 Backend 源码和共享包 dist；媒体任务、待确认任务、Agent／生产代理回合或写请求未结束时延后重载。`dev:once` 为单次启动，`start` 消费 Backend dist。只有实际消费 dist 时才必须重建 Backend；共享包源码仍须先构建 dist，再确认消费进程重载。
- 根目录 `start:backend` 构建共享包与 Backend 后通过常驻代理加载 dist，关闭源码监听。开发重载须保留未转发请求的原等待窗口；关闭 Backend 与 Agent 事件流后结束对应连接，避免 keep-alive 把退出拖到强制退出兜底。相关回归覆盖重复未就绪通知、真实子进程重载及长 keep-alive 事件流。
- 端口、lock 文件和进程名都不是唯一证据；核对命令行、端点响应和相关日志，不批量清理服务。

## 改动验收

- 路由/契约变更验证受影响输入、返回值和拒绝路径；幂等提交验证重复请求不会再次执行或扣费。
- 迁移与并发场景使用临时数据库/项目，覆盖原数据保护、事务回滚、revision 和回执；不能在真实用户数据上“试一下迁移”。
- 生成链验证 taskId → 子任务/promptId → 归档媒体 → 活动节点绑定；ComfyUI success、目录里有文件或旧结果存在都不代表验收。
- 模型或工作流新增优先扩展已有执行器注册和输入契约；不要为每个模型再开专用 MCP/API。
- H3/ComfyUI 排障方法按需读[工程 Skill](../.agents/skills/canvas-h3-implementation/SKILL.md)。

## Production 编译素材

- 当前 Clip 的镜头、参考和最终正文沿制作稿 `/ops` 一次保存，不调用旧 Acheng 编译、不创建编译或返修任务。只读源稿结构校验、现有流水线唤醒和历史编译任务恢复是不同路径，不把它们当作本轮编译或出片。
- 编译只解析已登记在 Backend `media_files` 的正式媒体路径；SQLite 的 `storageKey` 与 SHA-256 是持久身份，媒体字节只保留在 MediaStore。缺少索引或摘要不匹配时阻塞编译，不在 `production-compilations/inputs` 建第二份内容池。
- prepare 与 enqueue 共用 `collectMaterial` / `resolveArchivedMaterial` 校验入口；编译器只在单次作业工作目录写临时产物，完成、失败或取消后清理。绝对路径仅允许在执行期间交给编译器，禁止写入持久源稿、作业摘要或回执。
