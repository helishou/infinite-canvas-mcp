# Infinite Canvas Agent

Canvas Agent 是 Infinite Canvas Backend 内置的导演会话运行时。**新安装只启动 Backend 和 Web**：网页走 Backend 的 `/agent`，外部 MCP 客户端走同一个 Backend 的 `/mcp`。两者使用同一份画布、素材和任务数据。

| 你的目标 | 使用入口 |
| --- | --- |
| 在网页使用画布或导演面板 | 网页「配置与偏好 → 连接与目录」，填 Backend 地址（本机默认 `http://127.0.0.1:17370`）和密钥 |
| 在 Codex App 或其他 MCP 客户端里操作画布 | Backend 的 Streamable HTTP `http://127.0.0.1:17370/mcp` |
| 维护只能访问旧 `17371` 地址的客户端 | 启动已运行 Backend 的 [兼容代理](#旧客户端17371) |

## 第一次连接

1. 按[快速开始](../docs/content/docs/overview/quick-start.zh-CN.mdx)启动 Backend 和 Web。本机默认网页为 `http://localhost:3001`。
2. 在网页连接设置中填写 **Backend 基础地址**，不要追加 `/agent` 或 `/mcp`。使用 Backend 数据目录中 `backend.json` 的密钥，默认是 `~/.infinite-canvas/backend.json`；配置了其他数据目录时，以该实例实际目录为准。不要分享密钥或带密钥的链接。
3. 打开「导演」。在「配置与偏好 → 渠道」选择你要使用的导演运行时。基础编辑及 Backend MCP 不需要登录 Codex。

### 选择导演运行时

- **Codex CLI**：基础安装不会下载 Codex CLI。需要 Codex 对话或以 Codex 为运行时的导演会话时，在运行 Backend 的电脑上复用 PATH 上已安装并登录的 CLI；尚未安装时可用 `npm install -g @openai/codex@0.160.0`。会话按需运行 `codex app-server --stdio`。
- **Hermes**：Backend 所在机器须有可运行的 `hermes acp`；通过 PATH 查找，也可按需指定 `HERMES_ACP_COMMAND` 或 `HERMES_BIN`。Hermes 的模型与凭据按其自身配置准备。
- **自托管 Agent Loop**：在渠道中配置可访问的文本模型。选择运行时后，在导演面板选该渠道的模型。

API Key、CLI 登录和模型访问是相应生成或会话渠道的前提。浏览器能连接 Backend，不代表运行 Backend 的环境已具备这些凭据。

## 给外部 MCP 客户端

从运行 Backend 的同一台机器连接 `http://127.0.0.1:17370/mcp`。Codex 用户可选 [Codex App 插件](../docs/content/docs/overview/codex-app-plugin.zh-CN.mdx)，也可手动添加：

```bash
codex mcp add infinite-canvas --url http://127.0.0.1:17370/mcp
```

连接后，先用 `canvas_list_projects` 和 `canvas_get_state` 核对目标画布。对指定画布读写时传 `projectId`，不用猜当前焦点。`canvas_apply_ops` 批量改动节点和连线；`canvas_export_snapshot` 提供固定版本快照；网页选区可用 `canvas_get_selection`。生成工具向 Backend 提交真实任务；先确认模型、参数及目标，单纯验证连接不要提交生成。无需把工具审批改为自动放行。

本机默认配置允许受限的 loopback MCP 访问；若从不同机器连接，`127.0.0.1` 指向客户端自己。使用实际 Backend 地址及部署要求的鉴权，不要为了连接关闭网络鉴权或把 MCP 端口直接暴露到公网。详见[连接原理](../docs/content/docs/development/local-codex-canvas.zh-CN.mdx)。

## 旧客户端：17371

仅当旧客户端无法切换地址时运行：

```bash
npx -y @basketikun/canvas-agent
```

该命令默认监听 `127.0.0.1:17371`（代理端口可用 `PORT` 指定），从 `~/.infinite-canvas/backend.json` 读取 Backend URL 和 token；缺少 URL 时使用 `http://127.0.0.1:17370`，缺少 token 时才读取 `INFINITE_CANVAS_BACKEND_TOKEN`。它只转发到 Backend，不启动 Backend、不生成新的密钥，也不提供独立 MCP。自定义数据目录不改变此兼容命令读取配置的位置；新客户端直接连 Backend 即可。

## 排查连接

- **网页或 MCP 连不上**：先从同一台机器打开 Backend 的 `/health`，确认返回 `ok: true`。再检查浏览器填的是基础地址，而外部客户端地址以 `/mcp` 结尾。鉴权失败时用当前 Backend 的密钥；不要把 17371 代理当工作服务。
- **网页可编辑，导演无法对话**：检查正在使用的运行时、Backend 机器上的 CLI 或模型渠道凭据。旧代理的 `--debug` 不是内置运行时的调试开关；从 Backend 启动输出及实际数据目录的 `logs/` 排查。
- **画布对了但生成不可用**：检查对应模型渠道或执行引擎。有无配置 ComfyUI / H3 不影响基本连接；另见[快速开始](../docs/content/docs/overview/quick-start.zh-CN.mdx)。

仓库开发：仅修改 Agent 或 Web 时，可在根目录分别启动 `corepack pnpm run start:backend` 与 `corepack pnpm run dev:web`。需要一起调试执行引擎时，先确认能检出私有 comfyui2api 子模块，再使用 `corepack pnpm run dev`。不需要单独运行本包的兼容 CLI。


## Folder-first creative projects (M0–M4 pilot)

New portable folders are authored directly in ordinary files. This is opt-in. Open the independent **Folder project** entry on the homepage to directly edit the selected local folder; existing SQLite dramas remain unchanged. Offline commands never connect to Backend, MCP or an inference provider. Explicit `canvas folder preview/run/history/capture/adopt` commands use only the authenticated local Backend. The existing executor owns the actual task; selecting a take does not regenerate.

```sh
canvas project init ./show --id show --title "My show"
canvas project validate ./show --offline
canvas refs usage ./show --asset hero
canvas refs preview ./show --asset hero --look night > look-plan.json
canvas refs apply ./show --plan look-plan.json --edit-only
canvas refs compile ./show --episode episode-stable --clip clip-stable
```

See [folder-first protocol and examples](../docs/folder-first-project.md). Stable episode, scene, shot and Clip IDs are independent of their display order/title. Changing the default look is a single source edit; pinned shot/Clip/scene/episode choices and offscreen voices are protected. Repeated application of the exact plan is a no-op. Raw numbered Picture tags must be reviewed when references change, and narrative consistency is not inferred or rewritten by this tool.

Existing database productions can preview and apply a scoped visible-character look batch using the same exact per-Clip checkout bases and existing Backend transaction (no media tasks):

```sh
canvas refs episode-preview --episode <stable-episode-id> --subject <subject-id> --from <archive-key> --to <archive-key> > episode-look-plan.json
canvas refs episode-apply --plan episode-look-plan.json --edit-only
```

Only a single verified node-selected identity per visible shot is eligible; explicitly pinned looks, ambiguous/independent purpose slots and unverified references are reported as skipped. The new image must already belong to the registered character and have verified archive bytes at commit. Reapplying the same plan uses its original operation ID. This operation creates an explicit per-shot selection in the existing database, not a persistent folder inheritance rule.

## Canvas episode workspace CLI

After building the Canvas Agent package, use the installed `canvas` command (or `node canvas-agent/dist/canvas-cli.js` in a checkout). Uses the same Backend HTTP API and configured Backend token as the Agent.

```sh
canvas capabilities
canvas project find --title "My drama"
canvas project inspect --drama <stable-drama-id>
canvas project checkout --drama <stable-drama-id> --dir ./show [--episodes <episode-id>,<episode-id>]
canvas episode inspect --episode <stable-episode-id>
canvas episode checkout --episode <stable-episode-id> --dir ./ep06
canvas diff ./ep06
canvas apply ./ep06 --edit-only
canvas refs review-context --episode <stable-episode-id>
canvas refs review-apply --episode <stable-episode-id> --plan reviewed-edits.json --edit-only
canvas episode preflight --episode <stable-episode-id>
canvas episode results --episode <stable-episode-id>
canvas episode review --episode <stable-episode-id>
canvas episode submission --episode <stable-episode-id> --target <stable-segment-id>
canvas episode render --episode <stable-episode-id>
```

For semantic reference-conflict review and the exact edit plan format, use the [official Agent operation index](../docs/agent-operations/index.md) and [review workflow](../docs/agent-operations/review-reference-conflicts.md). The active author inspects the archived evidence and supplies text; the Backend does not call an extra model.

Episode structure changes require a reviewed Backend plan. The preview resolves display numbers to stable formal Clip IDs; the apply command reads the saved plan and uses its hash and explicit operation ID. It cannot generate new media and will refuse stale or conflicting input. Recovery of an already-split episode uses the original stable episode ID and published version; locally generated destination takes are retained.

```sh
canvas episode split-preview --episode <stable-episode-id> --after 12,26 --titles 'Part 1|Part 2|Part 3' > split-plan.json
canvas episode split --plan split-plan.json --operation-id <stable-operation-id>
canvas episode inherit-preview --episode <destination-id> --source-episode <original-id> --source-version 4 > inheritance-plan.json
canvas episode inherit --plan inheritance-plan.json --operation-id <stable-operation-id>
canvas episode render --episode <destination-id>
```

Project checkout exports the full story, shared catalog and selected episode directories with per-Clip shot, reference and result files (media keys only). The project manifest identifies independent episode snapshots, not an atomic project-wide snapshot; run diff/apply in an individual episode directory.

Fetch individual archived reference images or selected videos on demand, without bulk-copying media. Use the storage key and SHA-256 from the checkout or exact selected receipt; a changed archive or existing output path is rejected.

```sh
canvas media fetch --storage-key <key> --sha256 <sha256> --out ./portrait.png
```

The workspace is a checkout of the authoritative SQLite data, not another data store. Edit `clips/*/prompt.md` and existing per-shot string fields in `clips/*/shots.json` (title, visual, camera, description, action, imagePrompt, videoPrompt, state_description, transition). Shot identity, timing, dialogue, structural camera objects, memberships and references remain read-only. Mixed edits compare the original per-Clip bases before writing and save in one transaction; old workspaces retain prompt-only behavior. Checkout never overwrites existing files. Apply is an atomic edit-only operation, not generation; pending requests retain the original operation ID and exact payload on connection loss, and a successful local receipt prevents accidental duplicate applies. After success, use a new directory for another checkout. A rejected concurrent change must be reviewed against a fresh checkout.

The same visual review workflow is available headlessly. Start from the exact current basis returned by `canvas episode review`. Model inspection can consume model tokens, record-review records an explicit assessed observation, and repair is an explicit request for one new segment run.

```sh
canvas episode inspect-visual --episode <id> --target <segment-id> --basis <hash> --model <vision-model>
canvas episode record-review --episode <id> --target <segment-id> --basis <hash> --decision needs_repair --note "Observed mismatch" --operation-id <stable-id>
canvas episode repair-edit --episode <id> --target <segment-id> --basis <hash> --prompt-file corrected.md --operation-id <edit-id>
canvas episode repair --drama <id> --episode <id> --target <segment-id> --basis <hash> --edit-operation-id <edit-id>
```

The repair edit is save-only, preserves the reviewed take, and validates the original review and full prompt baseline. It may be omitted for an unchanged-input rerun (omit the edit ID as well). The scheduler revalidates the reviewed input before submission and rejects implicit expansion to a latent-continuation group.

Explicitly authorized whole-episode delivery uses the existing Studio/MCP scheduler, including reuse, review and automatic composition. Supply and retain the same UUID for retries and status checks; it does not regenerate already matching media.

```sh
canvas episode deliver --drama <stable-drama-id> --episode <stable-episode-id> --operation-id <uuid>
canvas episode progress --drama <stable-drama-id> --episode <stable-episode-id> --operation-id <uuid>
canvas episode watch --drama <stable-drama-id> --episode <stable-episode-id> --operation-id <uuid>
```

Explicitly authorized selected generation can be handed to the existing persistent Backend runner:

```sh
canvas episode run --episode <stable-episode-id> --run-id <stable-run-id> --revision <checkout-revision> --targets segment:SEG1,segment:SEG2
canvas run status --episode <stable-episode-id> --run-id <stable-run-id>
canvas run watch --episode <stable-episode-id> --run-id <stable-run-id>
canvas run pause --episode <stable-episode-id> --run-id <stable-run-id>
canvas run resume --episode <stable-episode-id> --run-id <stable-run-id>
```

Watch uses Backend event notifications and rechecks the original durable batch, with no periodic status polling. Watch reconnects on transient transport failures (bounded backoff), then reads the original durable receipt. If the operation was replaced or authentication failed, it stops rather than following a different run. Retain the same run ID if restarting the CLI; the CLI need not remain open. Render explicitly requests existing selected-media composition through the same Backend service. It does not regenerate missing Clips or widen a paused drama. The project command returns project summary, shared identity catalog and the first episode page. The review command reads static director diagnostics and explicitly unreviewed semantic/visual evidence. Submission reads the exact current selected take receipt, not the last attempt. Pause and resume address the original batch and do not alter whole-drama authorization. No media is copied into the workspace. The initial version does not edit storyboard or asset JSON, do automatic semantic review, or start whole-drama work.

### 文件工程迁移试点

使用本机 Backend 的 `canvas folder migrate-preview`、`migrate-copy`、`migrate-verify`，仅把通过验证的旧分集复制到新目录，原数据库不变。命令、适用条件和限制见[文件工程 M5](../docs/folder-first-project.md#m5-legacy-database-copy-and-verification)。
