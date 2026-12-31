# 生成与回捞

创建任务和编辑是不同授权。只读诊断先：`canvas episode results --episode EP_ID`、`canvas episode preflight --episode EP_ID`、`canvas episode submission --episode EP_ID --target TARGET_ID`；原任务未知时先核对回执，不能重投。

授权生成时数据库用 `canvas episode run --episode EP_ID --run-id ID --revision N --targets segment:TARGET_ID --execution-only`，精确目标。文件工程先 `canvas folder preview DIR --episode EP_ID --clip CLIP_ID --model MODEL_ID`；再以同一 reviewed basis 与 UUID 用 `canvas folder run ... --attempt-id UUID --basis HASH --execution-only`。用原 attempt ID 执行 `canvas folder reclaim DIR --episode EP_ID --clip CLIP_ID --attempt-id UUID` 与 `canvas folder capture ...`，核对归档；单独显式采用选片。原始生成结果和历史保持，资源等待不能触发重复提交。查看 `canvas --help` 的当前精确参数。

文件工程批量操作：`canvas folder batch-preview DIR --episode EP_ID --clips ID1,ID2 --model MODEL_ID > reviewed-batch.json`；核对每段后使用 `canvas folder batch-run DIR --plan reviewed-batch.json --execution-only`。重放原计划不产生新的 attempt ID。相邻段决定通过 `canvas project continuity DIR --episode EP_ID` 离线检查；尚不支持的续接不会被当成独立生成。
