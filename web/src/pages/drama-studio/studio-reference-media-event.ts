import { compileReferenceSubmission, inferReferenceMediaType, referenceBindingsOf } from "@basketikun/canvas-agent/reference-contract";
import { applyBackendCanvasDelta, type CanvasDeltaProject } from "@/lib/canvas/canvas-delta";
import { studioLiveClipIndex } from "./studio-live-clips";

type Row = Record<string, unknown>;
const object = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const mediaNodeOp = (op: Row) => op.type === "add_node" || op.type === "delete_node" || op.type === "update_node"
    && (Boolean(op.metadata) || Array.isArray(op.metadataDelete) || Boolean(object(op.patch).metadata));
const catalogOp = (op: Row) => op.type === "upsert_reference_asset" || op.type === "delete_reference_asset"
    || op.type === "update_project" && Object.hasOwn(object(op.patch), "referenceCatalog");

/** An actual effective image change can invalidate one open episode's projection.
 * Never fetch the full drama or treat an optimistic node edit as a commit. */
export function projectStudioReferenceMediaEvent(
    canvas: (CanvasDeltaProject & { id?: string }) | null | undefined,
    canvasId: string, episodeId: string, draft: Row | undefined, rawEvent: unknown,
): CanvasDeltaProject | undefined {
    const event = object(rawEvent);
    if (!canvas || event.type !== "canvas.updated" || event.entityId !== canvasId
        || Number(event.revision || 0) <= Number(canvas.revision || 0)) return;
    const payload = object(event.payload);
    const ops = Array.isArray(payload.operations) ? payload.operations.map(object) : undefined;
    const isSnapshot = Array.isArray(payload.nodes) && Array.isArray(payload.connections) && payload.id === canvasId;
    if (!isSnapshot && !ops?.some(op => mediaNodeOp(op) || catalogOp(op))) return;
    const catalog = new Map((canvas.referenceCatalog || []).map(asset => [asset.id, asset.sourceNodeId]));
    const sources = new Set<unknown>();
    const assets = new Set<unknown>();
    const watched = new Map<Row, Set<string>>();
    for (const { clip } of studioLiveClipIndex(canvas.nodes, episodeId, draft).byTarget.values()) {
        for (const ref of referenceBindingsOf(clip).bindings) {
            if (!ref.enabled || ref.mediaBinding === "fixed_archive" || ref.groupId
                || inferReferenceMediaType(ref) !== "image") continue;
            const source = ref.sourceNodeId || catalog.get(ref.assetId);
            if (source) sources.add(source);
            if (ref.assetId) assets.add(ref.assetId);
            const ids = watched.get(clip) || new Set<string>();
            ids.add(ref.id);
            watched.set(clip, ids);
        }
    }
    if (!watched.size) return;
    if (ops && !ops.some(op => {
        if (mediaNodeOp(op)) {
            const ids = Array.isArray(op.ids) ? op.ids : [op.id];
            return ids.some(id => sources.has(id));
        }
        if (!catalogOp(op)) return;
        return op.type === "update_project" || assets.has(object(op.asset).id || op.assetId);
    })) return;
    const next = isSnapshot ? payload as unknown as CanvasDeltaProject : applyBackendCanvasDelta(canvas, ops!, Number(event.revision));
    const signature = (project: Row, clip: Row, ids: Set<string>) => JSON.stringify(
        compileReferenceSubmission(project, clip).references.filter(ref => ids.has(ref.id))
            .map(ref => [ref.id, ref.mediaType, ref.storageKey || ref.url]));
    for (const [clip, ids] of watched) {
        try { if (signature(canvas, clip, ids) !== signature(next, clip, ids)) return next; }
        catch { /* Malformed historical inputs should not invalidate unrelated views. */ }
    }
}
