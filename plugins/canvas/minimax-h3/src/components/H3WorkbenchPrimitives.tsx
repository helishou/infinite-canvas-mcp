import { H3_WORKBENCH_PANE_DEFAULTS as H3_PANE_DEFAULTS } from "../h3-workbench-layout";
import { useEffect, useMemo, useRef, useState } from "@infinite-canvas/plugin-sdk";
import type { CanvasNodeContext } from "@infinite-canvas/plugin-sdk";
import { message } from "antd";
import { resultUrl } from "../services/h3-data";
import { clipRuntimeState } from "../services/h3-clip-runtime";
import { storyboardTrackItems } from "../services/h3-storyboard-track";
import type { H3Ref, H3Segment } from "../types";

function selectedSegment(metadata: Record<string, unknown>) {
    const segments = Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : [];
    return segments.find((segment) => segment.id === String(metadata.selectedSegmentId || "")) || segments[0];
}

function selectedStoryboardFrameTimes(ctx: CanvasNodeContext) {
    const metadata = ctx.node.metadata || {};
    const segments = Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : [];
    const segment = segments.find((item) => item.id === String(metadata.selectedSegmentId || "")) || segments[0];
    return segment ? storyboardTrackItems(segment).map((item) => item.start) : [];
}

export function requestH3Run(ctx: CanvasNodeContext, all = false, forceRegenerate = false, segmentId?: string) {
    const node = ctx.getNode(ctx.node.id) || ctx.node;
    const metadata = node.metadata || {};
    const segments = Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : [];
    const targetId = String(segmentId || metadata.selectedSegmentId || segments[0]?.id || "");
    const target = segments.find((segment) => segment.id === targetId) || selectedSegment(metadata);
    const state = clipRuntimeState(target);
    if (["queued", "loading", "awaiting_confirmation"].includes(state.status)) return;
    ctx.emit("minimax-h3:run", { nodeId: ctx.node.id, all, forceRegenerate, segmentId: target?.id || targetId });
}

const FAILURE_LAYER_LABELS: Record<string, string> = { connection: "连接", validation: "校验", generation: "生成", archive: "归档", specification: "规格", unknown: "未知" };

export function H3StatusBadge({ status, error, failureLayer, onRetry }: { status: string; error: string; failureLayer?: string; onRetry: () => void }) {
    const [copiedError, setCopiedError] = useState(false);
    if (!status || status === "idle") return null;
    const layerTag = status === "error" && failureLayer ? `[${FAILURE_LAYER_LABELS[failureLayer] || failureLayer}] ` : "";
    const label = status === "preparing" ? "正在检查输入并提交…" : status === "queued" ? "排队中…" : status === "loading" ? "生成中…" : status === "awaiting_confirmation" ? "一采待确认" : status === "success" ? "生成任务已完成" : status === "cancelled" ? "已取消" : status === "error" ? `失败${layerTag ? " " + layerTag : "："}${error || "未知错误"}` : status;
    const copyError = async () => {
        const text = error || "未知错误";
        let copied = false;
        try {
            if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(text);
                copied = true;
            }
        } catch { /* fall back to execCommand */ }
        if (!copied) {
            const textarea = document.createElement("textarea");
            textarea.value = text;
            textarea.style.position = "fixed";
            textarea.style.opacity = "0";
            document.body.appendChild(textarea);
            textarea.select();
            try { copied = document.execCommand("copy"); } catch { /* clipboard unavailable */ }
            textarea.remove();
        }
        if (!copied) return;
        setCopiedError(true);
        window.setTimeout(() => setCopiedError(false), 1500);
    };
    return <div className={`minimax-status-badge ${status}`}><span
        role={status === "error" ? "button" : undefined}
        tabIndex={status === "error" ? 0 : undefined}
        title={status === "error" ? "点击复制完整错误信息" : undefined}
        style={status === "error" ? { cursor: "copy", userSelect: "text" } : undefined}
        onClick={status === "error" ? (event) => { event.stopPropagation(); void copyError(); } : undefined}
        onKeyDown={status === "error" ? (event) => {
            if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                event.stopPropagation();
                void copyError();
            }
        } : undefined}
    >{copiedError ? "错误已复制到剪贴板" : label}</span>{status === "error" ? <button type="button" onClick={(event) => { event.stopPropagation(); onRetry(); }}>重试</button> : null}</div>;
}

// 时间轴轨道按固定 100px/秒 铺（ruler tick 用 time*50px 定位，可横向滚动），
// 指针必须用同样的像素刻度定位，按轨道总宽百分比换算会在 total<10s（timelineWidth=500 兜底）时错位。
export function H3PlayheadStyle({ playhead, total }: { playhead: number; total: number }) {
    const safe = Math.max(0, Math.min(Number(total || 0), Number(playhead || 0)));
    const position = `calc(52px + ${safe * 100}px)`;
    return <style>{`.minimax-canvas-workbench .minimax-edit-timeline::after{left:${position};background:#3b82f6}.minimax-canvas-workbench .minimax-edit-timeline::before{content:"";display:block;position:absolute;z-index:15;top:0;left:${position};width:0;height:0;border-left:6px solid transparent;border-right:6px solid transparent;border-top:8px solid #3b82f6;transform:translateX(-50%);pointer-events:none}`}</style>;
}

type H3PaneKey = "previewH" | "previewW" | "promptW" | "timelineH" | "refLaneH";
// 每个手柄：调哪个 metadata 键、沿哪个轴、往哪个方向拖是增大。
// 方向遵循「边缘跟随指针」：抓住某个模块的边缘往哪拖，该模块就往哪变大。
const H3_PANE_META: Record<H3PaneKey, { metadataKey: string; axis: "x" | "y"; sign: 1 | -1 }> = {
    previewH: { metadataKey: "minimaxPreviewH", axis: "y", sign: 1 },    // 预览下边缘：下拉预览增高（时间轴等量让位，Output 不变）
    previewW: { metadataKey: "minimaxPreviewW", axis: "x", sign: 1 },    // 预览右边缘：右拉预览增宽
    promptW: { metadataKey: "minimaxPromptW", axis: "x", sign: -1 },     // Setting 左边缘：左拉 Setting 增宽
    timelineH: { metadataKey: "minimaxTimelineH", axis: "y", sign: 1 },  // Output 上边缘：上拉 Output 增高（时间轴让位），预览不变
    refLaneH: { metadataKey: "minimaxRefLaneH", axis: "y", sign: -1 },   // Refs 行上边缘：上拉 Refs 增高（Video 行让位）
};
const H3_PANE_BOUNDS: Record<H3PaneKey, [number, number]> = { previewH: [130, 2000], previewW: [280, 1400], promptW: [220, 900], timelineH: [250, 2000], refLaneH: [60, 900] };

// 从节点 metadata 解析当前各模块区域的实际宽高（钳到 bounds，缺失/非法用内置默认），
// 供「设为默认参数」把布局快照持久化，让新建节点恢复同一套工作台布局。
export function resolveH3PaneSizes(metadata: Record<string, unknown> | null | undefined = {}): Record<string, number> {
    const sizes: Record<string, number> = {};
    (Object.keys(H3_PANE_META) as H3PaneKey[]).forEach((key) => {
        const metaKey = H3_PANE_META[key].metadataKey;
        const [min, max] = H3_PANE_BOUNDS[key];
        const raw = Number(metadata?.[metaKey]);
        sizes[metaKey] = Math.round(Math.max(min, Math.min(max, Number.isFinite(raw) && raw > 0 ? raw : H3_PANE_DEFAULTS[key])));
    });
    return sizes;
}

