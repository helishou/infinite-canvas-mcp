import { nanoid } from "nanoid";
import { BackendApiError, fetchBackendProject, request } from "@/services/backend-api";

type Input = { projectId: string; nodeId: string; storageKey: string; assetId?: string; imageId: string };
type Adoption = { ok: true; projectId: string; nodeId: string; storageKey: string; canvasRevision: number; projectionPending?: true; currentSelectionChanged?: true; recoveredByRead?: true };

export function currentSharedImage(node?: { type?: string; metadata?: Record<string, any> }) {
    const m = node?.metadata || {};
    const image = node?.type === "character" ? m.characterImages?.[m.characterPrimaryIndex || 0] || m.characterImages?.[0]
        : node?.type === "scene" ? m.sceneImage : node?.type === "prop" ? m.propImage : undefined;
    return String(image?.storageKey || m.storageKey || "");
}

export class AdoptionOutcomeUnknown extends Error {}

// Each deliberate adoption is its own intent: restoring A after B cannot replay A's old receipt.
export async function adoptSharedImage(input: Input): Promise<Adoption> {
    const body = { ...input, operationId: `studio-adopt:${nanoid()}` };
    try {
        const result = await request<Adoption>("POST", "/drama/pipeline/assets/adopt-shared-image", body);
        if (result.ok !== true || result.projectId !== input.projectId || result.nodeId !== input.nodeId ||
            result.storageKey !== input.storageKey || !Number.isSafeInteger(result.canvasRevision))
            throw new AdoptionOutcomeUnknown();
        return result;
    } catch (error) {
        if (error instanceof BackendApiError && error.status > 0 && error.status < 500 && !error.details.outcomeUnknown) throw error;
        // A lost POST reply does not prove adoption failed. Read from canonical storage, never resubmit.
        try {
            const { project } = await fetchBackendProject(input.projectId);
            const node = Array.isArray(project.nodes) && project.nodes.find(n => n?.id === input.nodeId);
            if (project.id === input.projectId && node && currentSharedImage(node) === input.storageKey &&
                    Number.isSafeInteger(project.revision))
                return { ok:true, projectId:input.projectId, nodeId:input.nodeId, storageKey:input.storageKey,
                    canvasRevision:Number(project.revision), recoveredByRead:true };
        } catch { /* Unknown write contract; do not call this a failure. */ }
        throw new AdoptionOutcomeUnknown();
    }
}
