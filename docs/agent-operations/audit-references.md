# 参考图审计

数据库：`canvas refs audit --episode EP_ID`；文件工程：`canvas refs audit DIR --episode EP_ID`。可加 `--clips ID_A,ID_B` 精确范围，`--details` 展开逐片段信息。默认仅输出问题与汇总，不回读整段 Prompt 或重复逐段查询。

区分结构、图片归属与原文语义：叙事场次 ID 不等于素材资产 ID，必须沿实际正式关系核对；文件侧核验现有引用媒体和合法/可解析的 Picture 标签，不推断画面和正文实际是否一致。编号引用或正文描述发生语义变化需要创作者复核。缺失媒体、未知/多义标签和失效身份必须如实报告。审计只读，禁止顺手重生成或覆盖历史结果。

数据库引用修复：`canvas refs repair-preview --episode EP_ID [--clips ID1,ID2] > repair.json` 只读列出可证明的旧编号移动及需要正文复核的句子。仅对可确定性恢复身份、正式图片与归档一致的段生成计划。核对后执行 `canvas refs repair-apply --plan repair.json --edit-only`，整批原子保存；同一计划重放不会重复写入。旧场景确实换成另一个实体、缺旧身份依据、存在多义或实际引用错误时保留原文与历史视频，不猜测语义。

对于 `author_review`，按 [语义引用复核](review-reference-conflicts.md) 获取分组证据、由当前 Agent 查看实际图片并判断；不得为了清除告警重写未变正文或调用后台模型。
