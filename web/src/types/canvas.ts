import type { ProductionEntityBinding } from "@basketikun/canvas-agent/drama/production-contract";
import type { SharedAssetReference } from "@basketikun/canvas-agent/shared-asset-reference";
import type { CanvasGenerationMode } from "@basketikun/canvas-agent/generation-contract";
import type { ProductionImageInput } from "@basketikun/canvas-agent/reference-contract";

export type { CanvasGenerationMode } from "@basketikun/canvas-agent/generation-contract";

export type Position = {
    x: number;
    y: number;
};

export type ViewportTransform = {
    x: number;
    y: number;
    k: number;
};

export enum CanvasNodeType {
    Image = "image",
    Text = "text",
    Config = "config",
    Video = "video",
    Audio = "audio",
    Loop = "loop",
    Group = "group",
    /** 角色节点：承载一个角色资产（多张参考图 + outfit），可作为下游参考节点。 */
    Character = "character",
    /** 场景节点：承载场景图、描述和可选色卡。 */
    Scene = "scene",
    /** 道具节点：承载单张道具图与道具说明，可作为生成参考。 */
    Prop = "prop",
}

export type CanvasEntityType = CanvasNodeType.Character | CanvasNodeType.Scene | CanvasNodeType.Prop;

// Node types are open strings: built-ins use CanvasNodeType and plugins use "<pluginId>:<name>".
export type CanvasNodeTypeId = CanvasNodeType | (string & {});

export type CanvasNodeStatus = "idle" | "queued" | "loading" | "awaiting_confirmation" | "success" | "error" | "cancelled";
export type CanvasImageGenerationType = "generation" | "edit";
export type CanvasGenerationEngine = "cloud" | "comfyui" | "video-concat" | "backend";

export type CanvasImageReferenceSnapshot = {
    id: string;
    name: string;
    type: string;
    url?: string;
    storageKey?: string;
};

export type CanvasImageGenerationSnapshot = {
    createdAt: string;
    prompt: string;
    effectivePrompt: string;
    model: string;
    size?: string;
    quality?: string;
    background?: string;
    count: number;
    params?: Record<string, unknown>;
    references: CanvasImageReferenceSnapshot[];
    maskEdit?: boolean;
};

export type CanvasNodeImage = {
    id: string;
    status: CanvasNodeStatus;
    errorDetails?: string;
    content: string;
    storageKey?: string;
    naturalWidth: number;
    naturalHeight: number;
    bytes: number;
    mimeType: string;
    generationSnapshot?: CanvasImageGenerationSnapshot;
};

export type CanvasNodeText = {
    id: string;
    status: CanvasNodeStatus;
    errorDetails?: string;
    content: string;
};

export type CanvasNodeModeResult = {
    content?: string;
    url?: string;
    storageKey?: string;
    mimeType?: string;
    bytes?: number;
    naturalWidth?: number;
    naturalHeight?: number;
    durationMs?: number;
};