// 行高布局常量（拖拽侧与读取侧共用的唯一口径，此前散在三处导致互相打架）：
// wb-body 自身 padding+gap 合计 36；Output 行保底 80；
// 时间轴面板内部固定需求 = controls 44 + 刻度尺 28 + Video 行最低 ~110 + 余量 ≈ 190；Refs 行另有最小高度。
export const H3_BODY_CHROME = 36;
export const H3_OUTPUT_MIN = 80;
export const H3_PREVIEW_MIN = 130;
export const H3_REF_MIN = 60;
export const H3_TIMELINE_CHROME = 190;
export const H3_TIMELINE_MIN = H3_TIMELINE_CHROME + H3_REF_MIN;
export const H3_NODE_MAX = 4000;

// 高度预算求解：节点在画布上被手动压小、行1+行2+Output 装不下时，按
// 「预览先让(到 130 下限) → 时间轴再让(到固定内容下限)」连续收敛，Output 始终保底 80；
// 时间轴收缩时 Refs 行同步压到 60px 下限，避免高 Refs 默认值锁死 Output 分界线。
// 全程单调连续（脱离挤压态时恰好等于输入值），边界无跳变。拖拽侧与读取侧共用。
export function h3SolveRows(bodyH: number, p: number, t: number, r: number) {
    const avail = Math.max(0, bodyH - H3_BODY_CHROME - H3_OUTPUT_MIN);
    let ep = p;
    let et = t;
    const over = Math.max(0, ep + et - avail);
    if (over > 0) {
        const dp = Math.min(over, Math.max(0, ep - H3_PREVIEW_MIN));
        ep -= dp;
        const rest = over - dp;
        if (rest > 0) et -= Math.min(rest, Math.max(0, et - H3_TIMELINE_MIN));
    }
    return { p: Math.round(ep), t: Math.round(et), r: Math.round(Math.max(H3_REF_MIN, Math.min(r, et - H3_TIMELINE_CHROME))) };
}

