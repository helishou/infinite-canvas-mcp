---
AIGC:
  Label: "1"
  ContentProducer: 001191340100MA8QP9WJ5400000
  ProduceID: 375ea10a-702b-4655-a540-0f7394d01a4b:9b3db7e5-6708-4706-a930-0fbdbdb531bf
  ReservedCode1: ""
  ContentPropagator: 001191340100MA8QP9WJ5400000
  PropagateID: 375ea10a-702b-4655-a540-0f7394d01a4b:9b3db7e5-6708-4706-a930-0fbdbdb531bf
  ReservedCode2: ""
---
# 增量生成清单 / Incremental generation plan

生成前先做只读确定性清单，不提交任务、不访问模型、不修改工程或历史选片：

```bash
canvas generate plan DIR --episode ID [--clips ID,...]
```

输出按互斥类别拆分，总和等于全部片段：

| 类别 | 含义 |
|---|---|
| `reusable` | 当前选片媒体可访问，且执行时的 Clip 输入（正式提示词、镜头、参考图、尾帧边界）与当前一致 |
| `submit` | 无当前选片，或当前选片输入已变化，可进入生成预览 |
| `waiting-tailframe` | 显式声明等待前段尾帧，必须等前段完成 |
| `missing-reference` / `blocked` | 正式引用或连续性复核阻断；缺失图片由 `canvas project doctor DIR` 分类报告 |

清单中的 `inputHash` 是 Clip 输入签名；模型、尺寸与工作流路由仍由 Backend 的 `canvas folder batch-preview` / `batch-run` 以 `expectedHash` 精确校验，不会因离线清单而跳过。历史视频永不因输入变化被清空，可继续预览、重新生成与比较版本。
