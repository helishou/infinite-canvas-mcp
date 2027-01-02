import type { StudioVoiceProfile } from "./studio-settings-store";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueries, useQuery } from "@tanstack/react-query";
import { App, Modal, Input } from "antd";
import { Package, History, CheckCircle2, CircleAlert, RotateCcw, ArrowLeftRight, ClipboardList, AlertCircle, Check, ArrowUpRight, ZoomIn, Clapperboard, ChevronDown, UsersRound, MapPin, Image as ImageIcon, Search, LoaderCircle } from "lucide-react";

import {
    fetchEpisodeProductionVersions,
    restoreEpisodeProduction,
    fetchProductionSharedAssets,
    fetchDramaAssetCoverage,
    backendMediaUrl,
    type EpisodeProduction,
    type ApprovedSharedAsset,
} from "@/services/backend-api";
import { cn } from "@/lib/utils";
import { adoptSharedImage, AdoptionOutcomeUnknown, currentSharedImage } from "./studio-shared-image-adoption";
import { StudioSharedSourcePicker } from "./studio-shared-source-picker";
import type { HandleSourceRecovery, StudioSourceRecovery } from "./studio-shared-source-recovery";
import { useBackendStore } from "@/stores/use-backend-store";
import { useStableQueryData, useStudioPoll, type StudioEpisode } from "./use-studio-data";
import { studioEpisodeCanvasQuery, studioDramaKey, studioEpisodeKey, studioProductionQuery, studioSharedCanvasQuery, type StudioScope } from "./studio-queries";
import type { StudioCanvasTarget } from "./studio-canvas-target";
import { selectAssetExtractionEpisode, type StudioAssetExtractionResult } from "./studio-asset-extraction";
import { StudioCastPanel, type AssetProduction, type CastSource, type CastKind, type AssetsFocus } from "./studio-cast-panel";
import {
    buildAuditUsage, AUDIT_KINDS, AUDIT_KIND_LABEL, AUDIT_ISSUE_LABEL,
    type AuditAssetRow, type AuditKind, type AuditShotRow, type AuditUsage,
} from "./studio-audit-usage";
import { StudioAssetCoverage } from "./studio-asset-coverage";
import "./asset-kind.css";

const AUDIT_KIND_ICON = { character: UsersRound, scene: MapPin, prop: Package, image: ImageIcon };

/** 资产类型 → asset-kind.css 的 data-asset-kind 值（徽章/chips 共用同一 token）。
 *  本地 AuditKind 已在派生层归一；image（附加素材）用 CSS 已定义的 reference token，不编造新色。 */
function auditKindAttr(kind: AuditKind): string {
    if (kind === "character") return "character";
    if (kind === "scene") return "scene";
    if (kind === "prop") return "prop";
    return "reference";
}

/** 制作台当前选中的集（URL episodeId）——「按集核查 / 版本记录」必须跟着左侧选集走，
 *  不能永远从第 1 集开始，否则左侧高亮第 2 集、核查区却显示第 1 集的资产。 */
function urlSelectedEpisodeId(): string {
    try {
        if (typeof window === "undefined") return "";
        return new URLSearchParams(window.location.search).get("episodeId") || "";
    } catch {
        return "";
    }
}

/** 一集制作稿的可编辑快照：source（真值）+ revision（乐观锁基线）。 */
export type { AssetProduction };

/**
 * 影策「项目资产」tab 增强：资产库 + 按集核查 + 版本对比。
 * - 资产库：已有 StudioAsset 卡片网格（承接原实现）。
 * - 按集核查（gap #21）：逐集读制作稿镜头/剧情段，对照资产库标出覆盖与缺失。
 * - 版本对比（gap #44）：fetchEpisodeProductionVersions 拉版本，并排对比 impact，可回滚。
 */

type SubView = "library" | "audit" | "versions";

function impactSummary(impact: Record<string, unknown>): string[] {
    const parts: string[] = [];
    for (const [key, value] of Object.entries(impact || {})) {
        if (Array.isArray(value)) parts.push(`${key} ${value.length}`);
        else if (typeof value === "number") parts.push(`${key} ${value}`);
        else if (typeof value === "string" && value) parts.push(`${key}: ${value.slice(0, 30)}`);
    }
    return parts;
}

/** 空态 / 错误 / 加载 / 无结果统一视觉：图标 + 文案 + 重试或清除动作。
 *  loading 态补 animate-spin + role=status/aria-busy/aria-live 与轻量骨架，读屏和视觉都能感知进度。 */
function AuditStateView({ icon: Icon, title, description, action, loading = false }: {
    icon: React.ComponentType<{ className?: string }>;
    title: string;
    description?: string;
    action?: React.ReactNode;
    loading?: boolean;
}) {
    return (
        <div data-audit-state role={loading ? "status" : undefined} aria-busy={loading || undefined} aria-live={loading ? "polite" : undefined}
            className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 py-12 text-center">
            <span className="grid size-10 place-items-center rounded-full bg-muted text-muted-foreground">
                <Icon className={cn("size-5", loading && "animate-spin")} />
            </span>
            <div className="text-sm font-medium text-foreground">{title}</div>
            {description ? <p className="max-w-md text-xs text-muted-foreground">{description}</p> : null}
            {loading ? (
                <div aria-hidden className="mt-1 w-full max-w-xs space-y-2">
                    <div className="h-2 w-3/4 animate-pulse rounded bg-muted" />
                    <div className="h-2 w-1/2 animate-pulse rounded bg-muted" />
                    <div className="h-2 w-2/3 animate-pulse rounded bg-muted" />
                </div>
            ) : null}
            {action}
        </div>
    );
}

/** 缩略图加载占位：固定框内先铺一层 pulse 色块，onLoad/onError 后淡入真图；只用 Tailwind，不引依赖。 */
function LoadingThumb({ src, alt, className, thumbAttr = false }: {
    src: string;
    alt: string;
    className?: string;
    thumbAttr?: boolean;
}) {
    const [ready, setReady] = useState(false);
    return (
        <>
            {!ready ? <span aria-hidden className="absolute inset-0 animate-pulse bg-muted/70" /> : null}
            <img {...(thumbAttr ? { "data-audit-thumb-img": "" } : {})} src={src} alt={alt} loading="lazy"
                onLoad={() => setReady(true)} onError={() => setReady(true)}
                className={cn("absolute inset-0 size-full object-contain transition-opacity", className, ready ? "opacity-100" : "opacity-0")} />
        </>
    );
}