export type CanvasNodeMetadata = {
    /** Runtime-only projection marker used by the file-project canvas adapter. */
    folderProjectNode?: boolean;
    sharedAssetReference?: SharedAssetReference;
    /** Server-projected historical node; it is not an independent editable asset. */
    sharedAssetHistoricalAlias?: true | {sourceProjectId:string;sourceNodeId:string};
    sharedLibraryAssetId?: string;
    productionImageInput?: ProductionImageInput;
    /** Backend-maintained snapshot of the current incoming reference connections. */
    canvasReferenceNodeIds?: string[];
    productionEntity?: ProductionEntityBinding;
    productionLayoutUnitId?: string;
    productionSceneId?: string;
    productionOwnerKind?: "episode" | "canvas";
    productionOwnerId?: string;
    productionArchiveLabel?: string;
    /** Formal screenplay block and scene identities projected by Backend. */
    productionScriptId?: string;
    productionScriptSceneId?: string;
    sharedAssetOrigin?: { dramaId: string; assetId: string; approvedId: string; sourceProjectId: string; sourceNodeId: string };
    content?: string;
    url?: string;
    composerContent?: string;
    /** 新建的智能生成节点把提示词、参数和结果收在同一个 Config 节点里。 */
    smart?: boolean;
    prompt?: string;
    /** H3 节点保存的 Clip 投影；V2 正式提示词只由 Backend 从 Shot 源稿编译。 */
    segments?: Array<Record<string, unknown>>;
    status?: CanvasNodeStatus;
    /** 后端回写的运行进度（0–1），仅生成中有效；前端只读，不得回写。 */
    runProgress?: number;
    errorDetails?: string;
    fontSize?: number;
    generationMode?: CanvasGenerationMode;
    generationType?: CanvasImageGenerationType;
    /** 蒙版局部修改生成的智能节点：重试或再次生成时仍需启用蒙版输入分支。 */
    maskEdit?: boolean;
    /** 蒙版标注节点：局部修改时作为第 2 张参考图，Backend 据此把它排在原图之后。 */
    maskOverlay?: boolean;
    generationEngine?: CanvasGenerationEngine;
    comfyPreset?: string;
    runtimeTaskId?: string;
    generationTaskId?: string;
    generatedTextResultIds?: string[];
    primaryTextNodeId?: string;
    comfyParams?: Record<string, unknown>;
    model?: string;
    reasoningEffort?: "auto" | "low" | "medium" | "high" | "xhigh";
    size?: string;
    quality?: string;
    background?: string;
    count?: number;
    textCount?: number;
    texts?: CanvasNodeText[];
    primaryTextId?: string;
    seconds?: string;
    /** Per-node override for an image workflow that has a RunningHub binding. */
    imageRunTarget?: "local" | "cloud" | "hybrid";
    /** Per-node override for a video workflow that has a RunningHub binding. */
    videoRunTarget?: "local" | "cloud" | "hybrid";
    vquality?: string;
    generateAudio?: string;
    watermark?: string;
    audioVoice?: string;
    audioFormat?: string;
    audioSpeed?: string;
    audioInstructions?: string;
    references?: string[];
    /** 生成时参考资源的稳定输入 ID；用于从结果图反查角色节点等来源。 */
    referenceIds?: string[];
    naturalWidth?: number;
    naturalHeight?: number;
    freeResize?: boolean;
    /** 用户手动拖拽过尺寸；换图自动适配只沿用当前面积，不再回到默认体量。 */
    userSized?: boolean;
    images?: CanvasNodeImage[];
    primaryImageId?: string;
    /** Reference selection is independent of browsing and generation settings. */
    smartImageReferenceSelection?: { mode: "latest_success" } | { mode: "selected_result"; resultId: string };
    /** 当前显示的智能图片历史版本。 */
    activeImageHistoryId?: string | null;
    /** 只有用户主动选中历史版本时，才用该版本的参考图快照覆盖实时连线。 */
    activeImageHistoryExplicit?: boolean;
    storageKey?: string;
    mimeType?: string;
    bytes?: number;
    durationMs?: number;
    /** 智能生成节点按模式暂存非当前的共享媒体字段；图片/文本结果集合仍留在各自字段。 */
    generationResultsByMode?: Partial<Record<CanvasGenerationMode, CanvasNodeModeResult>>;
    groupId?: string;
    groupLocked?: boolean;
    /** 有序组：只持久化紧凑的成员顺序；尾部空格由布局自动派生。 */
    orderedGroup?: boolean;
    groupSlots?: string[];
    orderedGroupColumns?: number;
    /** 视频批量抽出的分镜首帧：来源视频节点、组内镜数与各镜时间码。 */
    sourceVideoNodeId?: string;
    shotCount?: number;
    docType?: string;
    shotNumber?: number;
    shotTime?: number;
    shotScore?: number;
    interactive?: boolean; // Plugin node interaction/move state; see CanvasNodeDefinition.interactionToggle.
    // 角色节点：characterAssetId 关联到资产库里的 CharacterAsset；characterImages 是节点自带的角色图谱快照（来自资产库或本地编辑）。
    characterAssetId?: string;
    characterName?: string;
    characterEnglishName?: string;
    characterDescription?: string;
    characterImages?: Array<{ url: string; storageKey?: string; name: string; outfit: string; outfitDescription: string; role?: string; width: number; height: number; bytes: number; mimeType: string; sourceNodeId?: string; id?: string; fromChapter?: number; toChapter?: number; locked?: boolean; imageStyleId?: string; imageStyleName?: string; imageStylePrompt?: string; imagePrompt?: string }>;
    characterPrimaryIndex?: number;
    /** 角色节点「生成替换目标」造型下标：点缩略图选定，生成完成后结果写回该造型槽。 */
    characterGenerationTargetIndex?: number;
    characterAliases?: string[];
    characterRole?: string;
    // 拖入角色节点的声线（音频）：从音频节点/音频资产/音频文件拖入后记录，存入资产库映射到 CharacterAsset.voice*。
    characterVoiceName?: string;
    characterVoiceDescription?: string;
    characterVoiceUrl?: string;
    characterVoiceStorageKey?: string;
    characterVoiceAssetId?: string;
    /** 角色节点作为某个生成节点参考输入时的选择快照；未记录时默认使用全部图片与声线。 */
    characterReferences?: Record<string, { imageKeys?: string[]; voiceEnabled?: boolean }>;
    sceneAssetId?: string;
    sceneName?: string;
    sceneDescription?: string;
    sceneImage?: { url: string; storageKey?: string; name: string; width: number; height: number; bytes: number; mimeType: string };
    sceneColorCard?: { url: string; storageKey?: string; name: string; width: number; height: number; bytes: number; mimeType: string };
    sceneColorPalette?: string[];
    sceneColorCardPrompt?: string;
    propAssetId?: string;
    propName?: string;
    propDescription?: string;
    propImage?: { url: string; storageKey?: string; name: string; width: number; height: number; bytes: number; mimeType: string };
    loopCount?: number;
    loopCountMode?: "auto" | "manual";
    loopMode?: "serial" | "parallel";
    loopMediaMode?: "auto" | "image" | "video" | "audio" | "off";
    loopPromptEnabled?: boolean;
    loopImageEnabled?: boolean;
    loopVideoEnabled?: boolean;
    loopStart?: number;
    loopImageBatchSize?: number;
    loopVideoBatchSize?: number;
    loopAudioBatchSize?: number;
    loopPrompt?: string;
    loopPrompts?: string[];
    /** Backend 建立的逐轮图片结果节点；不参与下一次循环的执行图遍历。 */
    loopOutputSlot?: boolean;
    loopSourceId?: string;
    loopRootId?: string;
    loopRoundIndex?: number;
    loopSlotIndex?: number;
    loopOutputGroup?: boolean;
    loopOutputGroupId?: string;
    loopOutputMode?: "image" | "video" | "audio" | "text";
    loopPreparedRuns?: Array<{ runId: string; mode: "image" | "video" | "audio" | "text"; totalRounds: number; slotNodeIds: string[]; roundInputNodeIds: string[][] }>;
    loopOutputHistory?: Array<CanvasNodeModeResult & { mode?: string; prompt?: string; model?: string; generationTaskId?: string }>;
    /**
     * 循环节点自身就是智能生成节点：提示词、模型和生成参数直接存在循环的 metadata 上，
     * 运行时不再自动补一个下游 Config 节点。
     * 下列字段复用上面已有的通用生成字段（generationMode / prompt / composerContent /
     * model / size / quality / count / comfyParams），不再单独定义 loop* 别名，
     * 这样 `buildGenerationConfig` 读循环参数与读智能生成节点走的是同一条路径。
     * 未显式设置时由 `buildGenerationConfig` 的全局兜底决定（generationMode 缺省按图片处理）。
     */
};

