import { H3_WORKBENCH_PANE_DEFAULTS as pane } from "../h3-workbench-layout";
import { getReact } from "@infinite-canvas/plugin-sdk";
import type { CanvasNodeContext } from "@infinite-canvas/plugin-sdk";
import { readDefaultLayoutPanes } from "../services/h3-defaults";
import { inferReferenceRole } from "../services/h3-data";
import { clipReferenceEditFingerprint, clipStoryboardEditState, removesLegacyClipAnchor } from "../../../../../canvas-agent/src/canvas/reference-contract";

export const H3_LOCAL_VIEW_DEFAULTS = {
    selectedSegmentId: "",
    playhead: 0,
    h3PlaybackAll: false,
    h3PlayRequest: 0,
    h3FocusRequest: 0,
    h3FocusHandled: 0,
    h3TimelineFocusRequest: 0,
    h3TimelineFocusHandled: 0,
    h3Scrubbing: false,
    timelineScrollLeft: 0,
    minimaxOutputFilter: "all",
    minimaxPreviewH: pane.previewH,
    minimaxPreviewW: pane.previewW,
    minimaxPromptW: pane.promptW,
    minimaxTimelineH: pane.timelineH,
    minimaxRefLaneH: pane.refLaneH,
    nanFengExpandedSections: {},
    h3SigmaPresetName: "",
    h3SettingsScope: "clip",
};

const localKeys = new Set(Object.keys(H3_LOCAL_VIEW_DEFAULTS));
const productionStoryboardFields = ["referenceBindings", "referenceOrder", "refs", "refItems", "storyboardShots", "storyboardDurations", "storyboardModeEnabled"] as const;

const isDerivedFrameRole = (ref: Record<string, unknown>) => ["storyboard", "keyframe"].includes(String(inferReferenceRole(ref as any)));
const referenceUse = (ref: Record<string, unknown>) => ref.usage === "first_frame" || ref.usage === "last_frame" ? ref.usage : "reference";

/** 普通参考（非分镜格）变化：正式 Clip 走制作稿回写；普通 Clip 仍直接落画布。 */
export function ordinaryReferenceEditChanged(before: Record<string, any>, after: Record<string, any>) {
    const fingerprint = (segment: Record<string, any>) => {
        const bindings = (Array.isArray(segment.referenceBindings) ? segment.referenceBindings : []).filter((ref: Record<string, unknown>) => !isDerivedFrameRole(ref));
        const order = new Map((Array.isArray(segment.referenceOrder) ? segment.referenceOrder : []).map((id: string, index: number) => [id, index]));
        bindings.sort((a: Record<string, any>, b: Record<string, any>) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity));
        return JSON.stringify(bindings.map((ref: Record<string, any>) => [ref.id, ref.role, ref.mediaType, ref.storageKey ?? "", ref.url ?? "", referenceUse(ref), ref.mediaBinding, ref.enabled !== false]));
    };
    return fingerprint(before) !== fingerprint(after);
}

export function storyboardEditChanged(before: Record<string, unknown>, after: Record<string, unknown>) {
    const legacyRemoval = removesLegacyClipAnchor(before, after);
    const left = clipStoryboardEditState(before, legacyRemoval), right = clipStoryboardEditState(after, legacyRemoval);
    return left.layout !== right.layout || left.unbound !== right.unbound
        || [...left.slots].some(([id, value]) => right.slots.get(id) !== value);
}

/** Strip the display-only Shot overlay before the generic H3 metadata router
 * computes a formal ordinary-reference edit. Keep the chosen reference order. */
export function withoutStoryboardOverlay(live: Record<string, any>, edited: Record<string, any>, visibleBaseline: Record<string, any>) {
    const next = { ...live, ...edited };
    for (const key of ["storyboardShots", "storyboardModeEnabled", "storyboardDurations"]) {
        if (Object.hasOwn(live, key)) next[key] = live[key];
        else delete next[key];
    }
    if (edited.duration === visibleBaseline.duration) next.duration = live.duration;
    if (Array.isArray(edited.referenceBindings)) {
        next.referenceBindings = [
            ...(Array.isArray(live.referenceBindings) ? live.referenceBindings.filter(isDerivedFrameRole) : []),
            ...edited.referenceBindings.filter((ref: Record<string, unknown>) => !isDerivedFrameRole(ref)),
        ];
    } else next.referenceBindings = live.referenceBindings;
    return next;
}

