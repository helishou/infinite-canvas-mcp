/** Only server-confirmed, complete project snapshots cross this boundary.
 * The canvas store never subscribes: this channel cannot replay a canvas write. */
export const CANVAS_CONFIRMED_PROJECT_EVENT = "canvas:project-committed";

type ConfirmedCanvasProject = {
    id: string;
    revision?: number;
    summary?: unknown;
    nodes: unknown[];
    connections: unknown[];
};

export function confirmedCanvasProjectDetail(project: ConfirmedCanvasProject) {
    if (!project.id || project.summary || !Number.isSafeInteger(project.revision) || Number(project.revision) < 0
        || !Array.isArray(project.nodes) || !Array.isArray(project.connections)) return;
    return { type: "canvas.updated", entityId: project.id, revision: Number(project.revision), payload: project };
}

export function announceConfirmedCanvasProject(project: ConfirmedCanvasProject) {
    if (typeof window === "undefined") return;
    const detail = confirmedCanvasProjectDetail(project);
    if (detail) window.dispatchEvent(new CustomEvent(CANVAS_CONFIRMED_PROJECT_EVENT, { detail }));
}
