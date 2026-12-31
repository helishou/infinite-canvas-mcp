# 正式分段与历史媒体对账

换图、换造型、修改 Prompt、拆分合并或重排分镜后，先执行：

```bash
canvas episode reconcile-media --episode EP_ID
canvas episode reconcile-media --episode EP_ID --details
```

这是只读数据库工程操作，使用稳定分集 ID、正式 target ID 与准确物理节点/Clip 地址。默认列出现行分段、成片清单对比和历史统计；`--details` 增加历史回执明细。同一文件可能出现在多个正式发布版本、take、画布历史或生成日志中；历史记录数与独立 storageKey 数不等同。无需启动引擎，不调用模型，不执行文件工程迁移，不写回选片。

| 现行正式分段状态 | 意义 |
|--|--|
| reusable | 已选视频归档及来源回执验证通过，当前完整正式分镜及执行输入的证据一致，可保留现行选片 |
| outdated | 已选且可核验，但已有明确的正式镜头/输入改动；旧视频仍保留，是否返修需要判断 |
| needs_review | 归档、来源、输入比较或其他必要证据不足；先核查，而非直接认定应重生 |
| missing_selection | 正式 Clip 没有当前选片，并不意味着历史媒体丢失 |
| unknown | 缺少唯一正式投影或正式源身份有歧义 |

历史回执分别标为 `current_selection`（同一可核验现行选片）、`historical`（有记录归属、未被证明是现行选片）、`retired`（有历史目标记录但不在现行集合）、`unknown`（无法确认归属或正式目标存在冲突）。回执归属与归档字节验证为两种不同证据；即使记录为历史/已退出，也须看 `association`、`archive` 和 `reason`。缺 SHA 的旧文件可能仍存在，但不能证明原始内容没有改变。

`candidates` 仅在成功任务、唯一生成回执、实际归档摘要、完整历史正式镜头及对白快照与当前某一个 Clip 内容完全一致时提示可能的旧 ID 对应新 ID；不会自动采用，也不证明 Prompt/参考图/生成参数一致。无完整证据时不要猜测。

`final.manifestComparison` 独立记录当前成片与现行选片清单的关系，`final.verified` 还要求归档及选片来源证据完整；`currentInputsProven` 判断当前创作稿是否与所选视频一致。已有历史成片但无当前选片时，不删除、不覆盖、不擅自重新生成。正式编辑后的媒体对账使用这一统一入口即可。