function clearDeletedStoryboardBindings(before: Record<string, any>, after: Record<string, any>) {
    const bindingIds = (segment: Record<string, any>) => new Set((Array.isArray(segment.referenceBindings) ? segment.referenceBindings : [])
        .filter((reference: Record<string, unknown>) => inferReferenceRole(reference as any) === "storyboard")
        .map((reference: Record<string, any>) => String(reference.id || "")).filter(Boolean));
    const beforeIds = bindingIds(before), afterIds = bindingIds(after);
    const removed = new Set([...beforeIds].filter(id => !afterIds.has(id)));
    if (!removed.size || !Array.isArray(after.storyboardShots)) return after;
    return { ...after, storyboardShots: after.storyboardShots.map((shot: Record<string, any>) => removed.has(String(shot.referenceBindingId || ""))
        ? { id: shot.id, duration: shot.duration }
        : shot) };
}

export function splitH3MetadataPatch(patch: Record<string, unknown>) {
    const personal: Record<string, unknown> = {};
    const shared: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(patch)) (localKeys.has(key) ? personal : shared)[key] = value;
    return { personal, shared };
}

// 保持现有子组件接口，但明确将视图字段从共享文档中剥离。
type H3LocalContext = Omit<CanvasNodeContext, "updateMetadata"> & {
    updateMetadata(patch: Parameters<CanvasNodeContext["updateMetadata"]>[0]): void | Promise<boolean>;
};

