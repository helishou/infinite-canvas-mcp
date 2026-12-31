# 语义引用复核（Agent 主导）

适用于数据库制作稿中旧引用身份与当前实际图片不一致、不能安全自动重映射的片段。语义判断由当前作者/Agent 完成，不启动 Hermes、后台文字模型、图像模型或视频任务。

1. 从正式索引开始：`canvas capabilities`。按剧名或分集标题查找：`canvas project find --title "剧目名称"`，核对当前分集稳定 ID，不用历史序号当身份。
2. `canvas refs audit --episode EP_ID` 得出总体覆盖和错误分类。可确定性编号修复仍用 `repair-preview` / `repair-apply`；本页仅处理创作判断。
3. `canvas refs review-context --episode EP_ID > review.json`，必要时用 `--clips ID1,ID2` 限定目标。以共同旧身份、新身份及正式引用变化分组，复核每段的具体句子。叙事场景名与环境图允许不同。不要仅根据图名或编号断言错误。
4. 对已证明归属的归档图，用现有 `canvas media fetch --storage-key KEY --sha256 HASH --out FILE` 下载并打开实际图片；同一摘要的图片仅下载一次。缺原图证据时明确记录缺失，不从名称推测图片，不对不明画面做自动结论。按片段原文、正式镜头、角色及对白对照，仅修改受影响的 Prompt。保持出镜主体、用途、图号、台词、时长及无关描述，避免大改剧本。
5. 保存 JSON 文档，形如 `{"episodeId":"EP_ID","edits":[{"targetId":"TARGET_ID","basis":"<context authorBasis>","prompt":"<完整复核后的正文>"}]}`；每项使用确切目标和原审阅依据。无法判断的段不要放入计划，报告原因。使用 `canvas refs review-apply --episode EP_ID --plan edits.json --edit-only` 批量保存。编辑不授权生成；不要重投视频。若退回冲突，重读该分集并复核发生变化的证据，不覆盖新编辑。
6. 重跑 `canvas refs audit --episode EP_ID` 及 `canvas episode reconcile-media --episode EP_ID`，确认所有已提交段引用校验、历史/选片保留，列明其余需复核段。正确引用不等于已验收视频，现有无正式选片的片段仍保持缺片状态。

**盲测验收**：只告诉新 Agent 剧名、分集范围、创作目标和零生成费用边界；它应自行发现正式 CLI 与操作索引。记录实际调用数、上下文分组、图片查看情况、每个目标结论、事务回执、未授权任务数、历史保留证据；无依据的旧图或语义冲突可以保留复核，不能为了追求通过率猜测。禁止读底层源码、临时补丁脚本、直接 SQLite 或逐段 MCP 循环。正式生产数据只按明确授权写入；隔离测试不替代真实验收。


当同一个编号已被正式重新绑定，而新正文确实仍应保留该编号以及部分通用句子时，可在该编辑条目追加可选 reviewedCitations 数组，每项 {"token":"<Picture 1>","slotId":"<review-context 的 current.slotId>"}。仅对已实际复核原图和当前图、且对应引用语义句子有实质修改的冲突使用；其他未修订引用仍被检查。禁止仅确认编号、只改变标点、删标签或为缺图的旧身份编造证据。
