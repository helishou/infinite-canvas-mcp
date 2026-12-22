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
