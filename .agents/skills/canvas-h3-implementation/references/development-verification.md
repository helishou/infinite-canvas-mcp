# 运行与验证

触发：构建、启动、重载、改动不生效。执行边界遵循[根约定](../../../../AGENTS.md)，不把本表变成每次全跑的清单。

## 先辨认消费者

| 修改/消费者 | 生效路径 | 必要动作 |
|---|---|---|
| Backend dev / dev:watch | 带空闲保护的开发重载器，监听 Backend src 和共享 Agent dist | 核对 pending / ready 日志与新 PID；运行任务、待确认、Agent 回合或写请求会延后重载 |
| Backend dev:once | `tsx src/index.ts`，单次启动 | 核对实际进程是否加载源码，需要时再处理必要重载 |
| Backend start 或明确的 dist 消费方 | `backend/dist` | 根目录 `corepack pnpm --filter @helishou/infinite-canvas-backend run build` |
| 根目录 start:backend | 构建共享包与 Backend 后，由常驻代理加载 Backend dist，关闭源码监听 | 空闲后停止原 Backend，再启动；源码和构建变化需下次启动应用 |
| Backend 导入 canvas-agent | 包 exports 指向 `canvas-agent/dist` | 根目录 `corepack pnpm --filter @basketikun/canvas-agent run build`，确认消费进程加载 |
| 普通画布插件 | `web/public/plugins` 的 bundle | 根目录 `corepack pnpm run build:plugins`，核对实际加载 URL |
| H3 内置 UI，Vite dev | HOST_SYSTEM_PLUGINS 引用源码 | HMR 后验证页面 |
| H3 内置 UI，静态页面 | Web 打包后的 JS | 根目录 `corepack pnpm --filter infinite-canvas run build` |

根目录 `corepack pnpm run build` 按显式链 `build:plugins → canvas-agent → backend → web` 执行，不依赖 workspace 的任务顺序；`corepack pnpm run typecheck` 会先构建 canvas-agent，因为 web 的类型来自它的 `dist`。只改单个 workspace 时才用 `corepack pnpm --filter <workspace> run <script>` 单跑。

`web/dist` 是构建快照，只有重建 Web 才会更新宿主 JS，而 H3 的 UI 就在宿主 JS 里。H3 不产出 `web/public/plugins` 副本（其 build 传 `publicDir: null`），改它只需刷新页面或重建 Web；其余官方插件核对 `web/public/plugins` 产物。被 Git 忽略的产物仍是本地运行所需，提交源码不代表进程更新。

H3 版本来源与 SDK 构建规则见[插件约定](../../../../plugins/canvas/AGENTS.md)。默认开发命令可能变化，每次以当前 package 和实际命令行为准。

## 服务与会话

- 生产代理池启用时，重载前除普通会话 `codexBusy` 和媒体任务外，还要读取 Backend `/production/worker-status`，确认生产／审核代理池 `busy=false`；旧进程未提供此接口时，核对持久工作记录与该进程已加载能力，不能把普通会话空闲当成生产代理空闲。
- 开发重载同时等待已排队或正在执行的正式编译完成；编译请求返回后后台工作仍算忙碌，不能只用 HTTP 写请求结束判断可重载。
- 核对端点、完整命令行、PID、创建时间及相关日志；LISTENING、lock 文件或同名进程不能单独证明正确版本。
- 已授权的存储维护窗口可由现有 `backend.lock` 登记实际维护进程；持有者仍存活且命令行确属该数据目录的维护写入时，不因它不是 Backend 进程就删锁或自动拉起服务。维护结束后释放自己的登记并恢复原启动入口，不能按经过多久推断维护失效。
- `dev:local` 会清理旧服务，不作探活；不启动第二套服务或按进程名/端口批量停止。
- `scripts/dev-engine.mjs` 监听 `comfyui2api/src` 与 `comfyui2api/web/src`：源码变化后等引擎任务表空闲再重建 dist 并重启子进程（debounce 500ms、空闲重试 2s，`--no-watch` / `COMFYUI2API_NO_WATCH` 关闭）。工作流图 JSON 即时生效，字段配置仍须走 `PUT /api/workflows/{name}/config`；改脚本自身需重启 dev 栈。
- 已授权重载只操作未加载变更的相关服务；已有 watch 更新不要再重启。Vite 与 ComfyUI 不因 Backend 变更一起重启。
- 默认 MCP 使用常驻 Backend `/mcp`。Backend 重载使内存 session 失效，客户端重新初始化；先分清实际聊天客户端与 gateway。
- 旧 schema、旧 bundle、旧进程和业务异常是四类问题，分别取证。修改文件 mtime 强制重载也属于服务动作，不能作为绕过授权的技巧。

## 精确验证

根/workspace `corepack pnpm test` 通过 `scripts/test.mjs` 枚举各包的整个 src 测试目录，不会把附加文件名当过滤条件。只测单文件时，从能解析 tsx 的 workspace 使用 Node 的显式文件参数，例如：

```powershell
node --import tsx --test src/canvas/collaboration.test.ts
```

示例在 backend 目录运行，测试文件按改动选择。若 tsx 解析失败，参照 scripts/test.mjs 的 createRequire 解析已安装依赖，不为探针下载替代版本。含浏览器环境的测试使用项目已有 harness，不把 Node 执行结果当浏览器验收。

- 共享契约：选择直接生产者/消费者的现有测试。
- 数据与任务：用临时项目或数据库覆盖本次影响的状态转换和失败路径。
- UI：检查 JSX 边界，再按[页面验证](live-page-verification.md)检查实际交互。
- 纯指引：检查引用、作用域、重复/矛盾和差异；无需业务构建。

检查通过后仅在有新修改、失败或未消除疑点时重跑。报告构建成功、进程已加载和行为已通过时，分别给出对应证据。