export function useH3LocalView(ctx: CanvasNodeContext): H3LocalContext {
    const view = ctx.view;
    const React = getReact();
    const selected = React.useRef<{ view: typeof view; raw: Record<string, unknown>; snapshot: Record<string, unknown> } | null>(null);
    const getSnapshot = React.useCallback(() => {
        const raw = view.getSnapshot();
        const previous = selected.current;
        if (previous?.view === view && Object.keys(raw).every((key) =>
            key === "timelineScrollLeft" || key === "h3Scrubbing" || Object.is(previous.raw[key], raw[key]))) return previous.snapshot;
        const snapshot = { ...raw };
        selected.current = { view, raw, snapshot };
        return snapshot;
    }, [view]);
    const local = React.useSyncExternalStore(view.subscribe, getSnapshot, getSnapshot);
    const liveView = view.getSnapshot();
    const visibleLocal = { ...local, timelineScrollLeft: liveView.timelineScrollLeft, h3Scrubbing: liveView.h3Scrubbing };
    // 取值优先级：本窗口视图状态 > 节点共享 metadata > 新建节点写入首个 segment 的布局快照 > 保存的默认布局 > 内置默认值。
    // 中间几层不能省：
    // ① 节点 metadata：新建 H3 节点会把「设为默认参数」保存的布局快照抄进节点；
    // ② segment 快照：布局键属于 H3_LOCAL_VIEW_FIELDS，节点顶层的那份不参与后端同步，
    //    一次往返就被权威数据抹掉（实测），而创建时写进 segment 的同名字段会留下来；
    // ③ 默认布局快照：这个节点还没有任何自己的布局值（老节点、或拖动后被刷新丢过）时，
    //    用「设为默认参数」里保存的模块宽高，而不是下面那套内置的 220/960/480/320/150。
    // 少任一层，默认布局一渲染就被硬编码值顶掉，表现成「布局没保存成功 / 刷新后还原」。
    const metadata = (shared: Record<string, unknown>, state: Record<string, unknown>) => {
        const segment = Array.isArray(shared.segments) ? shared.segments[0] as Record<string, unknown> | undefined : undefined;
        const defaults = readDefaultLayoutPanes();
        return {
            ...shared,
            ...Object.fromEntries(Object.keys(H3_LOCAL_VIEW_DEFAULTS).map((key) => [key, state[key] ?? shared[key] ?? segment?.[key] ?? defaults[key] ?? H3_LOCAL_VIEW_DEFAULTS[key as keyof typeof H3_LOCAL_VIEW_DEFAULTS]])),
        };
    };
    return {
        ...ctx,
        node: { ...ctx.node, metadata: metadata(ctx.node.metadata || {}, visibleLocal) },
        getNode: (id) => {
            const node = ctx.getNode(id);
            return node && id === ctx.node.id ? { ...node, metadata: metadata(node.metadata || {}, view.getSnapshot()) } : node;
        },
        updateMetadata: (patch) => {
            const { personal, shared } = splitH3MetadataPatch(patch);
            if (Object.keys(personal).length) view.update(personal);
            if (!Object.keys(shared).length) return;
            const liveNode = ctx.getNode(ctx.node.id) || ctx.node;
            const liveMetadata = liveNode.metadata || {};
            const productionOwned = Boolean(liveMetadata.productionOwnerKind && liveMetadata.productionOwnerId || liveMetadata.productionSceneId);
            const beforeSegments = Array.isArray(liveMetadata.segments) ? liveMetadata.segments as Array<Record<string, any>> : [];
            const nextSegments = Array.isArray(shared.segments) ? shared.segments as Array<Record<string, any>> : undefined;
            const beforeById = new Map(beforeSegments.map(segment => [String(segment.id || ""), segment]));
            const routed = (nextSegments || []).flatMap(segment => {
                const before = beforeById.get(String(segment.id || ""));
                if (!before || !(productionOwned || before.productionClipProjection?.targetId) || !storyboardEditChanged(before, segment)) return [];
                return [{ before, segment: clearDeletedStoryboardBindings(before, segment) }];
            });
            // 正式 Clip 的普通参考编辑也回写制作稿；无 projection 的手工 Clip 保持原画布写入。
            const referenceRouted = (nextSegments || []).flatMap(segment => {
                const before = beforeById.get(String(segment.id || ""));
                const targetId = String(before?.productionClipProjection?.targetId || "");
                if (!before || !targetId || routed.some(item => item.before === before) || !ordinaryReferenceEditChanged(before, segment)) return [];
                return [{ before, segment, targetId }];
            });
            if (!routed.length && !referenceRouted.length) { ctx.updateMetadata(shared); return; }

            // This host boundary catches every H3 subpanel that edits a formal
            // storyboard, even if it doesn't call the workbench's explicit handler.
            const routedIds = new Set(routed.map(item => String(item.before.id || "")));
            const referenceRoutedIds = new Set(referenceRouted.map(item => String(item.before.id || "")));
            const committedSegments = new Map<string, Record<string, any>>();
            const ordinaryPatch = { ...shared };
            if (nextSegments) {
                const ordinarySegments = nextSegments.map(segment => {
                    const id = String(segment.id || ""), before = beforeById.get(id);
                    if (!before || !(routedIds.has(id) || referenceRoutedIds.has(id))) return segment;
                    const ordinary = { ...segment };
                    for (const field of productionStoryboardFields) {
                        if (Object.hasOwn(before, field)) ordinary[field] = before[field]; else delete ordinary[field];
                    }
                    return ordinary;
                });
                const hasOrdinarySegmentChanges = ordinarySegments.some(segment => {
                    const before = beforeById.get(String(segment.id || ""));
                    return before && JSON.stringify(segment) !== JSON.stringify(before);
                });
                if (hasOrdinarySegmentChanges) ordinaryPatch.segments = ordinarySegments;
                else delete ordinaryPatch.segments;
            }
            return (async () => {
                if (!ctx.production?.replaceStoryboardTrack) throw new Error("正式制作分镜需要制作台 Shot 操作接收；当前工作台未连接。");
                for (const { before, segment } of routed) {
                    const result = await ctx.production.replaceStoryboardTrack({ nodeId: ctx.node.id, segmentId: String(segment.id), segment, baselineSegment: before });
                    if (!result.sourceSaved) throw new Error("制作台未保存分镜与主体引用更改。");
                    if (result.segment) committedSegments.set(String(segment.id), result.segment as Record<string, any>);
                }
                for (const { before, segment, targetId } of referenceRouted) {
                    const additions = (Array.isArray(segment.referenceBindings) ? segment.referenceBindings : [])
                        .filter((ref: Record<string, unknown>) => !isDerivedFrameRole(ref))
                        .map((ref: Record<string, unknown>) => ({ ...ref }));
                    // 全量清单里消失的普通参考 = 用户删掉/换掉的派生图。整行快照进 excluded，
                    // prepare 投影时排除，防派生复活（只靠 additions 缺失挡不住源稿重新派生）。
                    // 替换语义下新图已在 additions、旧行（同 id 不同 storageKey）不在清单里，同样被排除，旧图不会回来。
                    const additionKeys = new Set(additions.map((ref: Record<string, unknown>) => String(ref.storageKey || "")).filter(Boolean));
                    const excluded = (Array.isArray(before.referenceBindings) ? before.referenceBindings : [])
                        .filter((ref: Record<string, unknown>) => !isDerivedFrameRole(ref))
                        .filter((ref: Record<string, unknown>) => {
                            const id = String(ref.id || ""), key = String(ref.storageKey || "");
                            return !(id ? additions.some(candidate => candidate.id === id && candidate.storageKey === ref.storageKey
                                && candidate.role === ref.role && referenceUse(candidate) === referenceUse(ref) && candidate.mediaBinding === ref.mediaBinding)
                                : key && additionKeys.has(key));
                        })
                        .filter((ref: Record<string, unknown>, index: number, all: Array<Record<string, unknown>>) =>
                            all.findIndex((other) => String(other.id || "") === String(ref.id || "") && String(other.storageKey || "") === String(ref.storageKey || "")) === index)
                        .map((ref: Record<string, unknown>) => ({ ...ref }));
                    if (!ctx.production?.setSegmentReferencePolicy) throw new Error("正式制作参考回写需要制作台接收；当前工作台未连接。");
                    // The picker can add a row without touching referenceOrder. Persist the
                    // same append order the H3 timeline uses, not an incomplete source policy.
                    const order = [...new Set([
                        ...(Array.isArray(segment.referenceOrder) ? segment.referenceOrder : []),
                        ...(Array.isArray(segment.referenceBindings) ? segment.referenceBindings : []).map((ref: Record<string, unknown>) => ref.id),
                    ].filter((id: unknown): id is string => typeof id === "string" && Boolean(id)))];
                    const result = await ctx.production.setSegmentReferencePolicy({ nodeId: ctx.node.id, segmentId: String(segment.id), targetId, order, additions, referenceBaseline: clipReferenceEditFingerprint(before), ...(excluded.length ? { excluded } : {}) });
                    if (!result.sourceSaved) throw new Error("制作台未保存段参考清单更改。");
                }
                if (nextSegments && ordinaryPatch.segments) {
                    // The production edit reprojects the authoritative Shot list back to this H3 Clip.
                    // Merge unrelated Quick Storyboard fields onto that latest projection; never replay
                    // the pre-edit storyboard fields captured before the async production write.
                    const latestNode = ctx.getNode(ctx.node.id) || ctx.node;
                    const latestSegments = Array.isArray(latestNode.metadata?.segments) ? latestNode.metadata!.segments as Array<Record<string, any>> : [];
                    const latestById = new Map(latestSegments.map(segment => [String(segment.id || ""), segment]));
                    ordinaryPatch.segments = nextSegments.map(segment => {
                        const id = String(segment.id || "");
                        if (!(routedIds.has(id) || referenceRoutedIds.has(id))) return segment;
                        const latest = committedSegments.get(id) || latestById.get(id) || beforeById.get(id) || {};
                        const merged = { ...segment };
                        for (const field of productionStoryboardFields) {
                            if (Object.hasOwn(latest, field)) merged[field] = latest[field]; else delete merged[field];
                        }
                        return merged;
                    });
                }
                if (Object.keys(ordinaryPatch).length) ctx.updateMetadata(ordinaryPatch);
                return true;
            })().catch(error => {
                window.dispatchEvent(new CustomEvent("minimax-h3:production-edit-error", { detail: { message: error instanceof Error ? error.message : String(error) } }));
                return false;
            });
        },
    };
}
