/**
 * 新版制作台的总流程：六段阶段（剧本 → 资产 → 空间 → 分镜 → 关键帧 → 成片）来自源稿游标，
 * 游标缺失时按现有数据推断当前阶段，不再退回旧的「写作大纲六步」。
 *
 * 旧大纲六步（主题与前提/梗概与人物小传/剧情线/节拍表/知情与伏笔/场景与分场正文）是写作辅助镜头，
 * 与制作台真实阶段无关；在制作台里显示它会让用户以为自己还在写大纲、进度也对不上。
 */
import { PRODUCTION_STAGE_KEYS, type ProductionStageKey, type ProductionStageValue } from "@/pages/drama/production-progress";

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
    // 剪辑段只认真正的出片进度：hasFinal（存在成片资源）不足以判定「正在剪辑」——
    // 成片可能是上一轮遗留，本集可能一段都没在出。videoClips>0 才说明剪辑真的在进行。
    if ((Number(value.videoClips) || 0) > 0) return "clips";
    if ((Number(value.keyframes) || 0) > 0) return "keyframes";
    if ((Number(value.segments) || 0) > 0 || (Number(value.shots) || 0) > 0) return "shots";
    if ((Number(value.assets) || 0) > 0) return "assets";
    // 没有任何出片/分镜/资产证据、却留着成片资源：成片阶段已做过，停在剪辑段（已完成口径由 done 反映）。
    if (value.hasFinal) return "clips";
    return "script";
}

/**
 * 游标缺失时的整段推断：current 用现有 inferProductionStageKey。
 *
 * done 必须与 current 单调一致：制作阶段是固定顺序（剧本→资产→空间→分镜→关键帧→成片），
 * 到达某段即意味着它之前的段都已完成。早期实现给每段独立判证据，会出现「剪辑进行中、
 * 关键帧/站位未开始」这种自相矛盾的展示（hasFinal 把 current 跳到 clips，而关键帧没有
 * 独立证据就被判 pending）。现在改为：current 之前的所有段一律 done，current 本身保持
 * 进行中，current 之后没有证据的段才 pending。
 */
export function inferProductionStageValue(signals: Partial<StudioFlowSignals> | null | undefined): ProductionStageValue | null {
    const value = signals || {};
    const shots = Number(value.shots) || 0, segments = Number(value.segments) || 0, videoClips = Number(value.videoClips) || 0;
    const keyframes = Number(value.keyframes) || 0, assets = Number(value.assets) || 0;
    if (!shots && !segments && !videoClips && !keyframes && !assets && !value.hasFinal) return null;
    const current = inferProductionStageKey(value);
    const currentOrder = PRODUCTION_STAGE_KEYS.indexOf(current);
    // current 之前的段全部记完成（单调）；current 自身是进行中，不计入 done。
    const done = PRODUCTION_STAGE_KEYS.slice(0, currentOrder) as ProductionStageKey[];
    return { current, done };
}

/** 从制作稿里抽判断用的计数；字段缺失一律算 0，不编造进度。 */
export function studioFlowSignals(production: Record<string, any> | null | undefined): StudioFlowSignals {
    const draft = (production?.draft || {}) as Record<string, any>;
    const source = (draft.director?.source || {}) as Record<string, any>;
    // 导演源稿的段在 director.source.segments（画布工作区旧形制才是 draft.clipGroups），两边都要认。
    const segments = Array.isArray(draft.clipGroups) && draft.clipGroups.length
        ? draft.clipGroups as Array<Record<string, any>>
        : (Array.isArray(source.segments) ? source.segments as Array<Record<string, any>> : []);
    const keyframes = draft.keyframes && typeof draft.keyframes === "object" ? Object.keys(draft.keyframes).length : 0;
    const planAssets = Array.isArray(source.asset_plan)
        ? (source.asset_plan as Array<Record<string, any>>).filter((asset) => String(asset?.storageKey || asset?.draftStorageKey || "")).length
        : 0;
    // 资产证据第二来源：Subject 图片绑定（pictureBindings 指向画布上已存在的身份图/场景图）。
    // asset_plan 条目本身不带 storageKey（真图在画布节点上），只认 asset_plan 会把已出片的集误报「资产未开始」。
    const boundImages = Array.isArray(source.subject_registry)
        ? (source.subject_registry as Array<Record<string, any>>)
            .reduce((total, subject) => total + (Array.isArray(subject?.pictureBindings) ? subject.pictureBindings.length : 0), 0)
        : 0;
    const assets = planAssets + boundImages;
    return {
        shots: Array.isArray(source.shots) ? source.shots.length : 0,
        segments: segments.length,
        videoClips: segments.filter((segment) => String(segment?.resultStorageKey || segment?.storageKey || "")).length,
        keyframes,
        assets,
        hasFinal: Boolean(draft.director?.workflow?.finalResource?.storageKey || production?.finalResource?.storageKey),
    };
}