export type CanvasNodeData = {
    id: string;
    type: CanvasNodeTypeId;
    title: string;
    position: Position;
    width: number;
    height: number;
    metadata?: CanvasNodeMetadata;
};

export type CanvasConnection = {
    id: string;
    fromNodeId: string;
    toNodeId: string;
    role?: string;
    order?: number;
};

export type CanvasAssistantReference = {
    id: string;
    type: CanvasNodeTypeId;
    title: string;
    dataUrl?: string;
    storageKey?: string;
    text?: string;
};

export type CanvasAssistantImage = {
    id: string;
    dataUrl: string;
    storageKey?: string;
    prompt: string;
};

export type CanvasAssistantMessage = {
    id: string;
    role: "user" | "assistant" | "system" | "tool" | "error";
    title?: string;
    text: string;
    meta?: string;
    detail?: unknown;
    references?: CanvasAssistantReference[];
};

export type CanvasAssistantSession = {
    id: string;
    title: string;
    messages: CanvasAssistantMessage[];
    createdAt: string;
    updatedAt: string;
};

export type ConnectionHandle = {
    nodeId: string;
    handleType: "source" | "target";
};

export type SelectionBox = {
    startWorldX: number;
    startWorldY: number;
    currentWorldX: number;
    currentWorldY: number;
    startLocalX: number;
    startLocalY: number;
    currentLocalX: number;
    currentLocalY: number;
    additive: boolean;
    initialSelectedNodeIds: string[];
    excludeNodeIds?: string[];
};

export type ContextMenuState =
    | {
          type: "node";
          x: number;
          y: number;
          nodeId: string;
          /** Image card actually hit by the contextmenu event; never changes primary selection. */
          imageId?: string;
      }

    | {
          type: "connection";
          x: number;
          y: number;
          connectionId: string;
      };
