# 角色造型与图片引用使用范围

文件工程：`canvas refs usage DIR --asset ASSET_ID` 查使用；`canvas refs preview DIR --asset ASSET_ID --look LOOK_ID [--episode EP_ID]` 预览默认造型更新；`canvas refs apply DIR --plan FILE --edit-only` 应用。保持镜头显式造型、画外音、其他人物和选片不变。

旧库：`canvas refs episode-preview --episode EP_ID --subject SUBJECT_ID --from OLD_STORAGE_KEY --to NEW_STORAGE_KEY` 预览；`canvas refs episode-apply --plan FILE --edit-only` 一次正式事务。仅修改满足既有“可继承默认身份”条件的镜头，不把固定造型或独立用途合并成默认。

不同角色、不同造型、不同用途需要保留独立身份；仅媒体字节相同不能认定为同一引用。查询后不自动生成。显示历史视频输入变化、结构核验和视觉复核结果。
