import { CanvasEngineClient, EngineRequestError, type EngineModelInfo } from "../canvas/engine-client.js";
import { resolveVideoEngineTarget } from "../canvas/workflow-revision-pin.js";
import { resolveConfiguredVideoModel } from "../canvas/model-video-capability.js";

/** H3 graph contract. Neither an Omni catalog nor Tela's array field is a fixed slot count. */
export const H3_IMAGE_LIMIT = 9;
export type ReferenceBudgetEvidence = { limit?: number; model: string; status: "verified" | "dynamic" | "unverified"; workflow?: string; revision?: string };

export function fixedImageCapacity(info: EngineModelInfo): number | undefined {
    if (info.dynamicRouting || info.driver === "tela" || info.capability !== "video" || !info.reportedMediaSlots?.images) return;
    const slots = info.mediaInputs.images;
    if (!Array.isArray(slots) || !slots.every(id => typeof id === "string" && id.trim()) || new Set(slots).size !== slots.length) return;
    return Math.min(H3_IMAGE_LIMIT, slots.length);
}

/** Read-only model lookup by reference scenario (all >=2 are one route).
 * Never call a generation endpoint, route LLM, or interpret an inaccessible catalog as zero slots. */
export async function lookupReferenceBudget(aiConfig: unknown, selectedModel: string, referenceCount = 2): Promise<ReferenceBudgetEvidence> {
    const model = resolveConfiguredVideoModel(aiConfig, selectedModel);
    const target = resolveVideoEngineTarget(aiConfig, model);
    if (!target) return {model,status:"unverified"};
    const client = new CanvasEngineClient(target.baseUrl,target.token,3500);
    try {
        const info = await client.modelInfo(target.model,{referenceCount:Math.min(2,Math.max(0,referenceCount))});
        const limit = fixedImageCapacity(info);
        if (limit !== undefined) return {model,status:"verified",limit,workflow:info.id,revision:info.workflowRevision};
        return {model,status:info.dynamicRouting?"dynamic":"unverified"};
    } catch(error) {
        if (error instanceof EngineRequestError && error.code === "workflow_revision_unavailable") return {model,status:"dynamic"};
        return {model,status:"unverified"};
    }
}

/** User cap and H3 fixed ceiling count the tail frame too; never delete a required picture. */
export function ordinaryReferenceBudget(evidence: ReferenceBudgetEvidence | undefined, userCap: unknown, tail: boolean) {
    const cap = typeof userCap === "number" && Number.isFinite(userCap) && userCap >= 1 ? Math.floor(userCap) : H3_IMAGE_LIMIT;
    const verified = evidence?.status === "verified" && Number.isInteger(evidence.limit) && evidence.limit! >= 0 ? evidence.limit! : H3_IMAGE_LIMIT;
    return Math.max(0,Math.min(H3_IMAGE_LIMIT,cap,verified)-(tail?1:0));
}
