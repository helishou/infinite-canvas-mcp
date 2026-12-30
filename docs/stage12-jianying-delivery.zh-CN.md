# 第十二阶段：剪映交付与增量换片

画布负责创作、生成、质量检查与返修；剪映保留用户精剪和发行包装。交付只复制已有素材，不调用生成或 ASR。

## 使用路径

1. Studio 成片页 → 导出剪映草稿 → 检查导出内容。字幕报告区分源对白、已匹配、时间定位、待核对、跳过和跨镜；字幕依据不足的内容不伪造，也不静默丢弃。
2. 下载完整 ZIP，或关闭剪映后新建独立草稿版本。重复导入保留所有旧工程及媒体；默认不会移动或覆盖任何已剪草稿。可选分镜/剧本、质量证据和经核验的整集预览仅加入完整 ZIP。
3. 返修后选择正式交付历史中的基线，查看本次变化，再下载增量素材包。替换清单列出实际视频摘要、稳定段 ID、旧/新顺序、时长变化及风险。仅字幕变化或完全相同的视频不再次复制。剪映人工替换原素材并复核入出点、转场、关键帧、变速和字幕；没有自动修改精剪。
4. 新交付的目录和 ID 独立；服务端完成交付记录与剪辑师采用严格不同。增量引用历次实际交付文件，须保留原交付包。

CLI 使用同一服务：

```sh
canvas episode handoff --episode EP --preview
canvas episode handoff --episode EP --zip ./episode.zip --revision HASH --allow-stale
canvas episode handoff --episode EP --history
canvas episode handoff --episode EP --compare ./manifest.json --preview
canvas episode handoff --episode EP --compare ./manifest.json --out ./revision-02 --revision HASH
```

按预检返回的 `revision` 执行；选片或字幕变化后不得悄悄使用最新 revision，必须重新预检。MCP `production_handoff` 只读预览/历史，下载走 CLI。旧导演资料包为创作稿交付参考，不视为正式实际选片的媒体清单。

## 验收边界

- 实际作品第7、8集 28 段以及 36 条历史对白尚需具体生产数据的只读核对；使用 20/16 条合成旧稿作为自动化回归不等于真实节目验收。
- 只有原文、镜头身份、说话人和时间引用已有确切关系时才恢复历史字幕；未核实的 ASR 或旧校准不参与正式字幕时间。
- 仅有 ZIP 或草稿 JSON/索引成功不能证明剪映版本兼容性。需要在真实 Windows 剪映打开独立草稿、关闭并重开，核验素材及字幕仍可编辑后再认定客户端通过。
