import { adoptSharedImage, AdoptionOutcomeUnknown } from "./studio-shared-image-adoption";
import { useQuery } from "@tanstack/react-query";
import { useProductionFollowStore } from "@/stores/use-production-follow-store";
import { exactDirectorEntry, type DirectorAssetFocus } from "./studio-director-asset";
import { useConfigStore } from "@/stores/use-config-store";
import { useBackendStore } from "@/stores/use-backend-store";
import { studioSharedCanvasQuery, studioSharedProductionQuery, type StudioScope } from "./studio-queries";
import { useMemo, useRef, useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { App, Modal, Input, Checkbox, Switch, Select } from "antd";
import {
    ArrowLeft, Users, Shirt, Package, MapPin, Sparkles, Plus, Lock, LockOpen, Image as ImageIcon,
    Save, Wand2, RefreshCw, Upload, Mic, Maximize2, Play, Volume2, History,
    MicOff, AlertCircle, Pause, Link2, RotateCcw, AlertTriangle, Trash2,
} from "lucide-react";

import {
    editEpisodeProduction,
    applyBackendCanvasOperations,
    backendMediaUrl,
    fetchEpisodeProduction,
    fetchBackendProject,
    fetchBackendDramaEpisode,
    fetchBackendCanvasOperationReceipt,
    fetchBackendProjects,
    fetchBackendCanvasFolders,
    importWorkAssets,
    type WorkAssetImport,
    type WorkAssetCandidate,
    fetchDramaCastImpact,
    fetchDramaAssetVersions,
    fetchCharacterPortraitAuthority, inspectCharacterPortrait,
    restyleDramaCast,
    regenerateAllDramaAssets,
    regenerateDramaAssetReference,
    prepareProductionTargets,
    type ApprovedSharedAsset,
    request,
    BackendApiError,
    type SharedAssetWrite,
} from "@/services/backend-api";
import { AssetPickerModal, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import type { ProductionOperation } from "@basketikun/canvas-agent/drama/production-contract";
import { createManualDirectorAsset } from "@/pages/drama/manual-director-assets";
import { withArtStyle } from "@basketikun/canvas-agent/drama/art-style";
import { ASSET_SCHEMES, defaultSchemeFor, schemeAppliesTo, type AssetSchemeId } from "@basketikun/canvas-agent/drama/asset-spec";
import { dedupeCastEntries, type CastEntry, type CastKind, type Entity, type GenStatus, type CastLookThumb } from "./studio-cast-dedupe";
import { parseCastExtra, readCastAliases } from "./studio-cast-alias";
import { findCharacterDuplicates, findSharedCharacterByName } from "./studio-character-duplicates";
import { sharedCastNodeOperation, sharedAssetKeyForNode, sharedAssetStatus, nextSharedAssetStatus, sharedAssetLockedByNode, planAddCast } from "./studio-cast-save-target";
import { artStyleOptions } from "@/pages/drama/planning-topic-logic";
import { uploadMediaFile } from "@/services/file-storage";
import { nanoid } from "nanoid";
import { saveLibraryAsset, libraryErrorText, useAssetStore, type Asset, type AudioAsset, type CharacterImage, type SceneImage } from "@/stores/use-asset-store";
import { StudioVoiceLibrary } from "./studio-voice-library";
import type { StudioVoiceProfile } from "./studio-settings-store";
import { StudioLooksPanel } from "./studio-looks-panel";
import { cn } from "@/lib/utils";
import type { StudioCanvasTarget } from "./studio-canvas-target";

/** 一集制作稿的可编辑快照：source（真值）+ revision（乐观锁基线）+ 生成状态。 */
export type AssetProduction = { source: Record<string, unknown> | null; revision: number; assets: Record<string, unknown>; assetCards: unknown[]; /** 段请求附图真值（director.artifacts 的 h3），按集核查用它判 issue。 */ artifacts?: Array<Record<string, unknown>>; /** 该集在 Backend 已归档（archivedAt）时为 true；新增设定选集要避开已归档集。 */ archived?: boolean };
/** 「打开资产设定」跳转目标：来自按集核查的真实资产记录 ID / 名称 / 分类。 */
export type AssetsFocus = { assetId: string; name: string; kind: string } | DirectorAssetFocus;
/** 汇总到资产库的单集来源（带 episodeId + revision 供写回）。 */
export type CastSource = { episodeNo: number; episodeId: string; revision: number; source: Record<string, unknown> | null; assets: Record<string, unknown>; assetCards: unknown[]; /** 该集画布 ID：制作稿 media.nodeId 据此定位实体节点，存入共享画布时作为 canvasSource。 */ canvasId?: string; /** 分集实体节点上真实归档的造型图 storageKey（按 assetId）：制作稿残留但节点没有的图不算分集造型，避免与造型页不同步。 */ entityImages?: Record<string, string[]>; /** 该集在 Backend 已归档时为 true；「新增设定」选集须避开，卡片仍可只读展示。 */ archived?: boolean };

type Row = Record<string, any>;
export type { CastKind, Entity, GenStatus, CastLookThumb } from "./studio-cast-dedupe";
type Entry = CastEntry;

/**
 * 影策角色设定新增字段在本地的真实落点（不造假数据）：
 * patch_director_source 对 character 采用严格字段白名单（name/appearance/description/
 * prompt_description/identity/voice_description/voice），新键（alias_names 等）会被后端
 * 400 拒绝，实证确认。故：别名与单独风格以 JSON 存进白名单字段 identity；参考图生成
 * 提示词存进资产卡 prompt（真正驱动生图的字段）；声音样本仍是 character.voice 记录。
 *
 * 第五轮对照「上传形象图 / 从素材库选择采用并锁定」的真值链路（只读实证）：
 * 后端存在真实可调用路由 POST /drama/pipeline/assets/bind-image（drama-pipeline-routes.ts:102）
 * → bindPipelineAssetImage 校验媒体真实归档并算 sha256，写 draft/published.director.assets[assetId]
 * 与实体节点 metadata（characterImages/sceneImage/propImage）——这正是剧情段视频取参考图的来源，
 * 状态写 generated 使流水线不再自动重生成覆盖。上传走 uploadMediaFile→/media（真实归档），
 * 选图复用本地素材库 AssetPickerModal（allowedKinds=image）。分集实体走 bind-image；
 * 共享画布条目走 POST /drama/pipeline/assets/adopt-shared-image：把图片写到共享画布
 * canonical 节点，经 writeThrough 派生同步传播到消费分集 director.assets 与段视频参考图。
 */
type CastExtra = {
    aliasNames?: string[];
    /** 影策 definition.aliases 同名字段，后端 buildCastIndex/auto-voice 从这里读。 */
    aliases?: string[];
    canonicalName?: string;
    imageStyleId?: string;
    imageStyleName?: string;
    imageStylePrompt?: string;
};
function parseExtra(v: unknown): CastExtra {
    return parseCastExtra(v);
}
const stringifyExtra = (extra: CastExtra): string => JSON.stringify(extra);
/** 影策 definition.aliases 归一读取：共享节点 characterAliases > draft identity.aliasNames/aliases > registry.aliases/alias > asset.data.aliases。 */
function readAliases(identity: unknown, row: Row | undefined, dataAliases: unknown): string[] {
    return readCastAliases(identity, row, dataAliases);
}
/**
 * 画面指令的兜底来源：只用外观/描述这类自然语言，绝不带 name 前缀。
 * name 是稳定标识（可能就是章节标题等内部 ID），写进 prompt 会触发 INTERNAL_ID_IN_PROMPT 校验。
 */
function promptFromAppearance(e: { name: string; description: string; appearance: string }): string {
    const text = String(e.appearance || e.description || "").trim();
    if (!text) return "";
    // 极端情形：整段描述就是内部 ID（章节标题），退回中性自然语言。
    if (/^第[一二三四五六七八九十\d]+章[\s　]/.test(text) || text === e.name) return "";
    return text;
}
const styleSlug = (name: string) => name.trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "custom";

/** 图片网络加载占位：容器尺寸已固定，加载期间显示极轻扫光底色，补裸 img 的视觉占位。 */
const imgLoadingStyle = { backgroundImage: "linear-gradient(110deg, transparent 30%, color-mix(in oklab, var(--foreground) 5%, transparent) 50%, transparent 70%)", backgroundSize: "200% 100%" } as const;

/** 影策卡片上的波形是后端把「三视图 + 波形」合成进一张图里的；本地拿不到采样数据，因此不画波形，音频行只保留真实试听入口。 */

/** 从真实生成状态派生：状态可由共享节点兜底，图片真值必须优先分集自己归档的图。
 *  分集草稿的 assets 状态是冗余缓存，可能整集缺失（如半路蛇妻第 2 集 assets 为空）；
 *  共享资产画布节点才是统一数据源，有 storageKey 就应判为就绪，不能因缓存缺失误报"还没有生成"。
 *  但缩略图不能用共享图覆盖分集图：否则分集各自的造型图在角色卡上消失，造型页却还能看到，两页就不同步。 */
export function deriveGenStatus(assetId: string, assets: Record<string, unknown>, cards: unknown[], shared?: { storageKey: string; status: GenStatus }, nodeStorageKey = ""): { status: GenStatus; thumb: string } {
    const a = (assets[assetId] || {}) as Record<string, unknown>;
    const card = cards.find((c) => String((c as Row)?.asset_id || (c as Row)?.id || "") === assetId) as Row | undefined;
    const cardStatus = String(card?.generation_status || "").toLowerCase();
    const assetStatus = String(a.status || "").toLowerCase();
    // 图片真值优先取分集自己归档的图，其次画布实体节点上真实存在的图；共享节点只用于状态兜底。
    const storageKey = String(a.storageKey || card?.output_file || nodeStorageKey || "");
    let status: GenStatus = "idle";
    if (["generated", "ready", "approved"].includes(assetStatus) || ["generated", "ready"].includes(cardStatus)) status = "ready";
    else if (["failed", "error"].includes(assetStatus) || ["failed", "error"].includes(cardStatus)) status = "failed";
    else if (["queued", "running", "generating", "pending"].includes(assetStatus) || ["queued", "running", "generating", "pending"].includes(cardStatus)) status = "busy";
    // 已有真实归档图但状态字段缺失（历史草稿/仅回写节点）时视为就绪：
    // 否则「一键准备全部」会把已有图的资产反复当成待生成，覆盖提示词并重复建生成节点。
    if (status === "idle" && storageKey) status = "ready";
    // 状态兜底只解决"缓存缺失误报"，不改写分集自己的媒体真值。
    if (shared?.storageKey && status === "idle") status = shared.status === "ready" || shared.status === "busy" || shared.status === "failed" ? shared.status : "ready";
    const thumbKey = storageKey || (status === "idle" ? "" : shared?.storageKey || "");
    return { status, thumb: thumbKey ? backendMediaUrl(thumbKey) : "" };
}

/** 声音样本：character.voice 记录（可能是对象或旧字符串）。 */
function parseVoice(v: unknown): { voiceAssetId: string; voiceStorageKey: string; voiceUrl: string } {
    const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
    return {
        voiceAssetId: str(o.assetId),
        voiceStorageKey: str(o.storageKey),
        voiceUrl: str(o.url),
    };
}

const rows = (v: unknown): Row[] => Array.isArray(v) ? v.filter((x): x is Row => Boolean(x) && typeof x === "object" && !Array.isArray(x)) : [];
const str = (v: unknown): string => (typeof v === "string" || typeof v === "number") ? String(v) : "";

/**
 * 资产卡副标题（影策同款）：只显示角色定位，且只认真实三分类。
 * 角色 role 是模型给的原文（可能是「男主角」等变体），按关键词归一到 主角/反派/配角；
 * 道具/场景没有角色定位，显示「—」——绝不用外观描述或别名顶替副标题。
 */
function roleLabelOf(kind: CastKind, role: string, aliases: string[] = [], description = ""): string {
    if (kind !== "角色") return "—";
    const raw = role.trim();
    if (/主角/.test(raw)) return "主角";
    if (/反派|反角/.test(raw)) return "反派";
    if (/配角/.test(raw)) return "配角";
    // 影策 panels.tsx:272-274 的回退链：role → aliases → description → 「—」。只取真值字段。
    const alias = aliases.map((a) => a.trim()).find(Boolean);
    if (alias) return alias;
    return descriptionLineOf(description, "", "") || "—";
}

/**
 * 剔除生图模板前缀（影策描述里没有）：`道具设定图：刀剑。……` 这类模板标题句不是资产描述。
 * 先按「模板名：<资产名>。」整句剪掉；名称对不上时只剪「道具设定图/场景概念设定图：……。」这一句。
 */
function stripTemplatePrefix(text: string, name: string): string {
    const assetName = name.trim();
    if (assetName) {
        const escaped = assetName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const withName = new RegExp(`^(?:道具设定图|场景概念设定图|角色定妆照|专业人物三视图设定板|角色四格资产参考图)\\s*[：:]\\s*${escaped}\\s*[。.]\\s*`);
        const removed = text.replace(withName, "");
        if (removed !== text) return removed.trim();
    }
    return text.replace(/^(?:道具设定图|场景概念设定图)\s*[：:][^。]*。\s*/, "").trim();
}

/**
 * 道具/场景卡副标题（影策实测）：该资产描述/外观的**首行**；描述整段都为空才显示「—」。
 * 首行若是生图模板前缀（如「道具设定图：刀剑。」）先剔除，剔除后为空再回落到原始首行。
 * 影策卡片只有一行且截断，绝不把描述折成两行。
 */
function descriptionLineOf(description: string, appearance: string, name: string): string {
    const text = String(description || appearance || "").trim();
    if (!text) return "—";
    const first = text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || "";
    if (!first) return "—";
    const stripped = stripTemplatePrefix(first, name);
    return stripped || first;
}

/**
 * 角色卡造型缩略图真值身份：lookId = 画布 characterImages[].id，storageKey = 该图媒体键。
 * 两者都来自画布角色节点（造型页同源），点缩略图时用它精确匹配造型，不靠 URL 猜。
 */

/** 角色卡造型横排真图：从 characterImages[]/images[] 带出 lookId + storageKey（本体由合并后第一张承担，渲染处丢弃）。 */
function lookThumbsOf(images: unknown, toUrl: (storageKey: string) => string): CastLookThumb[] {
    return rows(images).map(img => {
        const sk = String(img.storageKey || "");
        const url = sk ? toUrl(sk) : String(img.url || "");
        return { lookId: str(img.id), storageKey: sk || String(img.url || ""), url, name: str(img.outfit || img.name) };
    }).filter((img) => Boolean(img.url));
}

/**
 * 分集角色造型条：以该集角色节点真实归档的 storageKey 目录为准（CastSource.entityImages，与造型页同源），
 * 制作稿图片只用来补 lookId/造型名。节点没有真图时（如 writeThrough 共享引用残留）才退回制作稿数组，
 * 否则残留 storageKey 会被当成独立造型、点到造型页却找不到对应卡。
 */
function episodeLookThumbs(imageKeys: string[] | undefined, images: unknown): CastLookThumb[] {
    const fromDraft = lookThumbsOf(images, backendMediaUrl);
    const keys = (imageKeys || []).map(String).filter(Boolean);
    if (!keys.length) return fromDraft;
    return keys.map((sk) => {
        const hit = fromDraft.find((thumb) => thumb.storageKey === sk);
        return { lookId: hit?.lookId || "", storageKey: sk, url: backendMediaUrl(sk), name: hit?.name || "" };
    });
}

/**
 * 资产卡 4 拼设定图：主图（thumb）→ 记录 coverUrl → 多图真值（characterImages[]/images[]）→ 参考图 storageKey，
 * 去重保序、只留非空 URL。真值不足 4 张时由渲染处补空占位，绝不重复同一张图凑格。
 */
function cardImagesOf(input: { primary?: string; cover?: string; images?: unknown; referenceStorageKey?: string }): string[] {
    const out: string[] = [];
    const push = (url: string) => {
        const value = url.trim();
        if (!value || out.includes(value)) return;
        out.push(value);
    };
    push(input.primary || "");
    push(input.cover || "");
    for (const image of rows(input.images)) {
        const storageKey = str(image.storageKey);
        push(storageKey ? backendMediaUrl(storageKey) : str(image.url));
    }
    if (input.referenceStorageKey) push(backendMediaUrl(input.referenceStorageKey));
    return out;
}

/** 卡片网格只取小图：后端 /media 支持 ?w= 生成 WebP；详情与写回仍用原图 URL。 */
function asCardThumb(url: string, width = 320): string {
    return url.includes("/media/") && !url.includes("&w=") ? `${url}&w=${width}` : url;
}

/** 影策 panels.tsx:100-105 castImageFailed：图片解码失败时不再静默空白，给「图片加载失败」提示。 */
function CastCoverImg({ url, alt, width = 320 }: { url: string; alt: string; width?: number }) {
    const [failedUrl, setFailedUrl] = useState("");
    const src = asCardThumb(url, width);
    // failed 只对当前 src 有效：切角色/url 变化或后端瞬时失败恢复后自动重试同一图，
    // 不能把一次 onError（如开发重载 503 窗口）永久粘住到整个面板生命周期。
    if (failedUrl === src) return (
        <span className="absolute inset-0 grid place-items-center gap-1 text-[11px] text-muted-foreground" role="status" data-studio-cast-image-failed>
            <AlertCircle className="size-3.5" /> 图片加载失败
        </span>
    );
    return <img key={src} src={src} alt={alt} className="size-full object-contain" loading="lazy" draggable={false} onError={() => setFailedUrl(src)} />;
}

type CastDraft = {
    key: string; name: string; description: string; voice: string;
    aliasNames: string[]; hasOwnStyle: boolean;
    imageStyleId: string; imageStyleName: string; imageStylePrompt: string; imagePrompt: string;
    scheme: AssetSchemeId;
};

const KIND_TABS: Array<{ key: CastKind; icon: React.ComponentType<{ className?: string }> }> = [
    { key: "角色", icon: Users },
    { key: "造型", icon: Shirt },
    { key: "道具", icon: Package },
    { key: "场景", icon: MapPin },
];

/** 从 raw 记录判定参考图是否锁定：asset_plan.status=approved 或资产卡有 approved 图。 */
function isLocked(raw: Row): boolean {
    return String(raw.status || "").toLowerCase() === "approved";
}

const draftOf = (e: Entry): CastDraft => ({
    key: e.key, name: e.name, description: e.description || e.appearance, voice: e.voice,
    aliasNames: [...e.aliasNames],
    hasOwnStyle: Boolean(e.imageStyleName || e.imageStylePrompt),
    imageStyleId: e.imageStyleId, imageStyleName: e.imageStyleName, imageStylePrompt: e.imageStylePrompt,
    imagePrompt: e.imagePrompt,
    scheme: e.scheme,
});

/**
 * 影策「项目资产 / 资产库」——各集制作稿真值汇总 + 真实写回。
 * 保存/新增/锁定走 backend 的 editEpisodeProduction（patch_director_source /
 * create_manual_director_asset），带 revision 乐观锁；删除沿权威画布实体事务。
 */
/** 换音色录音上限（秒）：与影策一致，到点由真实计时器自动停止并走完成上传绑定。 */
const VOICE_RECORD_LIMIT_SEC = 30;

export function StudioCastPanel({ dramaId, sharedAssetCanvasId, sources, loading, artStyle, onOpenCanvas, onOpenSharedCanvas, onChanged, voiceProfiles = [], onVoiceProfilesChange, initialKind, focusAsset }: {
    /** 当前剧目 ID：saveLibraryAsset 写共享画布必须的 dramaId。 */
    dramaId: string | null;
    sharedAssetCanvasId: string | null;
    sources: CastSource[];
    /** 顶层资产列表是否仍在读取；父级有 loading 时请显式传入，避免 sources 初值 [] 被误判为「没有设定」。 */
    loading?: boolean;
    artStyle: string;
    onOpenCanvas: (target?: StudioCanvasTarget) => void;
    /** 共享条目换参考图：打开共享资产画布（owner=canvas），不是当前集画布。 */
    onOpenSharedCanvas?: () => void;
    onChanged: () => void;
    voiceProfiles?: StudioVoiceProfile[];
    onVoiceProfilesChange?: (update: (profiles: StudioVoiceProfile[]) => StudioVoiceProfile[]) => void;
    initialKind?: CastKind;
    /** 按集核查「打开资产设定」：切到资产库后按真值 ID/名称选中对应条目。 */
    focusAsset?: AssetsFocus | null;
}) {
    const { message, modal } = App.useApp();
    const { t } = useTranslation();
    const allAssets = useAssetStore((s) => s.assets);
    const audioAssets = useMemo(() => allAssets.filter((a): a is AudioAsset => a.kind === "audio"), [allAssets]);
    // 音色库里登记了有效 sampleRef 的档案，作为声音选项合并进素材库音频（真实写 character.voice）。
    // 带上 description：选中档案后同时作为该角色 voice_description（声线）写回，不只是塞一个 storageKey。
    const profileAudioOptions = useMemo(
        () => (voiceProfiles || []).filter(p => p.sampleRef.trim()).map(p => ({ id: `voiceprofile:${p.id}`, title: p.name || p.id, description: p.description.trim(), storageKey: p.sampleRef.trim(), url: "" })),
        [voiceProfiles],
    );
    // 顶层 sources 无加载态：父级 castSources 由 Promise.all 异步填值，首帧恒为 []。
    // 显式 loading 优先；未传时用「sources 引用是否被父级更新过」兜底，避免首帧断言"没有设定"。
    // 父级 StudioAssetsTab 后续应把自身 loading 透传进来（本文件不能改父级）。
    const initialSourcesRef = useRef(sources);
    const [sourcesRefreshed, setSourcesRefreshed] = useState(false);
    useEffect(() => { if (sources !== initialSourcesRef.current) setSourcesRefreshed(true); }, [sources]);
    const sourcesPending = loading ?? (sources.length === 0 && !sourcesRefreshed);
    const [kind, setKind] = useState<CastKind>(initialKind || "角色");
    useEffect(() => { if (initialKind) setKind(initialKind); }, [initialKind]);
    const [lookCount, setLookCount] = useState(0);
    const [filter, setFilter] = useState<"all" | "failed" | "busy" | "locked">("all");
    const directorAsset = focusAsset && "episodeId" in focusAsset ? focusAsset : null;
    // undefined: follow this route; null: the user returned to the list. A refresh never reopens the editor.
    const [selectedKey, setSelectedKey] = useState<string | null | undefined>(directorAsset ? undefined : null);
    // 角色卡造型缩略图 → 造型页定位：带真值 lookId/storageKey + 自增 seq（同一造型连点也要重新定位）。
    const [focusLook, setFocusLook] = useState<{ castId: string; castName: string; lookId: string; storageKey: string; lookName?: string; seq: number } | null>(null);
    const focusLookSeq = useRef(0);
    /** 角色 tab 内点造型缩略图：右侧详情切到造型设定，左侧保持角色列表（对齐影策两维度解耦）。 */
    const [castLookFocus, setCastLookFocus] = useState<{ castId: string; castName: string; lookId: string; storageKey: string; lookName?: string; seq: number } | null>(null);
    const castLookFocusSeq = useRef(0);
    const [previewOpen, setPreviewOpen] = useState(false);
    const [draft, setDraft] = useState<CastDraft | null>(null);
    const [saving, setSaving] = useState(false);
    const [deleting, setDeleting] = useState(false);
    const [generating, setGenerating] = useState<string | null>(null);
    /** 批量真出图进行中，防止与单卡出图同时争用同一资产。 */
    const [batchGenerating, setBatchGenerating] = useState(false);
    const [adding, setAdding] = useState(false);
    // 真新建提交 pending：与弹窗 open(adding) 分离，避免一打开 OK 就常驻 loading；
    // 也用它锁住 Esc/遮罩/X/取消，禁止提交中关闭（对齐影策 cast-create-dialog.tsx create.isPending）。
    const [addPending, setAddPending] = useState(false);
    const [addDraft, setAddDraft] = useState<{ kind: CastKind; name: string; description: string; voice: string }>({ kind: "角色", name: "", description: "", voice: "" });
    const [aliasInput, setAliasInput] = useState("");
    const [voiceBusy, setVoiceBusy] = useState(false);
    const [recording, setRecording] = useState(false);
    const [recordRemain, setRecordRemain] = useState(VOICE_RECORD_LIMIT_SEC); // 录音倒计时剩余秒数
    const audioFileRef = useRef<HTMLInputElement>(null);
    const recorderRef = useRef<MediaRecorder | null>(null);
    const chunksRef = useRef<Blob[]>([]);
    const recordStreamRef = useRef<MediaStream | null>(null); // 当前麦克风流，取消/结束/卸载时释放
    const recordTimerRef = useRef<ReturnType<typeof setInterval> | null>(null); // 30 秒上限计时器
    const recordLeftRef = useRef(VOICE_RECORD_LIMIT_SEC); // 计时器用的剩余秒数（避免 updater 内做副作用）
    const recordUploadRef = useRef(true); // onstop 是否上传绑定：取消置 false

    // 卸载时兜底清理：停计时器、停录音（不上传）、释放麦克风流，避免麦克风一直占用。
    useEffect(() => () => {
        if (recordTimerRef.current !== null) clearInterval(recordTimerRef.current);
        const rec = recorderRef.current;
        if (rec && rec.state !== "inactive") { recordUploadRef.current = false; rec.stop(); }
        recordStreamRef.current?.getTracks().forEach((t) => t.stop());
    }, []);
    // 形象图采用：上传/素材库选图 → bind-image 真实写回 storageKey + 实体节点（剧情段视频据此取参考图并锁定）
    const imageFileRef = useRef<HTMLInputElement>(null);
    const [adoptOpen, setAdoptOpen] = useState(false);
    const [imageAdopting, setImageAdopting] = useState(false);

    // 设定级 restyle（对齐影策 panels.tsx:367/497-505）：默认 true，只读影响集 + 保存/换音色时真标脏引用段。
    // 影策 CastVoiceField 把同一 restyle 作为 setDramaCastVoice 的 restyleSegments 传入，默认勾选。
    const [restyle, setRestyle] = useState(true);
    const [castImpact, setCastImpact] = useState<Awaited<ReturnType<typeof fetchDramaCastImpact>> | null>(null);
    const [castImpactLoading, setCastImpactLoading] = useState(false);
    const [castImpactError, setCastImpactError] = useState(false);
    const [castImpactTick, setCastImpactTick] = useState(0);
    // effect 里才置 true 会让切设定的首帧沿用上一设定的旧影响；渲染期按查询键判 pending。
    const [castImpactKey, setCastImpactKey] = useState("");

    // 设定详情版本记录：真值 drama_asset_versions 按 (dramaId, assetId) 只读查询。
    const [assetVersions, setAssetVersions] = useState<ApprovedSharedAsset[]>([]);
    const [assetVersionsLoading, setAssetVersionsLoading] = useState(false);
    // 同上：版本列表按查询键判 pending，切设定首帧不显示上一设定的旧版本。
    const [assetVersionsKey, setAssetVersionsKey] = useState("");
    const [versionPreview, setVersionPreview] = useState<ApprovedSharedAsset | null>(null);
    const [restyleSubmitting, setRestyleSubmitting] = useState(false);

    // 共享资产画布真值节点（character/scene/prop），跨集共用；与造型面板同一拉取模式。
    type SharedNode = { id: string; type: string; title?: string; metadata?: Record<string, any> };
    const backendUrl = useBackendStore(state => state.url);
    const connected = useBackendStore(state => state.connected);
    const scope: StudioScope = [backendUrl, dramaId];
    const sharedCanvas = useQuery({
        ...studioSharedCanvasQuery(scope, sharedAssetCanvasId),
        enabled: connected && Boolean(sharedAssetCanvasId),
    });
    const sharedNodes = useMemo(() => ((sharedCanvas.data?.nodes || []) as SharedNode[]).filter(node =>
        ["character", "scene", "prop"].includes(node.type)
        || (node.type === "image" && /^AC-(CHAR|SCENE|PROP)-/.test(String(node.metadata?.productionAssetId || "")))
    ), [sharedCanvas.data]);
    const sharedCanvasRev = Number(sharedCanvas.data?.revision || 0);
    const sharedLoading = connected && Boolean(sharedAssetCanvasId) && sharedCanvas.isPending;
    // 疑似重复角色：同名/别名有交集、但档案还没互相声明别名的角色组。只提示，不自动改数据；
    // 合并写制作稿 aliasNames（可逆），与手工在「别名与称呼」里加别名等价。
    const duplicateGroups = useMemo(() => {
        const episodes = sources.filter(source => source.source).map(source => ({
            episodeId: source.episodeId,
            episodeNo: source.episodeNo,
            characters: rows(source.source?.character_registry).map(raw => {
                const identity = raw.identity && typeof raw.identity === "object" ? raw.identity as Record<string, unknown> : undefined;
                return {
                    episodeId: source.episodeId, episodeNo: source.episodeNo,
                    entityId: str(raw.id), name: str(raw.name || raw.character_name) || str(raw.id),
                    aliases: readAliases(raw.identity, raw as Row, undefined), identity,
                };
            }),
        }));
        const shared = sharedNodes.filter(node => node.type === "character").map(node => ({
            nodeId: String(node.id), name: String(node.metadata?.characterName || node.title || node.id),
            aliases: Array.isArray(node.metadata?.characterAliases) ? node.metadata.characterAliases.map(String) : [],
        }));
        return findCharacterDuplicates(episodes, shared);
    }, [sources, sharedNodes]);
    const [duplicateOpen, setDuplicateOpen] = useState(false);
    const [duplicateBusy, setDuplicateBusy] = useState<string | null>(null);
    const mergeDuplicateGroup = async (group: (typeof duplicateGroups)[number]) => {
        setDuplicateBusy(group.canonical);
        try {
            const names = Array.from(new Set([group.canonical, ...group.members.map(member => member.name)]));
            for (const member of group.members) {
                const current = sources.find(source => source.episodeId === member.episodeId);
                if (!current?.source || member.name === group.canonical) continue;
                const merged = Array.from(new Set([...member.aliases, ...names]));
                await editEpisodeProduction(member.episodeId as never, current.revision, [{
                    type: "patch_director_source", entity: "character", id: member.entityId,
                    patch: { identity: { ...(member.identity || {}), aliasNames: merged, aliases: merged } },
                } as ProductionOperation]);
            }
            message.success(`已把 ${group.members.length} 份角色档案并到「${group.canonical}」`);
            setDuplicateOpen(false);
            onChanged();
        } catch (error) { message.error(`合并失败：${(error as Error).message}`); }
        finally { setDuplicateBusy(null); }
    };
    const sharedProduction = useQuery({
        ...studioSharedProductionQuery(scope, sharedAssetCanvasId),
        enabled: connected && Boolean(sharedAssetCanvasId),
    });
    const sharedLockedState = useMemo(() => {
        const assets = (((sharedProduction.data?.draft as Row | undefined)?.director as Row | undefined)?.assets) as Record<string, unknown> | undefined;
        return sharedAssetLockedByNode(assets);
    }, [sharedProduction.data]);
    const sharedLockedFor = (nodeId?: string): boolean => Boolean(nodeId && sharedLockedState[nodeId]);

    // 关联已有作品素材：作品真值来自 canvas/folders（isDrama + sharedAssetCanvasId），
    // 再用 canvas/projects 摘要确认共享画布仍存在；资产只读来源作品共享画布节点。
    type ImportWork = { dramaId: string; name: string; sharedCanvasId: string };
    type ImportAsset = WorkAssetImport & { thumb: string; kindLabel: string };
    const [workImportOpen, setWorkImportOpen] = useState(false);
    const [importWorks, setImportWorks] = useState<ImportWork[]>([]);
    const [importWorkId, setImportWorkId] = useState("");
    const [importAssets, setImportAssets] = useState<ImportAsset[]>([]);
    const [importChecked, setImportChecked] = useState<string[]>([]);
    // 影策 cast-project-import：按名匹配 / 替换同名参考图（严格保护：同名不唯一或已关联另一来源会拒绝）。
    const [importMatchByName, setImportMatchByName] = useState(true);
    const [importPreview, setImportPreview] = useState<WorkAssetCandidate[] | null>(null);
    const [importChoices, setImportChoices] = useState<Record<string,string>>({});
    const resetImportPreview = () => {setImportPreview(null);setImportChoices({});};
    const [importWorksLoading, setImportWorksLoading] = useState(false);
    const [importAssetsLoading, setImportAssetsLoading] = useState(false);
    const [importSubmitting, setImportSubmitting] = useState(false);
    const [importError, setImportError] = useState("");

    const openWorkImport = () => {
        setWorkImportOpen(true);
        setImportWorks([]);
        setImportWorkId("");
        setImportAssets([]);
        setImportChecked([]);
        resetImportPreview();
        setImportError("");
        setImportWorksLoading(true);
        void Promise.all([fetchBackendCanvasFolders(), fetchBackendProjects(true)])
            .then(([folders, projects]) => {
                const aliveCanvasIds = new Set((projects.projects || []).map(p => String(p.id || "")));
                const works = (folders.folders || [])
                    .filter(f => f && f.isDrama !== false && String(f.id || "") !== String(dramaId || ""))
                    .map(f => ({ dramaId: String(f.id || ""), name: String(f.name || ""), sharedCanvasId: String(f.sharedAssetCanvasId || "") }))
                    .filter(w => w.dramaId && w.sharedCanvasId && aliveCanvasIds.has(w.sharedCanvasId))
                    .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
                setImportWorks(works);
                setImportWorkId(works[0]?.dramaId || "");
                if (!works.length) setImportError("没有其他可关联的剧目作品");
            })
            .catch(() => { setImportWorks([]); setImportError("读取作品列表失败，请稍后重试"); })
            .finally(() => setImportWorksLoading(false));
    };

    useEffect(() => {
        let alive = true;
        const work = importWorks.find(w => w.dramaId === importWorkId);
        if (!workImportOpen || !work) { setImportAssets([]); return; }
        setImportAssetsLoading(true);
        setImportError("");
        void fetchBackendProject(work.sharedCanvasId)
            .then((r) => {
                if (!alive) return;
                const nodes = ((r.project?.nodes || []) as SharedNode[]).filter(n => ["character", "scene", "prop"].includes(n.type));
                const assets: ImportAsset[] = nodes.map(n => {
                    const md = n.metadata || {};
                    const kind = n.type as "character" | "scene" | "prop";
                    const images = Array.isArray(md.characterImages) ? md.characterImages : [];
                    const cover = kind === "character" ? images[0] : kind === "scene" ? md.sceneImage : md.propImage;
                    const storageKeys = kind === "character"
                        ? images.map((img: Record<string, unknown>) => String(img?.storageKey || "")).filter(Boolean)
                        : cover?.storageKey ? [String(cover.storageKey)] : [];
                    const name = kind === "character" ? md.characterName || md.characterCanonicalName || n.title
                        : kind === "scene" ? md.sceneName || n.title
                        : md.propName || md.itemName || n.title;
                    const description = kind === "character" ? md.characterDescription
                        : kind === "scene" ? md.sceneDescription
                        : md.propDescription || md.itemDescription;
                    const aliases = kind === "character" && Array.isArray(md.characterAliases)
                        ? md.characterAliases.map((a: unknown) => String(a)).filter(Boolean) : [];
                    return {
                        sourceNodeId: n.id,
                        kind,
                        name: String(name || n.id),
                        kindLabel: kind === "character" ? "角色" : kind === "scene" ? "场景" : "道具",
                        thumb: storageKeys[0] ? backendMediaUrl(storageKeys[0]) : "",
                        storageKeys,
                        ...(description ? { description: String(description) } : {}),
                        ...(aliases.length ? { aliases } : {}),
                    };
                });
                setImportAssets(assets);
                setImportChecked([]);
                resetImportPreview();
            })
            .catch(() => { if (alive) { setImportAssets([]); setImportError("读取该作品共享资产失败，请稍后重试"); } })
            .finally(() => { if (alive) setImportAssetsLoading(false); });
        return () => { alive = false; };
    }, [workImportOpen, importWorkId, importWorks]);

    useEffect(() => { setImportPreview(null); setImportChoices({}); }, [importChecked, importWorkId, importMatchByName]);

    const handleImportWork = async () => {
        const work = importWorks.find(w => w.dramaId === importWorkId);
        if (!dramaId || !work) { message.warning("未定位到当前剧目或来源作品"); return; }
        const chosen = importAssets.filter(a => importChecked.includes(a.sourceNodeId));
        if (!chosen.length) { message.warning("请先勾选要导入的素材"); return; }
        setImportSubmitting(true);
        setImportError("");
        try {
            const assets: WorkAssetImport[] = chosen.map(({ sourceNodeId, kind, name, description, aliases, storageKeys }) => ({
                sourceNodeId,kind,name,description,aliases,storageKeys,
            }));
            const payload={sourceDramaId:work.dramaId,assets,matchByName:importMatchByName};
            let preview=importPreview;
            if(importMatchByName&&!preview){
                const check=await importWorkAssets(dramaId,{...payload,previewOnly:true});
                if(!check.ok||!Array.isArray(check.candidates)) {setImportError("无法核实同名设定；没有改动任何素材");return;}
                preview=check.candidates;
                if(Array.isArray(check.skipped)&&check.skipped.length){
                    setImportError(check.skipped.map(item=>item.item+"："+item.reason).join("\n"));
                    return;
                }
                const matched=preview.filter(item=>item.targets.length>0);
                if(matched.length){
                    setImportPreview(preview);
                    return; // User must choose each exact destination before any write.
                }
            }
            const selected:WorkAssetImport[]=assets.flatMap(asset=>{
                const match=preview?.find(candidate=>candidate.sourceNodeId===asset.sourceNodeId);
                if(!match?.targets.length)return [asset];
                const choice=importChoices[asset.sourceNodeId];
                if(choice==="skip")return [];
                if(choice==="independent")return [{...asset,independent:true}];
                const target=match.targets.find(row=>row.selectable&&row.targetNodeId===choice);
                if(!target)throw new Error("请选择每项同名设定的处理方式");
                return [{...asset,replacement:{targetNodeId:target.targetNodeId,sourceAssetId:match.sourceAssetId,targetAssetId:target.assetId,
                    sourceIdentityRevision:match.sourceIdentityRevision,sourceRevision:match.sourceRevision,targetIdentityRevision:target.targetIdentityRevision,
                    targetSourceRevision:target.targetSourceRevision,confirmed:true as const}}];
            });
            if(!selected.length){setWorkImportOpen(false);resetImportPreview();return;}
            const result=await importWorkAssets(dramaId,{...payload,assets:selected});
            if(!result.ok){setImportError("导入失败，请稍后重试");return;}
            const skippedCount=Array.isArray(result.skipped)?result.skipped.length:Number(result.skipped||0);
            if(skippedCount && Array.isArray(result.skipped)){
                resetImportPreview();
                if(result.imported)onChanged();
                setImportError(`已导入 ${result.imported} 个素材。以下项目未改动：\n`+result.skipped.map(item=>item.item+"："+item.reason).join("\n"));
                return;
            }
            message.success(`已导入 ${result.imported} 个素材${result.replaced?`，替换 ${result.replaced} 个当前参考图`:""}`);
            setWorkImportOpen(false);setImportChecked([]);resetImportPreview();onChanged();
        } catch (error) {
            setImportError(error instanceof Error ? error.message : "导入失败，请稍后重试");
        } finally {
            setImportSubmitting(false);
        }
    };

    /**
     * 共享画布节点的正式生成目标：节点 ID 不是生产实体 ID，必须读 metadata.productionEntity 的真实绑定。
     * 同时按 entity_id 找到 asset_plan / asset_card，供提示词真实写回共享制作稿（不拿 nodeId 当资产卡 ID）。
     * 没有正式实体绑定的库节点返回 null —— 不伪造目标。
     */
    const sharedEntityForNode = (nodeId: string | undefined, source: Record<string, unknown> | null): { target: string; assetCardId: string } | null => {
        const node = sharedNodes.find(n => n.id === nodeId);
        const binding = node?.metadata?.productionEntity as Row | undefined;
        if (!binding || typeof binding !== "object") return null;
        if (String(binding.ownerKind || "") !== "canvas") return null;
        if (sharedAssetCanvasId && String(binding.ownerId || "") !== sharedAssetCanvasId) return null;
        const kind = String(binding.kind || ""), entityId = String(binding.entityId || "");
        if (!["character", "scene", "prop"].includes(kind) || !entityId) return null;
        const plan = rows(source?.asset_plan).find(p => String(p.entity_id || p.id || p.asset_id) === entityId);
        return { target: `entity:${kind}:${entityId}`, assetCardId: String(plan?.id || plan?.asset_id || "") };
    };

    const { entries, directed, rawEntries } = useMemo(() => {
        const out: Entry[] = [];
        // 统一数据源：共享资产画布节点是参考图真值。分集草稿的 assets 状态可能整集缺失，
        // 这里按资产 ID 与名称建索引，让下方 gen() 优先读共享节点，避免误报"还没有生成"。
        const sharedReady = new Map<string, { storageKey: string; status: GenStatus }>();
        for (const n of sharedNodes) {
            const md = (n.metadata || {}) as Row;
            let sk = "";
            if (n.type === "character") sk = String((md.characterImages as Row[] | undefined)?.[0]?.storageKey || md.storageKey || "");
            else if (n.type === "scene") sk = String((md.sceneImage as Row | undefined)?.storageKey || md.storageKey || "");
            else if (n.type === "prop") sk = String((md.propImage as Row | undefined)?.storageKey || md.storageKey || "");
            else if (n.type === "image") sk = String(md.storageKey || "");
            if (!sk) continue;
            const info = { storageKey: sk, status: "ready" as GenStatus };
            const entity = md.productionEntity as Row | undefined;
            for (const id of [md.productionAssetId, md.sharedLibraryAssetId, md.characterAssetId, md.assetId, entity?.entityId]) if (id) sharedReady.set(String(id), info);
            const nm = String(md.characterName || md.sceneName || md.propName || n.title || "");
            if (nm) sharedReady.set(nm, info);
        }
        for (const src of sources) {
            if (!src.source) continue;
            const epLabel = `第 ${src.episodeNo} 集`;
            const loc = { episodeId: src.episodeId, revision: src.revision };
            // entityId(CHAR-AC-xxx) → asset_plan.id(AC-CHAR-xxx) → director.assets 状态
            const planRows = rows(src.source.asset_plan);
            const assetIdFor = (entityId: string, fallback: string): string => {
                // 场景登记可带出现序号后缀（entity-scene-x#2）；asset_plan.entity_id 是去后缀的实体 ID。
                // 不剥离会让 assetId 退回实体 ID，后端 regenerate 只认 asset-* 资产卡 ID，导致「生成全部」total=0。
                const base = entityId.replace(/#\d+$/, "");
                const matchesEntity = (p: Row) =>
                    [str(p.entity_id), str(p.id), str(p.asset_id)].some(v => v === entityId || v === base);
                const plan = planRows.find(matchesEntity);
                return plan ? str(plan.id || plan.asset_id) : fallback;
            };
            const gen = (assetId: string, name?: string, ownOnly?: boolean) => deriveGenStatus(assetId, src.assets, src.assetCards,
                ownOnly ? undefined : (sharedReady.get(assetId) || (name ? sharedReady.get(name) : undefined)),
                (src.entityImages?.[assetId] || [])[0] || "");
            const promptFor = (assetId: string): string => {
                const card = src.assetCards.find((c) => String((c as Row)?.asset_id || (c as Row)?.id || "") === assetId) as Row | undefined;
                return String(card?.prompt || "");
            };
            const schemeFor = (assetId: string, kind: "character" | "scene" | "prop"): AssetSchemeId => {
                const card = src.assetCards.find((c) => String((c as Row)?.asset_id || (c as Row)?.id || "") === assetId) as Row | undefined;
                const raw = String(card?.view_layout || "").trim() as AssetSchemeId;
                return raw && schemeAppliesTo(raw, kind) ? raw : defaultSchemeFor(kind);
            };
            for (const raw of rows(src.source.character_registry)) {
                const aid = assetIdFor(str(raw.id), str(raw.id));
                // 分集节点没有真实造型图（如 writeThrough 共享引用残留）时，允许共享图兜底，
                // 否则制作稿残留的 storageKey 会被当成独立造型，和造型页对不上。
                const nodeHasImages = (src.entityImages?.[aid]?.length || 0) > 0;
                const g = gen(aid, str(raw.name || raw.character_name), nodeHasImages);
                const extra = parseExtra(raw.identity);
                const media = (src.assets[aid] || {}) as Row;
                const card = src.assetCards.find((c) => String((c as Row)?.asset_id || (c as Row)?.id || "") === aid) as Row | undefined;
                const episodeNodeId = str(media.nodeId);
                out.push({
                    key: `character:${src.episodeId}:${str(raw.id)}`,
                    id: str(raw.id), name: str(raw.name || raw.character_name) || str(raw.id),
                    kind: "角色", role: str(raw.role || raw.character_role),
                    description: str(raw.description), appearance: str(raw.appearance || ""),
                    voice: str(raw.voice_description || raw.voice), coverUrl: str(raw.coverUrl || raw.reference_image),
                    ...loc, entity: "character", entityId: str(raw.id), entityRefId: str(raw.id), assetId: aid, locked: isLocked(raw),
                    genStatus: g.status, thumb: g.thumb, prompt: promptFor(aid),
                    aliasNames: readAliases(raw.identity, raw, (media as Row)?.aliases ?? (media as Row)?.data?.aliases),
                    imageStyleId: str(extra.imageStyleId), imageStyleName: str(extra.imageStyleName), imageStylePrompt: str(extra.imageStylePrompt),
                    imagePrompt: promptFor(aid),
                    scheme: schemeFor(aid, "character"),
                    ...parseVoice(raw.voice),
                    scope: "episode",
                    ...(episodeNodeId && src.canvasId ? { canvasId: src.canvasId, nodeId: episodeNodeId } : {}),
                    libraryAssetId: aid || str(raw.id),
                    referenceStorageKey: str(media.storageKey || card?.output_file),
                    canonicalName: str(extra.canonicalName), lookOf: "",
                    // 造型条目身份来自角色节点归档图（entityImages） + 制作稿图片补 lookId，二者都是真值。
                    lookThumbs: episodeLookThumbs(src.entityImages?.[aid], (media as Row)?.images),
                    images: cardImagesOf({ primary: g.thumb, cover: str(raw.coverUrl || raw.reference_image), images: (media as Row)?.images, referenceStorageKey: str(media.storageKey || card?.output_file) }),
                });
            }
            for (const raw of rows(src.source.scene_registry)) {
                // 早期建档把「第N章 标题」误注册成 scene_registry 条目：无外观描述、名称或 id 是章节标题。
                // 它不是场景资产，不该出现在资产库、更不该被一键准备（会把内部 ID 写进画面指令）。
                // 名称与 id 可能不同（如 id=第三章 雄黄与除妖、name=第三章 除妖），两者都要判，否则会留下
                // 一张永远没有参考图的假场景卡，让「参考图还没有生成」横幅在资产已就绪时仍常驻。
                const rawName = str(raw.name || raw.scene_name);
                const rawId = str(raw.id);
                const hasLook = Boolean(str(raw.description) || str(raw.prompt_description) || str(raw.appearance));
                const chapterTitle = /^第[一二三四五六七八九十百零\d]+章[\s　]/;
                if (!hasLook && (chapterTitle.test(rawName) || chapterTitle.test(rawId))) continue;
                const aid = assetIdFor(str(raw.id), str(raw.id));
                const g = gen(aid, str(raw.name || raw.scene_name));
                const media = (src.assets[aid] || {}) as Row;
                const card = src.assetCards.find((c) => String((c as Row)?.asset_id || (c as Row)?.id || "") === aid) as Row | undefined;
                const episodeNodeId = str(media.nodeId);
                out.push({
                    key: `environment:${src.episodeId}:${str(raw.id)}`,
                    id: str(raw.id), name: str(raw.name || raw.scene_name) || str(raw.id),
                    kind: "场景", role: "环境", description: str(raw.description), appearance: str(raw.prompt_description || raw.appearance || ""),
                    voice: "", coverUrl: str(raw.coverUrl || raw.reference_image),
                    ...loc, entity: "environment", entityId: str(raw.id), assetId: aid, locked: isLocked(raw),
                    genStatus: g.status, thumb: g.thumb, prompt: promptFor(aid),
                    aliasNames: [], imageStyleId: "", imageStyleName: "", imageStylePrompt: "", imagePrompt: "",
                    scheme: schemeFor(aid, "scene"),
                    voiceAssetId: "", voiceStorageKey: "", voiceUrl: "",
                    scope: "episode",
                    ...(episodeNodeId && src.canvasId ? { canvasId: src.canvasId, nodeId: episodeNodeId } : {}),
                    libraryAssetId: aid || str(raw.id),
                    referenceStorageKey: str(media.storageKey || card?.output_file),
                    canonicalName: "", lookOf: "",
                    lookThumbs: [],
                    images: cardImagesOf({ primary: g.thumb, cover: str(raw.coverUrl || raw.reference_image), images: (media as Row)?.images, referenceStorageKey: str(media.storageKey || card?.output_file) }),
                });
            }
            for (const raw of rows(src.source.asset_plan)) {
                const k = str(raw.kind || raw.asset_type).toLowerCase();
                const kindCast: CastKind | null = k === "prop" || k === "道具" ? "道具" : k === "look" || k === "造型" ? "造型" : null;
                if (!kindCast) continue;
                const aid = str(raw.id || raw.asset_id);
                const g = gen(aid, str(raw.asset_name || raw.name));
                const media = (src.assets[aid] || {}) as Row;
                const card = src.assetCards.find((c) => String((c as Row)?.asset_id || (c as Row)?.id || "") === aid) as Row | undefined;
                const episodeNodeId = str(media.nodeId);
                out.push({
                    key: `asset:${src.episodeId}:${aid}`,
                    id: aid, name: str(raw.name || raw.asset_name) || aid,
                    kind: kindCast, role: kindCast === "道具" ? "道具" : "妆造", description: str(raw.description || raw.prompt),
                    appearance: "", voice: "", coverUrl: str(raw.coverUrl || raw.reference_image),
                    ...loc, entity: "asset", entityId: aid, assetId: aid, locked: isLocked(raw),
                    genStatus: g.status, thumb: g.thumb, prompt: promptFor(aid),
                    aliasNames: [], imageStyleId: "", imageStyleName: "", imageStylePrompt: "", imagePrompt: "",
                    scheme: schemeFor(aid, "prop"),
                    voiceAssetId: "", voiceStorageKey: "", voiceUrl: "",
                    scope: "episode",
                    ...(episodeNodeId && src.canvasId ? { canvasId: src.canvasId, nodeId: episodeNodeId } : {}),
                    libraryAssetId: aid || str(raw.id),
                    referenceStorageKey: str(media.storageKey || card?.output_file),
                    canonicalName: "", lookOf: "",
                    lookThumbs: [],
                    images: cardImagesOf({ primary: g.thumb, cover: str(raw.coverUrl || raw.reference_image), images: (media as Row)?.images, referenceStorageKey: str(media.storageKey || card?.output_file) }),
                });
            }
            void epLabel;
        }
        // 合入共享资产画布真值节点（跨集共用），scope=shared；按 kind:name 去重时共享优先。
        // canonical 资产记录 ID = library- 节点 ID 的后缀；character 节点另有 characterAssetId 可直接给出。
        const canonicalAssetId = (nodeId: string, explicit: unknown): string => {
            const value = String(explicit || "");
            return value || (nodeId.startsWith("library-") ? nodeId.slice("library-".length) : nodeId);
        };
        // 共享节点身份的权威口径与后端 canonicalSharedAssetIds 一致：优先节点上的显式资产 ID。
        // production-entity-* 节点没有 productionAssetId，只按节点 ID 兜底会把同一道具
        // 在分集条目（asset-prop-xxx）与共享条目（production-entity-xxx）算成两条。
        // sharedLibraryAssetId / productionEntity.entityId 是后端维护的 canonical id，必须认。
        const sharedIdentity = (node: SharedNode): string => {
            const md = node.metadata || {};
            const explicit = md.productionAssetId || md.characterAssetId || md.sceneAssetId
                || md.assetId || md.sharedLibraryAssetId || md.productionEntity?.entityId;
            return canonicalAssetId(node.id, explicit);
        };
        /** 共享条目的资产库真身份：后端以 assets.metadata.sharedAssetSource.assetId 为准（shared-<hash>
         *  或节点 metadata.sharedLibraryAssetId），不是生产稿里的 productionAssetId。拿错 ID 会让
         *  「存入资产库」新建脱离共享的重复记录，版本面板也查不到。 */
        const libraryIdOfSharedNode = (n: SharedNode, md: Record<string, unknown>): string => {
            const explicit = String(md.sharedLibraryAssetId || "").trim();
            if (explicit) return explicit;
            const hit = allAssets.find((asset) => {
                const source = (asset as unknown as Record<string, any>).metadata?.sharedAssetSource as Record<string, unknown> | undefined;
                return Boolean(source
                    && String(source.sourceProjectId || "") === String(sharedAssetCanvasId || "")
                    && String(source.sourceNodeId || "") === String(n.id));
            });
            return hit ? hit.id : "";
        };
        for (const n of sharedNodes) {
            const md = n.metadata || {};
            const thumbOf = (sk: unknown) => sk ? backendMediaUrl(String(sk)) : "";
            if (n.type === "character") {
                // 身份真值优先 productionAssetId（提升/迁移后的实体节点），其次历史 characterAssetId。
                // 与分集条目 assetId 对齐后，下方按身份去重才能消掉同一资产的两种名称。
                const identity = sharedIdentity(n);
                const imgs = Array.isArray(md.characterImages) ? md.characterImages : [];
                const primary = Number(md.characterPrimaryIndex || 0);
                const cover = imgs[primary] || imgs[0];
                out.push({
                    key: `shared:character:${n.id}`, id: identity,
                    name: String(md.characterName || n.title || n.id), kind: "角色",
                    role: String(md.characterRole || md.role || ""), description: String(md.characterDescription || ""),
                    appearance: String(md.characterDescription || ""), voice: String(md.characterVoiceDescription || ""),
                    coverUrl: thumbOf(cover?.storageKey),
                    episodeId: "", revision: 0, entity: "character", entityId: identity,
                    entityRefId: String(md.productionEntity?.entityId || ""),
                    assetId: identity, locked: false,
                    genStatus: cover?.storageKey ? "ready" : "idle", thumb: thumbOf(cover?.storageKey), prompt: String(md.prompt || ""),
                    aliasNames: readAliases(undefined, undefined, md.characterAliases), imageStyleId: "", imageStyleName: "", imageStylePrompt: "", imagePrompt: String(md.prompt || ""),
                    scheme: defaultSchemeFor("character"),
                    voiceAssetId: String(md.characterVoiceAssetId || ""), voiceStorageKey: String(md.characterVoiceStorageKey || ""), voiceUrl: String(md.characterVoiceUrl || ""),
                    scope: "shared", canvasId: sharedAssetCanvasId || undefined, nodeId: n.id, canvasRevision: sharedCanvasRev,
                    libraryAssetId: libraryIdOfSharedNode(n, md),
                    referenceStorageKey: String(cover?.storageKey || md.storageKey || ""),
                    canonicalName: String(md.characterCanonicalName || ""),
                    lookOf: String(md.characterLookOf || ""),
                    lookThumbs: lookThumbsOf(md.characterImages, backendMediaUrl),
                    images: cardImagesOf({ primary: thumbOf(cover?.storageKey), images: md.characterImages, referenceStorageKey: String(cover?.storageKey || md.storageKey || "") }),
                });
            } else if (n.type === "scene") {
                const identity = sharedIdentity(n);
                out.push({
                    key: `shared:scene:${n.id}`, id: identity, name: String(md.sceneName || n.title || n.id),
                    kind: "场景", role: "环境", description: String(md.sceneDescription || ""), appearance: String(md.sceneDescription || ""),
                    voice: "", coverUrl: thumbOf(md.sceneImage?.storageKey),
                    episodeId: "", revision: 0, entity: "environment", entityId: identity, assetId: identity, locked: false,
                    genStatus: md.sceneImage?.storageKey ? "ready" : "idle", thumb: thumbOf(md.sceneImage?.storageKey), prompt: String(md.prompt || ""),
                    aliasNames: [], imageStyleId: "", imageStyleName: "", imageStylePrompt: "", imagePrompt: String(md.prompt || ""),
                    scheme: defaultSchemeFor("scene"), voiceAssetId: "", voiceStorageKey: "", voiceUrl: "",
                    scope: "shared", canvasId: sharedAssetCanvasId || undefined, nodeId: n.id, canvasRevision: sharedCanvasRev,
                    libraryAssetId: libraryIdOfSharedNode(n, md),
                    referenceStorageKey: String(md.sceneImage?.storageKey || md.storageKey || ""),
                    canonicalName: "", lookOf: "",
                    lookThumbs: [],
                    images: cardImagesOf({ primary: thumbOf(md.sceneImage?.storageKey), images: [md.sceneImage], referenceStorageKey: String(md.sceneImage?.storageKey || md.storageKey || "") }),
                });
            } else if (n.type === "prop") {
                const identity = sharedIdentity(n);
                out.push({
                    key: `shared:prop:${n.id}`, id: identity, name: String(md.propName || md.itemName || n.title || n.id),
                    kind: "道具", role: "道具", description: String(md.propDescription || md.itemDescription || ""), appearance: "",
                    voice: "", coverUrl: thumbOf(md.propImage?.storageKey),
                    episodeId: "", revision: 0, entity: "asset", entityId: identity, assetId: identity, locked: sharedLockedFor(n.id),
                    genStatus: md.propImage?.storageKey ? "ready" : "idle", thumb: thumbOf(md.propImage?.storageKey), prompt: String(md.prompt || ""),
                    aliasNames: [], imageStyleId: "", imageStyleName: "", imageStylePrompt: "", imagePrompt: String(md.prompt || ""),
                    scheme: defaultSchemeFor("prop"), voiceAssetId: "", voiceStorageKey: "", voiceUrl: "",
                    scope: "shared", canvasId: sharedAssetCanvasId || undefined, nodeId: n.id, canvasRevision: sharedCanvasRev,
                    libraryAssetId: libraryIdOfSharedNode(n, md),
                    referenceStorageKey: String(md.propImage?.storageKey || md.storageKey || ""),
                    canonicalName: "", lookOf: "",
                    lookThumbs: [],
                    images: cardImagesOf({ primary: thumbOf(md.propImage?.storageKey), images: [md.propImage], referenceStorageKey: String(md.propImage?.storageKey || md.storageKey || "") }),
                });
            } else if (n.type === "image") {
                // 影策提升的共享资产是 image 节点，实体分类在 productionAssetId 前缀里。
                // 真值只有 title / storageKey / productionAssetId，描述类字段不编造，留空。
                const paid = String(md.productionAssetId || "");
                const identity = sharedIdentity(n);
                const kindCast: CastKind = paid.startsWith("AC-CHAR-") ? "角色" : paid.startsWith("AC-SCENE-") ? "场景" : "道具";
                const entity: Entity = kindCast === "角色" ? "character" : kindCast === "场景" ? "environment" : "asset";
                const storageKey = String(md.storageKey || "");
                out.push({
                    key: `shared:image:${n.id}`, id: identity, name: String(n.title || paid || n.id),
                    kind: kindCast, role: kindCast === "场景" ? "环境" : kindCast === "道具" ? "道具" : "",
                    description: "", appearance: "", voice: "",
                    coverUrl: thumbOf(storageKey),
                    episodeId: "", revision: 0, entity, entityId: identity, assetId: identity, locked: false,
                    genStatus: storageKey ? "ready" : "idle", thumb: thumbOf(storageKey), prompt: String(md.prompt || ""),
                    aliasNames: [], imageStyleId: "", imageStyleName: "", imageStylePrompt: "", imagePrompt: String(md.prompt || ""),
                    scheme: kindCast === "角色" ? defaultSchemeFor("character") : kindCast === "场景" ? defaultSchemeFor("scene") : defaultSchemeFor("prop"),
                    voiceAssetId: "", voiceStorageKey: "", voiceUrl: "",
                    scope: "shared", canvasId: sharedAssetCanvasId || undefined, nodeId: n.id, canvasRevision: sharedCanvasRev,
                    libraryAssetId: libraryIdOfSharedNode(n, md),
                    referenceStorageKey: storageKey,
                    canonicalName: "", lookOf: "",
                    lookThumbs: [],
                    images: cardImagesOf({ primary: thumbOf(storageKey), referenceStorageKey: storageKey }),
                });
            }
        }
        // 影策「别名同一人 + 造型归主卡」归一是可执行纯函数，测试见 studio-cast-dedupe.test.ts：
        // 存量资产不改 storageKey、不删节点、不动成片绑定；只归并显示卡与造型图。
        const entries = dedupeCastEntries(out);
        const directed = directorAsset && (!directorAsset.shared || sharedCanvas.data?.id === directorAsset.shared.canvasId)
            ? exactDirectorEntry(out, directorAsset) : null;
        if (directed?.scope === "episode") {
            // An episode-specific editor must not borrow a same-name shared portrait or its generation state.
            const source = sources.find(src => src.episodeId === directed.episodeId)!;
            const { status, thumb } = deriveGenStatus(directed.assetId, source.assets, source.assetCards,
                undefined, source.entityImages?.[directed.assetId]?.[0]);
            const images = thumb === directed.thumb ? directed.images : directed.images.filter(image => image !== directed.thumb);
            return { entries, rawEntries: out, directed: { ...directed, genStatus: status, thumb, images } };
        }
        return { entries, directed, rawEntries: out };
    }, [sources, sharedNodes, sharedCanvasRev, sharedAssetCanvasId, sharedLockedState, directorAsset, sharedCanvas.data?.id]);

    // 按集核查「打开资产设定」：从该资产行的真值 ID/名称/分类定位资产库条目并选中。
    // 依赖 entries：制作稿异步就绪后仍能选中；找不到就不伪造选中项（落到原逻辑）。
    const appliedFocus = useRef<AssetsFocus | null>(null);
    useEffect(() => {
        if (!focusAsset || "episodeId" in focusAsset || appliedFocus.current === focusAsset) return;
        const wantedKind: CastKind | null = focusAsset.kind === "scene" ? "场景"
            : focusAsset.kind === "prop" ? "道具"
            : focusAsset.kind === "character" ? "角色" : null;
        const matches = entries.filter((e) =>
            e.assetId === focusAsset.assetId || e.libraryAssetId === focusAsset.assetId
            || e.id === focusAsset.assetId || (focusAsset.name && e.name === focusAsset.name));
        const entry = (wantedKind ? matches.find((e) => e.kind === wantedKind) : undefined) || matches[0];
        if (entry) {
            appliedFocus.current = focusAsset;
            setKind(entry.kind);
            setFilter("all");
            setSelectedKey(entry.key);
            setDraft(draftOf(entry));
        }
    }, [focusAsset, entries]);

    // 造型 tab 的集 ID 列表要稳定引用，避免子组件读取Effect每次渲染都重跑。
    const looksEpisodes = useMemo(() => sources.map(s => ({ id: s.episodeId, canvasId: s.canvasId ?? null })), [sources]);

    // Pin the exact episode card in this view only. Generation batches still use the original grouped entries.
    const followingAsset = directorAsset !== null && selectedKey === undefined;
    const cards = useMemo(() => followingAsset && directed
        ? [directed, ...entries.filter(entry => entry.key !== directed.key)] : entries, [followingAsset, directed, entries]);
    const counts = useMemo(() => {
        const c: Record<CastKind, number> = { 角色: 0, 造型: 0, 道具: 0, 场景: 0 };
        for (const e of cards) c[e.kind] += 1;
        return c;
    }, [cards]);

    const visible = cards.filter(e => {
        if (e.kind !== kind) return false;
        if (filter === "failed") return e.genStatus === "failed";
        if (filter === "busy") return e.genStatus === "busy";
        if (filter === "locked") return e.locked;
        return true;
    });
    const failedCount = entries.filter(e => e.genStatus === "failed").length;
    const busyCount = entries.filter(e => e.genStatus === "busy").length;
    const lockedCount = entries.filter(e => e.locked).length;
    /**
     * 影策 panels.tsx:229 的显示条件是「有设定还没有形象图」，不是「当前 stage 恰好叫 assets」。
     * 本地曾额外用 assetsStageActive 门控：一旦拆了镜/出了视频 stage 不再是 assets，
     * 即使角色/道具/场景仍无参考图，横幅也消失，用户没有补图入口——这是真 bug。
     * 现在只按真实缺图（idle）显示；busy 由遮罩表达，failed 由工具栏重试处理，不冒充「未生成」。
     */
    const hasPendingRefs = !sourcesPending && entries.some(e => e.genStatus === "idle");
    const current = followingAsset ? directed : visible.find(e => e.key === selectedKey) || visible[0] || null;
    // 桌面默认展示首项；手机只有明确选中才进入全宽详情。
    const detailOpen = !sourcesPending && Boolean(current && (followingAsset || current.key === selectedKey));
    const librarySavedKind = (e: Entry) => e.entity === "character" ? "character" : e.entity === "environment" ? "scene" : "prop";
    const isLibrarySaved = Boolean(current && (current.scope === "shared" || allAssets.some(a => a.id === current.libraryAssetId && a.kind === librarySavedKind(current))));
    const portraitModel = useConfigStore(state => state.config.textModel);
    const portraitNode = current?.scope === "shared" && current.kind === "角色" ? current.nodeId : undefined;
    const portraitProof = useQuery({
        queryKey: ["character-portrait-authority", dramaId, sharedAssetCanvasId, portraitNode, sharedCanvasRev],
        enabled: Boolean(dramaId && sharedAssetCanvasId && portraitNode),
        queryFn: ({ signal }) => fetchCharacterPortraitAuthority(dramaId!, sharedAssetCanvasId!, portraitNode!, signal),
        staleTime: 0,
    });
    const portraitRead = portraitProof.data?.sourceNodeId === portraitNode ? portraitProof.data : undefined;
    const portraitPrimary = portraitRead?.authority.portraits.find(row => row.primary);
    const [portraitInspecting, setPortraitInspecting] = useState(false);
    const inspectPortrait = async () => {
        if (!dramaId || !portraitRead || !portraitPrimary || portraitInspecting || !portraitModel) return;
        setPortraitInspecting(true);
        try {
            await inspectCharacterPortrait(dramaId, { assetId: portraitRead.assetId, sourceProjectId: portraitRead.sourceProjectId,
                sourceNodeId: portraitRead.sourceNodeId, storageKey: portraitPrimary.storageKey, sha256: portraitPrimary.sha256, model: portraitModel });
            void portraitProof.refetch();
            message.success("已保存此定妆图版本的视觉观察");
        } catch (error) { message.error((error as Error).message); }
        finally { setPortraitInspecting(false); }
    };


    // 切换选中项时载入受控草稿（草稿带 key，切项自动回落到该条目的真实值）。
    // 不重置 restyle：影策 panels.tsx 的 restyle 是设定面板级开关（默认 true），切角色不自动关；
    // 换音色后的标脏依赖它保持用户选择。
    const selectEntry = (e: Entry) => {
        setSelectedKey(e === directed ? undefined : e.key);
        setCastLookFocus(null);
        if (draft?.key !== e.key) {
            setDraft(draftOf(e));
            setAliasInput("");
        }
    };
    /**
     * 角色卡造型缩略图点击：切到「造型」tab，并把该造型设为当前（右栏表单/预览跟着换）。
     * 定位只用真值身份（lookId=characterImages[].id，storageKey=媒体键）；造型页按它精确匹配，
     * 匹配不到就只切角色、不猜一张卡冒充。
     */
    const openCastLook = (e: Entry, thumb: CastLookThumb) => {
        // 影策实测：点造型缩略图会先选中它所属角色，再把右侧详情切到该造型的设定。
        selectEntry(e);
        castLookFocusSeq.current += 1;
        setCastLookFocus({ castId: e.assetId || e.id, castName: e.name, lookId: thumb.lookId, storageKey: thumb.storageKey, lookName: thumb.name, seq: castLookFocusSeq.current });
    };
    const clearCastLookFocus = () => setCastLookFocus(null);
    const shownDraft = draft && current && draft.key === current.key ? draft : (current ? draftOf(current) : null);
    /** 详情大图真值：设定自身参考图（造型在「造型」tab 独立成卡，不再叠加选中态）。 */
    const detailHeroImage = current?.thumb || current?.coverUrl || "";
    const patchDraft = (patch: Partial<CastDraft>) => { if (shownDraft) setDraft({ ...shownDraft, ...patch }); };
    /**
     * 表单 disabled 的 busy 口径对齐影策 CastEditor：保存中或该设定参考图生成中时禁用字段编辑。
     */
    const formBusy = saving || (Boolean(current) && generating === current?.key);
    /** 草稿脏标记（对齐影策 dirty）：保存按钮在无改动或名称/描述为空时禁用。 */
    const draftBase = current ? draftOf(current) : null;
    const dirty = Boolean(shownDraft && draftBase && (
        shownDraft.name !== draftBase.name
        || shownDraft.description !== draftBase.description
        || shownDraft.voice !== draftBase.voice
        || shownDraft.aliasNames.join("|") !== draftBase.aliasNames.join("|")
        || shownDraft.hasOwnStyle !== draftBase.hasOwnStyle
        || shownDraft.imageStyleName !== draftBase.imageStyleName
        || shownDraft.imageStylePrompt !== draftBase.imageStylePrompt
        || shownDraft.imagePrompt !== draftBase.imagePrompt
        || shownDraft.scheme !== draftBase.scheme
    ));
    const guardEdits = dirty || saving;
    useEffect(() => {
        if (!guardEdits) return;
        useProductionFollowStore.getState().setGuardReason("studio-asset", t("productionHub.follow.saveEditsFirst"));
        return () => useProductionFollowStore.getState().setGuardReason("studio-asset", "");
    }, [guardEdits, t]);
    /** 字段标签按资产类型区分（影策 APPEARANCE_LABEL：角色外貌描述 / 道具外形描述 / 场景环境描述；造型沿用角色）。 */
    const appearanceLabel = !current ? "描述" : current.kind === "场景" ? "环境描述" : current.kind === "道具" ? "外形描述" : "外貌描述";
    /** 名称标签：造型卡在影策里叫「造型名称」。 */
    const nameLabel = current?.kind === "造型" ? "造型名称" : "名称";

    // 设定级 restyle 的 castId 必须能被后端 h3CharacterGroups/referenceBindings 反查：
    // 共享画布角色节点没有 characterAssetId（productionEntity.entityId 是 C_XXX），
    // 裸 nodeId 反查恒为 0 段；各集制作稿 character_registry.id 才是 CHAR_/SHARED_ 真值。
    // 按角色名取真值，不编造 ID；没有匹配时仍退回 entityId（影响集为 0，诚实显示）。
    const resolvableCastIdByName = useMemo(() => {
        const map = new Map<string, string>();
        for (const src of sources) {
            for (const raw of rows(src.source?.character_registry)) {
                const id = str(raw.id), name = str(raw.name || raw.character_name);
                if (name && /^(CHAR_|SHARED_)/.test(id) && !map.has(name)) map.set(name, id);
            }
        }
        return map;
    }, [sources]);

    // 设定详情的 restyle 影响集：只读真实查询；没有 dramaId / 设定 ID 时保持 null，不造假数字。
    const currentCastId = current
        ? (!followingAsset && resolvableCastIdByName.get(current.name)) || current.entityId
        : "";
    const castImpactQueryKey = dramaId && currentCastId ? `${dramaId}|${currentCastId}|${castImpactTick}` : "";
    const castImpactPending = Boolean(castImpactQueryKey) && castImpactKey !== castImpactQueryKey;
    useEffect(() => {
        let alive = true;
        setCastImpact(null);
        setCastImpactError(false);
        if (!dramaId || !currentCastId) {
            setCastImpactLoading(false);
            setCastImpactKey("");
            return;
        }
        const controller = new AbortController();
        // This is an advisory read, never a deletion gate. A slow/unavailable
        // backend must release the spinner, and selecting another asset aborts it.
        const timeout = setTimeout(() => controller.abort(), 15_000);
        setCastImpactLoading(true);
        fetchDramaCastImpact(dramaId, currentCastId, undefined, controller.signal)
            .then((result) => { if (alive) { setCastImpact(result.ok ? result : null); setCastImpactError(!result.ok); setCastImpactKey(castImpactQueryKey); } })
            .catch(() => { if (alive) { setCastImpact(null); setCastImpactError(true); setCastImpactKey(castImpactQueryKey); } })
            .finally(() => { clearTimeout(timeout); if (alive) setCastImpactLoading(false); });
        return () => { alive = false; clearTimeout(timeout); controller.abort(); };
    }, [dramaId, currentCastId, castImpactQueryKey]);

    // 版本记录：dramaId + 当前设定 assetId 决定真值查询；缺 ID 时清空，不造假列表。
    const currentVersionAssetId = current?.assetId || current?.libraryAssetId || "";
    const versionQueryKey = dramaId && currentVersionAssetId ? `${dramaId}|${currentVersionAssetId}` : "";
    const versionsPending = Boolean(versionQueryKey) && assetVersionsKey !== versionQueryKey;
    useEffect(() => {
        let alive = true;
        if (!dramaId || !currentVersionAssetId) { setAssetVersions([]); return; }
        setAssetVersionsLoading(true);
        fetchDramaAssetVersions(dramaId, currentVersionAssetId)
            .then((r) => { if (alive) { setAssetVersions(r.ok ? r.versions || [] : []); setAssetVersionsKey(versionQueryKey); } })
            .catch(() => { if (alive) { setAssetVersions([]); setAssetVersionsKey(versionQueryKey); } })
            .finally(() => { if (alive) setAssetVersionsLoading(false); });
        return () => { alive = false; };
    }, [dramaId, currentVersionAssetId]);

    /** 真提交设定级 restyle：查真实影响集 → 确认 → 复用造型面板同款 restyleDramaCast 标脏引用段。 */
    const doCastRestyle = async () => {
        if (!dramaId || !currentCastId) {
            message.warning("当前未定位到剧目或设定，无法查询影响段；请从剧目页进入设定面板");
            return;
        }
        setRestyleSubmitting(true);
        try {
            const impact = await fetchDramaCastImpact(dramaId, currentCastId);
            const generated = impact.targets.filter((target) => target.hasVideo && !target.inputOutdated);
            if (!generated.length) {
                message.info(impact.segments
                    ? `查到 ${impact.segments} 个引用段，但没有已出片、需要重做的视频`
                    : "没有找到引用该设定的剧情段，无需重生成");
                return;
            }
            let confirmed = false;
            await new Promise<void>((resolve) => {
                modal.confirm({
                    title: `让引用「${shownDraft?.name.trim() || current?.name || "该设定"}」的剧情段视频重新生成？`,
                    content: `真实影响 ${impact.episodes} 集 · ${impact.segments} 段；其中 ${generated.length} 段已出片将被标记为需重新生成，正在生成的段自动跳过。此操作写入画布段状态，不会删除原视频。`,
                    okText: "确认提交重生成",
                    cancelText: "取消",
                    onOk: () => { confirmed = true; resolve(); },
                    onCancel: () => resolve(),
                });
            });
            if (!confirmed) return;
            const submitted = await restyleDramaCast(dramaId, currentCastId, { restyleSegments: true });
            if (submitted.affectedSegments > 0) onChanged();
            if (submitted.affectedSegments) {
                message.success(`已提交 ${submitted.affectedSegments} 个剧情段重新生成（引用该设定的视频已标脏）`);
            } else {
                message.info("没有可标脏的引用段（可能已全部过期或正在生成）");
            }
            setCastImpactTick((tick) => tick + 1);
        } catch (error) {
            message.error(`设定 restyle 失败：${(error as Error).message}`);
        } finally {
            setRestyleSubmitting(false);
        }
    };

    // 保存：patch_director_source 按实体字段白名单写回；影策新增字段落在 identity / 资产卡 prompt。
    const handleSave = async () => {
        if (!current || !shownDraft) return;
        const patch: Record<string, unknown> = {};
        const ops: ProductionOperation[] = [];
        if (current.entity === "character") {
            patch.name = shownDraft.name.trim();
            patch.description = shownDraft.description;
            patch.appearance = shownDraft.description;
            patch.voice_description = shownDraft.voice.trim();
            patch.identity = stringifyExtra({
                aliasNames: shownDraft.aliasNames,
                // 影策 definition.aliases 同名字段：后端 buildCastIndex / auto-voice 从这里读别名，
                // 只写 aliasNames 会让「剧本称呼→同一人」归一断链。
                aliases: shownDraft.aliasNames,
                ...(shownDraft.hasOwnStyle ? {
                    imageStyleId: shownDraft.imageStyleId || styleSlug(shownDraft.imageStyleName),
                    imageStyleName: shownDraft.imageStyleName,
                    imageStylePrompt: shownDraft.imageStylePrompt,
                } : {}),
            });
        } else if (current.entity === "environment") {
            patch.name = shownDraft.name.trim();
            patch.description = shownDraft.description;
            patch.prompt_description = shownDraft.description;
        } else {
            patch.asset_name = shownDraft.name.trim();
            patch.description = shownDraft.description;
        }
        if (!patch.name && !patch.asset_name) return void message.warning("名称不能为空");
        ops.push({ type: "patch_director_source", entity: current.entity, id: current.entityId, patch });
        // 参考图方案 + 生成提示词 → 资产卡（真正驱动生图的字段），用 assetId 定位卡片而非 entityId。
        // view_layout 是白名单字段，pipeline 读它选方案模板；scene/prop 固定对应场景/道具方案。
        if (current.assetId) {
            ops.push({ type: "patch_director_source", entity: "asset_card", id: current.assetId,
                patch: { prompt: shownDraft.imagePrompt, view_layout: shownDraft.scheme } });
        }
        setSaving(true);
        try {
            // 共享资产卡片没有 episodeId，拼出 /drama/episodes//production/ops 会 404；
            // 它的权威真值是共享画布节点本身，按节点写回再由 Backend 扩散到资产记录与分集引用。
            const sharedSave = sharedCastNodeOperation({
                scope: current.scope, canvasId: current.canvasId, nodeId: current.nodeId, entity: current.entity,
                name: shownDraft.name.trim(), description: shownDraft.description,
                aliasNames: shownDraft.aliasNames, imagePrompt: shownDraft.imagePrompt,
            });
            if (sharedSave) {
                await applyBackendCanvasOperations(sharedSave.projectId, [sharedSave.operation], current.canvasRevision);
                message.success(`已保存「${shownDraft.name.trim()}」到共享资产画布`);
                setDraft(null);
                onChanged();
                if (restyle) await doCastRestyle();
                return;
            }
            await editEpisodeProduction(current.episodeId as never, current.revision, ops);
            message.success(`已保存「${shownDraft.name.trim()}」到第 ${sources.find(s => s.episodeId === current.episodeId)?.episodeNo ?? "?"} 集制作稿`);
            setDraft(null);
            onChanged();
            // 影策对齐：勾选「让引用它的剧情段视频重新生成」时，保存后走真实 restyle 标脏链路。
            if (restyle) await doCastRestyle();
        } catch (error) {
            message.error(`保存失败：${(error as Error).message}`);
        } finally {
            setSaving(false);
        }
    };

    /**
     * 存入资产库 = 写共享画布：saveLibraryAsset → POST /canvas/assets → writeDramaAsset。
     * 带 canvasSource（共享节点或分集实体节点）时回写 canonical 并把本集节点变引用；
     * 没有则新建 canonical。不另造 promotion，不写 drama_asset_versions。
     */
    const [librarySaving, setLibrarySaving] = useState(false);
    const handleSaveToLibrary = async () => {
        if (!current || !shownDraft) return;
        if (!dramaId) return void message.warning(t("canvas.sharedLibrary.unavailable"));
        const name = shownDraft.name.trim();
        if (!name) return void message.warning("名称不能为空");

        const assetKind = current.entity === "character" ? "character" : current.entity === "environment" ? "scene" : "prop";
        const previous = allAssets.find((a) => a.id === current.libraryAssetId && a.kind === assetKind);
        const sharedNode = current.scope === "shared" ? sharedNodes.find((n) => n.id === current.nodeId) : undefined;
        const md = (sharedNode?.metadata || {}) as Record<string, any>;
        const now = new Date().toISOString();
        const storageKey = current.referenceStorageKey;
        const imageUrl = storageKey ? backendMediaUrl(storageKey) : current.thumb;

        // 真实参考图记录：优先共享节点 metadata 里的原图（含尺寸/字节/mime），否则用制作稿里真实存在的 storageKey；
        // 制作稿没记录的尺寸/字节只能是 0、mimeType 空串，不编造来源。
        const rawImage = (assetKind === "character"
            ? (Array.isArray(md.characterImages) ? md.characterImages[Number(md.characterPrimaryIndex || 0)] || md.characterImages[0] : undefined)
            : assetKind === "scene" ? md.sceneImage : md.propImage) as Record<string, any> | undefined || {};
        const image: SceneImage = {
            url: String(rawImage.url || imageUrl),
            ...(storageKey || rawImage.storageKey ? { storageKey: String(storageKey || rawImage.storageKey) } : {}),
            name: String(rawImage.name || name),
            width: Number(rawImage.width ?? rawImage.naturalWidth ?? 0),
            height: Number(rawImage.height ?? rawImage.naturalHeight ?? 0),
            bytes: Number(rawImage.bytes ?? 0),
            mimeType: String(rawImage.mimeType || ""),
        };

        // 基础字段沿用已有资产记录，避免把共享画布里真实存在的标签/目录/来源/时间清掉；
        // backend 维护的 sharedAssetSource 不回传（否则 writeDramaAsset 会按伪造来源拒绝）。
        const previousMeta = { ...(previous?.metadata || {}) } as Record<string, unknown>;
        delete previousMeta.sharedAssetSource;
        const base = {
            id: current.libraryAssetId || nanoid(),
            title: name,
            coverUrl: imageUrl || current.coverUrl,
            tags: previous?.tags || [],
            folderId: previous?.folderId ?? null,
            dramaId,
            source: previous?.source || "studio",
            note: previous?.note ?? undefined,
            createdAt: previous?.createdAt || now,
            updatedAt: now,
            metadata: { ...previousMeta, source: "studio", ...(current.canvasId && current.nodeId ? { projectId: current.canvasId, nodeId: current.nodeId } : {}) },
        };

        let asset: Asset;
        if (assetKind === "character") {
            const prior = previous?.kind === "character" ? previous.data : undefined;
            const sourceImages: Array<Record<string, any>> = Array.isArray(md.characterImages) ? md.characterImages : [];
            let images: CharacterImage[] = sourceImages.map((img) => ({
                url: String(img.url || (img.storageKey ? backendMediaUrl(String(img.storageKey)) : "")),
                ...(img.storageKey ? { storageKey: String(img.storageKey) } : {}),
                name: String(img.name || ""),
                ...(img.assetId ? { assetId: String(img.assetId) } : {}),
                width: Number(img.width ?? img.naturalWidth ?? 0),
                height: Number(img.height ?? img.naturalHeight ?? 0),
                bytes: Number(img.bytes ?? 0),
                mimeType: String(img.mimeType || ""),
                outfit: String(img.outfit || ""),
                outfitDescription: String(img.outfitDescription || ""),
                ...(img.role ? { role: String(img.role) } : {}),
            }));
            if (storageKey && !images.some((i) => i.storageKey === storageKey)) {
                // 从分集节点存入资产库时沿用同图已有的造型，避免覆盖制作台里已命名的服装/造型。
                const priorImage = prior?.images?.find((item) => item.storageKey === storageKey);
                images = [{ ...image, outfit: priorImage?.outfit ?? "", outfitDescription: priorImage?.outfitDescription ?? "" }, ...images];
            }
            if (!images.length && prior?.images?.length) images = prior.images;
            asset = {
                ...base, kind: "character",
                data: {
                    name,
                    englishName: String(md.characterEnglishName || prior?.englishName || ""),
                    description: shownDraft.description || String(md.characterDescription || prior?.description || ""),
                    voice: String(md.characterVoiceUrl || prior?.voice || ""),
                    voiceName: String(md.characterVoiceName || prior?.voiceName || ""),
                    voiceDescription: shownDraft.voice.trim() || String(md.characterVoiceDescription || prior?.voiceDescription || ""),
                    voiceStorageKey: current.voiceStorageKey || String(md.characterVoiceStorageKey || prior?.voiceStorageKey || ""),
                    voiceAssetId: current.voiceAssetId || String(md.characterVoiceAssetId || prior?.voiceAssetId || ""),
                    images,
                    primaryIndex: Number(md.characterPrimaryIndex ?? prior?.primaryIndex ?? 0),
                    // 影策 definition.aliases：把这一人的别名写进共享资产，跨集引用按别名归一到同一份资产。
                    aliases: shownDraft.aliasNames.length ? shownDraft.aliasNames : (Array.isArray(md.characterAliases) ? md.characterAliases : prior?.aliases || []),
                    role: current.role || prior?.role || String(md.characterRole || "") || undefined,
                },
            };
        } else if (assetKind === "scene") {
            const prior = previous?.kind === "scene" ? previous.data : undefined;
            const card = md.sceneColorCard as Record<string, any> | undefined;
            const colorCard: SceneImage | undefined = card ? {
                url: String(card.url || ""),
                ...(card.storageKey ? { storageKey: String(card.storageKey) } : {}),
                name: String(card.name || ""),
                width: Number(card.width ?? 0), height: Number(card.height ?? 0),
                bytes: Number(card.bytes ?? 0), mimeType: String(card.mimeType || ""),
            } : prior?.colorCard;
            asset = {
                ...base, kind: "scene",
                data: {
                    name,
                    description: shownDraft.description || String(md.sceneDescription || prior?.description || ""),
                    image,
                    ...(colorCard ? { colorCard } : {}),
                    ...(Array.isArray(md.sceneColorPalette) ? { colorPalette: md.sceneColorPalette.map((v: unknown) => String(v)) } : prior?.colorPalette ? { colorPalette: prior.colorPalette } : {}),
                    colorCardPrompt: String(md.sceneColorCardPrompt || prior?.colorCardPrompt || ""),
                },
            };
        } else {
            asset = { ...base, kind: "prop", data: { name, description: shownDraft.description || String(md.propDescription || ""), image } };
        }

        const command: SharedAssetWrite = {
            operationId: nanoid(),
            ...(current.canvasId && current.nodeId ? { canvasSource: { projectId: current.canvasId, nodeId: current.nodeId } } : {}),
        };
        setLibrarySaving(true);
        const hideLoading = message.loading(t("canvas.sharedLibrary.saving"), 0);
        try {
            try {
                await saveLibraryAsset(asset, command);
            } catch (error) {
                if (!(error instanceof BackendApiError) || error.details.code !== "FIELD_CONFLICT") throw error;
                const applied = await new Promise<boolean>((resolve, reject) => {
                    modal.confirm({
                        title: t("canvas.sharedLibrary.conflictTitle"),
                        content: t("canvas.sharedLibrary.conflictDescription"),
                        okText: t("canvas.sharedLibrary.useLocal"),
                        cancelText: t("canvas.sharedLibrary.keepDraft"),
                        onOk: async () => {
                            try { await saveLibraryAsset(asset, { ...command, operationId: nanoid(), resolveConflicts: "local" }); resolve(true); }
                            catch (failure) { reject(failure); }
                        },
                        onCancel: () => resolve(false),
                    });
                });
                if (!applied) return;
            }
            message.success(current.scope === "shared" || Boolean(previous) ? t("canvas.sharedLibrary.update") : t("canvas.nodeToolbar.saveAsset"));
            setDraft(null);
            onChanged();
        } catch (error) {
            message.error(libraryErrorText(error));
        } finally {
            hideLoading();
            setLibrarySaving(false);
        }
    };

    // 锁定/解锁形象：asset 用真实 status 字段；角色/场景的审批在画布侧，这里引导
    const handleToggleLock = async () => {
        if (!current) return;
        if (current.entity !== "asset") {
            message.info("角色/场景的参考图锁定在画布上完成；点「生成参考图」到画布确认后即锁定");
            return;
        }
        setSaving(true);
        try {
            // 共享道具卡同样没有 episodeId：owner 换成共享画布，锁定真值读共享制作稿里的 status，
            // 否则既会 404，也会因为共享卡片本地 locked 恒为 false 而永远只会「锁定」、无法解锁。
            if (current.scope === "shared" && current.canvasId) {
                const sharedProd = await fetchEpisodeProduction({ projectId: current.canvasId });
                const sharedAssets = ((sharedProd.production.draft as Row | undefined)?.director as Row | undefined)?.assets as Record<string, unknown> | undefined;
                const key = sharedAssetKeyForNode(sharedAssets, current.nodeId) || current.assetId;
                if (!key) throw new Error("该共享节点没有对应的制作资产记录，无法切换锁定状态");
                const nextStatus = nextSharedAssetStatus(sharedAssetStatus(sharedAssets, key));
                await editEpisodeProduction({ projectId: current.canvasId }, sharedProd.production.revision, [
                    { type: "patch_director_source", entity: "asset", id: key, patch: { status: nextStatus } },
                ]);
                message.success(nextStatus === "approved" ? "已锁定形象（资产标记 approved）" : "已取消锁定");
                setDraft(null);
                onChanged();
                return;
            }
            const ops: ProductionOperation[] = [{ type: "patch_director_source", entity: "asset", id: current.entityId, patch: { status: current.locked ? "planned" : "approved" } }];
            await editEpisodeProduction(current.episodeId as never, current.revision, ops);
            message.success(current.locked ? "已取消锁定" : "已锁定形象（资产标记 approved）");
            setDraft(null);
            onChanged();
        } catch (error) {
            message.error(`操作失败：${(error as Error).message}`);
        } finally {
            setSaving(false);
        }
    };

    /** 生成参考图（影策同口径）：写回资产卡 prompt → 真出图（后端 regenerate）→ 归档 bind → 标脏引用段。
     *  旧实现只 prepareProductionTargets 准备节点、不提交生图，导致用户点了没图——这里改为真出图。 */
    const handleGenerate = async () => {
        if (!current) return;
        if (!dramaId) return void message.warning("未定位到当前剧目，无法生成参考图");
        const basePrompt = shownDraft?.imagePrompt.trim() || current.prompt.trim() || promptFromAppearance(current);
        if (!basePrompt) return void message.warning("该设定还没有可用的提示词，请先保存外观描述");
        setGenerating(current.key);
        try {

            // 单独风格优先于全剧画风；都是本地纯字符串拼接（withArtStyle，不调模型）。
            const style = shownDraft?.hasOwnStyle && shownDraft.imageStylePrompt ? shownDraft.imageStylePrompt : artStyle;
            const finalPrompt = withArtStyle(basePrompt, style);
            if (current.scope === "shared" && current.canvasId) {
                // 共享条目：目标在共享资产画布（owner=canvas）上准备，绝不写当前集画布。
                const projectId = current.canvasId;
                const sharedProd = await fetchEpisodeProduction({ projectId });
                const source = ((sharedProd.production.draft as Row | undefined)?.director as Row | undefined)?.source as Record<string, unknown> | null;
                const resolved = sharedEntityForNode(current.nodeId, source);
                if (!resolved) throw new Error("该共享节点没有正式制作实体绑定，无法在共享画布准备生成节点");
                // 1) 带画风的提示词真实写回共享画布制作稿的资产卡（按实体绑定→asset_plan 定位，不用 nodeId 冒充资产卡 ID）
                if (resolved.assetCardId) await editEpisodeProduction({ projectId }, sharedProd.production.revision, [
                    { type: "patch_director_source", entity: "asset_card", id: resolved.assetCardId, patch: { prompt: finalPrompt } },
                ]);
                // 2) 真出图：共享资产走 canonical 节点生成 + adopt 回源（批量端点同一条 service 链）
                const result = await regenerateAllDramaAssets(dramaId, {
                    sharedTargets: [{
                        assetId: current.assetId, canvasId: projectId, nodeId: current.nodeId || "",
                        prompt: finalPrompt,
                        kind: current.entity === "environment" ? "scene" : current.entity === "asset" ? "prop" : "character",
                    }],
                    artStyle: style || undefined,
                });
                const hit = result.results?.find(r => r.assetId === current.assetId);
                if (!result.ok || !hit?.ok || !hit.storageKey) throw new Error(hit?.error || result.error || "重做失败，未写回资产参考图");
                message.success(`已为「${current.name}」生成参考图并写回共享资产，引用它的分集自动跟随`);
                onChanged();
                return;
            }
            // 1) 把带画风的提示词写回资产卡（真实字段 asset_card.prompt），按 assetId 定位。
            // 不能顺手补 entity_id / asset_name：它们不在 asset_card patch 白名单（directorPatchFields:45），
            // 后端会返回 400 unrecognized_key。实体身份由 asset_plan 提供，后端 regenerate 定位会合并
            // asset_plan 与 asset_card，不需要也不允许在卡片上写这两个字段。
            const ops: ProductionOperation[] = [{ type: "patch_director_source", entity: "asset_card", id: current.assetId, patch: { prompt: finalPrompt } }];
            await editEpisodeProduction(current.episodeId as never, current.revision, ops);
            // 2) 真出图：后端 regenerate service 会 startImage→等图→归档 bind-image→标脏引用段（影策 regenerate 同链路）
            const result = await regenerateDramaAssetReference(dramaId, current.assetId, {
                artStyle: style || undefined,
                episodeId: current.episodeId || undefined,
            });
            if (!result.ok || !result.storageKey) throw new Error(result.error || "生成失败，未写回资产参考图");
            message.success(`已为「${current.name}」生成参考图并写回（标脏 ${result.affectedSegments ?? 0} 个引用段）`);
            onChanged();
        } catch (error) {
            message.error(`生成参考图失败：${(error as Error).message}`);
        } finally {
            setGenerating(null);
        }
    };

    /**
     * 真正的「生成全部参考图」：调用后端批量端点，复用单资产真出图链（出图 → 归档 → bind-image → 标脏）。
     * 不在这里伪造任何状态：只有后端返回真实 storageKey/taskId 才算成功，UI 刷新后由 deriveGenStatus 派生。
     */
    const handleGenerateAll = async (retry = false) => {
        if (!dramaId) return void message.warning("未定位到当前剧目");
        // 正常态生成「尚无图」的设定；重试态覆盖「失败」的设定（force 让后端重做而不跳过）。
        const pending = entries.filter(e => e.assetId && (retry ? e.genStatus === "failed" : e.genStatus === "idle"));
        if (!pending.length) return void message.info(retry ? "没有失败的设定需要重试" : "所有设定都已有参考图");
        setBatchGenerating(true);
        try {

            // 共享资产在剧目共享资产画布的 canonical 节点生成（后端 adopt 回源并传播到分集），
            // 分集专属资产仍走分集画布的 bind-image 链；两条真值不能混为一谈。
            const sharedTargets = pending.filter(e => e.scope === "shared" && e.canvasId && e.nodeId).map(e => {
                const base = e.imagePrompt.trim() || e.prompt.trim() || e.description.trim();
                const style = e.imageStylePrompt.trim() || artStyle;
                return {
                    assetId: e.assetId, canvasId: e.canvasId!, nodeId: e.nodeId!,
                    prompt: base ? withArtStyle(base, style) : undefined,
                    kind: e.kind === "角色" ? "character" as const : e.kind === "场景" ? "scene" as const : "prop" as const,
                };
            });
            const episodeAssetIds = [...new Set(pending.filter(e => e.scope !== "shared").map(e => e.assetId))];
            if (!sharedTargets.length && !episodeAssetIds.length) return void message.info("没有可生成的设定");
            const result = await regenerateAllDramaAssets(dramaId, {
                assetIds: episodeAssetIds,
                sharedTargets,
                restyleSegments: true,
                force: retry,
                maxConcurrency: 2,
            });
            if (!result.ok) throw new Error(result.error || "批量生成失败");
            onChanged();
            const failedRows = result.results.filter(r => !r.ok);
            if (result.failed) {
                message.warning(`已生成并写回 ${result.succeeded}/${result.total - result.skipped} 个；${result.failed} 个失败：${failedRows.slice(0, 3).map(r => `${r.assetId}：${r.error || "未知错误"}`).join("；")}`);
            } else {
                message.success(`已生成并写回 ${result.succeeded} 个参考图${result.skipped ? `，跳过 ${result.skipped} 个已有图` : ""}`);
            }
        } catch (error) {
            message.error(`批量生成失败：${(error as Error).message}`);
        } finally {
            setBatchGenerating(false);
        }
    };

    /**
     * 影策 setDramaCastImage 的本地真实等价：POST /drama/pipeline/assets/bind-image
     * 把真实归档 storageKey 写进 draft/published.director.assets[assetId] + 实体节点 metadata，
     * 剧情段视频据此取参考图；状态写 generated → 流水线不再自动重生成覆盖（=锁定）。
     * 后端只接受真实存在、能算出 sha256 的媒体，绝不写伪造 key。
     */
    const prepareImageAdoption = async (entry: Entry) => {
        if (entry.scope === "shared") {
            if (!entry.canvasId || !entry.nodeId) throw new Error("共享条目缺少画布/节点定位");
            return entry.nodeId;
        }
        if (!entry.episodeId || !entry.assetId) throw new Error("未找到分集设定，无法绑定参考图");
        if (entry.nodeId) return entry.nodeId;
        const { production } = await fetchEpisodeProduction(entry.episodeId as never);
        const existing = production.draft.director?.assets?.[entry.assetId]?.nodeId;
        if (existing) return existing;
        const prepared = await prepareProductionTargets(entry.episodeId as never, production.revision,
            [`asset:${entry.assetId}`], `studio-adopt-image:${nanoid()}`);
        const nodeId = prepared.production.draft.director?.assets?.[entry.assetId]?.nodeId;
        if (!nodeId) throw new Error("未能为当前设定准备画布节点，请稍后重试");
        return nodeId;
    };

    const adoptImage = async (current: Entry, nodeId: string, storageKey: string, label: string) => {
        try {
            if (current.scope === "shared") {
                if (current.referenceStorageKey === storageKey) {
                    message.info("已在使用这张图");
                    setAdoptOpen(false);
                    return;
                }
                // 共享条目：写共享画布 canonical 节点 → writeThrough 同步到消费分集与段视频参考图。
                const adoption = await adoptSharedImage({
                    projectId: current.canvasId!,
                    nodeId,
                    assetId: current.libraryAssetId,
                    storageKey,
                    imageId: `adopted:${nanoid()}`,
                });
                message.success(adoption.currentSelectionChanged ? t("studioSource.adoptedChanged") : adoption.recoveredByRead ? t("studioSource.adoptedRead") : adoption.projectionPending ? t("studioSource.adoptedPending") : `已采用「${label}」为共享资产「${current.name}」的参考图并锁定：引用它的活动分集剧情段视频按此图生成（已归档分集保持冻结）`);
            } else {
                await request("POST", "/drama/pipeline/assets/bind-image", {
                    episodeId: current.episodeId,
                    assetId: current.assetId,
                    nodeId,
                    storageKey,
                    imageId: `adopted:${nanoid()}`,
                });
                message.success(`已采用「${label}」为「${current.name}」的参考图并锁定：后续剧情段视频按此图生成，流水线不会自动重生成覆盖`);
            }
            if (storageKey === current.referenceStorageKey) message.info("已在使用这张图");
            setAdoptOpen(false);
            setDraft(null);
            onChanged();
        } catch (error) {
            if (error instanceof AdoptionOutcomeUnknown) message.warning(t("studioSource.adoptionUnknown"));
            else message.error(`采用失败：${(error as Error).message}`);
        } finally {
            setImageAdopting(false);
        }
    };

    /** 上传形象图：真实上传到本地媒体库（uploadMediaFile）后走 bind-image 采用链路；顺带登记素材库（失败不阻断采用）。 */
    const handleImageFile = async (file: File) => {
        if (!current) return;
        if (!file.type.startsWith("image/")) return void message.warning("请选择 PNG、JPG 或 WebP 图片");
        if (file.size > 20 * 1024 * 1024) return void message.warning("图片不超过 20MB");
        setImageAdopting(true);
        try {
            const nodeId = await prepareImageAdoption(current);
            const uploaded = await uploadMediaFile(file, "cast-image", "library");
            if (!uploaded.storageKey) throw new Error("上传未返回 storageKey");
            try {
                await useAssetStore.getState().addAsset({
                    id: nanoid(), kind: "image", title: file.name.replace(/\.[^.]+$/, ""),
                    coverUrl: uploaded.url, tags: [],
                    data: { dataUrl: uploaded.url, storageKey: uploaded.storageKey, width: Number(uploaded.width || 0), height: Number(uploaded.height || 0), bytes: uploaded.bytes, mimeType: uploaded.mimeType },
                });
            } catch { /* 素材库登记失败不阻断参考图采用 */ }
            await adoptImage(current, nodeId, uploaded.storageKey, file.name);
        } catch (error) {
            message.error(`上传失败：${(error as Error).message}`);
            setImageAdopting(false);
        }
    };

    /** 素材库选图：优先复用已归档 storageKey；仅有本机 dataUrl 的先上传再采用。 */
    const handleLibraryPick = async (payload: InsertAssetPayload) => {
        if (!current || payload.kind !== "image") return;
        setImageAdopting(true);
        try {
            const nodeId = await prepareImageAdoption(current);
            const storageKey = payload.storageKey || (await uploadMediaFile(payload.dataUrl, "cast-image", "library")).storageKey;
            if (!storageKey) throw new Error("所选素材没有可归档的图片");
            await adoptImage(current, nodeId, storageKey, payload.title);
        } catch (error) {
            if (error instanceof AdoptionOutcomeUnknown) message.warning(t("studioSource.adoptionUnknown"));
            else message.error(`采用失败：${(error as Error).message}`);
            setImageAdopting(false);
        }
    };

    /** 绑定声音样本：写 character.voice 记录（真实字段）；支持参考音频的视频模型会在该角色开口段带上。 */
    /** 试听声音样本：storageKey 走后端 media URL，url 直接播；不落库、只播放。卡片与详情共用。 */
    const playVoiceSample = (e: Entry) => {
        const src = e.voiceStorageKey ? backendMediaUrl(e.voiceStorageKey) : e.voiceUrl;
        if (!src) return void message.warning("该设定还没有绑定可试听的声音样本");
        try {
            const audio = new Audio(src);
            audio.onended = () => setVoicePlaying(false);
            audio.onerror = () => { setVoicePlaying(false); message.error("声音样本播放失败"); };
            audio.play().then(() => setVoicePlaying(true)).catch(() => { setVoicePlaying(false); message.error("声音样本播放失败"); });
        } catch { message.error("声音样本播放失败"); }
    };
    const previewVoice = () => { if (current) playVoiceSample(current); };
    const [voicePlaying, setVoicePlaying] = useState(false);

    const handleVoiceChange = async (assetId: string) => {
        if (!current || current.entity !== "character") return;
        const isProfile = assetId.startsWith("voiceprofile:");
        const profile = isProfile ? profileAudioOptions.find((p) => p.id === assetId) : undefined;
        const picked = isProfile ? undefined : audioAssets.find((a) => a.id === assetId);
        if (assetId && !profile && !picked) return;
        const voiceRecord = profile
            ? { assetId, storageKey: profile.storageKey, url: "", name: profile.title }
            : picked
                ? { assetId: picked.id, storageKey: picked.data.storageKey || "", url: picked.data.url || "", name: picked.title }
                : {};
        const pickedTitle = profile?.title || picked?.title || "";
        // 音色库档案的「音色描述」就是角色声线，选中后真写进 character.voice_description；
        // 普通素材库音频仍沿用标题（历史行为）。两者都写 character.voice（含 storageKey）。
        const voiceDescription = profile ? (profile.description || pickedTitle) : pickedTitle;
        setSaving(true);
        try {
            if (current.scope === "shared" && current.canvasId && current.nodeId) {
                // 共享画布角色没有分集制作稿（episodeId 为空）：走画布节点 metadata 真值写回，与造型面板同款。
                await applyBackendCanvasOperations(current.canvasId, [
                    { type: "update_node", id: current.nodeId, metadata: {
                        characterVoiceAssetId: voiceRecord.assetId || "",
                        characterVoiceStorageKey: voiceRecord.storageKey || "",
                        characterVoiceUrl: voiceRecord.url || "",
                        characterVoiceDescription: voiceDescription,
                    } },
                ], current.canvasRevision);
            } else {
                const ops: ProductionOperation[] = [{
                    type: "patch_director_source", entity: "character", id: current.entityId,
                    patch: { voice: voiceRecord, voice_description: voiceDescription },
                }];
                await editEpisodeProduction(current.episodeId as never, current.revision, ops);
            }
            message.success(pickedTitle ? `已为「${current.name}」绑定声音样本「${pickedTitle}」` : `已清除「${current.name}」的声音样本`);
            setDraft(null);
            onChanged();
            // 缺口B：对齐影策 cast-voice.tsx:101-107 的 setDramaCastVoice(...,{restyleSegments})。
            // 换音色是 H3 视频生成的真实输入，勾选 restyle 时复用设定级真链路：只读反查引用段 →
            // 用户确认 → restyleDramaCast 写 inputOutdated 标脏，并展示真实影响集数（不发起计费生成）。
            if (restyle) await doCastRestyle();
        } catch (error) {
            message.error(`绑定失败：${(error as Error).message}`);
        } finally {
            setSaving(false);
        }
    };

    /** 声音样本「上传」：真实上传到本地素材库（uploadMediaFile + addAsset），再绑定到该角色。 */
    const handleVoiceFile = async (file: File) => {
        if (!current || current.entity !== "character") return;
        if (!file.type.startsWith("audio/")) return void message.warning("请选择音频文件");
        if (file.size > 20 * 1024 * 1024) return void message.warning("音频不超过 20MB");
        setVoiceBusy(true);
        try {
            const result = await uploadMediaFile(file, "audio", "library");
            const id = nanoid();
            await useAssetStore.getState().addAsset({
                id, kind: "audio", title: file.name.replace(/\.[^.]+$/, ""), coverUrl: "", tags: [],
                data: { url: result.url, storageKey: result.storageKey, bytes: result.bytes, mimeType: result.mimeType, durationMs: result.durationMs },
            });
            await handleVoiceChange(id);
            message.success("声音样本已上传并绑定到该角色");
        } catch (error) {
            message.error(`上传失败：${(error as Error).message}`);
        } finally {
            setVoiceBusy(false);
        }
    };

    /** 录音会话清理：停掉 30 秒上限计时器（完成/取消/自动到点共用）。 */
    const clearRecordTimer = () => {
        if (recordTimerRef.current !== null) {
            clearInterval(recordTimerRef.current);
            recordTimerRef.current = null;
        }
    };

    /** 结束录音：upload=true 走完成上传绑定，upload=false 为取消（丢弃数据、释放麦克风流）。 */
    const finishRecord = (upload: boolean) => {
        if (!recorderRef.current) return;
        recordUploadRef.current = upload;
        clearRecordTimer();
        if (recorderRef.current.state !== "inactive") recorderRef.current.stop();
        recorderRef.current = null; // 立即解绑，避免 stop→onstop 间隙里重开录音被旧 onstop 清掉
        setRecording(false);
        setRecordRemain(VOICE_RECORD_LIMIT_SEC);
    };

    /** 声音样本「录制」：浏览器 MediaRecorder 真实录音 → 走同一上传/绑定链路。
     *  真实计时器限制 30 秒上限并显示倒计时；到点自动完成。录制中可取消或完成。 */
    const toggleRecord = async () => {
        if (recording) { finishRecord(true); return; } // 兼容原「再次点击停止」= 完成上传
        if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
            return void message.warning("当前浏览器不支持录音，请用「上传音频」");
        }
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            recordStreamRef.current = stream;
            const rec = new MediaRecorder(stream);
            chunksRef.current = [];
            rec.ondataavailable = (ev) => { if (ev.data.size) chunksRef.current.push(ev.data); };
            rec.onstop = () => {
                clearRecordTimer();
                // 无论完成还是取消都释放麦克风流，避免占用摄像头权限指示。
                recordStreamRef.current?.getTracks().forEach((t) => t.stop());
                recordStreamRef.current = null;
                recorderRef.current = null;
                const shouldUpload = recordUploadRef.current;
                const blob = new Blob(chunksRef.current, { type: rec.mimeType || "audio/webm" });
                chunksRef.current = [];
                if (shouldUpload && blob.size) void handleVoiceFile(new File([blob], `录音-${Date.now()}.webm`, { type: blob.type }));
            };
            rec.start();
            recorderRef.current = rec;
            recordUploadRef.current = true;
            recordLeftRef.current = VOICE_RECORD_LIMIT_SEC;
            setRecording(true);
            setRecordRemain(VOICE_RECORD_LIMIT_SEC);
            // 真实计时器：每秒递减倒计时，到 30 秒自动停止并按「完成」上传绑定。
            recordTimerRef.current = setInterval(() => {
                recordLeftRef.current -= 1;
                if (recordLeftRef.current <= 0) {
                    message.info("录音已达 30 秒上限，已自动停止并上传绑定");
                    finishRecord(true);
                } else {
                    setRecordRemain(recordLeftRef.current);
                }
            }, 1000);
            message.info("正在录音（最长 30 秒），点「完成」上传绑定，「取消」放弃");
        } catch {
            recordStreamRef.current?.getTracks().forEach((t) => t.stop());
            recordStreamRef.current = null;
            message.warning("无法访问麦克风，请检查权限或用「上传音频」");
        }
    };

    /** 重新编排提示词：影策的编排接口在本地无等价物；用同一套 withArtStyle 做本地纯字符串编排（不调模型）。 */
    const rebuildPrompt = () => {
        if (!shownDraft || !current) return;
        const appearance = shownDraft.description.trim() || current.description || current.appearance || "";
        if (!appearance) return void message.warning("请先填写外貌/描述");
        const style = shownDraft.hasOwnStyle ? (shownDraft.imageStylePrompt || shownDraft.imageStyleName) : artStyle;
        patchDraft({ imagePrompt: withArtStyle(appearance, style) });
        message.success("提示词已按外貌与画风重新编排，保存后用于生成参考图");
    };

    // A grouped display card may contain name-based matches. Never use its rewritten
    // assetId/entityId as a destructive target; recover the exact original row by key.
    const deleteTarget = current && rawEntries.find(entry => entry.key === current.key);
    const archivedDeleteSource = deleteTarget?.scope === "episode"
        ? sources.find(source => source.episodeId === deleteTarget.episodeId && source.archived) : undefined;
    // Historical generation flags and an unrelated batch are not deletion authority.
    // The backend transaction checks the exact node's live tasks, production batches,
    // source dependencies and archive status, including any changes since this render.
    const deleteBusy = deleting || formBusy || imageAdopting || restyleSubmitting;
    const deleteDisabledReason = archivedDeleteSource ? t("studioLayout.deleteCastArchived", { episode: archivedDeleteSource.episodeNo })
        : deleteBusy ? t("studioLayout.deleteCastBusy") : !deleteTarget ? t("studioLayout.deleteCastTargetChanged") : "";
    const handleDelete = () => {
        const target = current && rawEntries.find(entry => entry.key === current.key);
        if (!target || deleteDisabledReason || target.kind === "造型") return;
        const targetSource = sources.find(source => source.episodeId === target.episodeId);
        const label = target.scope === "shared" ? t("studioLayout.deleteCastShared")
            : t("studioLayout.deleteCastEpisode", { episode: targetSource?.episodeNo ?? target.episodeId });
        modal.confirm({
            title: t("studioLayout.deleteCastTitle", { name: target.name }),
            content: t("studioLayout.deleteCastConfirm", { scope: label }),
            okText: t("common.delete"), cancelText: t("common.cancel"),
            okButtonProps: { danger: true }, focusable: { autoFocusButton: "cancel" },
            onOk: async () => {
                setDeleting(true);
                try {
                    // Use the current owner canvas, not a guessed name, alias, or an unrelated
                    // identical asset in another episode. A strict CAS protects delete/recreate.
                    const context = target.scope === "shared"
                        ? await fetchBackendProject(target.canvasId || "").then(response => ({ canvas: response.project, episode: undefined }))
                        : await fetchBackendDramaEpisode(target.episodeId);
                    const canvas = context.canvas;
                    const projectId = target.scope === "shared" ? target.canvasId : targetSource?.canvasId;
                    if (target.scope === "episode" && (!context.episode || context.episode.dramaId !== dramaId))
                        throw new Error(t("studioLayout.deleteCastTargetChanged"));
                    if (!canvas || !projectId || String(canvas.id || "") !== projectId)
                        throw new Error(t("studioLayout.deleteCastTargetChanged"));
                    const kind = target.kind === "角色" ? "character" : target.kind === "场景" ? "scene" : "prop";
                    const canvasNodes = rows(canvas.nodes);
                    const matches = target.scope === "shared"
                        ? canvasNodes.filter(node => node.id === target.nodeId && (node.type === kind || node.type === "image"))
                        : canvasNodes.filter(node => node.type === kind && node.metadata?.productionEntity?.ownerKind === "episode"
                            && node.metadata.productionEntity.ownerId === target.episodeId && node.metadata.productionEntity.kind === kind
                            && node.metadata.productionEntity.entityId === target.entityId);
                    if (matches.length !== 1 || (target.nodeId && matches[0].id !== target.nodeId))
                        throw new Error(t("studioLayout.deleteCastTargetChanged"));
                    // Ignore unrelated canvas updates. Compare the actual shared node identity
                    // against the selected source, then fence the fresh read and write.
                    if (target.scope === "shared") {
                        const original = sharedNodes.find(node => node.id === target.nodeId);
                        const live = matches[0];
                        const identity = (node: Row) => JSON.stringify([node.type,
                            node.metadata?.productionEntity, node.metadata?.sharedLibraryAssetId,
                            node.metadata?.productionAssetId, node.metadata?.sharedAssetReference,
                            node.metadata?.sharedAssetOrigin]);
                        if (!original || identity(original) !== identity(live))
                            throw new Error(t("studioLayout.deleteCastTargetChanged"));
                    }
                    const operationId = nanoid();
                    try {
                        await applyBackendCanvasOperations(projectId, [{ type: "delete_node", id: matches[0].id }], Number(canvas.revision), operationId, undefined, { strictRevision: true });
                    } catch (error) {
                        // A lost response is not permission to delete a newly recreated node.
                        if (!(error instanceof BackendApiError) || error.status !== 0) throw error;
                        const receipt = await fetchBackendCanvasOperationReceipt(projectId, operationId).catch(() => null);
                        if (!receipt?.committed) throw error;
                    }
                    setSelectedKey(null); setDraft(null);
                    message.success(t("studioLayout.deleteCastSuccess", { name: target.name }));
                    onChanged();
                } catch (error) {
                    message.error(t("studioLayout.deleteCastFailed", { reason: libraryErrorText(error) }));
                    onChanged();
                    return Promise.reject(error);
                } finally { setDeleting(false); }
            },
        });
    };

    // 新增设定：全剧共享资产语义——走共享资产权威入口，不按任一分集 production ops 写入。
    // 旧链：createManualDirectorAsset(targetEpisode.source) → POST /drama/episodes/{episodeId}/production/ops
    //   （episodeId 由选中卡片/首集猜测，第1集已归档时被后端 ProductionArchivedError 拦截）。
    // 新链：saveLibraryAsset → POST /canvas/assets → writeDramaAsset 在共享画布建 canonical 节点
    //   （id=library-{assetId}）+ assets 记录 sharedAssetSource；再向共享画布 production
    //   ({projectId: sharedAssetCanvasId}) 登记 create_manual_director_asset(canvas_scope=shared)，
    //   使共享卡片的正式生成目标（productionEntity）可被编译/生成消费。任一分集归档都不阻断本链。
    const handleAdd = async () => {
        const name = addDraft.name.trim();
        if (!name) return void message.warning("请填写名称");
        if (!addDraft.description.trim()) return void message.warning("请填写外观 / 描述");
        if (!dramaId) return void message.warning("未定位到当前剧目，无法新增共享设定");
        const kindMap = { 角色: "character", 场景: "scene", 道具: "prop" } as const;
        const k = kindMap[addDraft.kind as keyof typeof kindMap] || "prop";
        const existingShared = k === "character"
            ? findSharedCharacterByName(sharedNodes.filter(node => node.type === "character").map(node => ({
                nodeId: String(node.id), name: String(node.metadata?.characterName || node.title || node.id),
                aliases: Array.isArray(node.metadata?.characterAliases) ? node.metadata.characterAliases.map(String) : [],
            })), name)
            : undefined;
        const plan = planAddCast({ kind: k, name, dramaId, sharedCanvasId: sharedAssetCanvasId, existingShared });
        if (plan.mode === "unavailable") return void message.warning(plan.reason);
        if (plan.mode === "existing-shared") {
            // 本次或上次点击已在共享画布建过 canonical 节点、但正式实体还没登记：
            // 不是“只关联就算成功”——必须在同一次保存里补登记，只复用已有节点、不新建资产。
            // 只有节点已带 productionEntity 正式绑定时才直接关联完成。
            const existingNode = sharedNodes.find(node => String(node.id) === plan.nodeId);
            const alreadyRegistered = Boolean((existingNode?.metadata as Row | undefined)?.productionEntity);
            // 共享稿无 director.source（revision 0 空稿）时，后端登记 op 会在同一事务内
            // 自动初始化空导演稿；前端不能先在此拦截，否则永远到不了登记、且每次重试多建一份节点。
            if (alreadyRegistered) {
                message.success(`共享画布已有「${plan.name}」，已关联到资产库（不新建第二份档案）`);
                setAddDraft({ kind: "角色", name: "", description: "", voice: "" });
                onChanged();
                setAdding(false);
                return;
            }
            if (!sharedAssetCanvasId) return void message.warning("共享资产画布尚未就绪，无法登记正式实体");
            const reusableAssetId = String((existingNode?.metadata as Row | undefined)?.sharedLibraryAssetId || String(plan.nodeId).replace(/^library-/, ""));
            const reusableEntityId = k === "prop" ? undefined : `${k === "character" ? "CHAR" : "SCENE"}_MANUAL_${reusableAssetId.replace(/^MANUAL_(?:CHARACTER|SCENE|PROP)_/, "")}`;
        setAddPending(true);
        try {
                const sharedProd = await fetchEpisodeProduction({ projectId: sharedAssetCanvasId });
                const sharedDraft = sharedProd.production.draft as Row;
                const sharedSource = ((sharedDraft?.director as Row | undefined)?.source as Record<string, unknown> | null) || {};
                const built = createManualDirectorAsset(sharedSource, {
                    id: reusableAssetId, ...(reusableEntityId ? { entityId: reusableEntityId } : {}), kind: k, name,
                description: addDraft.description.trim() || name,
                ...(addDraft.voice.trim() ? { voiceDescription: addDraft.voice.trim() } : {}),
                prompt: addDraft.description.trim() || name, purpose: "手工新增设定",
                    canvasScope: "shared",
                    registerSubject: false, ownerKind: "canvas", ownerId: sharedAssetCanvasId,
            });
            const operation = {
                type: "create_manual_director_asset" as const,
                assetPlan: built.assetPlan, assetCard: built.assetCard,
                ...(built.registryKind && built.registryEntity ? { registryKind: built.registryKind, registryEntity: built.registryEntity } : {}),
                ...(built.subject ? { subject: built.subject } : {}),
            } as Extract<ProductionOperation, { type: "create_manual_director_asset" }>;
                await editEpisodeProduction({ projectId: sharedAssetCanvasId }, sharedProd.production.revision, [operation]);
                message.success(`已新增${addDraft.kind}「${name}」到共享资产`);
                setAddDraft({ kind: "角色", name: "", description: "", voice: "" });
                onChanged();
                setAdding(false);
            } catch (error) {
                const raw = (error as Error).message || "";
                const guarded = raw.match(/CHARACTER_ALREADY_IN_(?:EPISODE|PRODUCTION):\s*(.+)$/s);
                message.error(guarded ? `未新增：${guarded[1].trim()}` : `新增失败：${raw}`);
            } finally {
                setAddPending(false);
            }
            return;
        }
        const stamp = Date.now().toString(36);
        const assetId = `MANUAL_${k.toUpperCase()}_${stamp}`;
        const entityId = k === "prop" ? undefined : `${k === "character" ? "CHAR" : "SCENE"}_MANUAL_${stamp}`;
        setAddPending(true);
                try {
                    const stampNow = new Date().toISOString();
                    const image = { url: "", name, width: 0, height: 0, bytes: 0, mimeType: "" };
                    const base = { id: assetId, title: name, coverUrl: "", tags: [] as string[], folderId: null, dramaId, source: "studio", createdAt: stampNow, updatedAt: stampNow, metadata: { source: "studio" } };
                    let sharedAsset: Asset;
                    if (k === "character") sharedAsset = { ...base, kind: "character", data: { name, englishName: "", description: addDraft.description.trim(), voice: "", voiceName: "", voiceDescription: addDraft.voice.trim(), voiceAssetId: "", images: [], primaryIndex: 0, aliases: [], role: "" } };
                    else if (k === "scene") sharedAsset = { ...base, kind: "scene", data: { name, description: addDraft.description.trim(), image, colorCardPrompt: "" } };
                    else sharedAsset = { ...base, kind: "prop", data: { name, description: addDraft.description.trim(), image } };
                    await saveLibraryAsset(sharedAsset, { operationId: nanoid() });
            // canonical 节点已在共享画布；再把正式实体登记进共享画布 production（canvas_scope=shared），
            // 否则共享卡片只有库节点、没有 productionEntity 绑定，生成参考图会报「没有正式制作实体绑定」。
            if (!sharedAssetCanvasId) throw new Error("共享资产画布尚未就绪，无法登记正式实体");
            const sharedProd = await fetchEpisodeProduction({ projectId: sharedAssetCanvasId });
            const sharedDraft = sharedProd.production.draft as Row;
            // 共享画布尚无 production 行时 draft.director 为空：不能在此拦截。
            // 后端 create_manual_director_asset 在同一事务内自动初始化空导演稿（canvas_scope=shared），
            // 前端只用 {} 占位其 source 形状去构造 assetPlan/assetCard，不冒充已保存。
            const sharedSource = ((sharedDraft?.director as Row | undefined)?.source as Record<string, unknown> | null) || {};
            const built = createManualDirectorAsset(sharedSource, {
                id: assetId, ...(entityId ? { entityId } : {}), kind: k, name,
                description: addDraft.description.trim() || name,
                ...(addDraft.voice.trim() ? { voiceDescription: addDraft.voice.trim() } : {}),
                prompt: addDraft.description.trim() || name, purpose: "手工新增设定",
                canvasScope: "shared",
                registerSubject: false, ownerKind: "canvas", ownerId: sharedAssetCanvasId,
            });
            const operation = {
                type: "create_manual_director_asset" as const,
                assetPlan: built.assetPlan, assetCard: built.assetCard,
                ...(built.registryKind && built.registryEntity ? { registryKind: built.registryKind, registryEntity: built.registryEntity } : {}),
                ...(built.subject ? { subject: built.subject } : {}),
            } as Extract<ProductionOperation, { type: "create_manual_director_asset" }>;
            await editEpisodeProduction({ projectId: sharedAssetCanvasId }, sharedProd.production.revision, [operation]);
            message.success(`已新增${addDraft.kind}「${name}」到共享资产`);
            setAddDraft({ kind: "角色", name: "", description: "", voice: "" });
            onChanged();
            setAdding(false); // 成功才关闭弹窗；失败保留草稿供重试
        } catch (error) {
            const raw = (error as Error).message || "";
            const guarded = raw.match(/CHARACTER_ALREADY_IN_(?:EPISODE|PRODUCTION):\s*(.+)$/s);
            message.error(guarded ? `未新增：${guarded[1].trim()}` : `新增失败：${raw}`);
        } finally {
            setAddPending(false);
        }
    };

    // 缺图横幅与 tab 解耦：影策 CastPanel 的 banner 在所有设定 tab 上方；本地曾只放在非造型分支里，
    // 切到「造型」tab 时即使仍缺角色/道具参考图也看不到入口。这里统一在头栏下方渲染一次。
    const pendingBanner = hasPendingRefs ? (
        <div className="mx-3 mt-1.5 flex shrink-0 flex-wrap md:mt-3 items-center gap-2 rounded-lg border border-primary/15 bg-accent/40 px-2 py-1 text-xs md:mx-5 md:gap-3 md:px-3 md:py-2" data-studio-cast-banner>
            <div className="min-w-0 flex-1 leading-relaxed">
                <strong className="font-semibold text-foreground">{t("studioLayout.pending")}</strong>
                <span className="ml-3 text-muted-foreground max-md:sr-only">{t("studioLayout.review")}</span>
            </div>
            {batchGenerating ? (
                <span className="shrink-0 font-medium text-primary" data-studio-batch-generate-progress>生成中…</span>
            ) : (
                <button type="button" disabled={Boolean(generating)} onClick={() => void handleGenerateAll()}
                    className="flex h-10 shrink-0 items-center gap-1 rounded-lg bg-primary px-2 text-xs font-medium text-primary-foreground transition md:h-8 md:px-3 hover:opacity-90 disabled:opacity-50"
                    data-studio-batch-generate>
                    <Sparkles className="size-3" /> 生成全部参考图
                </button>
            )}
        </div>
    ) : null;

    return (
        <div className="thin-scrollbar min-h-0 flex-1 max-md:overflow-y-auto md:flex md:flex-col" data-studio-cast>
            {/* 顶栏：分类 tab / 状态筛选 / 操作合成一条 flex-wrap 头栏（对齐影策 drama-view-head） */}
            <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border px-3 py-1.5 md:px-5 md:py-2">
                {/* 分类 tab：4px 内边距 + 下沉底 + 1px 描边 + 圆角分组（影策 drama-tabs） */}
                <div className="flex w-full items-center gap-0.5 rounded-lg bg-muted p-0.5 md:w-auto" role="tablist" aria-label="设定类型">
                    {KIND_TABS.map(({ key }) => (
                        <button key={key} type="button" role="tab" aria-selected={kind === key}
                            onClick={() => { setKind(key); setSelectedKey(null); clearCastLookFocus(); setDraft(null); }}
                            className={cn("inline-flex h-10 flex-auto items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-1 text-xs transition md:h-8 md:px-3",
                                kind === key ? "bg-card font-medium text-foreground shadow-xs" : "text-muted-foreground hover:bg-card/60 hover:text-foreground")}>
                            {key} <span className="tabular-nums font-medium opacity-60"
                                title={key === "造型" ? "角色本体之外的造型图数量，与造型页卡片数一致" : undefined}>{key === "造型" ? lookCount : counts[key]}</span>
                        </button>
                    ))}
                </div>
                {/* 状态筛选：胶囊按钮 + 独立 <b> 计数（tabular-nums），失败项计数用 destructive 色 */}
                <div className="flex flex-wrap items-center gap-1 max-md:w-full" role="group" aria-label="筛选">
                    {([
                        { key: "all", label: "全部", n: entries.length },
                        { key: "failed", label: "失败", n: failedCount },
                        { key: "busy", label: "生成中", n: busyCount },
                        { key: "locked", label: "已锁定", n: lockedCount },
                    ] as const).map(f => (
                        <button key={f.key} type="button" aria-pressed={filter === f.key} onClick={() => { if (followingAsset) setSelectedKey(null); setFilter(f.key); }}
                            title={f.key === "all" ? "角色/道具/场景设定数；造型是角色子项，单独统计，不计入这里" : undefined}
                            className={cn("inline-flex h-10 items-center justify-center whitespace-nowrap rounded-lg border px-1.5 text-xs transition max-md:flex-auto md:h-8 md:px-2",
                                filter === f.key ? "border-primary/25 bg-accent/60 text-primary" : "border-transparent text-muted-foreground hover:bg-muted/60")}>
                            {f.label}<b className={cn("ml-1 font-semibold tabular-nums", f.key === "failed" && f.n > 0 ? "text-destructive" : "text-muted-foreground")}>{f.n}</b>
                        </button>
                    ))}
                </div>
                {/* 影策 drama-cast-toolbar：失败单独重试（不混进「还没有生成」横幅），再加导入与新增 */}
                <div className="ml-auto flex flex-wrap items-center gap-1.5 max-md:group-data-[tools=false]/assets:hidden max-md:w-full max-md:[&>button]:h-10 max-md:[&>button]:flex-auto max-md:[&>button]:justify-center max-md:[&>button]:px-1.5 max-[360px]:[&>button>svg]:hidden" data-asset-toolbar>
                    {failedCount ? (
                        <button type="button" disabled={Boolean(generating) || batchGenerating} onClick={() => void handleGenerateAll(true)}
                            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-card px-3 text-[12px] font-medium text-destructive transition hover:bg-muted disabled:opacity-50"
                            data-studio-cast-retry-failed>
                            <RotateCcw className="size-3.5" /> 重试失败的 {failedCount} 个
                        </button>
                    ) : null}
                    <button type="button" aria-label="角色查重" onClick={() => setDuplicateOpen(true)}
                        className={cn("inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[12px] font-medium transition",
                            duplicateGroups.length
                                ? "border-amber-500/40 bg-amber-500/10 text-amber-500 hover:bg-amber-500/20"
                                : "border-border bg-card text-foreground hover:bg-muted")}
                        data-asset-toolbar-duplicates>
                        <AlertTriangle className="size-3.5" /> {duplicateGroups.length ? `疑似重复角色 ${duplicateGroups.length}` : "角色查重"}
                    </button>
                    <button type="button" aria-label="关联已有作品素材" onClick={openWorkImport}
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-card px-3 text-[12px] font-medium text-foreground transition hover:bg-muted"
                        data-asset-toolbar-import>
                        <Link2 className="size-3.5" /> 关联已有作品素材
                    </button>
                    <button type="button" aria-label="新增设定" onClick={() => setAdding(true)}
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-primary/30 bg-card px-3 text-[12px] font-medium text-primary transition hover:bg-accent"
                        data-asset-toolbar-create>
                        <Plus className="size-3.5" /> 新增设定
                    </button>
                </div>
            </div>
            {/* 缺图横幅：与当前 tab 无关，缺参考图就给生成入口。 */}
            {pendingBanner}

            {/* 造型 tab：剧目级造型真值在画布角色节点，读写走画布 update_node op。
                始终挂载（非造型 tab 时 hidden）：onCountChange 的计数 effect 需要在 tab 未激活时也运行，
                否则「造型 N」分类计数会因面板未挂载一直显示 0（误以为没有造型）。 */}
            <div className={kind === "造型" ? "contents" : "hidden"}>
                <StudioLooksPanel
                    dramaId={dramaId}
                    sharedAssetCanvasId={sharedAssetCanvasId}
                    episodes={looksEpisodes}
                    onChanged={onChanged}
                    active={kind === "造型"}
                    focusLook={focusLook}
                    onOpenCanvas={onOpenCanvas}
                    onCountChange={setLookCount}
                    artStyle={artStyle}
                />
            </div>
            {kind !== "造型" && (sourcesPending || (followingAsset && directorAsset.shared && sharedLoading) ? (
                <div className="grid min-h-0 flex-1 place-content-center justify-items-center gap-2 px-4 py-16 text-center text-xs text-muted-foreground" data-studio-cast-sources-loading aria-busy="true">
                    <RefreshCw className="size-6 animate-spin opacity-50" />
                    <span>正在读取各集设定…</span>
                </div>
            ) : followingAsset && !directed ? (
                <p role="status" className="p-4 text-sm text-muted-foreground">{t("studioLayout.assetTargetUnavailable")}</p>
            ) : entries.length === 0 ? (
                <div className="grid min-h-0 flex-1 place-content-center justify-items-center gap-2 px-4 py-16 text-center text-xs text-muted-foreground">
                    <Users className="size-7 opacity-50" />
                    可新增角色、道具或场景，也可从已有作品关联素材。
                    <button type="button" onClick={() => setAdding(true)} className="mt-1 underline-offset-2 hover:underline">新增设定</button>
                </div>
            ) : (
                <div className="min-h-0 flex-1 md:grid md:grid-cols-[minmax(0,1fr)_320px] lg:grid-cols-[minmax(0,1fr)_360px] xl:grid-cols-[minmax(0,1fr)_380px]">
                    {/* 卡片网格 */}
                    <div className="min-h-0 px-3 pb-7 pt-1.5 thin-scrollbar md:overflow-y-auto md:px-5 md:pt-4">
                        {/* 参考图横幅统一在头栏下方渲染（含造型 tab），见 pendingBanner。 */}
                        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-[repeat(auto-fill,minmax(190px,1fr))] md:gap-3 xl:grid-cols-[repeat(auto-fill,minmax(220px,1fr))]">
                            {sourcesPending ? (
                                <div className="col-span-full grid justify-items-center gap-2 py-16 text-center text-xs text-muted-foreground" data-studio-cast-sources-loading aria-busy="true">
                                    <RefreshCw className="size-5 animate-spin opacity-50" />
                                    <span>正在读取各集设定…</span>
                                </div>
                            ) : visible.length === 0 ? (
                                <div className="col-span-full grid justify-items-center gap-2 py-16 text-center text-xs text-muted-foreground">
                                    <Users className="size-7 opacity-50" />
                                    <span>没有符合筛选的设定</span>
                                </div>
                            ) : null}
                            {visible.map((e) => {
                                // 影策卡片封面是后端烘焙的一张多格合成图：只展示真实主图，16:9 铺满（同高裁切、不留白）；
                                // 0 张才用名字首字兜底。绝不复制同一张图凑格。
                                // 影策卡片封面是单张主图铺满；它看起来像多格，是因为设定图本身就是三视图/四格资产板，
                                // 不是前端把多张图拼起来。这里只取主图一张。
                                const coverImages = e.images.slice(0, 1);
                                const hasVoice = Boolean(e.voiceStorageKey || e.voiceUrl);
                                const roleLabel = roleLabelOf(e.kind, e.role, e.aliasNames, e.description);
                                // 影策实测：角色卡副标题=角色定位；道具/场景卡副标题=描述首行（剔除生图模板前缀，单行截断）。
                                const cardSubtitle = e.kind === "角色" ? roleLabel : descriptionLineOf(e.description, e.appearance, e.name);
                                const subtitleTitle = cardSubtitle !== "—" && e.kind !== "角色" ? (e.description || e.appearance || cardSubtitle) : (cardSubtitle === "—" ? undefined : cardSubtitle);
                                return (
                                <div key={e.key} data-studio-cast-card aria-current={current?.key === e.key || undefined} onClick={() => selectEntry(e)} className={cn("group relative cursor-pointer overflow-hidden rounded-xl border text-left transition-colors duration-150",
                                    current?.key === e.key ? "border-border bg-card md:border-primary md:bg-accent/40 md:ring-2 md:ring-primary/15" : "border-border bg-card hover:border-primary/50 hover:bg-accent/20")}>
                                    <button type="button" onClick={(ev) => { ev.stopPropagation(); selectEntry(e); }} className="block w-full text-left">
                                        <div className="relative overflow-hidden text-muted-foreground" style={imgLoadingStyle}>
                                            <div className="relative isolate flex aspect-video w-full overflow-hidden bg-muted" data-asset-cover data-asset-image-count={coverImages.length}>
                                                {coverImages.length ? (
                                                    <CastCoverImg url={coverImages[0]} alt={`${e.name}设定图`} />
                                                ) : (
                                                    <span className="absolute inset-0 grid place-items-center bg-gradient-to-br from-accent/60 to-muted">
                                                        <span className="grid size-11 place-items-center rounded-full border border-primary/10 bg-card/75 text-xl font-medium text-primary/80 md:size-14 md:text-2xl">{Array.from(e.name.trim())[0] || "角"}</span>
                                                    </span>
                                                )}
                                                {coverImages.length ? <span className="pointer-events-none absolute inset-x-0 bottom-0 h-1/3 bg-gradient-to-t from-black/30 to-transparent" /> : null}
                                            </div>
                                            {/* 媒体框状态覆盖层：busy/failed 由 deriveGenStatus 从真实状态字段派生；无图由占位格表达 */}
                                            {e.genStatus === "busy" ? (
                                                <div className="absolute inset-0 grid animate-pulse place-items-center bg-muted/70" data-studio-cast-card-busy
                                                    style={{ backgroundImage: "linear-gradient(110deg, transparent 30%, color-mix(in oklab, var(--foreground) 8%, transparent) 50%, transparent 70%)", backgroundSize: "200% 100%" }}>
                                                    {/* 影策 panels.tsx:247-259：已有主图时写「更新中…」，无主图只留占位不写字。 */}
                                                {coverImages.length ? <span className="text-[10px] font-medium text-muted-foreground">更新中…</span> : null}
                                                </div>
                                            ) : e.genStatus === "failed" ? (
                                                <div className="absolute inset-0 grid place-items-center bg-background/75 p-2 text-center" data-studio-cast-card-failed>
                                                    <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-destructive"><AlertCircle className="size-3.5" /> 生成失败</span>
                                                </div>
                                            ) : null}
                                            {e.locked ? <span className="absolute right-1.5 top-1.5 z-10 grid size-5 place-items-center rounded-lg bg-background/80 text-amber-500 backdrop-blur"><Lock className="size-3.5" /></span> : null}
                                        </div>
                                        <div className="p-2 md:p-2.5">
                                            <div className="truncate text-sm font-semibold" title={e.canonicalName && e.canonicalName !== e.name ? `${e.name}（归一为${e.canonicalName}）` : undefined}>{e.name || e.canonicalName}</div>
                                            <div className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground" data-studio-cast-card-role title={subtitleTitle}>
                                                <span className="min-w-0 flex-1 truncate">{cardSubtitle}</span>
                                                {e.kind === "角色" && !hasVoice ? <span className="flex shrink-0 items-center gap-1" data-studio-cast-card-voice-none>
                                                    <MicOff className="size-3.5" /><span className="max-sm:sr-only">无音频</span>
                                                </span> : null}
                                            </div>
                                        </div>
                                    </button>
                                    {/* 影策 panels.tsx:278-286 造型横排（在名称之下、音频之上）：首枚是本体「基础造型」，点它回角色表单；
                                        其余为额外造型，身份走真值 lookId/storageKey（角色节点 characterImages[]），点它切到该造型的设定。
                                        本地右栏是独立 StudioLooksPanel，已自带「返回角色」，所以本体枚只做返回动作，不进入造型定位。 */}
                                    {e.kind === "角色" && e.lookThumbs.length ? (
                                        <div className="flex items-center gap-1 overflow-x-auto px-2 pb-2 thin-scrollbar" role="group" aria-label={`${e.name}的造型`} data-studio-cast-look-switcher>
                                            {/* 影策 drama.css:2044-2047：当前造型缩略图加选中描边 + aria-pressed。 */}
                                            <button type="button" key={`${e.key}:look:base`}
                                                title={`切回${e.name}的角色设定（基础造型）`} data-studio-cast-look-thumb data-look-base="true"
                                                aria-label={`切回${e.name}的角色设定`}
                                                aria-pressed={!castLookFocus || castLookFocus.castId !== (e.assetId || e.id)}
                                                onClick={(ev) => { ev.stopPropagation(); selectEntry(e); clearCastLookFocus(); }}
                                                className={cn("block h-10 w-12 shrink-0 overflow-hidden rounded-lg border bg-muted/50 transition-colors hover:border-foreground/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1", !castLookFocus || castLookFocus.castId !== (e.assetId || e.id) ? "border-foreground ring-1 ring-foreground/30" : "border-border")}
                                                style={{ borderRadius: 8 }}>
                                                {e.thumb ? <img src={asCardThumb(e.thumb, 160)} alt={`${e.name}基础造型`} className="size-full object-contain" loading="lazy" draggable={false} />
                                                    : <Shirt className="m-auto size-4 opacity-40" />}
                                            </button>
                                            {e.lookThumbs.map((thumb, i) => (
                                                <button type="button" key={`${e.key}:look:${thumb.lookId || thumb.storageKey || thumb.url || i}`}
                                                    title={thumb.name ? `切到造型「${thumb.name}」` : `切到造型 ${i + 1}`} data-studio-cast-look-thumb
                                                    data-look-id={thumb.lookId || undefined} data-look-storage-key={thumb.storageKey || undefined}
                                                    aria-label={`切到${e.name}的造型${thumb.name ? `「${thumb.name}」` : ` ${i + 1}`}`}
                                                    aria-pressed={Boolean(castLookFocus && castLookFocus.castId === (e.assetId || e.id) && castLookFocus.lookId === thumb.lookId)}
                                                    onClick={(ev) => { ev.stopPropagation(); openCastLook(e, thumb); }}
                                                    className={cn("block h-10 w-12 shrink-0 overflow-hidden rounded-lg border bg-muted/50 transition-colors hover:border-foreground/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1", castLookFocus && castLookFocus.castId === (e.assetId || e.id) && castLookFocus.lookId === thumb.lookId ? "border-foreground ring-1 ring-foreground/30" : "border-border")}
                                                    style={{ borderRadius: 8 }}>
                                                    <img src={asCardThumb(thumb.url, 160)} alt={`${e.name}造型 ${i + 1}`} className="size-full object-contain" loading="lazy" draggable={false} />
                                                </button>
                                            ))}
                                        </div>
                                    ) : null}
                                    {e.kind === "角色" && hasVoice ? (
                                        <div className="px-2.5 pb-2.5" data-studio-cast-card-audio>
                                            <div className="flex items-center gap-2">
                                                <button type="button" data-studio-cast-card-voice-preview
                                                    aria-label={`${voicePlaying ? "暂停" : "试听"}${e.name}的声音样本`}
                                                    onClick={(ev) => { ev.stopPropagation(); playVoiceSample(e); }}
                                                    className="grid size-10 shrink-0 place-items-center rounded-full border border-border bg-background text-foreground transition hover:bg-muted md:size-6">
                                                    {voicePlaying ? <Pause className="size-3" /> : <Play className="size-3" />}
                                                </button>
                                                {/* 真实音频真值只有 URL，没有采样数据，不画假波形；只给可点击的试听入口与文字。 */}
                                                <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground" data-studio-cast-card-voice-preview-label>{voicePlaying ? "暂停试听" : "有音频 · 试听"}</span>
                                            </div>
                                        </div>
                                    ) : null}
                                </div>
                                );
                            })}
                        </div>
                    </div>

                    {/* 右侧设定面板（受控可编辑） */}
                    <aside key={current?.key} data-studio-cast-detail data-mobile-editor={detailOpen || undefined} className={cn(
                        "thin-scrollbar min-h-0 overflow-y-auto bg-card px-4 pb-6 md:mt-4 md:border-l md:border-border md:pt-4",
                        detailOpen ? "max-md:absolute max-md:inset-0 max-md:z-10 max-md:visible" : "max-md:hidden",
                    )}>
                        <div className="sticky top-0 z-10 mb-3 flex items-center gap-3 border-b border-border bg-card py-1 md:hidden">
                            <button type="button" data-studio-cast-back onClick={() => { setSelectedKey(null); clearCastLookFocus(); }}
                                className="flex h-11 shrink-0 items-center gap-1 rounded-md text-sm text-primary">
                                <ArrowLeft className="size-4" /> {t("studioLayout.backToList")}
                            </button>
                            <strong className="truncate text-sm">{current?.name}</strong>
                        </div>
                        {castLookFocus ? (
                            <StudioLooksPanel
                                dramaId={dramaId}
                                sharedAssetCanvasId={sharedAssetCanvasId}
                                episodes={looksEpisodes}
                                onChanged={onChanged}
                                focusLook={castLookFocus}
                                onlyDetail
                                onClearFocus={clearCastLookFocus}
                                onOpenCanvas={onOpenCanvas}
                                artStyle={artStyle}
                            />
                        ) : current && shownDraft ? (
                            <>
                                {/* 影策右栏顺序：顶部主图（放大查看），其下才是「角色设定 + 锁定形象」标题行 */}
                                {detailHeroImage ? (
                                    <button type="button" onClick={() => setPreviewOpen(true)} className="group relative block aspect-video w-full overflow-hidden rounded-[12px] border border-border bg-background" style={imgLoadingStyle} data-studio-cast-preview-open aria-label="放大查看参考图">
                                        <CastCoverImg url={detailHeroImage} alt={current.name} width={1200} />
                                        {current.genStatus === "busy" || current.genStatus === "failed" ? (
                                            <span className="absolute inset-x-0 bottom-0 bg-background/85 px-2 py-1 text-center text-[10px] text-muted-foreground">
                                                {current.genStatus === "failed" ? "参考图生成失败" : "参考图生成中…"}
                                            </span>
                                        ) : null}
                                        <span className="absolute bottom-1.5 right-1.5 grid size-6 place-items-center rounded bg-background/85 text-foreground opacity-0 backdrop-blur transition group-hover:opacity-100 group-focus-visible:opacity-100"><Maximize2 className="size-3.5" /></span>
                                    </button>
                                ) : (
                                    /* 状态（影策 hero 占位同款文案）：未生成 / 生成中 / 生成失败 */
                                    <div className="rounded-lg border border-dashed border-border bg-muted/40 p-3 text-xs leading-5 text-muted-foreground">
                                        {current.genStatus === "failed" ? "参考图生成失败" : current.genStatus === "busy" ? "参考图生成中…" : "确认描述后，可生成参考图或上传已有的形象图。"}
                                    </div>
                                )}
                                {/* 影策对齐：标题行只留「角色设定 + 锁定形象」；作用域信息改 title 提示，不占可见文案。
                                    mt-4 承担主图（按钮）/占位图（div）之后的行距：按钮上的 margin 工具类被全局
                                    `button { margin: 0 }` 重置压掉，主图改由这里给 16px，两种 hero 分支才能同距。 */}
                                <div className="my-4 flex flex-wrap items-center gap-2 text-sm font-semibold text-foreground" data-studio-cast-detail-head
                                    title={current.scope === "shared" ? "跨集共用的共享资产设定" : undefined}>
                                    {kind}设定
                                    {current.scope === "episode" ? <span className="text-xs font-normal text-muted-foreground">第 {sources.find(s => s.episodeId === current.episodeId)?.episodeNo} 集</span> : null}
                                    {/* 锁定形象：影策同款 label + Switch；角色/场景的锁定在画布侧，点击给出真实引导（不伪造状态）。 */}
                                    <label className="ml-auto flex min-h-10 items-center gap-2 text-xs font-normal text-muted-foreground md:min-h-6">
                                        {current.locked ? <Lock className="size-3.5" /> : <LockOpen className="size-3.5" />}
                                        锁定形象
                                        <Switch size="small" checked={current.locked} disabled={saving}
                                            title={current.entity === "asset" ? undefined : "角色/场景的参考图锁定在画布上完成"}
                                            aria-label="锁定形象" onChange={() => void handleToggleLock()} />
                                    </label>
                                </div>
                                <div className="flex flex-col gap-4 text-sm [&_input]:focus-visible:ring-1 [&_input]:focus-visible:ring-ring [&_textarea]:focus-visible:ring-1 [&_textarea]:focus-visible:ring-ring max-md:[&_button]:min-h-10 max-md:[&_input]:min-h-10 max-md:[&_select]:min-h-10">
                                    <label className="block">
                                        <span className="mb-2 block text-xs font-semibold text-foreground">{nameLabel}</span>
                                        <input value={shownDraft.name} maxLength={60} disabled={formBusy} aria-label={nameLabel}
                                            onChange={(e) => patchDraft({ name: e.target.value })}
                                            className="min-h-9 w-full rounded-lg border border-border bg-background px-3 outline-none disabled:opacity-60" />
                                    </label>

                                    {/* 别名与称呼：存 character.identity（白名单字段）里的 aliasNames */}
                                    {current.entity === "character" ? (
                                        <div data-studio-cast-aliases>
                                            <div className="mb-2 flex items-baseline justify-between gap-2">
                                                <span className="shrink-0 text-xs font-semibold text-foreground">别名与称呼</span>
                                                <span className="min-w-0 truncate text-[11px] text-muted-foreground">剧本里这些称呼都会归到此角色</span>
                                            </div>
                                            <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border bg-background p-1">
                                                {shownDraft.aliasNames.map((a, i) => (
                                                    <span key={`${a}:${i}`} className="flex max-w-full items-center gap-1 rounded-xl bg-muted px-2 py-1 text-xs [overflow-wrap:anywhere]">
                                                        {a}
                                                        <button type="button" aria-label={`移除别名 ${a}`} onClick={() => patchDraft({ aliasNames: shownDraft.aliasNames.filter((_, j) => j !== i) })} className="text-muted-foreground hover:text-foreground">×</button>
                                                    </span>
                                                ))}
                                                <input
                                                    value={aliasInput}
                                                    onChange={(e) => setAliasInput(e.target.value)}
                                                    onKeyDown={(e) => {
                                                        if (["Enter", ",", "，", "、"].includes(e.key) && aliasInput.trim()) {
                                                            e.preventDefault();
                                                            patchDraft({ aliasNames: [...new Set([...shownDraft.aliasNames, aliasInput.trim()])] });
                                                            setAliasInput("");
                                                        } else if (e.key === "Backspace" && !aliasInput && shownDraft.aliasNames.length) {
                                                            patchDraft({ aliasNames: shownDraft.aliasNames.slice(0, -1) });
                                                        }
                                                    }}
                                                    placeholder="输入后回车"
                                                    className="min-w-20 flex-1 bg-transparent outline-none"
                                                />
                                            </div>
                                        </div>
                                    ) : null}

                                    <label className="block">
                                        <div className="mb-2 flex items-baseline justify-between gap-2">
                                            <span className="shrink-0 text-xs font-semibold text-foreground">{appearanceLabel}</span>
                                            <span className="min-w-0 truncate text-[11px] text-muted-foreground">用于参考图与剧情段视频提示词</span>
                                        </div>
                                        <textarea value={shownDraft.description} maxLength={1000} disabled={formBusy} rows={4} aria-label={appearanceLabel}
                                            onChange={(e) => patchDraft({ description: e.target.value })}
                                            className="w-full resize-none rounded-lg border border-border bg-background px-3 py-1.5 leading-[21px] outline-none disabled:opacity-60" />
                                    </label>

                                    {/* 单独风格开关 + 风格选择器：沿用本地选题 artStyleOptions */}
                                    {current.entity === "character" ? (
                                        <div className="space-y-2 rounded-lg border border-border bg-background/50 p-3" data-studio-cast-style>
                                            <button type="button" onClick={() => patchDraft({ hasOwnStyle: !shownDraft.hasOwnStyle })} className="flex w-full items-center gap-2 text-left text-[11px]">
                                                <span className={cn("flex size-3.5 items-center justify-center rounded border", shownDraft.hasOwnStyle ? "border-primary bg-primary text-primary-foreground" : "border-border")}>
                                                    {shownDraft.hasOwnStyle ? "✓" : ""}
                                                </span>
                                                为此设定单独设置风格
                                            </button>
                                            {shownDraft.hasOwnStyle ? (
                                                <>
                                                    <select
                                                        value={shownDraft.imageStyleName || artStyleOptions("")[0] || ""}
                                                        onChange={(e) => {
                                                            const name = e.target.value;
                                                            patchDraft({ imageStyleName: name, imageStyleId: styleSlug(name), imageStylePrompt: withArtStyle("", name) });
                                                        }}
                                                        className="min-h-9 w-full rounded-lg border border-border bg-background px-3 outline-none"
                                                        data-studio-cast-style-select
                                                    >
                                                        {artStyleOptions(shownDraft.imageStyleName).map((s) => <option key={s} value={s}>{s}</option>)}
                                                    </select>
                                                    <textarea
                                                        value={shownDraft.imageStylePrompt}
                                                        onChange={(e) => patchDraft({ imageStylePrompt: e.target.value })}
                                                        rows={2}
                                                        placeholder="单独风格的画风约束语句（留空则沿用所选风格名）"
                                                        className="w-full resize-none rounded-lg border border-border bg-background px-3 py-1.5 leading-[21px] outline-none"
                                                    />
                                                </>
                                            ) : (
                                                <span className="block text-[11px] text-muted-foreground">沿用作品风格；穿越、幼年或不同世界的造型可在此单独选择。</span>
                                            )}
                                        </div>
                                    ) : null}

                                    {/* 参考图方案：影策内置方案选择器，选中真实决定 pipeline 出图模板（横版16:9）。 */}
                                    <div data-studio-cast-scheme>
                                        <span className="mb-2 block text-xs font-semibold text-foreground">参考图方案（内置技能模板 · 横版16:9）</span>
                                        <select
                                            value={shownDraft.scheme}
                                            disabled={saving}
                                            onChange={(e) => patchDraft({ scheme: e.target.value as AssetSchemeId })}
                                            className="min-h-9 w-full rounded-lg border border-border bg-background px-3 outline-none"
                                        >
                                            {ASSET_SCHEMES.filter((s) => (s.kinds as readonly string[]).includes(
                                                current.entity === "character" ? "character" : current.entity === "environment" ? "scene" : "prop"
                                            )).map((s) => <option key={s.id} value={s.id}>{s.name} · {s.description}</option>)}
                                        </select>
                                        <span className="mt-1 block text-[11px] leading-[1.6] text-muted-foreground">
                                            {ASSET_SCHEMES.find((s) => s.id === shownDraft.scheme)?.frameHint || "按资产类型自动匹配"}
                                            ；保存后由流水线按此方案拼装提示词出图。
                                        </span>
                                    </div>

                                    {/* 参考图生成提示词：存资产卡 prompt（真正驱动生图的字段）+ 重新编排 */}
                                    {current.entity === "character" ? (
                                        <div data-studio-cast-image-prompt>
                                            <div className="mb-2 flex items-center justify-between">
                                                <span className="shrink-0 text-xs font-semibold text-foreground">参考图生成提示词</span>
                                                <button type="button" onClick={rebuildPrompt} disabled={!shownDraft.description.trim()}
                                                    className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground disabled:opacity-50">
                                                    <RefreshCw className="size-3" /> 重新编排提示词
                                                </button>
                                            </div>
                                            <textarea
                                                value={shownDraft.imagePrompt}
                                                onChange={(e) => patchDraft({ imagePrompt: e.target.value })}
                                                rows={4}
                                                maxLength={12000}
                                                disabled={formBusy}
                                                aria-label="参考图生成提示词"
                                                placeholder="留空按外观、风格和参考图方案自动编排；也可填写自己的生图要求"
                                                className="w-full resize-none rounded-lg border border-border bg-background px-3 py-1.5 leading-[21px] outline-none disabled:opacity-60"
                                            />
                                            <span className="mt-1 block text-[11px] leading-[1.6] text-muted-foreground">切换风格后可重新编排提示词。编排不调用模型；保存设定后，点击生成才开始生图。</span>
                                        </div>
                                    ) : null}

                                    {current.entity === "character" ? (
                                        <>
                                            <label className="block">
                                                <div className="mb-2 flex items-baseline justify-between gap-2">
                                                    <span className="shrink-0 text-xs font-semibold text-foreground">声线</span>
                                                    <span className="min-w-0 truncate text-[11px] text-muted-foreground">写进视频提示词，由视频模型生成对白</span>
                                                </div>
                                                <input value={shownDraft.voice} disabled={formBusy} aria-label="声线"
                                                    onChange={(e) => patchDraft({ voice: e.target.value })}
                                                    placeholder="少年音，坚毅，语速偏快"
                                                    className="min-h-9 w-full rounded-lg border border-border bg-background px-3 outline-none disabled:opacity-60" />
                                            </label>
                                            <div>
                                                <label htmlFor="studio-cast-voice" className="mb-1.5 block text-xs font-semibold text-foreground">
                                                    {t("studioVoice.sample")}
                                                </label>
                                                <select
                                                    id="studio-cast-voice"
                                                    value={current.voiceAssetId || current.voiceStorageKey || current.voiceUrl || ""}
                                                    disabled={saving || voiceBusy || recording}
                                                    onChange={(e) => void handleVoiceChange(e.target.value)}
                                                    data-studio-cast-voice-select
                                                    className="min-h-9 w-full rounded-lg border border-border bg-background px-3 outline-none"
                                                >
                                                    <option value="">{t("studioVoice.unbound")}</option>
                                                    {(current.voiceAssetId || current.voiceStorageKey || current.voiceUrl)
                                                        && !profileAudioOptions.some(p => p.id === current.voiceAssetId)
                                                        && !audioAssets.some(a => a.id === current.voiceAssetId) ? (
                                                        <option value={current.voiceAssetId || current.voiceStorageKey || current.voiceUrl} disabled>{t("studioVoice.existing")}</option>
                                                    ) : null}
                                                    {profileAudioOptions.length ? <optgroup label={t("studioVoice.profiles")}>
                                                        {profileAudioOptions.map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}
                                                    </optgroup> : null}
                                                    {audioAssets.length ? <optgroup label={t("studioVoice.audio")}>
                                                        {audioAssets.map((a) => <option key={a.id} value={a.id}>{a.title}</option>)}
                                                    </optgroup> : null}
                                                </select>
                                                <div className="mt-1.5 flex flex-wrap items-center gap-2">
                                                    <button type="button" onClick={previewVoice} disabled={!current.voiceStorageKey && !current.voiceUrl}
                                                        className="flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2 text-[11px] text-muted-foreground transition hover:bg-muted disabled:opacity-40" data-studio-cast-voice-preview>
                                                        {voicePlaying ? <Volume2 className="size-3" /> : <Play className="size-3" />} {voicePlaying ? "播放中…" : "试听样本"}
                                                    </button>
                                                    {dramaId && onVoiceProfilesChange ? (
                                                        <StudioVoiceLibrary key={current.key} profiles={voiceProfiles} audioAssets={audioAssets}
                                                            onChange={onVoiceProfilesChange} disabled={saving || voiceBusy || recording}
                                                            currentSample={current.voiceStorageKey} currentName={current.name} currentDescription={current.voice} />
                                                    ) : null}
                                                </div>
                                            </div>
                                            <div className="flex flex-col gap-1.5" data-studio-cast-voice-actions>
                                                <div className="flex gap-1.5">
                                                    <button type="button" disabled={saving || voiceBusy || recording} onClick={() => audioFileRef.current?.click()}
                                                        className="flex min-h-9 flex-1 items-center justify-center gap-1 rounded-[8px] border border-border bg-background text-xs font-medium text-foreground transition hover:bg-muted disabled:opacity-50">
                                                        <Upload className="size-3" /> {voiceBusy ? "处理中…" : "上传"}
                                                    </button>
                                                    <button type="button" disabled={saving || voiceBusy || recording} onClick={() => void toggleRecord()} data-studio-cast-voice-record
                                                        className="flex min-h-9 flex-1 items-center justify-center gap-1 rounded-[8px] border border-border bg-background text-xs font-medium text-foreground transition hover:bg-muted disabled:opacity-50">
                                                        <Mic className="size-3" /> {recording ? "录音中…" : "录制"}
                                                    </button>
                                                </div>
                                                {recording ? (
                                                    <div className="flex items-center gap-2 rounded-md border border-rose-500/40 bg-rose-500/5 px-2 py-1.5" data-studio-cast-voice-recording>
                                                        <span className="flex items-center gap-1.5 text-[11px] text-rose-500">
                                                            <span className="size-1.5 animate-pulse rounded-full bg-rose-500" />
                                                            正在录音 {VOICE_RECORD_LIMIT_SEC - recordRemain} / {VOICE_RECORD_LIMIT_SEC} 秒
                                                        </span>
                                                        <button type="button" onClick={() => finishRecord(false)} data-studio-cast-voice-record-cancel
                                                            className="ml-auto h-7 rounded-md border border-border px-2 text-[11px] text-muted-foreground transition hover:bg-muted">
                                                            取消
                                                        </button>
                                                        <button type="button" onClick={() => finishRecord(true)} data-studio-cast-voice-record-finish
                                                            className="h-7 rounded-md border border-rose-500 bg-rose-500/10 px-2 text-[11px] text-rose-500 transition hover:bg-rose-500/20">
                                                            完成
                                                        </button>
                                                    </div>
                                                ) : null}
                                                <input ref={audioFileRef} type="file" accept="audio/*" hidden data-studio-cast-voice-upload
                                                    onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void handleVoiceFile(f); }} />
                                            </div>
                                        </>
                                    ) : null}

                                    {/* 影策 panels.tsx:497-505 设定级 restyle：勾选后显示真实影响集，保存时真标脏引用段。 */}
                                    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2" data-studio-cast-restyle>
                                        <Checkbox checked={restyle} disabled={saving || restyleSubmitting}
                                            onChange={(e) => setRestyle(e.target.checked)}>
                                            让引用它的剧情段视频重新生成
                                        </Checkbox>
                                        {castImpactLoading || castImpactPending ? <span className="text-[11px] text-muted-foreground">影响查询中…</span> : castImpact ? (
                                            <span className="text-[11px] text-muted-foreground">{castImpact.episodes} 集 · {castImpact.segments} 段</span>
                                        ) : castImpactError ? (
                                            <button type="button" className="text-[11px] text-muted-foreground underline" onClick={() => setCastImpactTick(tick => tick + 1)}>{t("studioLayout.castImpactRetry")}</button>
                                        ) : null}
                                    </div>
                                    {/* 保存按钮校验对齐影策：无改动、名称或描述为空时禁用 */}
                                    <button type="button" onClick={() => void handleSave()} disabled={!dirty || formBusy || !shownDraft.name.trim() || !shownDraft.description.trim()}
                                        className="flex min-h-9 w-full items-center justify-center gap-1.5 rounded-[8px] border border-border bg-background text-xs font-medium text-foreground transition hover:bg-muted disabled:opacity-60">
                                        <Save className="size-3.5" /> {saving ? "保存中…" : "保存设定"}
                                    </button>
                                    {/* 存入资产库写共享画布；与保存当前设定是两个目标。 */}
                                    <button type="button" onClick={() => void handleSaveToLibrary()} disabled={librarySaving || saving}
                                        className="flex min-h-9 w-full items-center justify-center gap-1.5 rounded-[8px] border border-primary/40 bg-primary/10 text-xs font-medium text-primary transition hover:bg-primary/20 disabled:opacity-50"
                                        data-studio-cast-save-library aria-label={isLibrarySaved ? t("canvas.sharedLibrary.update") : t("canvas.nodeToolbar.saveAsset")}>
                                        {isLibrarySaved ? <RefreshCw className="size-3.5" /> : <Upload className="size-3.5" />}
                                        {librarySaving ? t("canvas.sharedLibrary.saving") : isLibrarySaved ? t("canvas.sharedLibrary.update") : t("canvas.nodeToolbar.saveAsset")}
                                    </button>
                                    {/* 形象图采用（影策「上传形象图 / 从素材库选择采用并锁定」的本地真链路）：
                                        选图写 storageKey + 实体节点，剧情段视频按此图生成且不被流水线重生成覆盖。 */}
                                    <div className="grid grid-cols-2 gap-1.5" data-studio-cast-adopt>
                                        <button type="button" disabled={imageAdopting || saving || generating === current.key} onClick={() => imageFileRef.current?.click()}
                                            className="flex min-h-9 items-center justify-center gap-1 rounded-[8px] border border-border bg-background text-xs font-medium text-foreground transition hover:bg-muted disabled:opacity-50">
                                            <Upload className="size-3" /> {imageAdopting ? "处理中…" : "上传形象图"}
                                        </button>
                                        <button type="button" disabled={imageAdopting || saving} onClick={() => setAdoptOpen(true)}
                                            className="flex min-h-9 items-center justify-center gap-1 rounded-[8px] border border-border bg-background text-xs font-medium text-foreground transition hover:bg-muted disabled:opacity-50">
                                            <ImageIcon className="size-3" /> 从素材库选择
                                        </button>
                                        <input ref={imageFileRef} type="file" accept="image/png,image/jpeg,image/webp" hidden data-studio-cast-image-upload
                                            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void handleImageFile(f); }} />
                                    </div>
                                    <div className="grid grid-cols-2 gap-1.5">
                                        <button type="button" onClick={() => void handleGenerate()} disabled={generating === current.key || batchGenerating || saving || current.genStatus === "busy" || !shownDraft.name.trim() || !shownDraft.description.trim()}
                                            title={!shownDraft.name.trim() || !shownDraft.description.trim() ? "请先填写名称与描述" : undefined}
                                            className="flex min-h-9 items-center justify-center gap-1 rounded-[8px] border border-transparent bg-foreground text-xs font-medium text-background transition hover:opacity-90 disabled:opacity-50">
                                            <Wand2 className={cn("size-3", generating === current.key && "animate-spin")} /> {generating === current.key ? "提交中…" : current.genStatus === "ready" ? (dirty ? "保存并重新生成" : "重新生成") : (dirty ? "保存并生成参考图" : "生成参考图")}
                                        </button>
                                        <button type="button" data-studio-cast-to-canvas onClick={() => {
                                            const projectId = current.canvasId || (current.scope === "shared" ? sharedAssetCanvasId || "" : "");
                                            onOpenCanvas(projectId ? { projectId, ...(current.nodeId ? { nodeId: current.nodeId } : {}) } : undefined);
                                        }} className="flex min-h-9 items-center justify-center gap-1 rounded-[8px] border border-border bg-background text-xs font-medium text-foreground hover:bg-muted"><ImageIcon className="size-3" /> 在画布中精修</button>
                                    </div>
                                    {current.kind !== "造型" && <div className="space-y-1">
                                        <button type="button" onClick={handleDelete}
                                            disabled={Boolean(deleteDisabledReason)} title={deleteDisabledReason || undefined}
                                            data-studio-cast-delete className="flex min-h-9 w-full items-center justify-center gap-1.5 rounded-[8px] border border-border text-xs font-medium text-rose-500 transition hover:bg-rose-500/10 disabled:opacity-50">
                                            <Trash2 className="size-3.5" /> {t("studioLayout.deleteCastAction")}
                                        </button>
                                        {deleteDisabledReason && <p data-studio-cast-delete-reason className="text-[11px] text-muted-foreground">{deleteDisabledReason}</p>}
                                    </div>}
                                    <p className="text-[11px] leading-[1.6] text-muted-foreground">上传或从素材库采用的形象图会自动锁定，之后的剧情段视频按这张图生成，并要求外貌、发型与服装以它为准；流水线不会自动重生成覆盖。</p>
                                </div>
                                {/* 版本记录：影策右栏不显示该卡片；本地保留只读真值视图，收进右栏最底部折叠区（默认收起），不再挤占名称/外貌描述。
                                    真值仍来自 drama_asset_versions（按 dramaId + assetId 查询），与改前同源；「设为当前」仍不提供（无真实写链）。 */}
                                {/* 标题左缘与字段左缘对齐：details 的 p-2 会把 summary 右推 9px，这里 -mx-2 抵回。 */}
                                {portraitNode && <details className="mt-3 rounded-md border border-border bg-background/40 p-2" data-studio-portrait-authority>
                                    <summary className="cursor-pointer text-xs font-medium">定妆图视觉依据</summary>
                                    <div className="mt-2 space-y-2 text-xs">
                                        {portraitProof.isFetching ? <p>读取当前定妆图…</p> : portraitRead?.authority.status !== "confirmed" ? <p className="text-muted-foreground">尚无可核实的已确认主形象图。</p> : <>
                                            <p>定妆图已确认 · {portraitRead.authority.visualEvidence ? "已获得模型观察" : "尚未进行视觉分析"}</p>
                                            {portraitPrimary && <img className="max-h-40 rounded object-contain" src={backendMediaUrl(portraitPrimary.storageKey)} alt="当前定妆图" />}
                                            {portraitRead.authority.visualEvidence ? <>
                                                {Object.entries(portraitRead.authority.visualEvidence.traits).filter(([,value]) => Array.isArray(value) ? value.length : value).map(([key,value]) => <p key={key}><span className="font-medium">{{face:"面部",hair:"发型",clothing:"服装",accessories:"配饰",body:"体态",visibility:"可见范围",uncertainties:"不确定项"}[key] || key}：</span>{Array.isArray(value) ? value.join("；") : value}</p>)}
                                                <p className="text-muted-foreground">模型观察不等于人工验收；仅适用于本次归档图片。</p>
                                            </> : <button type="button" disabled={!portraitPrimary || portraitInspecting || !portraitModel} onClick={() => void inspectPortrait()}
                                                title={`调用当前文本模型 ${portraitModel} 识图一次，可能消耗模型额度；不会生成图片`}
                                                className="rounded border border-border px-2 py-1 disabled:opacity-50">{portraitInspecting ? "识图中…" : "识别定妆图（调用视觉模型）"}</button>}
                                        </>}
                                    </div>
                                </details>}
                                <details className="mt-4 rounded-md border border-border bg-background/40 p-2" data-studio-cast-version-history>
                                    <summary className="-mx-2 flex cursor-pointer list-none items-center gap-1.5 text-[11px] font-medium text-foreground/60 [&::-webkit-details-marker]:hidden">
                                        <History className="size-3.5 text-muted-foreground" /> 版本记录
                                        {assetVersions.length ? <span className="font-normal text-muted-foreground">共 {assetVersions.length} 条</span> : null}
                                    </summary>
                                    <div className="mt-2">
                                        {assetVersionsLoading || versionsPending ? (
                                            <div className="py-2 text-center text-[10px] text-muted-foreground">读取版本记录…</div>
                                        ) : assetVersions.length ? (
                                            <div className="max-h-44 space-y-1.5 overflow-y-auto pr-0.5">
                                                {assetVersions.map((v) => (
                                                    <div key={v.id} className="flex items-center gap-2 rounded border border-border bg-card/50 p-1.5" data-studio-cast-version-row>
                                                        <button type="button" disabled={!v.storageKey} onClick={() => setVersionPreview(v)}
                                                            aria-label={`放大查看 V${v.sourceVersion} 参考图`} title="放大预览历史版本"
                                                            className="relative flex size-11 shrink-0 items-center justify-center overflow-hidden rounded border border-border bg-muted/40 disabled:cursor-default" style={imgLoadingStyle}>
                                                            {v.storageKey ? (
                                                                <>
                                                                    <img src={backendMediaUrl(v.storageKey)} alt={`V${v.sourceVersion}`} className="size-full object-cover" loading="lazy" />
                                                                    <Maximize2 className="absolute bottom-0.5 right-0.5 size-3 bg-background/80" />
                                                                </>
                                                            ) : <ImageIcon className="size-4 opacity-40" />}
                                                        </button>
                                                        <div className="min-w-0 flex-1">
                                                            <div className="flex items-center gap-1.5 text-[10px] font-medium">
                                                                <span>V{v.sourceVersion}</span>
                                                                <span className={cn("rounded-full px-1.5 py-0 text-[10px] font-normal", v.reviewStatus === "approved" ? "bg-emerald-500/10 text-emerald-500" : "bg-muted text-muted-foreground")}>
                                                                    {v.reviewStatus === "approved" ? "已审阅采用" : "自动登记"}
                                                                </span>
                                                            </div>
                                                            <div className="mt-0.5 truncate text-[9px] text-muted-foreground" title={v.snapshot?.title || v.assetId}>{v.snapshot?.title || v.assetId}</div>
                                                            <div className="truncate text-[9px] text-muted-foreground" title={`来源画布 ${v.sourceProjectId || ""} · 节点 ${v.sourceNodeId || ""}${v.evidence ? ` · 审阅：${v.evidence}` : ""}`}>
                                                                来源 {v.sourceProjectId || v.sourceNodeId || "—"}
                                                            </div>
                                                            <div className="truncate text-[9px] text-muted-foreground">{v.createdAt ? new Date(v.createdAt).toLocaleString() : ""}</div>
                                                        </div>
                                                    </div>
                                                ))}
                                            </div>
                                        ) : (
                                            <p className="py-1 text-[10px] text-muted-foreground">该设定暂无版本记录（采用或生成参考图后在这里留痕）。</p>
                                        )}
                                        <p className="mt-1.5 text-[9px] leading-relaxed text-muted-foreground">旧版本保留在版本记录中；本地资产版本为只读，当前版本由设定参考图决定。</p>
                                    </div>
                                </details>
                            </>
                        ) : (
                            <div className="grid justify-items-center gap-2 px-2 py-8 text-[11px] text-muted-foreground"><Users className="size-7 opacity-50" />选中一个{kind}查看设定</div>
                        )}
                    </aside>
                </div>
            ))}

            {/* 疑似重复角色：名字/别名有交集但档案未互认的角色组，合并只写别名（可逆）。 */}
            <Modal open={duplicateOpen} title="疑似重复角色" onCancel={() => setDuplicateOpen(false)} footer={null} width={680} centered>
                <p className="text-[12px] leading-relaxed text-muted-foreground">这些角色的名字或别名有交集，但档案之间还没声明别名。合并=把各组名称写成别名（与手工在「别名与称呼」里添加等价），不改图片、段引用与绑定，可随时在多栏里改回。</p>
                <div className="mt-3 space-y-3">
                    {duplicateGroups.length === 0 ? (
                        <div className="rounded-lg border border-dashed border-border px-3 py-6 text-center text-[12px] text-muted-foreground" data-duplicate-empty>
                            没有发现疑似重复角色：同名、名字带「设定/定妆/v2」尾缀、或别名有交集但未互相声明别名的角色才会出现在这里。
                        </div>
                    ) : null}
                    {duplicateGroups.map(group => (
                        <div key={`${group.canonical}:${group.members.map(member => member.entityId).join(",")}`} className="rounded-lg border border-border p-3" data-duplicate-group={group.canonical}>
                            <div className="flex items-start justify-between gap-3">
                                <div className="min-w-0">
                                    <div className="text-[13px] font-semibold text-foreground">并到「{group.canonical}」</div>
                                    <div className="mt-1 text-[11px] leading-relaxed text-muted-foreground">{group.evidence}</div>
                                </div>
                                <button type="button" disabled={duplicateBusy !== null} onClick={() => void mergeDuplicateGroup(group)}
                                    className="inline-flex h-7 shrink-0 items-center rounded-lg border border-border bg-card px-2.5 text-[12px] font-medium transition hover:bg-muted disabled:opacity-50"
                                    data-duplicate-merge={group.canonical}>
                                    {duplicateBusy === group.canonical ? "合并中…" : "合并"}
                                </button>
                            </div>
                        </div>
                    ))}
                </div>
            </Modal>

            {/* 关联已有作品素材：作品来自真实剧目目录，资产来自该作品共享画布真值节点 */}
            <Modal open={workImportOpen} title="关联已有作品素材"
                onCancel={() => { if (!importSubmitting) setWorkImportOpen(false); }}
                onOk={() => void handleImportWork()} okText={importPreview?"确认所选操作":"导入到本项目"} cancelText="取消"
                confirmLoading={importSubmitting} maskClosable={!importSubmitting} closable={!importSubmitting} keyboard={!importSubmitting}
                okButtonProps={{ disabled: !importWorkId || importChecked.length === 0 || importSubmitting || Boolean(importPreview?.some(c=>c.targets.length&&!importChoices[c.sourceNodeId])) }}
                cancelButtonProps={{ disabled: importSubmitting }} destroyOnClose width={720} data-studio-cast-work-import>
                <div className="space-y-3 py-2" data-studio-cast-work-import-body>
                    {/* 影策 cast-project-import.tsx:74 的说明句：讲清导入范围与「原作品不变」。 */}
                    <p className="text-[11px] leading-relaxed text-muted-foreground">选择其他作品的角色、场景、道具；角色造型会一并带入。参考图直接复用，不重新生成。新作品可独立编辑，原作品保持不变。</p>
                    <div>
                        <span className="mb-1 block text-xs text-muted-foreground">来源作品</span>
                        {importWorksLoading ? (
                            <div className="flex items-center gap-2 py-2 text-[11px] text-muted-foreground"><RefreshCw className="size-3.5 animate-spin" /> 正在读取作品列表…</div>
                        ) : importWorks.length === 0 ? (
                            <p className="py-2 text-[11px] text-muted-foreground">没有其他可关联的作品（或这些作品尚未绑定共享资产画布）。</p>
                        )
                            : (
                                // 影策 cast-project-import.tsx:75-86：可输入作品名搜索的 Select；作品多了不再是一整屏按钮。
                                <Select
                                    aria-label="素材来源作品"
                                    className="w-full"
                                    placeholder="选择来源作品，可输入作品名搜索"
                                    showSearch
                                    optionFilterProp="label"
                                    value={importWorkId || undefined}
                                    disabled={importSubmitting || importAssetsLoading}
                                    onChange={(value: string) => { setImportAssetsLoading(true); setImportWorkId(value); resetImportPreview(); }}
                                    options={importWorks.map(w => ({ value: w.dramaId, label: w.name || w.dramaId }))}
                                    data-studio-cast-work-select
                                />
                            )}
                    </div>
                    <div>
                        <span className="mb-1 block text-xs text-muted-foreground">共享画布资产{importChecked.length ? ` · 已选 ${importChecked.length} 项` : ""}</span>
                        {importAssetsLoading ? (
                            <div className="flex items-center gap-2 py-6 text-[11px] text-muted-foreground"><RefreshCw className="size-3.5 animate-spin" /> 正在读取该作品共享资产…</div>
                        ) : importAssets.length === 0 ? (
                            <div className="grid justify-items-center gap-2 py-6 text-[11px] text-muted-foreground"><Link2 className="size-6 opacity-50" />{importWorkId ? "该作品共享画布没有可导入的角色 / 场景 / 道具资产。" : "请选择一个来源作品。"}</div>
                        ) : (
                            <div className="max-h-[46vh] space-y-1.5 overflow-y-auto thin-scrollbar pr-1">
                                {importAssets.map(asset => (
                                    <label key={asset.sourceNodeId} className={cn("flex cursor-pointer items-center gap-2 rounded-md border px-2 py-1.5 text-xs transition",
                                        importChecked.includes(asset.sourceNodeId) ? "border-primary bg-primary/5" : "border-border hover:bg-muted/60")}>
                                        <Checkbox checked={importChecked.includes(asset.sourceNodeId)} disabled={importSubmitting}
                                            onChange={(e) => setImportChecked(prev => e.target.checked ? [...new Set([...prev, asset.sourceNodeId])] : prev.filter(id => id !== asset.sourceNodeId))} />
                                        <span className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded border border-border bg-muted/40" style={imgLoadingStyle}>
                                            {asset.thumb ? <img src={asCardThumb(asset.thumb, 160)} alt={asset.name} className="size-full object-cover" loading="lazy" /> : <ImageIcon className="size-4 opacity-50" />}
                                        </span>
                                        <span className="min-w-0 flex-1">
                                            <span className="block truncate font-medium">{asset.name}</span>
                                            <span className="block text-[10px] text-muted-foreground">{asset.kindLabel} · {asset.storageKeys.length} 张参考图</span>
                                        </span>
                                    </label>
                                ))}
                            </div>
                        )}
                    </div>
                    <div className="space-y-2 border-t border-border pt-2">
                        <Checkbox checked={importMatchByName} disabled={importSubmitting}
                            onChange={(e) => { setImportMatchByName(e.target.checked); resetImportPreview(); }}>
                            检查同名设定，导入前核对目标
                        </Checkbox>
                        {importPreview?.filter(c=>c.targets.length).map(candidate=>(
                            <div key={candidate.sourceNodeId} className="rounded-lg border border-border p-2 space-y-2" data-import-candidate={candidate.sourceNodeId}>
                                <p className="text-sm font-medium">{candidate.name} · 选择处理方式</p>
                                <div className="flex flex-wrap gap-1.5">
                                    {candidate.targets.map(target=>(
                                        <button type="button" key={target.targetNodeId} disabled={!target.selectable||importSubmitting} aria-pressed={importChoices[candidate.sourceNodeId]===target.targetNodeId}
                                            className={`flex items-center gap-2 rounded-md border p-2 text-xs text-left disabled:opacity-50 ${importChoices[candidate.sourceNodeId]===target.targetNodeId?"border-primary bg-primary/10":"border-border"}`}
                                            onClick={()=>setImportChoices(previous=>({...previous,[candidate.sourceNodeId]:target.targetNodeId}))}>
                                            {target.storageKey?<img className="h-10 w-10 rounded object-cover" src={backendMediaUrl(target.storageKey)} alt="" />:null}
                                            <span>{target.name}<br/>{target.selectable?"替换当前参考图":target.reason}<br/><small>{target.targetNodeId}</small></span>
                                        </button>
                                    ))}
                                    <button type="button" aria-pressed={importChoices[candidate.sourceNodeId]==="independent"} className={`rounded-md border px-3 text-xs ${importChoices[candidate.sourceNodeId]==="independent"?"border-primary bg-primary/10":"border-border"}`} disabled={importSubmitting} onClick={()=>setImportChoices(p=>({...p,[candidate.sourceNodeId]:"independent"}))}>独立导入</button>
                                    <button type="button" aria-pressed={importChoices[candidate.sourceNodeId]==="skip"} className={`rounded-md border px-3 text-xs ${importChoices[candidate.sourceNodeId]==="skip"?"border-primary bg-primary/10":"border-border"}`} disabled={importSubmitting} onClick={()=>setImportChoices(p=>({...p,[candidate.sourceNodeId]:"skip"}))}>保留本季设定</button>
                                </div>
                            </div>
                        ))}
                    </div>
                    {importError?<p className="text-[11px] whitespace-pre-wrap text-destructive" role="alert">{importError}</p>:null}
                    <p className="text-[11px] leading-relaxed text-muted-foreground">同名只是建议。仅明确选择且来源版本有效时替换；旧图、造型及身份保留。关闭同名检查时直接作为独立素材导入。</p>
                </div>
            </Modal>
            {/* 新增设定弹窗：提交中(addPending)锁住 Esc/遮罩/X/取消，confirmLoading 用真 pending 而非 open 状态 */}
            <Modal open={adding} title="新增设定"
                onCancel={() => { if (!addPending) setAdding(false); }} onOk={() => void handleAdd()}
                okText="保存设定" cancelText="取消" confirmLoading={addPending}
                maskClosable={!addPending} closable={!addPending} keyboard={!addPending}
                okButtonProps={{ disabled: !addDraft.name.trim() || !addDraft.description.trim() }}
                cancelButtonProps={{ disabled: addPending }} destroyOnClose>
                <div className="space-y-3 py-2">
                    <div>
                        <span className="mb-1 block text-xs text-muted-foreground">设定类型</span>
                        <div className="flex gap-2">
                            {(["角色", "场景", "道具"] as CastKind[]).map(k => (
                                <button key={k} type="button" onClick={() => setAddDraft({ ...addDraft, kind: k })}
                                    className={cn("rounded-md border px-3 py-1 text-xs", addDraft.kind === k ? "border-primary bg-primary/5" : "border-border")}>{k}</button>
                            ))}
                        </div>
                    </div>
                    <label className="block"><span className="mb-1 block text-xs text-muted-foreground">名称</span>
                        <Input value={addDraft.name} maxLength={60} onChange={(e) => setAddDraft({ ...addDraft, name: e.target.value })} placeholder="如：崇良 / 七绝山 / 铁鞭" /></label>
                    <label className="block"><span className="mb-1 block text-xs text-muted-foreground">外观 / 描述（必填）</span>
                        <Input.TextArea value={addDraft.description} maxLength={1000} onChange={(e) => setAddDraft({ ...addDraft, description: e.target.value })} rows={4} placeholder="外貌、衣着、性格；场景写位置与氛围" /></label>
                    {addDraft.kind === "角色" ? (
                        <label className="block"><span className="mb-1 block text-xs text-muted-foreground">声线（可选）</span>
                            <Input value={addDraft.voice} onChange={(e) => setAddDraft({ ...addDraft, voice: e.target.value })} placeholder="少年音，坚毅，语速偏快" /></label>
                    ) : null}
                    <p className="text-[10px] leading-relaxed text-muted-foreground">保存后可生成参考图；造型需在画布中创建。新增设定进入全剧共享资产，不按分集归档状态阻断。</p>
                </div>
            </Modal>
            {/* 素材库选图：复用本地真实素材库资产（allowedKinds=image），选中即写 storageKey 并锁定 */}
            <AssetPickerModal open={adoptOpen} allowedKinds={["image"]} onClose={() => setAdoptOpen(false)} onInsert={(payload) => void handleLibraryPick(payload)} />
            <Modal open={previewOpen} onCancel={() => setPreviewOpen(false)} footer={null} width="min(90vw, 1100px)" centered destroyOnClose data-studio-cast-preview>
                {detailHeroImage ? (
                    <div className="grid min-h-[240px] place-items-center" style={imgLoadingStyle}>
                        <img src={detailHeroImage} alt={`${current?.name || ""} 参考图`} className="max-h-[80vh] w-full object-contain" />
                    </div>
                ) : null}
                <p className="mt-2 text-center text-xs text-muted-foreground">{current?.name || ""} · 参考图放大查看</p>
            </Modal>
            {/* 版本记录缩略图放大：storage_key 走真实 /media，仅查看历史版本，不切换当前设定参考图 */}
            <Modal open={Boolean(versionPreview)} onCancel={() => setVersionPreview(null)} footer={null} width="min(90vw, 1100px)" centered destroyOnClose data-studio-cast-version-preview>
                {versionPreview?.storageKey ? (
                    <div className="grid min-h-[240px] place-items-center" style={imgLoadingStyle}>
                        <img src={backendMediaUrl(versionPreview.storageKey)} alt={`V${versionPreview.sourceVersion} 参考图`} className="max-h-[80vh] w-full object-contain" />
                    </div>
                ) : null}
                <p className="mt-2 text-center text-xs text-muted-foreground">
                    {versionPreview ? `V${versionPreview.sourceVersion} · ${versionPreview.snapshot?.title || versionPreview.assetId} · 历史版本仅预览，不影响当前设定` : ""}
                </p>
            </Modal>
        </div>
    );
}