// 每个模块都可拖边调宽高。手柄位置不再用「工具栏高度常量 + calc 变量链」绝对定位
// （常量与实际栅格一脱节手柄就漂移），改为 ResizeObserver 实测各模块真实边界，
// offset* 是本地 CSS px，与工作台内绝对定位同坐标系、不受画布 zoom 缩放影响。
export function H3PaneHandles({ ctx }: { ctx: CanvasNodeContext }) {
    const hostRef = useRef<HTMLDivElement | null>(null);
    const ctxRef = useRef(ctx);
    ctxRef.current = ctx;
    const solveRef = useRef<() => void>(() => { });
    const lastBodyHRef = useRef(0); // 上一次实测 wb-body 高度，用于识别「节点被画布缩放」并做等比缩放
    const [bars, setBars] = useState<Array<{ key: H3PaneKey; dir: "ns" | "ew"; x: number; y: number; w: number; h: number }>>([]);
    useEffect(() => {
        const host = hostRef.current?.parentElement;
        if (!host) return;
        // 行高归位/等比缩放（非拖动态）：
        // ①节点高度没变 → 仅挤压归位：视觉行高 ≠ metadata 时把 h3SolveRows 收敛值写回，「存的值=看到的值」。
        // ②节点高度变了（在画布上缩放 H3 节点）→ 所有模块等比缩放：预览/时间轴(含 Refs 行)/Output 按原比例
        //   一起变（各下限钳制，装不下时再收敛），而不是只有 Output 吃余量。
        // 拖动进行中只更新基线、不回写（拖动每帧都在写 metadata），松手后补一次。
        const solve = () => {
            const bodyH = host.querySelector<HTMLElement>(".minimax-wb-body")?.clientHeight || 0;
            if (!bodyH) return;
            const prev = lastBodyHRef.current;
            lastBodyHRef.current = bodyH;
            if (drag.current) return;
            const metadata = ctxRef.current.node.metadata || {};
            const r = Math.max(H3_REF_MIN, Math.min(900, Number(metadata.minimaxRefLaneH) || H3_PANE_DEFAULTS.refLaneH));
            const p = Math.max(H3_PREVIEW_MIN, Math.min(2000, Number(metadata.minimaxPreviewH) || H3_PANE_DEFAULTS.previewH));
            const t = Math.max(H3_TIMELINE_MIN, Math.min(2000, Number(metadata.minimaxTimelineH) || H3_PANE_DEFAULTS.timelineH));
            let next: { p: number; t: number; r: number };
            if (prev > 36 && bodyH > 36 && prev !== bodyH) {
                // 节点高度变化：以上一次的实际视觉行高为基准等比缩放（Output 是余量，随总空间自然同比）
                const base = h3SolveRows(prev, p, t, r);
                const k = (bodyH - H3_BODY_CHROME) / (prev - H3_BODY_CHROME);
                const np = Math.max(H3_PREVIEW_MIN, Math.round(base.p * k));
            const nt = Math.max(H3_TIMELINE_MIN, Math.round(base.t * k));
                const nr = Math.max(H3_REF_MIN, Math.min(nt - H3_TIMELINE_CHROME, Math.round(base.r * k)));
                next = h3SolveRows(bodyH, np, nt, nr);
            } else {
                next = h3SolveRows(bodyH, p, t, r);
            }
            if (next.p !== p || next.t !== t || next.r !== r) ctxRef.current.updateMetadata({ minimaxPreviewH: next.p, minimaxTimelineH: next.t, minimaxRefLaneH: next.r });
        };
        solveRef.current = solve;
        const measure = () => {
            const stage = host.querySelector<HTMLElement>(".minimax-player-stage");
            const prompt = host.querySelector<HTMLElement>(".minimax-prompt-side");
            const timeline = host.querySelector<HTMLElement>(".minimax-edit-timeline");
            const library = host.querySelector<HTMLElement>(".minimax-library");
            const tracks = host.querySelector<HTMLElement>(".minimax-tracks-scroll");
            const refRow = host.querySelector<HTMLElement>(".minimax-ref-row");
            const next: Array<{ key: H3PaneKey; dir: "ns" | "ew"; x: number; y: number; w: number; h: number }> = [];
            const colsLeft = stage ? stage.offsetLeft : 10;
            const colsRight = timeline ? timeline.offsetLeft + timeline.offsetWidth : stage ? stage.offsetLeft + stage.offsetWidth : 0;
            if (stage && stage.offsetHeight > 0 && colsRight > colsLeft) {
                // preview↔VideoRefs 分界线只跟 preview 等宽：线上方只有 preview（列1），
                // 之前取到时间轴右边缘（列1+列2），横线会穿过 preview 右侧的空区一路伸到设置面板跟前。
                next.push({ key: "previewH", dir: "ns", x: stage.offsetLeft, y: stage.offsetTop + stage.offsetHeight, w: stage.offsetWidth, h: 7 });
                next.push({ key: "previewW", dir: "ew", x: stage.offsetLeft + stage.offsetWidth, y: stage.offsetTop, w: 7, h: stage.offsetHeight });
            }
            if (prompt && prompt.offsetHeight > 0) next.push({ key: "promptW", dir: "ew", x: prompt.offsetLeft, y: prompt.offsetTop, w: 7, h: prompt.offsetHeight });
            // Output 素材库的上边缘 = 时间轴行 / Output 行分界（行1、行2 都是固定 px，行3 吃余量）
            if (library && library.offsetHeight > 0 && library.offsetWidth > 0) next.push({ key: "timelineH", dir: "ns", x: colsLeft, y: library.offsetTop, w: library.offsetWidth, h: 7 });
            if (timeline && refRow && refRow.offsetHeight > 0) {
                const scroll = tracks ? tracks.offsetTop : 0;
                next.push({ key: "refLaneH", dir: "ns", x: timeline.offsetLeft + 36, y: timeline.offsetTop + scroll + refRow.offsetTop, w: Math.max(0, timeline.offsetWidth - 36 - 54), h: 7 });
            }
            setBars((cur) => (cur.length === next.length && cur.every((bar, index) => bar.key === next[index].key && Math.abs(bar.x - next[index].x) < 1 && Math.abs(bar.y - next[index].y) < 1 && Math.abs(bar.w - next[index].w) < 1 && Math.abs(bar.h - next[index].h) < 1) ? cur : next));
        };
        measure();
        solve();
        const ro = new ResizeObserver(() => { measure(); solve(); });
        ro.observe(host);
        for (const selector of [".minimax-player-stage", ".minimax-prompt-side", ".minimax-edit-timeline", ".minimax-library", ".minimax-tracks-scroll", ".minimax-ref-row"]) {
            const el = host.querySelector(selector);
            if (el) ro.observe(el);
        }
        const onResize = () => { measure(); solve(); };
        window.addEventListener("resize", onResize);
        return () => { ro.disconnect(); window.removeEventListener("resize", onResize); };
    }, []);
    // previewH / timelineH / refLaneH 是联动手柄：拖动时需要拖起瞬间的行高/outputH/bodyH 快照做比例分配。
    const drag = useRef<{ key: H3PaneKey; x: number; y: number; value: number; previewH?: number; timelineH?: number; refLaneH?: number; outputH?: number; bodyH?: number; nodeH?: number } | null>(null);
    const scale = () => {
        const host = hostRef.current?.parentElement;
        // 画布节点带 zoom transform：屏幕指针位移 / 缩放系数 = 本地 CSS px 位移
        return host && host.offsetWidth > 0 ? host.getBoundingClientRect().width / host.offsetWidth : 1;
    };
    const onPointerDown = (key: H3PaneKey) => (event: React.PointerEvent<HTMLSpanElement>) => {
        event.preventDefault();
        event.stopPropagation();
        const metadata = ctx.node.metadata || {};
        const value = Number(metadata[H3_PANE_META[key].metadataKey]) || H3_PANE_DEFAULTS[key];
        const factor = scale();
        const base: typeof drag.current = { key, x: event.clientX / factor, y: event.clientY / factor, value };
        if (key === "previewH" || key === "timelineH" || key === "refLaneH") {
            const host = hostRef.current?.parentElement;
            // 快照直接取 metadata 真值（钳制与 bounds 一致）。历史 bug 源：这里曾钳到 900，
            // 而行高/节点早已允许 2000，超 900 的节点一抓手就先跳回 900。
            const refLaneStored = Math.max(H3_REF_MIN, Math.min(900, Number(metadata.minimaxRefLaneH) || H3_PANE_DEFAULTS.refLaneH));
            const p0 = Math.max(H3_PREVIEW_MIN, Math.min(2000, Number(metadata.minimaxPreviewH) || H3_PANE_DEFAULTS.previewH));
            const t0 = Math.max(H3_TIMELINE_MIN, Math.min(2000, Number(metadata.minimaxTimelineH) || H3_PANE_DEFAULTS.timelineH));
            const refLane0 = Math.max(H3_REF_MIN, Math.min(refLaneStored, t0 - H3_TIMELINE_CHROME));
            const bodyH = host?.querySelector<HTMLElement>(".minimax-wb-body")?.clientHeight || 0;
            const library = host?.querySelector<HTMLElement>(".minimax-library");
            const outputH = library && library.offsetHeight > 0 ? library.offsetHeight : Math.max(H3_OUTPUT_MIN, bodyH - H3_BODY_CHROME - p0 - t0);
            // 解除挤压：节点比内容需求矮（在画布上手动压小过）时，先把节点长回内容需求高度
            //（Output 恢复 80 保底），拖动从「metadata=视觉、Output=保底」的 1:1 状态开始，无死区。
            let nodeN = Number(ctx.node.height) || 0;
            if (bodyH && nodeN) {
                const minNode = nodeN - bodyH + H3_BODY_CHROME + p0 + t0 + H3_OUTPUT_MIN;
                if (minNode > nodeN) {
                    ctx.updateNode({ height: Math.round(minNode) });
                    nodeN = minNode;
                }
            }
            Object.assign(base, { previewH: p0, timelineH: t0, refLaneH: refLane0, outputH, bodyH, nodeH: nodeN });
        }
        drag.current = base;
        try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* synthetic/无指针ID 的测试事件 */ }
    };
    const onPointerMove = (event: React.PointerEvent<HTMLSpanElement>) => {
        const state = drag.current;
        if (!state) return;
        const meta = H3_PANE_META[state.key];
        let [min, max] = H3_PANE_BOUNDS[state.key];
        // 时间轴面板内部固定需求 = controls 44 + 刻度尺 28 + Video 行最低 ~110；
        // Refs 行在时间轴收缩时可压到 H3_REF_MIN，两把行高手柄互相约束下限/上限。
        const metadataNow = ctx.node.metadata || {};
        const timelineNow = Math.max(H3_TIMELINE_MIN, Math.min(2000, Number(metadataNow.minimaxTimelineH) || H3_PANE_DEFAULTS.timelineH));
        if (state.key === "timelineH") min = H3_TIMELINE_MIN;
        if (state.key === "refLaneH") max = Math.min(max, timelineNow - H3_TIMELINE_CHROME);
        const factor = scale();
        const delta = (meta.axis === "y" ? event.clientY : event.clientX) / factor - (meta.axis === "y" ? state.y : state.x);
        // 规则①（Output↔VideoRefs 分界线，AGENTS.md 定案）：preview 高度不变；时间轴(VideoRefs)与 Output 此消彼长；
        // Output 压到 80 保底后继续下拉 → 节点自动长高，反向拖回时节点单调缩回。
        if (state.key === "timelineH") {
            const t0 = state.timelineH || 320;
            const minT = H3_TIMELINE_MIN;
            const capT = t0 + ((state.outputH || H3_OUTPUT_MIN) - H3_OUTPUT_MIN); // 节点不变时时间轴的物理上限
            const desiredT = t0 + meta.sign * delta;
            if (state.nodeH) ctx.updateNode({ height: Math.round(Math.min(H3_NODE_MAX, state.nodeH + Math.max(0, desiredT - capT))) });
            ctx.updateMetadata({ minimaxTimelineH: Math.round(Math.max(minT, Math.min(2000, desiredT))) });
            return;
        }
        // Refs 行上边缘：只改 Video/Refs 分割（边界跟随指针）；Refs 压到 60 下限后继续下拉 →
        // 时间轴增高（Video 行变大、Output 让位、Output 到保底后节点自动长高/缩回）。preview 不参与。
        if (state.key === "refLaneH" && state.refLaneH !== undefined && state.timelineH !== undefined) {
            const desired = state.refLaneH - delta;
            const newRef = Math.max(H3_REF_MIN, Math.min(state.timelineH - H3_TIMELINE_CHROME, desired));
            let newT = state.timelineH;
            if (desired < H3_REF_MIN) {
                const wanted = state.timelineH + (H3_REF_MIN - desired);
                const capT = state.timelineH + ((state.outputH || H3_OUTPUT_MIN) - H3_OUTPUT_MIN);
                if (state.nodeH) ctx.updateNode({ height: Math.round(Math.min(H3_NODE_MAX, state.nodeH + Math.max(0, wanted - capT))) });
                newT = Math.min(2000, wanted);
            }
            ctx.updateMetadata({ minimaxRefLaneH: Math.round(newRef), minimaxTimelineH: Math.round(newT) });
            return;
        }
        // 规则②（VideoRefs↔preview 分界线，AGENTS.md 定案）：Output 高度不变；预览与时间轴此消彼长；
        // 时间轴压到固定内容下限后继续下拉 → 节点自动长高（预览吃增量、时间轴/Output 不变）；反向拖回节点缩回。
        if (state.key === "previewH" && state.timelineH !== undefined) {
            const t0 = state.timelineH;
            const p0 = Math.max(H3_PREVIEW_MIN, state.value);
            const minT = H3_TIMELINE_MIN;
            const maxP = p0 + (t0 - minT);                                // 节点/Output 不变时预览的物理上限
            const desiredP = p0 + delta;
            if (state.nodeH) ctx.updateNode({ height: Math.round(Math.min(H3_NODE_MAX, state.nodeH + Math.max(0, desiredP - maxP))) });
            const newP = Math.round(Math.max(H3_PREVIEW_MIN, Math.min(2000, desiredP)));
            const newT = newP > maxP ? minT : Math.round(Math.max(minT, Math.min(2000, t0 - (newP - p0))));
            ctx.updateMetadata({ minimaxPreviewH: newP, minimaxTimelineH: newT });
            return;
        }
        const next = Math.round(Math.max(min, Math.min(max, state.value + meta.sign * delta)));
        ctx.updateMetadata({ [meta.metadataKey]: next });
    };
    const release = (event: React.PointerEvent<HTMLSpanElement>) => {
        drag.current = null;
        solveRef.current(); // 松手后补一次挤压归位（拖动期间跳过的回写）
        try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* 同上 */ }
    };
    return <div ref={hostRef} style={{ display: "contents" }}>{bars.map((bar) => <span key={bar.key} data-h3-pane-handle={bar.key} className={`minimax-pane-handle minimax-pane-handle-${bar.dir}`} style={bar.dir === "ns" ? { left: bar.x, top: bar.y - 3, width: bar.w, height: 7 } : { left: bar.x - 3, top: bar.y, width: 7, height: bar.h }} onPointerDown={onPointerDown(bar.key)} onPointerMove={onPointerMove} onPointerUp={release} onPointerCancel={release} />)}</div>;
}

