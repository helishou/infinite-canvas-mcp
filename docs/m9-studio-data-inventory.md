# M9.0 原版制作台数据访问依赖清点

目的：为「换存储，不换制作台」建立准确基线。原版制作台根组件 `web/src/pages/drama-studio/index.tsx`（4467 行，核心 hook `use-studio-data.ts` 2042 行）不能直接换成独立文件页面，必须抽离统一数据访问层。

## 当前分流（必须纠正）

`DramaStudioPage` 在 `isFolderWorkbench(search)` 时渲染 `FolderStudio`（`web/src/pages/folder-project/index.tsx`），绕过了 `DramaStudioInner`；这导致两套页面、两套分镜卡片/段落详情/播放器/版本 UI，与「换存储，不换制作台」相违背。

## 直接数据库依赖清单

`index.tsx` + `use-studio-data.ts` 共出现 45 个不同的 API/动作调用，按职责分组：

| 组别 | 调用 | 文件工程对应来源 |
|---|---|---|
| 剧目与分集 | `fetchBackendDramaEpisodes`、`fetchBackendDramaEpisode`、`fetchDramaStage`、`fetchDramaPlanningState`、`fetchDramaSourceChapterMeta`、`fetchDramaSourceChapters`、`saveEpisodeTitle` | `openFolder` / `refreshFolder` 快照中的 `project`、`episodes` |
| 制作稿与段落 | `fetchEpisodeProduction`、`editEpisodeProduction`、`fetchProductionOperationReceipt`、`submitEpisodeDraft`、`saveSegmentPrompt`、`saveFinalResource` | `snapshot.files` 的 `episodes/<id>/scenes/*.json`、`prompts/*.md`、`script.md`、`selections.json`，经 `saveFolder` 写回正式文件 |
| 资产 | `fetchBackendAssets`、`preflightStudioAssetCreate` | `snapshot.assets` + `folderMedia` |
| 参考图与视频版本 | `fetchClipVideosCurrent`、`fetchVersionCompareVersions`、`fetchDramaVersionDurations`、`listSegmentVideoVersions`、`setSegmentCurrentVideo`、`fetchStudioClipVideoModels` | `snapshot.references` + `folderHistory` / `adoptFolderTake` / `previewFolderRun` |
| 任务与队列 | `fetchProductionBatches`、`fetchBackendTasks`、`fetchBackendTask`、`fetchBackendTaskReceipt`、`fetchBackendGenerationLogs`、`fetchDramaPipelineStatus`、`startDramaPipeline` | `folderHistory` 的 attempts/takes + `generate plan`；文件工程无数据库流水线队列 |
| 生成与交付 | `startCanvasGeneration`、`startBrowserAwareCanvasGeneration`、`previewJianyingDraft`、`previewJianyingDelivery`、`exportJianyingDraft`、`importJianyingDraftLocal` | `previewFolderRun` / `submitFolderBatch`、`previewFolderDelivery` / `exportFolderDelivery` |
| 设置与技能 | `fetchSettings`、`saveStudioVoiceProfiles`、`fetchSkillDetail`、`fetchDirectorPromptMethods` | 与存储无关，可共用 |

## 统一接口目标

`StudioProjectSource`（`studio-project-source.tsx`）提供来源上下文；`useStudioData` 在同一根组件下按来源选择数据库或文件工程适配器，返回相同视图模型。数据库适配器保持现有行为不变；文件工程适配器直接读写实体工程文件，不导入数据库副本。

## 分阶段接入顺序

1. M9.1 统一来源上下文 + 文件工程只读适配（剧目/分集/制作稿/资产/参考图/选片）。
2. M9.2 写入适配（段落提示词、镜头、参考图、选片），保留草稿合并与冲突恢复。
3. M9.3 生成与交付适配（原版生成按钮/批量调度/剪映交付）。
4. M9.4 文件工程独有能力收至底层入口（打开目录、重连、外部变化、冲突恢复、迁移备份）。
5. M9.5 移除独立 `FolderStudio` 页面与重复核心业务 UI，保留兼容跳转。
