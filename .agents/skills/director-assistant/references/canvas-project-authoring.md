# 无限画布正式工程导演规则

## 同一 Clip 内一句话跨镜

在文件工程的结构化 Prompt 中，把完整原话放进顶层 `crossShotDialogue`。按实际动作、语气和切点分配原文字词，连续镜头各有一个非空片段，标点和空格也必须拼回原文。对应镜头的 text 只写可见表演，别再写一遍台词或手填转场标记。反打听者时用 offscreen 表示原说话人仍在画外发声。示例：

```text
<!-- canvas:structured-prompt:v1 -->
{"header":"summary: A conversation in a field.","shots":[{"shotId":"s1","text":"Li looks up."},{"shotId":"s2","text":"Cut to the listener."}],"crossShotDialogue":[{"utteranceId":"u1","speaker":"老李","speakerSubjectId":"li","sourceText":"你看，麦子熟了。","parts":[{"shotId":"s1","text":"你看，"},{"shotId":"s2","text":"麦子熟了。","offscreen":true}]}],"footer":"overall_soundscape: Wind in the wheat."}
```

用工程的实际 ID 替换示例。已有正式 utterance 时沿用其 ID、说话人、起止镜头及帧窗口。没有精确时码时按整镜预算复核。运行 storyboard audit，检查编译后每个切点两端各有一个 `<scenetrans>`、声线编号不变，另听实际音频。同镜多句按本镜局部起止时间排列，不能重叠。跨独立生成请求时优先调整 Clip 边界让一句话留在同一请求中，或用后期连续音轨。

- 新稿优先用 `range:[起点,终点]` 取代每段的 text，按 Unicode 码点、左闭右开计算。前例两段为 `[0,3]`、`[3,8]`。已有正式对白记录时可以直接引用 ID，不复制原句。跨镜与单镜台词统一放到 crossShotDialogue，不混写手工发声编号或对白标签。
- `startMs` 和 `endMs` 分别相对第一镜和最后一镜的起点。精确到帧的正式记录优先。先按整句预算，再看切点两边的发声空间。避免把“一个”、人名、数字单位切开。不要用截断标记挤掉尾字。标注类型 dialogue、narration、inner 或 system。听者可用 listener 指定，别让听者接话。
- 老稿仅当一个 Clip 只有一个 Shot、一条明确的 dialogues 且与原有唯一发声块逐字一致时，才考虑 `canvas structure split-shot-preview DIR --request REQUEST.json` 并使用 `splitDialogue:true`。先检查分镜、原时长、人物及引用，显式创作双镜与完整提示词，复核计划后用 `split-shot-apply DIR --plan PLAN.json --edit-only`。原视频仅作历史。多义内容或已有复杂时码保留原稿，不直接删除或替换文件。

## 工程操作

文件工程用稳定分集 ID：
- `canvas rules inspect DIR --episode EP`：正式规则和覆盖来源。
- `canvas storyboard budget DIR --episode EP`：目标与当前镜头数量、Clip 数、时长。
- `canvas storyboard context DIR --episode EP --clips ID,...`：按范围读创作上下文。
- `canvas storyboard audit DIR --episode EP --clips ID,...`：检查确定性冲突与节奏建议。
数据库工程使用现有 production_get_source 的 context，响应 directingRules 为有效规则，或 GET /drama/episodes/EP/production/storyboard-audit。
目标平均时长是预算而非每镜硬限制。正式规则优先，历史创作规则可能未知；不要据浏览器值重写历史。保持 Clip 生成边界与 Shot 表演镜头的区别，长对白优先采用真实跨镜时间归属，保持原话只出现一次。不删除历史媒体、不为平均数机械切镜。用已有结构编辑预览和 edit-only 批量事务，保存后审计，确定性错误修正，节奏偏差给明确解释。不得发起额外生成或模型调用来做只读审计。实际媒体质量另作核验。
