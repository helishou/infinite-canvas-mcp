import { useEffect, useRef } from "@infinite-canvas/plugin-sdk";
import type { CanvasNodeContext } from "@infinite-canvas/plugin-sdk";
import { useH3RunEvents } from "../hooks/useH3RunEvents";
import { segmentsFor } from "../hooks/useH3Segments";
import { clipRuntimeState } from "../services/h3-clip-runtime";
import { refsForSegment } from "../services/h3-data";
import { message } from "antd";

/**
 * H3 节点只剩「自选视频模型」这一条执行链：提交仍是 h3-run（保留分段/续写/二采确认的外壳），
 * 实际每个 Clip 由所选视频模型执行，默认是执行引擎的「H3 展开流」。
 */

export function H3Runner({ ctx }: { ctx: CanvasNodeContext }) {
    const runInFlight = useRef<Set<string>>(new Set());
    const segments = segmentsFor(ctx.node.metadata || {});
    const selected = segments.find((segment) => segment.id === String(ctx.node.metadata?.selectedSegmentId || "")) || segments[0];
    const selectedRuntime = clipRuntimeState(selected);
    useEffect(() => {
        const taskId = selectedRuntime.taskId;
        const segmentId = selected?.id;
        const expectedChild = selectedRuntime.childTaskId;
        if (!taskId || !segmentId || !expectedChild || expectedChild === taskId || selectedRuntime.status !== "loading") return;
        // The parent detail already resolves its exact current child. Poll once,
        // never follow a sibling child or query a second preview endpoint.
        const identity = { projectId: ctx.projectId, nodeId: ctx.node.id, segmentId, parentTaskId: taskId, sourceTaskId: expectedChild };
        const emitPreview = (frame: { dataUrl: string; mime?: string; step?: number; total?: number; promptId?: string } | null) => {
            if (!stopped && typeof window !== "undefined") window.dispatchEvent(new CustomEvent("minimax-h3-preview", { detail: { ...identity, url: frame?.dataUrl || "", mime: frame?.mime, promptId: frame?.promptId, step: frame?.step, total: frame?.total } }));
        };
        let stopped = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const poll = async () => {
            try {
                const parent = await ctx.ai.getCanvasH3Task(taskId);
                if (stopped) return;
                if (["awaiting_confirmation", "succeeded", "failed", "cancelled"].includes(parent.status)) {
                    emitPreview(null);
                    return;
                }
                const frame = parent.preview;
                if (parent.id === taskId && parent.result?.currentChildTaskId === expectedChild && frame?.dataUrl
                    && frame.sourceTaskId === expectedChild && frame.parentTaskId === taskId
                    && frame.projectId === ctx.projectId && frame.canvasNodeId === ctx.node.id && frame.segmentId === segmentId) {
                    emitPreview(frame);
                } else {
                    // Preview disabled, pending first frame, or parent advanced
                    // to another Clip: reveal the selected archived take again.
                    emitPreview(null);
                }
            } catch { /* Backend SSE 负责状态；短暂查询失败只跳过本轮预览。 */ }
            if (!stopped) timer = setTimeout(() => void poll(), 1500);
        };
        void poll();
        return () => { stopped = true; if (timer) clearTimeout(timer); };
    }, [ctx.projectId, ctx.node.id, selected?.id, selectedRuntime.taskId, selectedRuntime.childTaskId, selectedRuntime.status]);

    const run = async (runFromCurrent = false, forceRegenerate = false, requestedSegmentId?: string) => {
        const initialMetadata = ctx.getNode(ctx.node.id)?.metadata || ctx.node.metadata || {};
        const initialSegments = segmentsFor(initialMetadata);
        const segmentId = String(requestedSegmentId || initialMetadata.selectedSegmentId || initialSegments[0]?.id || "");
        const clipNumber = initialSegments.findIndex((segment) => segment.id === segmentId) + 1;
        if (!segmentId || runInFlight.current.has(segmentId)) return;
        runInFlight.current.add(segmentId);
        try {
            const metadata = initialMetadata;
            const segments = segmentsFor(metadata);
            const selected = segments.find((segment) => segment.id === String(requestedSegmentId || metadata.selectedSegmentId || "")) || segments[0];
            const state = clipRuntimeState(selected);
            if (state.status === "awaiting_confirmation") return;
            if (!segments.length) throw new Error("当前节点没有可生成的 Clip");
            const selectedId = String(selected?.id || metadata.selectedSegmentId || "");
            if (!selectedId) throw new Error("当前节点没有可定位的 Clip");
            if (selected?.audioDrive === true) {
                const audioRefs = refsForSegment(selected).filter((ref) => ref.type === "audio" && ref.enabled !== false);
                if (!audioRefs.some((ref) => ref.bindingId === selected.audioDriveFile)) {
                    throw new Error(audioRefs.length ? "请先在“驱动音频”中选择当前 Clip 的参考音频" : "请先为当前 Clip 添加参考音频，再选择驱动音频");
                }
            }
            // The host's runCanvasGeneration path flushes the canvas before submitting this H3 command.
            if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("minimax-h3:submit-pending", { detail: { nodeId: ctx.node.id, segmentId: selectedId, pending: true } }));
            // 提交 h3-run：后端按 Clip 的自选视频模型执行（默认 engine-local::H3 展开流）。
            await ctx.ai.runCanvasGeneration({ mode: "video", operation: "h3-run", projectId: ctx.projectId, nodeId: ctx.node.id, segmentId: selectedId, runFromCurrent, forceRegenerate });
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            const readable = clipNumber > 0
                ? detail.replaceAll(`H3 Clip ${segmentId}`, `Clip ${clipNumber}`).replaceAll(segmentId, `Clip ${clipNumber}`)
                : detail;
            message.error(!runFromCurrent && clipNumber > 0 && !/\bClip\s+\d+\b/iu.test(readable) ? `Clip ${clipNumber}：${readable}` : readable);
        } finally {
            if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("minimax-h3:submit-pending", { detail: { nodeId: ctx.node.id, segmentId, pending: false } }));
            runInFlight.current.delete(segmentId);
        }
    };

    useH3RunEvents(ctx, run);
    return null;
}
