import { request } from "./backend-api";
import type { CutEvidenceRow } from "../pages/drama-studio/studio-cutpoint";

/** Read only the next Clip's node; large H3 nodes may span multiple pages. */
export async function readStudioCutReceipt(projectId: string, nodeId: string, segmentId: string, signal: AbortSignal) {
    let offset = 0;
    while (true) {
        const query = new URLSearchParams({ nodeId, offset: String(offset) });
        const page = await request<{ rows: CutEvidenceRow[]; truncated: boolean; nextOffset?: number }>(
            "GET", `/canvas/projects/${encodeURIComponent(projectId)}/h3-diagnose?${query}`, undefined, { signal });
        const row = page.rows.find(item => item.nodeId === nodeId && item.segmentId === segmentId);
        if (row || !page.truncated || !page.nextOffset || page.nextOffset <= offset) return row ?? null;
        offset = page.nextOffset;
    }
}
