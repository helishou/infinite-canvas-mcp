import { nanoid } from "nanoid";
import { shotStoryboardKeyframe, type ProductionOperation } from "@basketikun/canvas-agent/drama/production-contract";

/**
 * 制作台「镜头卡」的分镜图 = Shot 的关键帧绑定（`shot.keyframes` 里 anchor=opening 的
 * requiredForSubmission 帧）。它的权威写入入口是 replace_director_clip_storyboard：后端会把
 * 绑定写回制作稿资产，再投影到绑定 Clip 的 H3 分镜轨（画布分镜格与参考图 图N）。
 *
 * 这里只构造这次写入所需的字段；其余校验、去重、旧资产清理都由后端完成。
 */

type Row = Record<string, any>;
type StoryboardOperation = Extract<ProductionOperation, { type: "replace_director_clip_storyboard" }>;
const rows = (value: unknown): Row[] => Array.isArray(value) ? value : [];
const text = (value: unknown): string => typeof value === "string" ? value : typeof value === "number" ? String(value) : "";

export type ShotStoryboardChoice = {
    nodeId: string;
    resultId?: string;
    storageKey: string;
    label?: string;
};

/** 画布参考格绑定 id：已有资产沿用其 canvasReferenceBindingId；没有的话由 storyboard:<bindingId> 还原。 */
export function shotStoryboardBindingId(assetId: string, asset?: Row): string {
    const recorded = text(asset?.canvasReferenceBindingId);
    if (recorded) return recorded;
    return assetId.startsWith("storyboard:") ? assetId.slice("storyboard:".length) : assetId;
}

/** 读出某镜当前的分镜图（帧 + 制作稿资产）。没有分镜帧时返回 null。 */
export function shotStoryboardState(director: Row | undefined, shot: Row | undefined): {
    frame: Row; assetId: string; asset?: Row; bindingId: string; storageKey: string; nodeId: string;
} | null {
    const frame = shotStoryboardKeyframe(rows(shot?.keyframes)) as Row | undefined;
    if (!frame) return null;
    const assets = (director?.assets || {}) as Record<string, Row | undefined>;
    const assetId = text(frame.assetId) || text(frame.id);
    const asset = assetId ? assets[assetId] : undefined;
    return {
        frame, assetId, asset,
        bindingId: shotStoryboardBindingId(assetId, asset),
        storageKey: text(asset?.storageKey),
        nodeId: text(asset?.nodeId) || text(frame.sourceNode?.nodeId),
    };
}

/** 与后端 storyboard-media 的启用判定一致：非 skip 模式都启用；skip 只接受手动绑定的图。 */
export function shotStoryboardImageEnabled(settings: Row | undefined, asset: Row | undefined, frame: Row | undefined): boolean {
    if (!asset?.storageKey) return false;
    if (text(settings?.storyboardImageMode) !== "skip") return true;
    return asset.manualStoryboardSelection === true
        || (frame?.selection?.mode === "selected_result" && text(frame.selection.resultId) === text(asset.storageKey));
}

/**
 * 给一个镜头绑定/更换/移除分镜图。choice 为 null 表示移除分镜图。
 * 没有可写的改变（例如移除一个本来就没有分镜图的镜头）时返回 null。
 */
export function buildShotStoryboardOperation(input: {
    director: Row;
    projectId?: string | null;
    segmentId: string;
    shot: Row;
    shotInput?: Row;
    choice: ShotStoryboardChoice | null;
}): StoryboardOperation | null {
    const { director, projectId, segmentId, shot, choice } = input;
    if (!segmentId || !text(shot?.id)) throw new Error("CLIP_NOT_FOUND: 缺少 Clip 或镜头");
    const shots = rows(director.source?.shots);
    const planned = rows(director.source?.segments).find(segment => text(segment.id) === segmentId);
    if (!planned) throw new Error("CLIP_NOT_FOUND: 制作台 Clip 不存在");
    if (!(rows(planned.shot_ids).map(text)).includes(text(shot.id))) throw new Error("CLIP_SHOTS_MISSING: 镜头不在该 Clip 内");
    const frames = rows(shot.keyframes);
    const current = shotStoryboardState(director, shot);
    if (!choice && !current) return null;

    const previousInput = input.shotInput && typeof input.shotInput === "object" ? input.shotInput : undefined;
    const previousAssetIds = rows(previousInput?.assetIds).map(text).filter(Boolean);
    const previousKeyframeAssetId = text(previousInput?.keyframeAssetId);

    if (!choice) {
        const keptAssetIds = previousAssetIds.filter(id => id !== current!.assetId);
        const nextInput: Row = { ...(previousInput || { keyframePolicy: "none", assetIds: [] }), assetIds: keptAssetIds };
        delete nextInput.keyframeAssetId;
        if (previousInput) nextInput.keyframePolicy = "none";
        const nextFrames = frames.filter(frame => frame !== current!.frame);
        return {
            type: "replace_director_clip_storyboard",
            segmentId,
            patch: true,
            shots: [{ id: text(shot.id), keyframes: nextFrames }],
            ...(previousInput ? { shotInputs: { [text(shot.id)]: nextInput } } : {}),
            ...(current!.bindingId ? { removedStoryboardBindingIds: [current!.bindingId] } : {}),
        } as StoryboardOperation;
    }

    const assetId = current?.assetId || "storyboard:binding-" + nanoid(12);
    const bindingId = current?.bindingId || assetId.slice("storyboard:".length);
    const frameId = text(current?.frame.id) || `KF:${text(shot.id)}:opening`;
    const selection: Row = choice.resultId ? { mode: "selected_result", resultId: choice.resultId } : { mode: "node_selection" };
    const nextFrame: Row = current
        ? { ...current.frame, assetId, sourceNode: { projectId: projectId || "", nodeId: choice.nodeId }, selection }
        : {
            id: frameId, assetId, sourceNode: { projectId: projectId || "", nodeId: choice.nodeId }, selection,
            subjectIds: [], retain: [], exclude: [], requiredForSubmission: true, anchor: "opening",
        };
    const nextFrames = current ? frames.map(frame => frame === current.frame ? nextFrame : frame) : [...frames, nextFrame];

    const keptAssetIds = previousAssetIds.filter(id => id !== previousKeyframeAssetId && id !== assetId);
    const nextInput: Row = {
        ...(previousInput || { assetIds: [] }),
        keyframePolicy: "reuse",
        assetIds: [...keptAssetIds, assetId],
        keyframeAssetId: assetId,
    };
    const label = choice.label?.trim() || `Shot ${text(shot.id)} storyboard`;
    return {
        type: "replace_director_clip_storyboard",
        segmentId,
        patch: true,
        shots: [{ id: text(shot.id), keyframes: nextFrames }],
        shotInputs: { [text(shot.id)]: nextInput },
        keyframeBindings: [{ shotId: text(shot.id), assetId, bindingId, nodeId: choice.nodeId, storageKey: choice.storageKey, label }],
    } as StoryboardOperation;
}