function AuditAssetRowView({ asset, onOpenCast, onPreview }: {
    asset: AuditAssetRow;
    onOpenCast: (asset: { assetId: string; name: string; kind: AuditKind }) => void;
    onPreview: (asset: AuditAssetRow) => void;
}) {
    const Icon = AUDIT_KIND_ICON[asset.kind];
    // 影策 .drama-audit-asset：卡片自带 8px 内边距的底板 + 4/3 圆角媒体 + 12/8/8 文字区（标题/meta/状态/关联四行）。
    return (
        <div data-audit-asset className="flex min-w-0 flex-col rounded-[16px] bg-muted/40 p-2 transition-colors hover:bg-muted/60">
            <button type="button" data-audit-thumb disabled={!asset.storageKey} aria-label={`预览${asset.name}`}
                onClick={() => onPreview(asset)}
                className="relative grid aspect-[4/3] w-full min-h-0 place-items-center overflow-hidden rounded-md bg-muted/60 disabled:cursor-default">
                {asset.storageKey ? (
                    <>
                        <LoadingThumb src={backendMediaUrl(asset.storageKey)} alt={asset.name} thumbAttr className="min-h-0" />
                        <ZoomIn className="absolute bottom-1.5 right-1.5 size-4 rounded bg-background/80 text-muted-foreground" aria-hidden />
                    </>
                ) : <Icon className="size-6 opacity-40" aria-hidden />}
            </button>
            <div className="flex flex-col gap-1 px-1 pb-1 pt-2 md:gap-2 md:px-2">
                <div className="flex min-w-0 items-center justify-between gap-1">
                    <span title={asset.name} className="line-clamp-2 min-w-0 flex-1 [overflow-wrap:anywhere] text-[13px] font-semibold leading-snug text-foreground">{asset.name}</span>
                    <button type="button" data-audit-open-cast aria-label={`打开${asset.name}的资产设定`}
                        title="打开资产设定"
                        onClick={() => onOpenCast({ assetId: asset.castId || asset.assetId, name: asset.name, kind: asset.kind })}
                        className="grid size-10 shrink-0 place-items-center rounded-md text-muted-foreground transition hover:bg-muted hover:text-foreground md:size-7">
                        <ArrowUpRight className="size-3.5" />
                    </button>
                </div>
                <span className="flex min-w-0 flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                    <span data-asset-kind={auditKindAttr(asset.kind)} className="studio-asset-badge inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] font-medium">
                        <Icon className="size-3" />
                        {AUDIT_KIND_LABEL[asset.kind]}
                    </span>
                    <span className="truncate">{asset.refLabel}</span>
                </span>
                <span data-audit-issue className={cn("flex min-w-0 items-start gap-1 text-[11px] leading-relaxed", asset.issue ? "text-amber-600" : "text-muted-foreground")}>
                    {asset.issue ? <AlertCircle className="size-3.5 shrink-0" /> : <Check className="size-3.5 shrink-0" />}
                    <span className="min-w-0 [overflow-wrap:anywhere]">{asset.status}</span>
                </span>
                <span className="text-[11px] leading-relaxed text-muted-foreground">{asset.shotCount ? `关联 ${asset.shotCount} 个镜头` : "本段附加参考"}</span>
            </div>
        </div>
    );
}

function AuditShotsView({ shots, onOpenCast }: {
    shots: AuditShotRow[];
    onOpenCast: (asset: { assetId: string; name: string; kind: AuditKind }) => void;
}) {
    return (
        <div data-audit-shots className="mt-2 flex flex-col gap-2">
            {shots.map((shot) => (
                <div key={shot.id} data-audit-shot className="grid min-w-0 grid-cols-1 items-start gap-2 md:grid-cols-[64px_minmax(0,1fr)_minmax(160px,1fr)] md:gap-3 rounded-lg bg-muted/40 p-3">
                    <span data-audit-shot-number className="text-[11px] tabular-nums text-muted-foreground">镜头 {shot.position + 1}</span>
                    <div data-audit-shot-description className="min-w-0">
                        <p className="line-clamp-2 text-[13px] leading-relaxed text-foreground">{shot.description || "尚未填写镜头内容"}</p>
                        {/* 景别/机位在本地 AuditShotRow 中没有真值字段，留空不编造；时长是真字段。 */}
                        {shot.durationLabel ? <span className="mt-1 block text-[11px] text-muted-foreground">{shot.durationLabel}</span> : null}
                    </div>
                    <div data-audit-shot-assets className="flex min-w-0 flex-wrap gap-1">
                        {shot.chips.map((chip) => {
                            const Icon = AUDIT_KIND_ICON[chip.kind];
                            return (
                                <button key={chip.assetId} type="button" disabled={!chip.assetId}
                                    aria-label={`打开${chip.name}的资产设定`}
                                    title={chip.issue ? `${chip.name} · ${AUDIT_ISSUE_LABEL[chip.issue]}` : chip.name}
                                    onClick={() => onOpenCast({ assetId: chip.assetId, name: chip.name, kind: chip.kind })}
                                    data-asset-kind={auditKindAttr(chip.kind)}
                                    className="studio-asset-badge inline-flex min-h-10 max-w-full items-center gap-1 rounded px-2 py-1 text-xs font-medium md:min-h-7">
                                    <Icon className="size-3 shrink-0" />
                                    <span className="truncate">{chip.name}</span>
                                    {chip.issue ? <AlertCircle className="size-3" aria-label={AUDIT_ISSUE_LABEL[chip.issue]} /> : null}
                                </button>
                            );
                        })}
                        {!shot.chips.length ? <span className="text-[11px] text-muted-foreground">未配置镜头资产</span> : null}
                    </div>
                </div>
            ))}
        </div>
    );
}

