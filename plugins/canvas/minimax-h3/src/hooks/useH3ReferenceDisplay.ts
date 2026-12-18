import { useEffect, useMemo, useRef, useState } from "@infinite-canvas/plugin-sdk";
import type { CanvasNodeContext, CanvasReferenceAsset } from "@infinite-canvas/plugin-sdk";
import type { H3Ref, H3Segment } from "../types";
import { effectiveImageDisplay, editableImageDisplayBinding } from "../services/h3-data";

/** Read-only media overlay. Keep authored slots, numbers, and writeback data untouched. */
export function useH3ReferenceDisplay(ctx: CanvasNodeContext, segments: H3Segment[]) {
    const ctxRef = useRef(ctx);
    ctxRef.current = ctx;
    const [catalog, setCatalog] = useState<CanvasReferenceAsset[]>([]);
    const [graphRevision, setGraphRevision] = useState(0);
    const dynamicBindings = useMemo(() => segments.flatMap(segment => (segment.referenceBindings || []).filter(editableImageDisplayBinding)), [segments]);
    const active = dynamicBindings.length > 0;
    const sources = useMemo(() => {
        const catalogNodes = new Map(catalog.map(asset => [asset.id, asset.sourceNodeId]));
        return new Set(dynamicBindings.map(ref => ref.sourceNodeId || catalogNodes.get(ref.assetId)).filter(Boolean));
    }, [dynamicBindings, catalog]);
    const sourcesRef = useRef(sources);
    sourcesRef.current = sources;
    useEffect(() => {
        if (!active) return;
        let request = 0;
        const read = () => {
            const generation = ++request;
            void ctxRef.current.references?.list?.().then(assets => {
                if (generation === request) setCatalog(assets);
            }).catch(() => { /* The current graph and stored refs remain usable offline. */ });
        };
        const refresh = (event: Event) => {
            const detail = (event as CustomEvent<{ canvasId?: string }>).detail;
            if (!detail?.canvasId || detail.canvasId === ctx.projectId) read();
        };
        const onNodes = (event: unknown) => {
            const update = event as { projectId?: string; nodeIds?: string[] } | undefined;
            if (update?.projectId === ctx.projectId && update.nodeIds?.some(id => sourcesRef.current.has(id))) {
                setGraphRevision(previous => previous + 1);
            }
        };
        const stop = ctxRef.current.on("canvas:node-metadata-updated", onNodes);
        read();
        window.addEventListener("focus", read);
        window.addEventListener("drama-production:refresh-storyboard-track", refresh);
        return () => {
            request++;
            stop?.();
            window.removeEventListener("focus", read);
            window.removeEventListener("drama-production:refresh-storyboard-track", refresh);
        };
    }, [active, ctx.projectId, ctx.node.id]);
    return useMemo(() => {
        const project = { nodes: ctxRef.current.getNodes(), referenceCatalog: catalog };
        const bySegment = new Map<H3Segment, ReturnType<typeof effectiveImageDisplay>>();
        return (segment: H3Segment, ref: H3Ref) => {
            if (ref.type !== "image" || !ref.bindingId || !active) return ref;
            if (!bySegment.has(segment)) bySegment.set(segment, effectiveImageDisplay(project, segment));
            const image = bySegment.get(segment)?.get(ref.bindingId);
            return image ? { ...ref, ...image } : ref;
        };
    }, [active, segments, graphRevision, catalog, ctx.projectId, ctx.node.id]);
}
