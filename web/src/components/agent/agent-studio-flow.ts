/**
 * 新版制作台的总流程：六段阶段（剧本 → 资产 → 空间 → 分镜 → 关键帧 → 成片）来自源稿游标，
 * 游标缺失时按现有数据推断当前阶段，不再退回旧的「写作大纲六步」。
 *
 * 旧大纲六步（主题与前提/梗概与人物小传/剧情线/节拍表/知情与伏笔/场景与分场正文）是写作辅助镜头，
 * 与制作台真实阶段无关；在制作台里显示它会让用户以为自己还在写大纲、进度也对不上。
 */
import type { ProductionStageKey } from "@/pages/drama/production-progress";

export type StudioFlowSignals = {
    /** 有分镜（导演源稿 shots）。 */
    shots: number;
    /** 有剧情段（clipGroups）。 */
    segments: number;
    /** 已出片的段数（有 resultStorageKey 的段）。 */
    videoClips: number;
    /** 关键帧数量。 */
    keyframes: number;
    /** 资产参考图数量。 */
    assets: number;
    /** 是否已有成片。 */
    hasFinal: boolean;
};

/**
 * 没有阶段游标时推断「现在在哪一段」：从后往前看，做到哪算哪。
 * 只看存在的数量，不猜创作意图；全空才是剧本阶段。
 */
export function inferProductionStageKey(signals: Partial<StudioFlowSignals> | null | undefined): ProductionStageKey {
    const value = signals || {};
    if ((Number(value.videoClips) || 0) > 0 || value.hasFinal) return "clips";
    if ((Number(value.keyframes) || 0) > 0) return "keyframes";
    if ((Number(value.segments) || 0) > 0 || (Number(value.shots) || 0) > 0) return "shots";
    if ((Number(value.assets) || 0) > 0) return "assets";
    return "script";
}

/** 从制作稿里抽判断用的计数；字段缺失一律算 0，不编造进度。 */
export function studioFlowSignals(production: Record<string, any> | null | undefined): StudioFlowSignals {
    const draft = (production?.draft || {}) as Record<string, any>;
    const source = (draft.director?.source || {}) as Record<string, any>;
    const segments = Array.isArray(draft.clipGroups) ? draft.clipGroups as Array<Record<string, any>> : [];
    const keyframes = draft.keyframes && typeof draft.keyframes === "object" ? Object.keys(draft.keyframes).length : 0;
    const assets = Array.isArray(source.asset_plan)
        ? (source.asset_plan as Array<Record<string, any>>).filter((asset) => String(asset?.storageKey || asset?.draftStorageKey || "")).length
        : 0;
    return {
        shots: Array.isArray(source.shots) ? source.shots.length : 0,
        segments: segments.length,
        videoClips: segments.filter((segment) => String(segment?.resultStorageKey || segment?.storageKey || "")).length,
        keyframes,
        assets,
        hasFinal: Boolean(draft.director?.workflow?.finalResource?.storageKey || production?.finalResource?.storageKey),
    };
}