/** 影策「项目资产 / 按集核查」形态：横向剧集条 + 常驻工具栏 + 只滚动内容区。 */
function EpisodeAuditView({ episodes, auditEp, setAuditEp, usage, loading, error, notice, onRefresh, coverage, onOpenSegment, onOpenCast }: {
    episodes: StudioEpisode[];
    auditEp: string;
    setAuditEp: (id: string) => void;
    usage: AuditUsage | null;
    loading: boolean;
    error: string | null;
    notice: string | null;
    onRefresh: () => void;
    coverage?: React.ReactNode;
    onOpenSegment: (episodeId: string, segmentId: string) => void;
    onOpenCast: (asset: { assetId: string; name: string; kind: AuditKind }) => void;
}) {
    const { t } = useTranslation();
    const [query, setQuery] = useState("");
    const [kindFilter, setKindFilter] = useState<"all" | AuditKind>("all");
    const [onlyPending, setOnlyPending] = useState(false);
    const [preview, setPreview] = useState<AuditAssetRow | null>(null);
    useEffect(() => { setPreview(null); }, [auditEp]);

    const q = query.trim().toLowerCase();
    const shown = usage ? usage.segments.map((seg) => ({
        ...seg,
        visibleAssets: seg.assets.filter((a) =>
            (kindFilter === "all" || a.kind === kindFilter) &&
            (!q || a.name.toLowerCase().includes(q) || a.assetId.toLowerCase().includes(q)) &&
            (!onlyPending || Boolean(a.issue)))
            // 角色 → 环境 → 道具 → 素材：排序 filter 产生的新数组，不改派生层数据。
            .sort((a, b) => AUDIT_KINDS.indexOf(a.kind) - AUDIT_KINDS.indexOf(b.kind)),
    })).filter((seg) => seg.visibleAssets.length > 0 || (!seg.assets.length && kindFilter === "all" && !onlyPending && !q)) : [];
    const visibleUnassigned = (usage?.unassignedAssets || []).filter((a) =>
        (kindFilter === "all" || a.kind === kindFilter) &&
        (!q || a.name.toLowerCase().includes(q) || a.assetId.toLowerCase().includes(q)) &&
        (!onlyPending || Boolean(a.issue)));
    const resetFilters = () => { setQuery(""); setKindFilter("all"); setOnlyPending(false); };
    const selected = episodes.find((ep) => ep.id === auditEp);

    const filters: Array<{ key: "all" | AuditKind; label: string; count: number }> = [
        { key: "all", label: "全部", count: usage?.assetCount ?? 0 },
        ...AUDIT_KINDS.map((k) => ({ key: k as "all" | AuditKind, label: AUDIT_KIND_LABEL[k], count: usage?.counts[k] ?? 0 })),
    ];

    const stateAction = (label: string, onClick: () => void) => (
        <button type="button" data-audit-refresh onClick={onClick}
            className="mt-2 rounded-md border border-border px-3 py-1 text-foreground transition hover:bg-muted/60"><span className="text-[11px]">{label}</span></button>
    );

    return (
        <div data-audit-root className="thin-scrollbar flex min-h-0 flex-1 flex-col gap-3 px-3 py-3 max-md:overflow-y-auto md:px-5" aria-busy={loading}>
            <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-x-3 gap-y-1">
                <h2 className="text-sm font-semibold">分集资产配置</h2>
                <span data-audit-intro-note className="text-xs text-muted-foreground">共 {episodes.length} 集</span>
            </div>

            {coverage}
            {episodes.length > 0 && (
                <>
                    <select aria-label={t("studioLayout.episode")} value={auditEp} onChange={e => { setAuditEp(e.target.value); setPreview(null); }}
                        className="h-10 w-full min-w-0 shrink-0 truncate rounded-lg border border-border bg-card px-2 text-sm md:hidden">
                        {episodes.map(ep => <option key={ep.id} value={ep.id}>第 {ep.no} 集 · {ep.title} · {ep.shotCount} 个镜头</option>)}
                    </select>
                    <nav aria-label={t("studioLayout.episode")} className="thin-scrollbar -m-1 hidden shrink-0 gap-2 overflow-x-auto p-1 md:flex">
                        {episodes.map((ep) => {
                            const active = ep.id === auditEp;
                            return (
                                <button key={ep.id} type="button" data-audit-episode aria-pressed={active} onClick={() => { setAuditEp(ep.id); setPreview(null); }}
                                    className={cn("flex w-[170px] shrink-0 flex-col gap-1 rounded-lg border px-3 py-2 text-left transition-colors",
                                        active ? "border-primary/50 bg-accent text-accent-foreground" : "border-border bg-card hover:bg-muted")}>
                                    <span className="flex items-center justify-between text-xs text-muted-foreground">第 {ep.no} 集<span>{ep.shotCount} 个镜头</span></span>
                                    <span className="truncate text-[13px] font-semibold" title={ep.title}>{ep.title || "未命名"}</span>
                                </button>
                            );
                        })}
                    </nav>
                </>
            )}

            {!episodes.length ? (
                <AuditStateView icon={ClipboardList} title="还没有可核查的分集" description="完成分集与分镜后，可在这里核对每一段的资产配置。" />
            ) : error && !usage ? (
                <AuditStateView icon={CircleAlert} title="本集资产配置读取失败" description={error || undefined} action={stateAction("重试", onRefresh)} />
            ) : !usage ? (
                <AuditStateView icon={LoaderCircle} title={`正在读取第 ${selected?.no ?? "—"} 集的资产配置`} description="尚未读取的集不会记为零资产。" loading />
            ) : (
                <>
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                        <div className="min-w-0 flex-1 md:max-w-[220px] md:min-w-[180px] [&_.ant-input-affix-wrapper]:h-10 md:[&_.ant-input-affix-wrapper]:h-[34px]">
                            <Input value={query} onChange={(e) => setQuery(e.target.value)} aria-label="搜索本集资产" placeholder="搜索本集资产"
                                prefix={<Search className="size-4 text-muted-foreground" />} allowClear />
                        </div>
                        {/* 影策 .drama-audit-filters：分类分片组包在浅底圆角容器里，选中项用更亮的 surface。 */}
                        <div className="flex flex-wrap items-center justify-between gap-1 rounded-lg bg-muted/60 p-1 max-md:order-last max-md:w-full" role="group" aria-label="资产类型">
                            {filters.map((f) => (
                                <button key={f.key} type="button" aria-pressed={kindFilter === f.key} onClick={() => setKindFilter(f.key)}
                                    className={cn("inline-flex h-10 flex-auto items-center justify-center gap-1 rounded-md px-1 font-medium transition-colors md:h-[26px] md:px-2",
                                        kindFilter === f.key ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground")}>
                                    <span className="text-[11px]">{f.label}</span>
                                    <span className="text-[11px] tabular-nums text-muted-foreground">{f.count}</span>
                                </button>
                            ))}
                        </div>
                        <button type="button" data-audit-issues-only aria-pressed={onlyPending} onClick={() => setOnlyPending((v) => !v)}
                            className={cn("flex h-10 items-center gap-1 rounded-lg border px-2 transition-colors md:h-[34px]",
                                onlyPending ? "border-amber-500/50 bg-amber-500/10 text-amber-600" : "border-border text-muted-foreground hover:bg-muted/60")}>
                            <AlertCircle className="size-4" /> <span className="text-[13px] font-medium">只看待核查</span>
                        </button>
                        <button type="button" data-audit-refresh onClick={onRefresh} disabled={loading}
                            className="ml-auto flex h-10 min-w-10 items-center justify-center gap-1.5 rounded-lg border border-border px-2 md:h-[34px] text-muted-foreground transition hover:bg-muted/60 disabled:opacity-50">
                            <RotateCcw className="size-4" /> <span className="text-xs max-md:sr-only">刷新</span>
                        </button>
                    </div>

                    <div data-audit-content className="thin-scrollbar -m-1 flex flex-col gap-4 p-1 md:min-h-0 md:flex-1 md:overflow-y-auto md:[scrollbar-gutter:stable]" aria-busy={loading}>
                        {notice ? (
                            <div data-audit-notice role="alert" className="flex items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-600">
                                <AlertCircle className="size-4 shrink-0" />
                                <span>刷新失败，以下为上次读取的配置：{notice}</span>
                                <button type="button" onClick={onRefresh} className="ml-auto shrink-0 rounded border border-current px-2 py-0.5">重试</button>
                            </div>
                        ) : null}
                        {usage.warnings.length ? (
                            <div data-audit-warning role="alert" className="flex gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-600">
                                <AlertCircle className="mt-0.5 size-4 shrink-0" />
                                <div>{usage.warnings.map((warning) => <p key={warning}>{warning}</p>)}</div>
                            </div>
                        ) : null}
                        <p className="text-[11px] text-muted-foreground">
                            以下展示当前配置；历史视频可能使用了不同版本的参考图。未附图的原因请进入对应剧情段查看。
                        </p>

                        {shown.map((seg) => (
                            <section key={seg.id} aria-label={`第 ${seg.index + 1} 段资产配置`} data-audit-segment className="flex flex-col gap-4">
                                <header className="flex flex-wrap items-center gap-3">
                                    <span className="grid size-10 shrink-0 place-items-center rounded-md bg-muted text-[16px] font-semibold tabular-nums text-foreground">{String(seg.index + 1).padStart(2, "0")}</span>
                                    <div className="min-w-0 flex-1">
                                        <h3 className="truncate text-sm leading-tight text-foreground"><span className="font-semibold">{seg.title}</span></h3>
                                        <span className="block text-[11px] leading-relaxed text-muted-foreground">
                                            {seg.shotCount} 个镜头 · {seg.durationLabel}{seg.pendingCount ? ` · ${seg.pendingCount} 项待核查` : ""}
                                        </span>
                                    </div>
                                    <button type="button" data-audit-open-segment
                                        onClick={() => onOpenSegment(auditEp, seg.id)}
                                        className="flex h-10 shrink-0 items-center gap-1.5 rounded-md border border-border px-2 md:h-[34px] md:px-3 text-foreground transition hover:bg-muted/60">
                                        <ArrowUpRight className="size-4" /> <span className="text-[13px] font-medium">进入剧情段</span>
                                    </button>
                                </header>
                                {seg.visibleAssets.length ? (
                                    <div data-audit-assets className="grid grid-cols-2 gap-2 sm:grid-cols-[repeat(auto-fill,minmax(166px,1fr))] sm:gap-3">
                                        {seg.visibleAssets.map((a) => <AuditAssetRowView key={`${seg.id}:${a.assetId}`} asset={a} onOpenCast={onOpenCast} onPreview={setPreview} />)}
                                    </div>
                                ) : (
                                    <p className="text-[11px] text-muted-foreground">本段尚未配置资产或参考图，可进入剧情段补充。</p>
                                )}
                                {seg.shots.length ? (
                                    <details className="group">
                                        {/* 全局 reset 给 summary 定死 display:list-item（layer 内工具类压不过），
                                            所以行内排版放内部 span，保持影策 summary 的单行「图标+文案+箭头」。 */}
                                        <summary className="w-fit cursor-pointer list-none py-2 text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
                                            <span className="flex w-fit items-center gap-2 text-[11px]">
                                                <Clapperboard className="size-4" /> 查看 {seg.shotCount} 个镜头的资产配置 <ChevronDown className="size-4" />
                                            </span>
                                        </summary>
                                        <AuditShotsView shots={seg.shots} onOpenCast={onOpenCast} />
                                    </details>
                                ) : null}
                            </section>
                        ))}

                        {visibleUnassigned.length ? (
                            <section data-audit-unassigned-assets className="flex flex-col gap-4">
                                <header className="flex flex-wrap items-center gap-3">
                                    <MapPin className="size-4 shrink-0 text-muted-foreground" />
                                    <div className="min-w-0 flex-1">
                                        <h3 className="text-sm leading-tight text-foreground"><span className="font-semibold">{visibleUnassigned.length} 项资产未分配到镜头</span></h3>
                                        <span className="block text-[11px] leading-relaxed text-muted-foreground">已建档并登记在本集资产计划中，但当前镜头还没有引用它们；状态按参考图真值显示。</span>
                                    </div>
                                </header>
                                <div data-audit-assets className="grid grid-cols-2 gap-2 sm:grid-cols-[repeat(auto-fill,minmax(166px,1fr))] sm:gap-3">
                                    {visibleUnassigned.map((a) => <AuditAssetRowView key={`unassigned:${a.assetId}`} asset={a} onOpenCast={onOpenCast} onPreview={setPreview} />)}
                                </div>
                            </section>
                        ) : null}

                        {usage.unassignedShots.length ? (
                            <section data-audit-unassigned className="flex flex-col gap-4">
                                <header className="flex flex-wrap items-center gap-3">
                                    <AlertCircle className="size-4 shrink-0 text-muted-foreground" />
                                    <div className="min-w-0 flex-1">
                                        <h3 className="text-sm leading-tight text-foreground"><span className="font-semibold">{usage.unassignedShots.length} 个镜头尚未关联剧情段</span></h3>
                                        <span className="block text-[11px] leading-relaxed text-muted-foreground">保留镜头资产供核查，尚无可对照的段参考请求。</span>
                                    </div>
                                </header>
                                <AuditShotsView shots={usage.unassignedShots} onOpenCast={onOpenCast} />
                            </section>
                        ) : null}

                        {!shown.length && !visibleUnassigned.length && !usage.unassignedShots.length ? (
                            usage.segments.length ? (
                                <AuditStateView
                                    icon={Search}
                                    title={q ? `没有找到与“${query.trim()}”匹配的资产` : "没有符合筛选的资产"}
                                    description="换一个关键词，或清除筛选后查看全部。"
                                    action={stateAction("清除筛选", resetFilters)}
                                />
                            ) : (
                                <AuditStateView icon={ClipboardList} title="本集还没有分镜资产配置" description="剧本与分镜生成后，这里会显示每一段的角色、环境、道具和参考素材。" />
                            )
                        ) : null}
                    </div>
                </>
            )}
            <Modal open={Boolean(preview)} onCancel={() => setPreview(null)} footer={null} width="min(90vw, 1100px)" centered destroyOnHidden data-audit-preview>
                <div className="grid min-h-[50vh] w-full place-items-center overflow-hidden rounded-lg bg-muted/40">
                    {preview?.storageKey ? <img src={backendMediaUrl(preview.storageKey)} alt={`${preview.name} 参考图`} className="max-h-[80vh] w-full object-contain" /> : null}
                </div>
                <p className="mt-2 text-center text-xs text-muted-foreground">{preview?.name || ""} · 参考图放大查看</p>
            </Modal>
        </div>
    );
}

/** 单资产版本记录：assetVersions 是 ApprovedSharedAsset[]，storageKey 是真实图片。
 *  用真实存在的版本行做并排对比 + 点击放大；只有一个版本时显示单张，不编造 before/after。
 *  采纳走与 studio-cast-panel adoptImage 相同的真链 POST /drama/pipeline/assets/adopt-shared-image。 */
function AssetVersionCompare({ versions, canvas, loading = false, onAdopted }: { versions: ApprovedSharedAsset[]; canvas?: Record<string, unknown>; loading?: boolean; onAdopted?: () => void }) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const [leftId, setLeftId] = useState("");
    const [rightId, setRightId] = useState("");
    const [preview, setPreview] = useState<ApprovedSharedAsset | null>(null);
    const [adoptingId, setAdoptingId] = useState("");
    const [adopted, setAdopted] = useState<{ row: ApprovedSharedAsset; revision: number }>();

    const ordered = useMemo(
        () => [...versions].sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || ""))),
        [versions],
    );
    // Approval belongs to the version review, not to current canvas selection.
    const sourceNodes = useMemo(() => new Map((Array.isArray(canvas?.nodes) ? canvas.nodes : [])
        .filter(n => n && ["character","scene","prop"].includes(n.type)).map(n => [String(n.id), n] as const)), [canvas]);
    const canAdopt = (v: ApprovedSharedAsset) => Boolean(v.storageKey && v.sourceProjectId === canvas?.id && v.assetId && sourceNodes.has(v.sourceNodeId));
    const isCurrent = (v: ApprovedSharedAsset) => {
        if (!canAdopt(v)) return false;
        if (adopted && adopted.revision > Number(canvas?.revision ?? -1)
                && adopted.row.sourceProjectId === v.sourceProjectId && adopted.row.sourceNodeId === v.sourceNodeId)
            return adopted.row.storageKey === v.storageKey;
        return currentSharedImage(sourceNodes.get(v.sourceNodeId)) === v.storageKey;
    };
    const current = ordered.find(isCurrent);
    const handleAdopt = async (v: ApprovedSharedAsset) => {
        if (!canAdopt(v) || isCurrent(v)) return;
        setAdoptingId(v.id);
        try {
            const adoption = await adoptSharedImage({
                projectId: v.sourceProjectId,
                nodeId: v.sourceNodeId,
                storageKey: v.storageKey,
                assetId: v.assetId,
                imageId: `adopted:version:${v.id}`,
            });
            if (!adoption.currentSelectionChanged) setAdopted({ row: v, revision: adoption.canvasRevision });
            message.success(adoption.currentSelectionChanged ? t("studioSource.adoptedChanged") : adoption.recoveredByRead ? t("studioSource.adoptedRead") : adoption.projectionPending ? t("studioSource.adoptedPending") : `已采纳 v${v.sourceVersion} 的参考图并锁定，消费分集按此图生成`);
            onAdopted?.();
        } catch (error) {
            if (error instanceof AdoptionOutcomeUnknown) message.warning(t("studioSource.adoptionUnknown"));
            else message.error(`采纳失败：${(error as Error).message}`);
        } finally {
            setAdoptingId("");
        }
    };

    useEffect(() => {
        if (!ordered.length) return;
        const fallbackRight = current?.id || ordered[0].id;
        const fallbackLeft = ordered.find((v) => v.id !== fallbackRight)?.id || fallbackRight;
        setRightId((prev) => (ordered.some((v) => v.id === prev) ? prev : fallbackRight));
        setLeftId((prev) => (ordered.some((v) => v.id === prev) ? prev : fallbackLeft));
    }, [ordered, current?.id]);

    const left = ordered.find((v) => v.id === leftId) || ordered[0];
    const right = ordered.find((v) => v.id === rightId) || ordered[0];
    const shown = ordered.length >= 2 ? [left, right] : ordered.slice(0, 1);
    const versionLabel = (v: ApprovedSharedAsset) => `v${v.sourceVersion} · ${v.snapshot?.title || v.assetId}`;

    return (
        <div className="mt-5 border-t border-border pt-4">
            <div className="mb-3 flex flex-wrap items-center gap-2 text-xs font-semibold">
                <History className="size-3.5 text-muted-foreground" /> 单资产版本记录
                <span className="font-normal text-muted-foreground">{loading ? "正在读取本集单资产版本…" : `共 ${ordered.length} 条 · 角色/场景/道具的历次采用（真实版本行，点击缩略图放大）`}</span>
            </div>
            {ordered.length >= 2 ? (
                <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card/40 p-2 text-[11px]">
                    <ArrowLeftRight className="size-3.5 text-muted-foreground" />
                    <span className="text-muted-foreground">左</span>
                    <select aria-label="左侧对比版本" value={leftId} onChange={(e) => setLeftId(e.target.value)}
                        className="h-7 max-w-[220px] rounded border border-border bg-background px-2 text-[11px]">
                        {ordered.map((v) => <option key={v.id} value={v.id}>{versionLabel(v)}</option>)}
                    </select>
                    <span className="text-muted-foreground">并排对比</span>
                    <span className="text-muted-foreground">右</span>
                    <select aria-label="右侧对比版本" value={rightId} onChange={(e) => setRightId(e.target.value)}
                        className="h-7 max-w-[220px] rounded border border-border bg-background px-2 text-[11px]">
                        {ordered.map((v) => <option key={v.id} value={v.id}>{versionLabel(v)}</option>)}
                    </select>
                </div>
            ) : null}
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {loading ? (
                    <>
                        <div aria-hidden className="aspect-[4/3] animate-pulse rounded-lg bg-muted/50" />
                        <div aria-hidden className="aspect-[4/3] animate-pulse rounded-lg bg-muted/50" />
                    </>
                ) : shown.map((v, idx) => v ? (
                    <div key={`${v.id}:${idx}`} data-asset-version className="overflow-hidden rounded-lg border border-border bg-card/40">
                        <button type="button" aria-label={`放大${v.snapshot?.title || v.assetId}`} onClick={() => setPreview(v)}
                            className="relative grid aspect-[4/3] w-full place-items-center overflow-hidden bg-muted/40">
                            {v.storageKey ? (
                                <>
                                    <LoadingThumb src={backendMediaUrl(v.storageKey)} alt={v.snapshot?.title || v.assetId} />
                                    <ZoomIn className="absolute bottom-2 right-2 size-3.5 rounded bg-background/80 text-foreground" aria-hidden />
                                </>
                            ) : <ImageIcon className="size-6 opacity-40" aria-hidden />}
                            {isCurrent(v) ? (
                                <span className="absolute left-2 top-2 inline-flex items-center gap-1 rounded bg-background/85 px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                                    <Check className="size-3" /> 当前采用
                                </span>
                            ) : null}
                        </button>
                        <div className="flex flex-col gap-1 p-2">
                            <strong title={v.snapshot?.title || v.assetId} className="truncate text-xs font-semibold text-foreground">{v.snapshot?.title || v.assetId}</strong>
                            <span className="text-[10px] text-muted-foreground">v{v.sourceVersion} · {v.reviewStatus === "approved" ? "已审阅" : "未审阅"}</span>
                            <span className="text-[10px] text-muted-foreground">{v.createdAt ? new Date(v.createdAt).toLocaleString() : "—"}</span>
                            {canAdopt(v) ? (
                                <button type="button"
                                    disabled={isCurrent(v) || Boolean(adoptingId)}
                                    title={isCurrent(v) ? "该版本已是当前采用，不重复采纳" : `采纳 v${v.sourceVersion} 的参考图并锁定到共享资产`}
                                    onClick={() => void handleAdopt(v)}
                                    className="mt-1 flex h-6 w-fit cursor-pointer items-center gap-1 rounded border border-primary/40 bg-primary/5 px-2 text-[10px] text-primary transition hover:bg-primary/10 disabled:cursor-not-allowed disabled:opacity-50">
                                    <CheckCircle2 className="size-3" />
                                    {adoptingId === v.id ? "采纳中…" : isCurrent(v) ? "当前采用" : "采纳此版本"}
                                </button>
                            ) : null}
                        </div>
                    </div>
                ) : null)}
            </div>
            <Modal open={Boolean(preview)} onCancel={() => setPreview(null)} footer={null} width="min(90vw, 1100px)" centered destroyOnHidden data-asset-version-preview>
                <div className="grid min-h-[50vh] w-full place-items-center overflow-hidden rounded-lg bg-muted/40">
                    {preview?.storageKey ? <img src={backendMediaUrl(preview.storageKey)} alt={`${preview.snapshot?.title || preview.assetId} 版本图`} className="max-h-[80vh] w-full object-contain" /> : null}
                </div>
                <p className="mt-2 text-center text-xs text-muted-foreground">
                    {preview?.snapshot?.title || preview?.assetId || ""} · v{preview?.sourceVersion ?? "—"} · {preview?.reviewStatus === "approved" ? "已审阅" : "未审阅"} · 版本图放大查看
                </p>
            </Modal>
        </div>
    );
}

