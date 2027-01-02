# 批量环境图替换

## 数据库分集

先确定正式场景资产 ID（不是叙事场次 ID），可选明确正式图片绑定 ID；目标 Clip ID 必须来自正式分集。省略 `--clips` 代表该分集全部正式 Clip。不要用显示序号或临时画布 ID。

```sh
canvas refs episode-scene-preview --episode EP_ID --asset AST_SCENE_ID --clips TARGET_A,TARGET_B > plan.json
canvas refs episode-scene-apply --plan plan.json --edit-only
canvas refs audit --episode EP_ID
```

预览可加 `--binding PICTURE_BINDING_ID` 消除多来源歧义。应用使用单一正式 ops 事务及原始基线；不逐段调用，不自行改写 SQL/投影，不重启生成。网络中断后重试同一个 plan，不用新 operationId。真实图片变化仍需复核 Prompt 是否符合新场景；历史选片保留，旧输入状态不等同生成完成。

## 文件工程

当前 format-1 一文件事务：每次指定一个叙事场次所属 JSON 文件，可精确选择该文件内的稳定 Clip ID；省略 `--clips` 表示这个场次全部 Clip。目标跨多个场次时按文件明确拆分计划，不假称整集跨文件原子；每次提交后重新预览下一文件。

```sh
canvas refs scene-preview DIR --episode EP_ID --scene NARRATIVE_SCENE_ID --asset SCENE_ASSET_ID --clips CLIP_A,CLIP_B > plan.json
canvas refs scene-apply DIR --plan plan.json --edit-only
canvas refs audit DIR --episode EP_ID
```

可选 `--look LOOK_ID`（省略则采用正式资产默认造型）。替换镜头的环境资产引用，叙事场次、角色、道具、对白、Prompt 原文、视频及历史选片不改。预览展示受影响片段和正文语义风险；旧语义标签引用旧资产时仍允许编辑，但执行前必须明确修正并通过验证。缺图或歧义不能通过假造回执解决。对同计划重复应用只接受完全一致的后置状态。
