# 正文与镜头编辑

文件工程直接打开 `episodes/<EP_ID>/prompts/<CLIP_ID>.md` 和对应正式 scene 文件，保留稳定 ID、引用与历史选片；修改后 `canvas project validate DIR --offline`，可用 `canvas refs compile DIR --episode EP_ID --clip CLIP_ID` 检查实际图号。不要因为参考图同字节载体变化就重发正文。

数据库：使用 `canvas episode checkout --episode EP_ID --dir DIR`，编辑正式工程文件，`canvas diff DIR` 预览、`canvas apply DIR --edit-only` 提交。单个返修可使用 `canvas episode repair-edit`，仅授权明确目标。已有失败操作返回原回执时重用，真正冲突时处理对应字段。不要重新拼写整部剧本或 SQL 写入结果。