function assetProduction(production: EpisodeProduction): AssetProduction {
    const director = (production.draft?.director || {}) as Record<string, unknown>;
    const source = director.source as Record<string, unknown> | undefined;
    return {
        source: source || null,
        revision: production.revision ?? 0,
        assets: (director.assets && typeof director.assets === "object" ? director.assets : {}) as Record<string, unknown>,
        assetCards: Array.isArray(source?.asset_cards) ? source.asset_cards : [],
        artifacts: Array.isArray(director.artifacts) ? director.artifacts : [],
        archived: Boolean(production.archivedAt),
    };
}

function auditOf(production: EpisodeProduction) {
    const { source, assets, artifacts } = assetProduction(production);
    return buildAuditUsage(source, assets, artifacts);
}

const BUSY = new Set(["queued", "running", "generating", "pending"]);
function generating(prod: AssetProduction | undefined) {
    const busy = (value: unknown) => BUSY.has(String(value || "").toLowerCase());
    return !!prod && (Object.values(prod.assets).some(a => busy((a as Record<string, unknown>)?.status))
        || prod.assetCards.some(c => busy((c as Record<string, unknown>)?.generation_status)));
}

// 资产列表只看共享画布查询中的角色图投影；实体与资产映射随制作稿更新。
function selectCharacterImages(canvas: Record<string, unknown> | null) {
    const nodes = (canvas?.nodes || []) as Array<Record<string, any>>;
    return nodes.flatMap(node => {
        if (node.type !== "character") return [];
        const md = node.metadata || {};
        const keys = (Array.isArray(md.characterImages) ? md.characterImages : [])
            .map((im: Record<string, unknown>) => String(im?.storageKey || "")).filter(Boolean);
        return keys.length ? [{ entityId: String(md.productionEntity?.entityId || ""), assetId: String(md.characterAssetId || ""), keys }] : [];
    });
}