export function H3RulerScrubber({ ctx, segments, total, previewH }: { ctx: CanvasNodeContext; segments: H3Segment[]; total: number; previewH: number }) {
    const scrubRef = useRef<HTMLDivElement | null>(null);
    const [origin, setOrigin] = useState<{ top: number; left: number; width: number; height: number } | null>(null);
    // 轨道几何直接取 ruler 的 offset*（本地 CSS px，与绝对定位同坐标系、不受画布 zoom 缩放），
    // getBoundingClientRect 量的是屏幕 px，缩放后必须再除以 scale 才能用回本地坐标。
    useEffect(() => {
        const host = scrubRef.current?.parentElement;
        // H3Timeline 的 ruler 行 class 名是 minimax-ruler-row（不是 .minimax-ruler，
        // 后者已不存在于 DOM）。这里必须匹配实际渲染的 class，否则 origin 永远为 null
        // 退回到 fallback（top: calc(58px + previewH + 10px), height: 28），scrubber
        // 会跟 H3 节点内部 ruler 错位甚至在节点外。
        const ruler = host?.querySelector<HTMLElement>(".minimax-ruler-row");
        const timeline = host?.querySelector<HTMLElement>(".minimax-edit-timeline");
        if (!host || !ruler) return;
        const sync = () => {
            // scrubber 定位在工作台坐标系，ruler 的 offset* 是时间轴内部坐标：
            // left 要补上时间轴自身的偏移；width 必须取可见宽度（时间轴 clientWidth 减去左侧标签列 36 与右侧槽 54），
            // 不能用 ruler.offsetWidth——那是可横向滚动的轨道内容总宽（可达数千 px），
            // 之前因此整条隐形 scrubber 横穿设置面板伸出节点外，还压在面板上抢指针事件。
            const tlLeft = timeline ? timeline.offsetLeft : 0;
            const visible = timeline ? Math.max(0, timeline.clientWidth - 36 - 54) : ruler.offsetWidth;
            const next = { top: Math.round(ruler.offsetTop + ((ruler.offsetParent as HTMLElement | null)?.offsetTop ?? 0)), left: Math.round(tlLeft + ruler.offsetLeft), width: Math.round(Math.min(ruler.offsetWidth, visible)), height: Math.round(ruler.offsetHeight) };
            setOrigin((cur) => cur && Math.abs(cur.top - next.top) < 1 && Math.abs(cur.left - next.left) < 1 && Math.abs(cur.width - next.width) < 1 && Math.abs(cur.height - next.height) < 1 ? cur : next);
        };
        sync();
        const ro = new ResizeObserver(sync);
        ro.observe(ruler);
        if (timeline) ro.observe(timeline); // 拖 Settings 宽度手柄时时间轴变宽，可见宽度要跟着重算
        ro.observe(host);
        window.addEventListener("resize", sync);
        return () => { ro.disconnect(); window.removeEventListener("resize", sync); };
    }, [previewH]);
    const apply = (event: React.PointerEvent<HTMLDivElement>) => {
        const el = event.currentTarget as HTMLDivElement;
        const rect = el.getBoundingClientRect();
        // 画布节点带 zoom transform：屏幕距离 / 缩放系数 才等于本地 CSS px 距离。
        const host = scrubRef.current?.parentElement;
        const track = host?.querySelector<HTMLElement>(".minimax-tracks-scroll");
        // 轨道是真实滚动容器；不要从 ruler 的 transform 反推滚动值，
        // 因为浏览器会把越界 scrollLeft 夹到边界，transform 可能还保留请求值。
        const scroll = track?.scrollLeft || 0;
        const scale = el.offsetWidth > 0 ? rect.width / el.offsetWidth : 1;
        const px = Math.max(0, (event.clientX - rect.left) / scale + scroll);
        const playhead = Math.max(0, Math.min(total, px / 100));
        const segment = segments.find((item) => playhead >= Number(item.start || 0)
            && playhead < Number(item.start || 0) + Math.max(0.5, Number(item.duration || 1))) || segments[segments.length - 1];
        // 拖拽/点击 seek 同时切换当前 Clip；末端时间归最后一段。
        // h3Scrubbing 让 rAF 暂停驱动，避免拖动与播放进度抢指针位置。
        ctx.updateMetadata({ playhead, ...(segment ? { selectedSegmentId: segment.id } : {}), h3PlaybackAll: false, h3Scrubbing: true });
    };
    return <div ref={scrubRef} className="minimax-ruler-scrubber" style={{ top: origin?.top ?? `calc(58px + ${previewH}px + 10px)`, left: origin?.left ?? 62, width: origin?.width ?? "calc(100% - 126px)", height: origin?.height ?? 28 }} title="点击跳转播放指针" onPointerDown={(event) => { event.preventDefault(); event.stopPropagation(); try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* synthetic/无指针ID 的测试事件无活动指针，忽略 */ } event.currentTarget.setAttribute("data-scrubbing", "1"); apply(event); }} onPointerMove={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) apply(event); }} onPointerUp={(event) => { try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* 同上 */ } event.currentTarget.removeAttribute("data-scrubbing"); ctx.updateMetadata({ h3Scrubbing: false }); }} onPointerCancel={(event) => { event.currentTarget.removeAttribute("data-scrubbing"); ctx.updateMetadata({ h3Scrubbing: false }); }} />;
}

