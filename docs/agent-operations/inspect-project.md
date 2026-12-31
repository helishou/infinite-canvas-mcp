# 核对工程身份

- 标题发现：`canvas project find --title "剧目或分集标题"`，返回正式匹配结果；同名不可直接猜测。
- 数据库剧目：`canvas project inspect --drama DRAMA_ID`；分集：`canvas episode inspect --episode EP_ID`。
- 文件工程：先读根目录 `AGENTS.md`；`canvas capabilities DIR` 返回稳定项目和分集 ID；`canvas project inspect DIR` 一次返回分集、资产与可处理问题摘要，按需加 `--episode ID`、`--asset ID` 或 `--issues`；`canvas refs explain DIR --episode ID --clip ID` 解释实际 Picture 来源；`canvas project validate DIR --offline` 核对当前有效源文件。全部离线，无需启动 Backend。
- 读取/编辑已存在目录，不重复 checkout。数据库归属与文件工程是不同权威，不将同一剧目的独立副本当成双向自动同步。
- 若序号变化，从正式分集列表重新核对稳定 ID；不要把历史 Clip、投影 ID、叙事场次 ID 和环境素材 ID 混用。
