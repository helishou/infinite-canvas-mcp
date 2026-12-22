# 整集托管 / Hosted episode generation

制作台和 MCP 都能为当前一集创建持久运行。服务端从正式源稿冻结全部 Clip 的稳定 ID 和顺序。缺提示词、缺绑定或有真实依赖的 Clip 仍列在计划中；可独立执行的段继续推进。关闭制作台不会取消运行。

## MCP

通过 `production_start_run` 创建整集托管。下面的 ID、模型及 revision 需换成实际值：

```json
{"kind":"episode","id":"EPISODE_ID","runId":"RUN_ID","idempotencyKey":"REQUEST_KEY","expectedRevision":12,"inputBasis":"canvas","scope":"episode_clips","targets":[],"forceRegenerate":false,"autoRender":true,"videoSettings":{"model":"CHANNEL::MODEL","resolution":"1080p","aspectRatio":"16:9"}}
```

- 全集范围由后端解析，传空的 `targets`；`videoSettings` 可省。使用相同 key 重发相同请求会返回原运行，超时不要直接改 key 或 runId。
- `production_get_batch` 查看原任务、各段状态与完成通知。计划尺寸、最终发给引擎的尺寸、原片实测尺寸和最终交付尺寸分别保留。缺少对应证据时不能把计划当成实测。
- `production_pause_run` 停止领取未提交工作；`production_resume_run` 从原运行继续；`production_cancel_run` 取消余段。已提交的任务仍可能返回，原任务和结果保留。
- `production_retry_run_step` 使用步骤类型和稳定 `operationId` 重试：已确认失败且能独立重试的 Clip，或仅重试合成。成功的其他段不重做。缺少可信回执的任务保留任务号，不自动另发。
- 尾帧接续只认同一轮的前序成片回执；原生 Motion Context 连续组使用同一 H3 运行，并按各段的事件分别验收。整集的强制重生设置不会因刷新或服务重启而重复执行。
- 启用自动合成后，先核对同一轮收齐的原片身份、次序和实测规格。原片 1920×1088 和交付 1920×1080 是不同规格；不会因为交付文件能放大到 1080p 而把原本不匹配的低清片当成合格。
- 查看运行可传 `afterEvent` 游标补读阻塞/完成通知。返回的 `eventStream` 是本轮 SSE 入口，支持 Last-Event-ID 重连。外部客户端需要连接才能接收；不承诺唤醒已停止的客户端。

## English

Start the current episode in Studio or use the MCP example above. Supply a real configured model ID and the revision you read. The server freezes the complete formal Clip scope. Reuse the same key to recover the result of a request; pausing stops new dispatch, and cancellation preserves submitted work and its receipts. A step retry never regenerates successful siblings. Native motion groups and tail dependencies retain exact run ownership. Optional composition checks the source files before producing and validating the delivery file. A connected client can replay blocked/completed notices without polling the full queue.

## Hermes：把阻塞和待验收通知交给外部 Agent

默认关闭。管理员启用后，Backend 将该实例中**之后**记录的整集阻塞/完成事件发送到一个固定 Hermes 路由。普通进度、暂停、取消、非托管生成及启用前历史均不推送。载荷只有事件编号、分集和运行引用、时间、固定动作以及阻塞/成功 Clip 数；不附剧情、提示词、报错正文、媒体、路径或访问凭据。含自由文本的 ID 以不透明引用代替，可在原实例按事件游标定位。

1. 按 [Hermes 官方 Webhook 文档](https://github.com/NousResearch/hermes-agent/blob/main/skills/autonomous-ai-agents/hermes-agent/references/webhooks.md) 设置一个常驻 gateway。在管理员控制的已有路由上使用 `signature: generic`，订阅 `canvas.hosted.blocked` 和 `canvas.hosted.completed`，配置普通 Agent 路由（不要选择仅转发/合并）。可用固定模板：`画布托管通知 {event_type}，集 {episode_id}，运行 {run_id}。请只读核对原运行并报告，不授权新生成。` 指向哪个 Hermes profile、其是否具备只读画布 MCP 访问，由部署方配置。
2. 在 **Backend 进程**（Compose 用其私有环境文件）设置以下三项并重启。密钥应取自这条 Hermes 路由已配置的专用密钥，至少 16 字节；原始字符串及 `whsec_` + 标准 Base64 均支持。不要把真实密钥提交仓库、写进 URL 或粘贴到聊天。

   ```dotenv
   CANVAS_HERMES_WEBHOOK_ENABLED=true
   CANVAS_HERMES_WEBHOOK_URL=http://127.0.0.1:8644/webhooks/canvas-hosted
   CANVAS_HERMES_WEBHOOK_SECRET=<the existing route signing secret>
   ```

   示例仅适于同一网络命名空间。容器内的 127.0.0.1 是容器自己。同机可用受控回环转发；外部端点须是可信的 HTTPS 域名（解析到公网 IPv4）或公网 IPv4 地址，路由为 `/webhooks/<name>` 或 `/p/<profile>/webhooks/<name>`。不接受 URL 凭据、查询参数、动态目标或重定向。
3. 创建一次新的测试托管，等它阻塞或完成。按现有事件游标读回通知，可看到 Hermes gateway 的投递状态。`accepted` 只表示 Hermes 接收了签名事件；`duplicate` 表示接收端已认得这次投递；`ignored` 表示路由过滤，检查两种事件名。**这些均不证明模型已响应、片子已验收或某个历史会话被唤醒。** 请到所配置 Hermes profile 检查其实际运行。网关不必与画布同时在线：失败会独立重试（单次最多 8 秒，按 1 秒起指数退避，最长 1 小时），Backend 重启恢复原进度和签名 ID；HTTP 回包丢失仍有赖接收端保留去重回执。关闭开关或改目标后重启不会把旧目标积压发给新目标。

**English:** Enable the two event types on an administrator-owned, always-on Hermes gateway and export the three Backend environment variables above. Disabled by default, this subscription sends only new blocked/completed hosted-run notices. Hermes Standard Webhooks signs the stable delivery ID, timestamp and exact body. A matching 202 accepted or 200 duplicate is an ingress acknowledgement, not a model result, an editorial approval, or a wake of a specific past conversation. No generation is authorized by the notification.

协议互通测试固定检查 [Hermes WebhookAdapter](https://github.com/NousResearch/hermes-agent/blob/b1645bc40fa632d9a2abc3f683c8be608e53487f/gateway/platforms/webhook.py)：在可导入该官方版本的 Python 环境中，设置 `PYTHONPATH` 指向上游源码，运行 `python backend/tests/hosted-hermes-official.py`。它只监听临时回环端口，临时 Hermes 目录和测试密钥，不调用模型；官方接收器在 Agent 入队边界使用测试回执。
