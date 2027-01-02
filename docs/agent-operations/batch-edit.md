# 多文件批量编辑 / Batch edit

用于一次修改多个正式文件、多个分集或批量改绑。编辑不触发生成；生成与交付仍是独立显式授权。

```bash
canvas edit preview DIR --plan changes.json > preview.json
canvas edit apply DIR --plan preview.json --edit-only
canvas edit verify DIR [--receipt RECEIPT]
```

## 编辑计划

```json
{
  "version": 1,
  "operations": [
    {"type": "set_character_default_look", "characterId": "ID", "lookId": "ID"},
    {"type": "set_episode_character_look", "episodeId": "ID", "characterId": "ID", "lookId": "ID"},
    {"type": "set_scene_environment", "sceneId": "ID", "assetId": "ID", "lookId": "ID", "episodeId": "ID", "sceneIds": [], "targetIds": []},
    {"type": "set_clip_prompt", "episodeId": "ID", "clipId": "ID", "prompt": "完整正文"}
  ]
}
```

- `set_character_default_look`：改角色默认造型，显式固定造型、画外音与无关段自动保留。
- `set_episode_character_look`：改单个分集默认造型，不改其他分集。
- `set_scene_environment`：按正式镜头批量替换场景环境资产，可限定分集、叙事场景或 Clip，并同步显式 Picture 顺序。
- `set_clip_prompt`：只替换指定 Clip 正文，不触碰身份、镜头、时长与参考图绑定。

## 预览与提交

`preview` 由程序计算受影响分集、Clip、文件数，以及保留的固定造型、画外音、历史选片、待复核正文与引用问题；输出带完整基线哈希的 `plan`。`apply` 必须带 `--edit-only`，会重新核对当前依赖基线，拒绝陈旧计划；提交写入可恢复事务日志并生成回执。`verify` 按回执核对当前工程，列出具体分歧文件，不修改任何内容。

事务中途退出时保留 `.canvas/transactions/journal-*` 与目标文件备份；用同一份 `preview.json` 重新执行 `apply` 可从日志恢复，不会产生半套绑定。若外部改动了计划内文件，返回明确冲突路径并要求重新预览，不会静默覆盖；无关分集变化不构成误判。

## 引用解释与对照

```bash
canvas refs explain DIR --episode EP --clip CLIP
canvas refs compare DIR --asset ID --look ID [--episode EP]
canvas refs pin DIR --episode EP --clip CLIP --asset ID --look ID [--shot SHOT]
canvas refs pin-apply DIR --plan pin.json --edit-only
canvas refs inherit DIR --episode EP --clip CLIP --asset ID [--shot SHOT]
canvas refs inherit-apply DIR --plan inherit.json --edit-only
```

`explain` 输出每张 Picture 的资产、用途、来源优先级与实际媒体摘要；`compare` 输出候选造型变更的实际影响及被保留原因（`overridden` / `offscreen` / `unrelated`）；`pin` / `inherit` 分别固定显式造型与恢复继承，均需先预览再以 `--edit-only` 提交。