function useCastSources(scope: StudioScope, episodes: StudioEpisode[], connected: boolean) {
    const productions = useQueries({
        queries: episodes.map(ep => ({
            ...studioProductionQuery(scope, ep.id),
            enabled: connected,
            staleTime: 0,
            select: assetProduction,
        })),
    });
    const data = useStableQueryData(productions);
    const images = useQueries({
        queries: episodes.map(ep => ({
            ...studioEpisodeCanvasQuery(scope, ep.id, ep.canvasId),
            enabled: connected && Boolean(ep.canvasId),
            select: selectCharacterImages,
        })),
    });
    const imagesData = useStableQueryData(images);
    const sources = useMemo<CastSource[]>(() => episodes.map((ep, i) => {
        const prod = data[i];
        const entityImages: Record<string, string[]> = {};
        const plans = (prod?.source?.asset_plan || []) as Array<Record<string, unknown>>;
        for (const { entityId, assetId, keys } of imagesData[i] || []) {
            const plan = entityId ? plans.find(p => String(p.entity_id || p.id) === entityId) : undefined;
            const id = String(plan?.id || plan?.asset_id || assetId);
            if (id) entityImages[id] = keys;
        }
        return {
            episodeNo: ep.no, episodeId: ep.id, revision: prod?.revision ?? 0, source: prod?.source || null,
            assets: prod?.assets || {}, assetCards: prod?.assetCards || [], canvasId: ep.canvasId || undefined,
            entityImages, archived: Boolean(prod?.archived),
        };
    }), [episodes, data, imagesData]);

    // 只轮询正在出图的集；同一 tick 一起读图和稿，不能在终态时漏掉最后一次读图。
    useStudioPoll(data.some(generating), poll => {
        data.forEach((prod, i) => {
            if (!connected || !generating(prod)) return;
            void productions[i].refetch(poll);
            if (episodes[i].canvasId) void images[i].refetch(poll);
        });
    });
    return { sources, pending: connected && (productions.some(q => q.isPending) || images.some((q, i) => Boolean(episodes[i].canvasId) && q.isPending)) };
}