export function H3PreviewPlayer({ ctx, url, kind, aspectRatio = "16:9", storageKey, name, livePreview = false, playhead, timelineOffset = 0, clipDuration, playToken, playRequest, nextUrl, preloadNext = false, onEnded, onPlayheadTick }: { ctx: CanvasNodeContext; url: string; kind: H3Ref["type"]; aspectRatio?: string; storageKey?: string; name?: string; livePreview?: boolean; playhead: number; timelineOffset?: number; clipDuration?: number; playToken: number; playRequest: number; nextUrl?: string; preloadNext?: boolean; onEnded?: (continuedFromSlot?: boolean) => void; onPlayheadTick?: (absoluteTime: number) => void }) {
    // 双槽交叉淡入续播：当前段在 active 槽播放，下一段提前预载进另一槽；
    // 当前段 ended 时直接切换到已就绪的 buffer 槽播放，消除「换 src 重载」造成的卡顿。
    const videosRef = useRef<[HTMLMediaElement | null, HTMLMediaElement | null]>([null, null]);
    const bindVideoSlots = useMemo(() => ([0, 1] as const).map(slot => (video: HTMLVideoElement | null) => {
        if (!video && !livePreview) videosRef.current[slot]?.pause();
        videosRef.current[slot] = video;
    }), [livePreview]);
    const loadedUrlRef = useRef<[string | null, string | null]>([null, null]);
    const activeRef = useRef(0);
    const [active, setActive] = useState(0);
    const [slotSrc, setSlotSrc] = useState<[string, string]>([url || "", ""]);
    const [retryNonce, setRetryNonce] = useState<[number, number]>([0, 0]);
    const [loadFailed, setLoadFailed] = useState<[boolean, boolean]>([false, false]);
    const loadAttemptsRef = useRef<[number, number]>([0, 0]);
    const slotIdentityRef = useRef<[string, string]>([url || "", ""]);
    const [preloadIntentUrl, setPreloadIntentUrl] = useState("");
    const lastSelectedUrlRef = useRef(url);
    const playerContentRef = useRef<HTMLDivElement | null>(null);
    const [mediaResolution, setMediaResolution] = useState<{ width: number; height: number } | null>(null);
    const [aspectFrame, setAspectFrame] = useState<{ width: number; height: number } | null>(null);
    const videoSource = (source: string, retry: number) => {
        const normalized = resultUrl(source);
        if (!normalized || retry < 1) return normalized;
        try {
            const parsed = new URL(normalized, document.baseURI);
            parsed.searchParams.set("h3_retry", String(retry));
            return parsed.href;
        } catch { return normalized; }
    };
    const ratioMatch = aspectRatio.match(/(\d+(?:\.\d+)?)\s*[:/x]\s*(\d+(?:\.\d+)?)/i);
    const parsedRatio = ratioMatch ? Number(ratioMatch[1]) / Number(ratioMatch[2]) : 16 / 9;
    const frameRatio = mediaResolution ? mediaResolution.width / mediaResolution.height
        : Number.isFinite(parsedRatio) && parsedRatio > 0 ? parsedRatio : 16 / 9;
    useEffect(() => {
        const onPreload = (event: Event) => {
            const detail = (event as CustomEvent<{ nodeId?: string; url?: string }>).detail;
            if (kind !== "video" || livePreview || detail?.nodeId !== ctx.node.id || !detail.url || detail.url === url) return;
            setPreloadIntentUrl(detail.url);
        };
        window.addEventListener("minimax-h3-preload-clip", onPreload);
        return () => window.removeEventListener("minimax-h3-preload-clip", onPreload);
    }, [ctx.node.id, kind, livePreview, url]);
    useEffect(() => {
        const content = playerContentRef.current;
        if (!content) return;
        const updateFrame = () => {
            const width = content.clientWidth;
            const height = content.clientHeight;
            if (!width || !height) return;
            const frameWidth = Math.min(width, height * frameRatio);
            const frameHeight = frameWidth / frameRatio;
            setAspectFrame((current) => current && Math.abs(current.width - frameWidth) < 0.5 && Math.abs(current.height - frameHeight) < 0.5
                ? current
                : { width: frameWidth, height: frameHeight });
        };
        updateFrame();
        const observer = new ResizeObserver(updateFrame);
        observer.observe(content);
        return () => observer.disconnect();
    }, [frameRatio]);
    const aspectGuide = aspectFrame
        ? <div className="minimax-player-aspect-guide" style={{ width: aspectFrame.width, height: aspectFrame.height }} aria-hidden="true" />
        : null;
    // 预览分辨率只属于当前可见媒体；预加载槽可以具有不同的分辨率和画幅。
    useEffect(() => { setMediaResolution(null); }, [url, kind]);
    useEffect(() => {
        for (const slot of [0, 1] as const) {
            if (slotIdentityRef.current[slot] === slotSrc[slot]) continue;
            slotIdentityRef.current[slot] = slotSrc[slot];
            loadAttemptsRef.current[slot] = 0;
            setLoadFailed((current) => {
                if (!current[slot]) return current;
                const next = [...current] as [boolean, boolean];
                next[slot] = false;
                return next;
            });
        }
    }, [slotSrc]);
    useEffect(() => {
        if (kind !== "video") return;
        const slot = activeRef.current;
        const video = videosRef.current[slot] as HTMLVideoElement | null;
        const source = resultUrl(slotSrc[slot]);
        const matches = source && video?.currentSrc === new URL(source, document.baseURI).href;
        const resolution = matches && video?.videoWidth && video.videoHeight ? { width: video.videoWidth, height: video.videoHeight } : null;
        // 切换到已预加载的槽不会再次触发 loadedmetadata，须同步读取活动槽。
        setMediaResolution((current) => current?.width === resolution?.width && current?.height === resolution?.height ? current : resolution);
    }, [active, slotSrc, kind]);
    // ⚠️ 必须放在下方所有提前 return（!url / image / audio）之前：hooks 数量在两次渲染间必须一致，
    // 否则预览源在「视频 ↔ 空/图片/音频」之间切换时（如选中有结果/无结果的 Clip）会直接抛
    // "Rendered more/fewer hooks than during the previous render"，整棵节点树被错误边界拆掉。
    const [isMuted, setIsMuted] = useState(true);
    const storyboardFrameTimes = selectedStoryboardFrameTimes(ctx);
    const [frameMenuPosition, setFrameMenuPosition] = useState<{ x: number; y: number } | null>(null);
    const frameMenuOpen = frameMenuPosition !== null;
    const frameMenuRef = useRef<HTMLDivElement | null>(null);
    useEffect(() => {
        if (!frameMenuOpen) return;
        const close = (event: PointerEvent) => {
            if (!frameMenuRef.current?.contains(event.target as Node)) setFrameMenuPosition(null);
        };
        document.addEventListener("pointerdown", close, true);
        return () => document.removeEventListener("pointerdown", close, true);
    }, [frameMenuOpen]);
    const readVideoFrame = async (position: "current" | "first" | "last") => {
        const video = videosRef.current[activeRef.current] as HTMLVideoElement | null;
        if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null;
        const wasPlaying = !video.paused;
        if (wasPlaying) video.pause();
        try {
            if (position !== "current") {
                const target = position === "first" ? 0 : Math.max(0, Number(video.duration || 0) - 1 / 60);
                video.currentTime = target;
                await new Promise<void>((resolve) => {
                    let settled = false;
                    const done = () => { if (!settled) { settled = true; cleanup(); resolve(); } };
                    const cleanup = () => {
                        video.removeEventListener("seeked", done);
                        window.removeEventListener("error", done);
                    };
                    video.addEventListener("seeked", done, { once: true });
                    window.setTimeout(done, 1200);
                });
            }
            const canvas = document.createElement("canvas");
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
            const context = canvas.getContext("2d");
            if (!context) return null;
            context.drawImage(video, 0, 0, canvas.width, canvas.height);
            const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
            return blob ? { blob, sourceTime: Number(video.currentTime || 0) } : null;
        } finally {
            if (wasPlaying) void video.play().catch(() => undefined);
        }
    };
    const captureVideoFrame = async (position: "current" | "first" | "last") => {
        try {
            const captured = await readVideoFrame(position);
            if (!captured) return;
            if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
                throw new Error("当前浏览器不支持将图片复制到剪贴板");
            }
            await navigator.clipboard.write([new ClipboardItem({ "image/png": captured.blob })]);
        } finally {
            setFrameMenuPosition(null);
        }
    };
    const captureFrameToStoryboard = async (position: "current" | "first" | "last") => {
        try {
            const captured = await readVideoFrame(position);
            if (!captured) { message.error("当前视频帧尚未加载完成，无法截取。"); return; }
            window.dispatchEvent(new CustomEvent("minimax-h3-quick-storyboard-add-frame", { detail: {
                nodeId: ctx.node.id,
                blob: captured.blob,
                sourceTime: captured.sourceTime,
                name: name || "H3 视频",
                position,
            } }));
        } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
        } finally {
            setFrameMenuPosition(null);
        }
    };
    const onEndedRef = useRef(onEnded);
    useEffect(() => { onEndedRef.current = onEnded; }, [onEnded]);
    const nextUrlRef = useRef(nextUrl);
    useEffect(() => { nextUrlRef.current = nextUrl; }, [nextUrl]);
    const playheadRef = useRef(playhead);
    useEffect(() => { playheadRef.current = playhead; }, [playhead]);
    // 用户主动暂停标记：onPause 置 true（onPlay / playToken 起播时清除）。
    // 用于在 Clip 边界拦截「暂停竞态」：用户在片段结尾瞬间点暂停时，ended 仍会触发换段，
    // 把画面切成下一段的首帧——表现为「点暂停后跳到首帧」。该标记让换段机器让位于用户暂停。
    const userPausedRef = useRef(false);
    const resumeAfterVisibilityRef = useRef<HTMLMediaElement | null>(null);
    const playbackAllRef = useRef(ctx.node.metadata?.h3PlaybackAll === true);
    playbackAllRef.current = ctx.node.metadata?.h3PlaybackAll === true;
    // 断流早退重试标记：弱网/后端不支持 Range 时媒体会在中途触发 ended（currentTime << duration），
    // 对同一 src 只自动重试一次，避免死循环。
    const endedRetrySrcRef = useRef<string | null>(null);
    const fullscreenContinuationRef = useRef<string | null>(null);
    // 当前 active 视频播完：连续播放模式下，若 buffer 槽已预载好下一段，交叉淡入直接续播；否则走 advancePlayback 重载
    useEffect(() => {
        // 采样中的预览由 video.loop 自行循环，不进入成片换段或结束回写。
        if (livePreview) return;
        const media = videosRef.current[activeRef.current];
        if (!media) return;
        const handler = () => {
            // 用户刚点了暂停（paused 且未到末尾）：绝不能换段，保持用户看到的当前帧。
            // 注意自然播完时 paused 也是 true，必须用 ended 区分。
            if (media.paused && !media.ended) return;
            // 断流早退守卫：ended 但 currentTime 明显没播完（媒体流被截断/Range 失败），
            // 对同一 src 重试一次起播，成功则继续原地播而不是错误地切到下一段首帧。
            const dur = Number(media.duration || 0);
            if (media.ended && dur > 0 && media.currentTime < dur - 0.3) {
                const srcKey = media.currentSrc || media.src || "";
                if (endedRetrySrcRef.current !== srcKey) {
                    endedRetrySrcRef.current = srcKey;
                    try { media.currentTime = Math.max(0, media.currentTime - 0.2); } catch { /* 尚未可 seek */ }
                    void media.play().catch(() => undefined);
                    return;
                }
            }
            const continuous = playbackAllRef.current;
            const next = nextUrlRef.current;
            const i = activeRef.current === 0 ? 1 : 0;
            const buf = videosRef.current[i];
            // Native video fullscreen is attached to the <video> element itself. Switching
            // to the warmed sibling leaves the browser showing the ended element (black).
            // Keep that same element as the active slot and replace its source in place.
            const isMediaFullscreen = document.fullscreenElement === media
                || Boolean((media as HTMLVideoElement & { webkitDisplayingFullscreen?: boolean }).webkitDisplayingFullscreen);
            if (continuous && next && isMediaFullscreen) {
                const currentSlot = activeRef.current;
                fullscreenContinuationRef.current = next;
                loadedUrlRef.current[currentSlot] = next;
                userPausedRef.current = false;
                onEndedRef.current?.(true);
                setSlotSrc((current) => {
                    const updated = [...current] as [string, string];
                    updated[currentSlot] = next;
                    return updated;
                });
                return;
            }
            if (continuous && next && buf && loadedUrlRef.current[i] === next) {
                // 交叉淡入续播：buffer 槽直接接手播放。传 true 告知父组件「已经在播了」，
                // 父组件据此不再递增 playRequest（否则下面那个 toggle 会把刚起播的下一段暂停）。
                activeRef.current = i;
                setActive(i);
                onEndedRef.current?.(true);
                try { buf.currentTime = 0; } catch { /* 尚未可 seek */ }
                void buf.play().catch((error) => {
                    if (error?.name === "AbortError" || !playbackAllRef.current || videosRef.current[activeRef.current] !== buf) return;
                    ctx.updateMetadata({ h3PlaybackAll: false });
                    if (error?.name === "NotAllowedError") message.warning("浏览器阻止自动续播，请点击播放器继续。");
                });
            } else {
                onEndedRef.current?.();
            }
        };
        media.addEventListener("ended", handler);
        return () => media.removeEventListener("ended", handler);
    }, [active, livePreview]);
    // 页面切到后台时暂停双槽视频，避免隐藏页面继续播放；若这是用户主动开始的连续播放，
    // 回到页面后从暂停位置续播。窗口短暂失焦不暂停，避免系统浮层/切换应用打断连续播放。
    useEffect(() => {
        const pauseBoth = () => {
            const active = videosRef.current[activeRef.current];
            resumeAfterVisibilityRef.current = playbackAllRef.current && active && !active.paused && !active.ended ? active : null;
            for (const v of videosRef.current) if (v && !v.paused) v.pause();
        };
        const onVisibility = () => {
            if (document.visibilityState === "hidden") {
                pauseBoth();
                return;
            }
            const resume = resumeAfterVisibilityRef.current;
            resumeAfterVisibilityRef.current = null;
            if (!playbackAllRef.current || !resume || resume !== videosRef.current[activeRef.current] || resume.ended || !resume.paused) return;
            userPausedRef.current = false;
            void resume.play().catch(() => undefined);
        };
        document.addEventListener("visibilitychange", onVisibility);
        return () => document.removeEventListener("visibilitychange", onVisibility);
    }, []);
    // 拖动刻度 seek / 换段：跳到 active 槽对应本地帧（playhead 为绝对时间，减时间轴偏移得本地帧）
    // 以及「点击播放（playToken 变化）时先把当前帧跳到 playhead 再播放」的两个 seek effect，
    // 与 playToken 起播 effect 一并放在下方 [url]/预载 effect 之后：它们读取 activeRef.current，
    // 必须等 [url] effect 在同一轮提交里先把 active 槽切好，否则会把「已播完的旧槽」当成 active
    // 起播（旧槽不可见地在后台重播，可见的新槽停在首帧）——这正是「暂停/换段后画面跳到首帧」的根因之一。
    // 播放期间由 requestAnimationFrame 平滑驱动时间刻度指针（直接改 DOM，不写 metadata）
    useEffect(() => {
        if (livePreview) return;
        let raf = 0;
        const tick = () => {
            // 拖动刻度期间，scrubber 会设 data-scrubbing，rAF 立即让位给拖动 seek，避免指针抖动
            const scrubberEl = videosRef.current[activeRef.current]?.closest(".minimax-canvas-workbench")?.querySelector(".minimax-ruler-scrubber");
            if (scrubberEl && scrubberEl.hasAttribute("data-scrubbing")) { raf = requestAnimationFrame(tick); return; }
            const v = videosRef.current[activeRef.current];
            if (v && !v.paused && !v.ended && v.readyState >= 1) {
                const dur = Number(v.duration || 0);
                const effectiveDur = Number.isFinite(Number(clipDuration)) && Number(clipDuration) > 0 ? Math.min(Number(clipDuration), dur || Number(clipDuration)) : dur;
                const localTime = Math.max(0, Math.min(Number(v.currentTime || 0), effectiveDur || 0));
                onPlayheadTick?.(timelineOffset + localTime);
            }
            raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
        return () => cancelAnimationFrame(raf);
    }, [playToken, timelineOffset, clipDuration, onPlayheadTick, livePreview]);
    // 当前选中 clip：加载进 active 槽（手动选中/拖动/初始）；已在 active 或 buffer 槽则跳过，避免重复重载
    useEffect(() => {
        if (!url) return;
        const a = activeRef.current;
        const i = a === 0 ? 1 : 0;
        if (loadedUrlRef.current[a] === url) return;
        // 手动切源时停掉旧槽（包括还在等数据的播放请求）。
        if (!livePreview) videosRef.current[a]?.pause();
        if (loadedUrlRef.current[i] === url) {
            activeRef.current = i;
            setActive(i);
            return;
        }
        loadedUrlRef.current[a] = url;
        setSlotSrc((cur) => { const next = [...cur] as [string, string]; next[a] = url; return next; });
    }, [url, livePreview]);
    // 预载下一段进 inactive 槽：播放当前段时后台暖缓存+解码，换段即可即时续播
    useEffect(() => {
        if (livePreview) return;
        const a = activeRef.current;
        const i = a === 0 ? 1 : 0;
        if (!nextUrl) return;
        if (loadedUrlRef.current[i] === nextUrl) return;
        loadedUrlRef.current[i] = nextUrl;
        setSlotSrc((cur) => { const next = [...cur] as [string, string]; next[i] = nextUrl; return next; });
    }, [nextUrl, active, livePreview]);
    // Hovering a timeline Clip warms only that intentional target in the inactive player slot.
    // The active video is left untouched; a click can promote the warmed slot without another fetch.
    useEffect(() => {
        if (kind !== "video" || livePreview || !preloadIntentUrl || preloadIntentUrl === url) return;
        if (lastSelectedUrlRef.current !== url) {
            lastSelectedUrlRef.current = url;
            setPreloadIntentUrl("");
            return;
        }
        const a = activeRef.current;
        const i = a === 0 ? 1 : 0;
        if (loadedUrlRef.current[a] === preloadIntentUrl || loadedUrlRef.current[i] === preloadIntentUrl) return;
        loadedUrlRef.current[i] = preloadIntentUrl;
        setSlotSrc((current) => {
            const next = [...current] as [string, string];
            next[i] = preloadIntentUrl;
            return next;
        });
    }, [preloadIntentUrl, url, kind, livePreview]);
    useEffect(() => { lastSelectedUrlRef.current = url; }, [url]);
    // playToken 由 H3Workbench 在用户真正发起播放时（playAll / 续播换段）显式递增。
    // 只看 playToken 是否变化，**不**依赖 h3PlayRequest：metadata 里的 h3PlayRequest 残留值、
    // MCP / 多端同步、StrictMode dev 模式下 useEffect 跑两次都不会触发自动播放。
    // h3PlayRequest 由本窗口 view 持有，不能用共享 metadata 触发播放。
    // ⚠️ 必须比较 playToken 的**变化**：effect 在 mount 时也会执行一次，而刚挂载的 video
    // 必然是 paused=true，只判断 v.paused 会让每次刷新页面 / 节点重新挂载都自动播放。
    const playedTokenRef = useRef(playToken);
    useEffect(() => {
        if (livePreview) return;
        if (playedTokenRef.current === playToken) return;
        playedTokenRef.current = playToken;
        userPausedRef.current = false;
        const v = videosRef.current[activeRef.current];
        if (!v) return;
        if (v.paused) void v.play().catch(() => undefined);
    }, [playToken, livePreview]);
    // 拖动刻度 seek / 换段：跳到 active 槽对应本地帧（playhead 为绝对时间，减时间轴偏移得本地帧）
    useEffect(() => {
        if (livePreview) return;
        const v = videosRef.current[activeRef.current];
        if (!v || !Number.isFinite(playhead)) return;
        const local = Math.max(0, Math.min(Number(playhead || 0) - timelineOffset, Number(v.duration || Infinity)));
        if (v.readyState >= 1 && Math.abs(v.currentTime - local) > 0.1) v.currentTime = local;
    }, [playhead, timelineOffset, livePreview]);
    // 点击播放（playToken 变化）时：先把当前帧跳到 playhead 再播放。
    // 依赖只放 [playToken]，playhead/timelineOffset 通过闭包拿最新值但不放进依赖——
    // 播放中 playhead 由 rAF 直接驱动 DOM（不回写 metadata），若也依赖 playhead，
    // 此 effect 会在每次外部 seek 后执行，把已自然前进的 currentTime 拉回上一帧造成卡顿/回跳。
    // 拖动刻度/换段导致的 seek 由上方依赖 [playhead] 的 seek effect 处理。
    useEffect(() => {
        if (livePreview) return;
        const v = videosRef.current[activeRef.current];
        if (!v) return;
        const local = Math.max(0, Math.min(Number(playhead || 0) - timelineOffset, Number(v.duration || Infinity)));
        if (v.readyState >= 1 && Math.abs(v.currentTime - local) > 0.05) v.currentTime = local;
    }, [playToken, livePreview]);
    // 支持把输出视频/图片拖到画布变成独立节点（复用 storageKey，不重新上传）
    const handleDragStart = (event: React.DragEvent<HTMLDivElement>) => {
        const payload = JSON.stringify({ url, type: kind, kind, name: name || "H3 输出", storageKey });
        event.dataTransfer.effectAllowed = "copy";
        event.dataTransfer.setData("application/x-infinite-canvas-ref", payload);
        event.dataTransfer.setData("application/json", payload);
        event.dataTransfer.setData("text/plain", payload);
    };
    if (!url) return <div ref={playerContentRef} className="minimax-player-content"><div className="minimax-player-empty">连接视频和角色参考图</div>{aspectGuide}</div>;
    if (kind === "image") return <div ref={playerContentRef} className="minimax-player-content minimax-player-image" draggable={!livePreview} onDragStart={livePreview ? undefined : handleDragStart}><img src={url} alt="H3 reference" draggable={false} onLoad={(event) => setMediaResolution({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })} />{aspectGuide}{mediaResolution ? <div className="minimax-player-resolution">{mediaResolution.width} × {mediaResolution.height}</div> : null}</div>;
    if (kind === "audio") return <div className="minimax-player-content" draggable onDragStart={handleDragStart}><div className="minimax-player-empty"><audio loop={false} ref={(node) => { videosRef.current[0] = node; }} src={url} controls preload="metadata" draggable={false} onPause={(event) => { const m = event.currentTarget; const localTime = Math.max(0, Math.min(Number(m.currentTime || 0), Number(m.duration || Infinity))); ctx.updateMetadata({ playhead: timelineOffset + localTime }); }} /></div></div>;
    // 视频：双槽交叉淡入续播。两个 video 绝对叠放，active 槽可见且有 controls，另一槽透明且不接收事件；
    // 下一段已在 inactive 槽预载就绪，ended 时切换 active 即可即时续播，无 src 重载间隙。
    // muted 用 state 而不是 JSX 静态属性：rAF tick 触发 onPlayheadTick → 父组件重渲染，
    // 如果是 <video muted /> 静态属性，React 会在每次渲染把 muted 重新置为 true，
    // 用户点原生控件取消静音下一帧又被强制回 true，体感就是"老被静音"。
    // isMuted 的 useState 已提升到组件顶部 hooks 区（见上方注释），不能放在这些 return 之后。
    return (
        <div
            ref={playerContentRef}
            className="minimax-player-content"
            onContextMenu={(event) => {
                if (kind !== "video" || livePreview) return;
                event.preventDefault();
                event.stopPropagation();
                const host = event.currentTarget.getBoundingClientRect();
                // 画布节点可能经过 transform: scale(...)。屏幕坐标必须除以缩放比例，
                // 才是菜单这个 absolute 定位元素需要的节点本地 CSS 坐标。
                const scaleX = host.width / Math.max(1, event.currentTarget.offsetWidth);
                const scaleY = host.height / Math.max(1, event.currentTarget.offsetHeight);
                const localX = (event.clientX - host.left) / (scaleX || 1);
                const localY = (event.clientY - host.top) / (scaleY || 1);
                const hostWidth = event.currentTarget.offsetWidth || host.width || 1;
                const hostHeight = event.currentTarget.offsetHeight || host.height || 1;
                const menuWidth = 220;
                const menuHeight = 166;
                setFrameMenuPosition({
                    x: Math.max(6, Math.min(localX - 6, hostWidth - menuWidth - 6)),
                    y: Math.max(6, Math.min(localY - 6, hostHeight - menuHeight - 6)),
                });
            }}
        >
            {[0, 1].map((slot) => (
                <video
                    key={slot}
                    ref={bindVideoSlots[slot]}
                    // 连播交接先切换当前 Clip，活动槽尚未提交时也不能拿掉该 Clip 的 src。
                    src={slotSrc[slot] && (slot === active || slotSrc[slot] === url || livePreview || preloadNext && Boolean(nextUrl) || preloadIntentUrl === slotSrc[slot]) ? videoSource(slotSrc[slot], retryNonce[slot]) : undefined}
                    controls={!livePreview && active === slot}
                    // 只有生成中的实时视频自动循环；普通成片仍由用户起播，播完停帧或续播下一段。
                    autoPlay={livePreview && active === slot}
                    loop={livePreview && active === slot}
                    muted={livePreview || isMuted}
                    playsInline
                    preload={livePreview || preloadNext && (slot === active || Boolean(nextUrl)) || preloadIntentUrl === slotSrc[slot] ? "auto" : slot === active ? "metadata" : "none"}
                    draggable={false}
                    style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "contain", background: "#0b0c0e", transition: "opacity .15s ease", opacity: active === slot ? 1 : 0, pointerEvents: active === slot ? "auto" : "none" }}
                    onLoadedMetadata={(event) => {
                        const expected = videoSource(slotSrc[slot], retryNonce[slot]);
                        const actual = event.currentTarget.currentSrc || event.currentTarget.src;
                        if (actual && expected && actual !== new URL(expected, document.baseURI).href) return;
                        // 临时预览从头播放，不使用成片时间轴；普通成片的 buffer 槽仍固定在 0。
                        const local = !livePreview && slot === active ? Math.max(0, Math.min(playheadRef.current - timelineOffset, Number(event.currentTarget.duration || Infinity))) : 0;
                        if (Math.abs(event.currentTarget.currentTime - local) > 0.1) event.currentTarget.currentTime = local;
                        if (livePreview && slot === activeRef.current) void event.currentTarget.play().catch(() => undefined);
                        if (slot === activeRef.current && fullscreenContinuationRef.current === slotSrc[slot]) {
                            fullscreenContinuationRef.current = null;
                            void event.currentTarget.play().catch(() => undefined);
                        }
                        loadedUrlRef.current[slot] = slotSrc[slot];
                        setLoadFailed((current) => {
                            if (!current[slot]) return current;
                            const next = [...current] as [boolean, boolean];
                            next[slot] = false;
                            return next;
                        });
                        // 下一段的高清预加载不能覆盖当前一采的尺寸标注。
                        const source = resultUrl(slotSrc[slot]);
                        if (slot === activeRef.current && source && event.currentTarget.currentSrc === new URL(source, document.baseURI).href && event.currentTarget.videoWidth && event.currentTarget.videoHeight) setMediaResolution({ width: event.currentTarget.videoWidth, height: event.currentTarget.videoHeight });
                    }}
                    onVolumeChange={(event) => {
                        // 用户点了原生控件的音量 / 静音：把 React 状态同步过来，
                        // 下一帧 rAF tick 触发重渲染时不会把 muted 又强制改回去。
                        const next = Boolean(event.currentTarget.muted);
                        if (next !== isMuted) setIsMuted(next);
                    }}
                    onError={(event) => {
                        const media = event.currentTarget;
                        const expected = videoSource(slotSrc[slot], retryNonce[slot]);
                        const actual = media.currentSrc || media.src;
                        if (actual && expected && actual !== new URL(expected, document.baseURI).href) return;
                        if (loadedUrlRef.current[slot] === slotSrc[slot]) loadedUrlRef.current[slot] = null;
                        if (loadAttemptsRef.current[slot] === 0) {
                            loadAttemptsRef.current[slot] = 1;
                            setRetryNonce((current) => {
                                const next = [...current] as [number, number];
                                next[slot] += 1;
                                return next;
                            });
                        } else {
                            if (slot === activeRef.current && playbackAllRef.current) ctx.updateMetadata({ h3PlaybackAll: false });
                            setLoadFailed((current) => {
                                if (current[slot]) return current;
                                const next = [...current] as [boolean, boolean];
                                next[slot] = true;
                                return next;
                            });
                        }
                    }}
                    onPause={(event) => {
                        if (livePreview || slot !== activeRef.current) return;
                        const m = event.currentTarget;
                        const expected = videoSource(url, retryNonce[slot]);
                        if (expected && m.currentSrc && m.currentSrc !== new URL(expected, document.baseURI).href) return;
                        // 自然播完也会触发 pause，不算「用户暂停」；只有未到末尾的 pause 才冻结换段。
                        if (!m.ended) userPausedRef.current = true;
                        const localTime = Math.max(0, Math.min(Number(m.currentTime || 0), Number(m.duration || Infinity)));
                        ctx.updateMetadata({ playhead: timelineOffset + localTime });
                    }}
                    onPlay={() => { if (slot === activeRef.current) userPausedRef.current = false; }}
                />
            ))}
            {loadFailed[active] ? <div className="minimax-player-load-error" role="alert"><span>视频加载失败</span><button type="button" onClick={() => {
                loadAttemptsRef.current[active] = 0;
                setLoadFailed((current) => { const next = [...current] as [boolean, boolean]; next[active] = false; return next; });
                setRetryNonce((current) => { const next = [...current] as [number, number]; next[active] += 1; return next; });
            }}>重试加载</button></div> : null}
            {aspectGuide}
            {/* 视频输出的分辨率已移到时间线 Clip 卡片的 "Clip N" 上方，这里不再叠一个小角标；
                mediaResolution 仍用于画幅辅助框（frameRatio），不要从这个组件删掉。 */}
            {frameMenuPosition ? <div ref={frameMenuRef} className="minimax-frame-menu" role="menu" style={{ left: frameMenuPosition.x, top: frameMenuPosition.y }}>
                {storyboardFrameTimes.length ? <button type="button" role="menuitem" onClick={() => {
                    const video = videosRef.current[activeRef.current];
                    window.dispatchEvent(new CustomEvent("minimax-h3-quick-storyboard-capture", { detail: { nodeId: ctx.node.id, url, storageKey, name: name || "H3 视频", duration: Number(video?.duration || clipDuration || 0), times: storyboardFrameTimes } }));
                    setFrameMenuPosition(null);
                }}>截取全部分镜首帧到快速分镜</button> : null}
                <button type="button" role="menuitem" onClick={() => void captureFrameToStoryboard("first")}>首帧截取到分镜板</button>
                <button type="button" role="menuitem" onClick={() => void captureFrameToStoryboard("last")}>尾帧截取到分镜板</button>
                <button type="button" role="menuitem" onClick={() => void captureFrameToStoryboard("current")}>当前帧截取到分镜板</button>
                <button type="button" role="menuitem" onClick={() => void captureVideoFrame("current")}>截取当前帧</button>
                <button type="button" role="menuitem" onClick={() => void captureVideoFrame("last")}>截取尾帧</button>
                <button type="button" role="menuitem" onClick={() => void captureVideoFrame("first")}>截取首帧</button>
            </div> : null}
        </div>
    );
}