export function StudioAssetsTab({ dramaId, sharedAssetCanvasId, artStyle, episodes, loading, onOpenCanvas, onOpenSharedCanvas, onChanged, onExtractAssets, initialSub, initialKind, voiceProfiles, onVoiceProfilesChange, onOpenSegment, onOpenCast, focusAsset }: {
    dramaId: string | null;
    sharedAssetCanvasId: string | null;
    artStyle: string;
    episodes: StudioEpisode[];
    loading: boolean;
    onOpenCanvas: (target?: StudioCanvasTarget) => void;
    /** 共享条目换参考图：打开共享资产画布（canvasHost.openCanvas({projectId: sharedAssetCanvasId})）。 */
    onOpenSharedCanvas?: () => void;
    onChanged: () => void;
    /** 制作设置音色库，透传给角色声音选择（真实绑定 character.voice）。 */
    voiceProfiles?: StudioVoiceProfile[];
    onVoiceProfilesChange?: (update: (profiles: StudioVoiceProfile[]) => StudioVoiceProfile[]) => void;
    /** 影策资产段：从本集剧本提取设定并建档，返回新建数量。 */
    onExtractAssets?: (episodeId: string, recover: HandleSourceRecovery) => Promise<StudioAssetExtractionResult>;
    /** 外部指定初始子视图（段编辑弹窗「按集核查」直达 audit）。 */
    initialSub?: SubView;
    /** 设置页「重做参考图」跳转时预选的资产分类。 */
    initialKind?: CastKind;
    /** 按集核查「进入剧情段」：定位到该集具体段（index.tsx 的 openSegmentFor）。 */
    onOpenSegment?: (episodeId: string, segmentId: string) => void;
    /** 资产行「打开资产设定」：切到资产库并按资产 ID/分类选中该资产。 */
    onOpenCast?: (asset: { assetId: string; name: string; kind: AuditKind }) => void;
    /** 由 onOpenCast 触发的资产库选中目标（真值 ID，不伪造）。 */
    focusAsset?: AssetsFocus | null;
}) {
    const { message, modal } = App.useApp();
    const { t } = useTranslation();
    const [toolsOpen, setToolsOpen] = useState(false);
    const [sub, setSub] = useState<SubView>(initialSub || "library");
    // Only reset the editor for a new Director object. Keep the episode query observers mounted.
    const directorAssetKey = focusAsset && "episodeId" in focusAsset ? JSON.stringify(focusAsset) : undefined;
    useEffect(() => { if (initialSub) setSub(initialSub); }, [initialSub, directorAssetKey]);
    const [extractEp, setExtractEp] = useState("");
    const [sourceIssue, setSourceIssue] = useState<StudioSourceRecovery>();
    const pendingChoice = useRef<{ resolve: (result: "skip" | "applied") => void; reject: (error: Error) => void } | null>(null);
    const alive = useRef(false);
    useEffect(() => {
        alive.current = true;
        return () => { alive.current = false; pendingChoice.current?.reject(new Error("Asset editor closed")); pendingChoice.current = null; };
    }, []);
    const recover: HandleSourceRecovery = issue => new Promise((resolve, reject) => {
        if (!alive.current || pendingChoice.current) return reject(new Error("Asset editor unavailable"));
        pendingChoice.current = { resolve, reject }; setSourceIssue(issue);
    });
    const finishSourceChoice = (applied: boolean) => {
        pendingChoice.current?.resolve(applied ? "applied" : "skip");
        pendingChoice.current = null; setSourceIssue(undefined);
    };
    const [extracting, setExtracting] = useState(false);
    const [extractFeedback, setExtractFeedback] = useState<{ kind: "warning" | "success" | "error"; text: string }>();
    const [auditEp, setAuditEp] = useState("");
    const [verEp, setVerEp] = useState("");
    const [left, setVerLeft] = useState<number | null>(null);
    const [right, setVerRight] = useState<number | null>(null);
    const [restoring, setRestoring] = useState(false);
    const backendUrl = useBackendStore(state => state.url);
    const connected = useBackendStore(state => state.connected);
    const scope: StudioScope = [backendUrl, dramaId];

    // URL 切集时同步两个子视图；用户在子视图内独立切集不会被其他数据刷新拉回。
    const urlEpisodeId = urlSelectedEpisodeId();
    const extractionEpisodeId = selectAssetExtractionEpisode(episodes, extractEp, urlEpisodeId);
    const lastSyncedUrlEp = useRef<string | null>(null);
    useLayoutEffect(() => {
        if (!episodes.length) return;
        const next = episodes.find(ep => ep.id === urlEpisodeId)?.id || episodes[0].id;
        const changed = lastSyncedUrlEp.current !== urlEpisodeId;
        lastSyncedUrlEp.current = urlEpisodeId;
        if (changed || !episodes.some(ep => ep.id === auditEp)) setAuditEp(next);
        if (changed || !episodes.some(ep => ep.id === verEp)) setVerEp(next);
    }, [urlEpisodeId, episodes, auditEp, verEp]);

    // 只有资产库需要全剧的造型图。按集核查独立订阅所选集的制作稿，不带动全剧读图。
    const cast = useCastSources(scope, sub === "library" ? episodes : [], connected);
    const audit = sub === "audit" ? episodes.find(ep => ep.id === auditEp) : undefined;
    const auditQuery = useQuery({
        ...studioProductionQuery(scope, audit?.id ?? null),
        enabled: connected && !!audit,
        staleTime: 0,
        select: auditOf,
        refetchInterval: audit && audit.stage !== "draft" ? 4_000 : false,
    });
    const coverageQuery = useQuery({
        queryKey: studioDramaKey(scope, "asset-coverage"),
        enabled: connected && !!dramaId && sub === "audit",
        queryFn: async ({signal}) => {
            const { coverage } = await fetchDramaAssetCoverage(dramaId!, signal);
            if (!coverage || coverage.dramaId !== dramaId || !Array.isArray(coverage.episodes) || !Array.isArray(coverage.catalog)) {
                throw new Error("无法读取本剧资产覆盖报告");
            }
            return coverage;
        },
        staleTime: 0,
    });
    const auditError = auditQuery.isError ? "请重试，当前无法判断本集使用了哪些资产。" : null;

    const versionId = sub === "versions" && episodes.some(ep => ep.id === verEp) ? verEp : "";
    const versionCanvas = useQuery({ ...studioSharedCanvasQuery(scope, sharedAssetCanvasId), enabled: connected && !!versionId && !!sharedAssetCanvasId });
    const versionQuery = useQuery({
        queryKey: studioEpisodeKey(scope, versionId, "versions"),
        enabled: connected && !!versionId,
        staleTime: 0,
        queryFn: async ({ signal }) => (await fetchEpisodeProductionVersions(versionId, signal)).versions || [],
    });
    const assetVersionQuery = useQuery({
        queryKey: studioEpisodeKey(scope, versionId, "asset-versions"),
        enabled: connected && !!versionId,
        staleTime: 0,
        queryFn: async ({ signal }) => (await fetchProductionSharedAssets(versionId, signal)).versions || [],
    });
    useLayoutEffect(() => { setVerLeft(null); setVerRight(null); }, [versionId]);
    const versions = versionQuery.isError ? [] : versionQuery.data || [];
    const assetVersions = assetVersionQuery.isError ? [] : assetVersionQuery.data || [];
    const verRight = right ?? versions[0]?.version ?? null;
    const verLeft = left ?? versions[1]?.version ?? versions[0]?.version ?? null;
    const handleAssetAdopted = () => {
        void versionCanvas.refetch();
        onChanged();
    };

    const handleRestore = async (version: number) => {
        setRestoring(true);
        try {
            await restoreEpisodeProduction(verEp, 0, version);
            message.success(`已回滚到第 ${version} 版`);
            onChanged();
        } catch (error) {
            message.error(`回滚失败：${(error as Error).message}`);
        } finally {
            setRestoring(false);
        }
    };

    // 回滚制作稿前的确认（V2 标准）：影策无此操作，本地独有的破坏性写回，确认后才真回滚。
    const confirmRestore = (version: number) => {
        modal.confirm({
            title: `回滚到第 ${version} 版？`,
            content: "回滚制作稿到该版本，当前提示词/成片可能标记为过期；此操作会写入制作稿 revision。请确认后再继续。",
            okText: "确认回滚",
            okButtonProps: { danger: true },
            cancelText: "取消",
            centered: true,
            onOk: () => handleRestore(version),
        });
    };

    const handleExtract = async () => {
        if (!onExtractAssets || extracting) return;
        if (!extractionEpisodeId) return void message.warning("请先选择要提取设定的剧集");
        setExtracting(true);
        setExtractFeedback(undefined);
        try {
            const { created, skipped, warning } = await onExtractAssets(extractionEpisodeId, recover);
            if (skipped) {
                setExtractFeedback({ kind: "warning", text: t("studioSource.partial", { created, skipped }) + (warning ? " · " + warning : "") });
            } else if (warning) {
                setExtractFeedback({ kind: "warning", text: created > 0
                    ? `模型提取未完成，仅从分镜线索新增 ${created} 项待补设定。原因：${warning}`
                    : `模型提取未完成，分镜线索也没有可新增的设定。原因：${warning}` });
            } else {
                setExtractFeedback({ kind: "success", text: created > 0
                    ? `已新增 ${created} 项设定，可在资产库核对后生成参考图。`
                    : "本次提取没有新增设定。可核对本集剧本和已有资产。" });
            }
        } catch (error) {
            setExtractFeedback({ kind: "error", text: `提取失败：${error instanceof Error ? error.message : String(error)}` });
        } finally { setExtracting(false); }
    };

    const tabs: Array<{ key: SubView; label: string }> = [
        { key: "library", label: "资产库" },
        { key: "audit", label: "按集核查" },
        { key: "versions", label: "版本记录与对比" },
    ];

    return (
        <div className="group/assets relative flex min-h-0 flex-1 flex-col max-md:has-[[data-mobile-editor]]:invisible" data-studio-assets data-tools={toolsOpen}>
            <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-3 md:px-5 max-md:group-data-[tools=true]/assets:pb-2">
                <div className="flex w-full items-center justify-between gap-1 md:w-auto md:gap-4">
                    {tabs.map(tab => (
                        <button key={tab.key} type="button" aria-pressed={sub === tab.key} onClick={() => { setSub(tab.key); setToolsOpen(false); }}
                            className={cn("flex h-11 items-center whitespace-nowrap border-b-2 px-1 text-xs font-medium transition-colors md:h-12 md:text-sm",
                                sub === tab.key ? "border-primary text-primary" : "border-transparent text-muted-foreground hover:text-foreground")}>
                            {tab.label}
                        </button>
                    ))}
                    <button type="button" data-asset-tools-toggle aria-expanded={toolsOpen} onClick={() => setToolsOpen(open => !open)}
                        className="flex h-10 min-w-10 items-center justify-center gap-1 rounded-lg px-1 text-xs font-medium text-primary hover:bg-muted md:hidden">
                        {t("studioLayout.assetTools")} <ChevronDown className={cn("size-3.5", toolsOpen && "rotate-180")} />
                    </button>
                </div>
                {onExtractAssets ? (
                    <span className="ml-auto flex min-w-0 flex-1 items-center gap-1.5 md:max-w-[320px] max-md:group-data-[tools=false]/assets:hidden" data-studio-asset-extract>
                        <select
                            aria-label="提取设定的剧集"
                            value={extractionEpisodeId}
                            disabled={extracting}
                            onChange={(e) => { setExtractEp(e.target.value); setExtractFeedback(undefined); }}
                            className="h-10 min-w-0 flex-1 truncate rounded-lg border border-border bg-card px-1.5 text-xs text-muted-foreground md:h-8"
                        >
                            <option value="">选择剧集</option>
                            {episodes.map((ep) => <option key={ep.id} value={ep.id}>第 {ep.no} 集 · {ep.title}</option>)}
                        </select>
                        <button
                            type="button"
                            onClick={() => void handleExtract()}
                            disabled={extracting}
                            title="从本集分场剧本提取角色/场景/道具并建档（影策资产段）"
                            className="flex h-10 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-lg border border-border bg-card px-2 text-xs text-primary md:h-8 transition hover:bg-primary/10 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                            {extracting ? "提取中…" : "从剧本提取设定"}
                        </button>
                    </span>
                ) : null}
                <button type="button" onClick={() => onOpenCanvas(sharedAssetCanvasId ? { projectId: sharedAssetCanvasId } : undefined)} data-studio-open-canvas
                    className={cn("flex h-10 min-w-10 shrink-0 items-center justify-center gap-1 rounded-lg border border-border bg-card px-2 text-xs font-medium max-md:group-data-[tools=false]/assets:hidden text-muted-foreground transition hover:bg-muted hover:text-foreground md:h-8", !onExtractAssets && "ml-auto")}>
                    <span className="max-[374px]:sr-only">在画布中精修</span><ArrowUpRight className="size-4" />
                </button>
            </div>
            {onExtractAssets && (!episodes.length || extracting || extractFeedback) ? (
                <p role={extractFeedback?.kind === "error" ? "alert" : "status"} data-studio-extract-status
                    className={cn("m-0 shrink-0 border-b border-border px-3 py-2 text-xs leading-relaxed md:px-5",
                        extractFeedback?.kind === "error" ? "text-destructive" : "text-muted-foreground")}>
                    {extracting ? "正在读取本集剧本并提取设定，完成后会更新资产库。" : extractFeedback?.text
                        ?? "还没有剧集。先在「原剧本」建集，再提取角色、道具和场景设定。"}
                </p>
            ) : null}

            {sourceIssue && <StudioSharedSourcePicker key={sourceIssue.episodeId + ":" + sourceIssue.name} issue={sourceIssue} finish={finishSourceChoice} />}
            {sub === "library" ? (
                <StudioCastPanel key={directorAssetKey} dramaId={dramaId} sharedAssetCanvasId={sharedAssetCanvasId} sources={cast.sources} artStyle={artStyle} loading={loading || cast.pending} onOpenCanvas={onOpenCanvas} onOpenSharedCanvas={onOpenSharedCanvas} onChanged={onChanged} voiceProfiles={voiceProfiles} onVoiceProfilesChange={onVoiceProfilesChange} initialKind={initialKind} focusAsset={focusAsset} />
            ) : sub === "audit" ? (
                <EpisodeAuditView
                    episodes={episodes}
                    auditEp={auditEp}
                    setAuditEp={setAuditEp}
                    usage={auditQuery.data ?? null}
                    loading={auditQuery.isFetching}
                    error={auditQuery.data ? null : auditError}
                    notice={auditQuery.data ? auditError : null}
                    onRefresh={() => { void auditQuery.refetch(); }}
                    coverage={<StudioAssetCoverage report={coverageQuery.data} loading={coverageQuery.isFetching}
                        failed={coverageQuery.isError || !connected} onRefresh={()=>{if(connected&&dramaId) void coverageQuery.refetch();}}
                        onSelectEpisode={id=>{if(episodes.some(ep=>ep.id===id))setAuditEp(id);}}/>}
                    onOpenSegment={(episodeId, segmentId) => onOpenSegment?.(episodeId, segmentId)}
                    onOpenCast={(asset) => { setSub("library"); onOpenCast?.(asset); }}
                />
            ) : (
                <div className="min-h-0 flex-1 overflow-y-auto px-3 py-4 md:px-5">
                    <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
                        <span className="text-muted-foreground">剧集</span>
                        <select aria-label={t("studioLayout.versionEpisode")} value={verEp} onChange={(e) => setVerEp(e.target.value)}
                            className="h-10 min-w-0 flex-1 truncate rounded-lg border border-border bg-card px-2 text-xs md:h-8 md:max-w-[320px]">
                            {episodes.map((ep) => <option key={ep.id} value={ep.id}>第 {ep.no} 集 · {ep.title}</option>)}
                        </select>
                        <span className="ml-auto text-[11px] text-muted-foreground max-md:w-full">发布/回滚会写制作稿 revision</span>
                    </div>
                    {versionQuery.isFetching && !versionQuery.data ? (
                        <AuditStateView icon={LoaderCircle} title="读取版本记录…" description="正在读取本集制作稿版本与单资产版本。" loading />
                    ) : versions.length || assetVersions.length || assetVersionQuery.isFetching ? (
                        <>
                            {versions.length ? (
                                <>
                                    <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card p-3 text-xs">
                                        <ArrowLeftRight className="hidden size-4 text-muted-foreground md:block" />
                                        <span className="text-muted-foreground max-md:sr-only">对比</span>
                                        <select aria-label={t("studioLayout.versionLeft")} value={verLeft ?? ""} onChange={(e) => setVerLeft(Number(e.target.value))} className="h-10 min-w-0 max-w-full max-md:flex-1 truncate rounded-md border border-border bg-background px-2 text-xs md:h-8">
                                            {versions.map((v) => <option key={v.version} value={v.version}>v{v.version} · {v.stage}</option>)}
                                        </select>
                                        <span className="text-muted-foreground">vs</span>
                                        <select aria-label={t("studioLayout.versionRight")} value={verRight ?? ""} onChange={(e) => setVerRight(Number(e.target.value))} className="h-10 min-w-0 max-w-full max-md:flex-1 truncate rounded-md border border-border bg-background px-2 text-xs md:h-8">
                                            {versions.map((v) => <option key={v.version} value={v.version}>v{v.version} · {v.stage}</option>)}
                                        </select>
                                    </div>
                                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                        {[verLeft, verRight].map((ver, idx) => {
                                            const v = versions.find((x) => x.version === ver);
                                            return (
                                                <div key={idx} className="min-w-0 rounded-lg border border-border bg-card p-3 [overflow-wrap:anywhere]">
                                                    <div className="mb-2 flex items-center justify-between">
                                                        <span className="text-sm font-semibold">v{v?.version ?? "—"} · {v?.stage || "—"}</span>
                                                        {v ? <button type="button" disabled={restoring} onClick={() => confirmRestore(v.version)}
                                                            className="flex h-10 shrink-0 items-center gap-1 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50 md:h-7">
                                                            <RotateCcw className="size-3" /> 回滚
                                                        </button> : null}
                                                    </div>
                                                    <div className="text-[11px] text-muted-foreground">{v?.createdAt ? new Date(v.createdAt).toLocaleString() : "—"}</div>
                                                    {/* impact 摘要作为文字信息保留（真实 impact 派生，不编造）。 */}
                                                    <div className="mt-2 flex flex-wrap gap-1">
                                                        {impactSummary(v?.impact || {}).map((part, i) => (
                                                            <span key={i} className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">{part}</span>
                                                        ))}
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                </>
                            ) : null}
                            {assetVersions.length || assetVersionQuery.isFetching ? <AssetVersionCompare key={versionId} canvas={versionCanvas.data} versions={assetVersions} loading={assetVersionQuery.isFetching && !assetVersions.length} onAdopted={handleAssetAdopted} /> : null}
                        </>
                    ) : (
                        <AuditStateView icon={History} title="本集还没有发布版本" description="在分镜改编里点「写稿」发布后会出现版本记录。" />
                    )}
                </div>
            )}
        </div>
    );
}
