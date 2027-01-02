import { CanvasEngineClient, EngineRequestError, type EngineModelInfo } from "../canvas/engine-client.js";
import { resolveVideoEngineTarget } from "../canvas/workflow-revision-pin.js";
import { resolveConfiguredVideoModel } from "../canvas/model-video-capability.js";

/** H3 graph contract. Neither an Omni catalog nor Tela's array field is a fixed slot count. */
export const H3_IMAGE_LIMIT = 9;
export type ReferenceBudgetEvidence = { limit?: number; model: string; status: "verified" | "dynamic" | "unverified"; workflow?: string; revision?: string; dynamicCandidateCount?: number };

export function fixedImageCapacity(info: EngineModelInfo): number | undefined {
    if (info.dynamicRouting || info.driver === "tela" || info.capability !== "video" || !info.reportedMediaSlots?.images) return;
    const slots = info.mediaInputs.images;
    if (!Array.isArray(slots) || !slots.every(id => typeof id === "string" && id.trim()) || new Set(slots).size !== slots.length) return;
    return Math.min(H3_IMAGE_LIMIT, slots.length);
}

/** Verify the complete union proof, never infer a capacity from a catalog,
 * selected default, or a partial list of known candidates. */
export function dynamicImageCapacity(body: unknown, requestedModel: string): { limit: number; dynamicCandidateCount: number } | undefined {
    const row = body as Record<string, any> | null;
    const name = requestedModel.includes("::") ? requestedModel.split("::").slice(1).join("::") : requestedModel;
    if (!row || row.id !== name || row.requested_model !== name || row.routing_mode !== "llm" || row.workflow_capability_provisional !== true) return;
    const proof = row.omni_reference_budget;
    if (!proof || proof.version !== 1 || proof.scope !== "enabled_candidates_total_image_upper_bound" || proof.status !== "verified") return;
    const candidates: unknown[] = proof.candidates;
    if (!Array.isArray(candidates) || !candidates.length) return;
    const workflows = new Set<string>();
    const bounds: number[] = [];
    for (const value of candidates) {
        const c = value as Record<string, any> | null;
        if (!c || c.status !== "verified" || typeof c.workflow !== "string" || !c.workflow.trim()
            || workflows.has(c.workflow) || !Number.isSafeInteger(c.max_images) || c.max_images < 0) return;
        workflows.add(c.workflow);
        bounds.push(c.max_images);
    }
    const max = Math.max(...bounds);
    if (max !== proof.max_images) return;
    return { limit: Math.min(H3_IMAGE_LIMIT, max), dynamicCandidateCount: candidates.length };
}

/** Read-only model lookup by reference scenario (all >=2 are one route).
 * Never call a generation endpoint, route LLM, or interpret an inaccessible catalog as zero slots. */
export async function lookupReferenceBudget(aiConfig: unknown, selectedModel: string, referenceCount = 2): Promise<ReferenceBudgetEvidence> {
    const model = resolveConfiguredVideoModel(aiConfig, selectedModel);
    const target = resolveVideoEngineTarget(aiConfig, model);
    if (!target) return {model,status:"unverified"};
    const client = new CanvasEngineClient(target.baseUrl,target.token,3500);
    const dynamic = async (): Promise<ReferenceBudgetEvidence> => {
        try {
            const bound = dynamicImageCapacity(await client.omniReferenceBudget(target.model), target.model);
            return bound ? {model,status:"verified",...bound} : {model,status:"dynamic"};
        } catch { return {model,status:"dynamic"}; }
    };
    try {
        const info = await client.modelInfo(target.model,{referenceCount:Math.min(2,Math.max(0,referenceCount))});
        const limit = fixedImageCapacity(info);
        if (limit !== undefined) return {model,status:"verified",limit,workflow:info.id,revision:info.workflowRevision};
        return info.dynamicRouting ? dynamic() : {model,status:"unverified"};
    } catch(error) {
        if (error instanceof EngineRequestError && error.code === "workflow_revision_unavailable") return dynamic();
        return {model,status:"unverified"};
    }
}

/** User cap and H3 fixed ceiling count the tail frame too; never delete a required picture. */
export function ordinaryReferenceBudget(evidence: ReferenceBudgetEvidence | undefined, userCap: unknown, tail: boolean) {
    const cap = typeof userCap === "number" && Number.isFinite(userCap) && userCap >= 1 ? Math.floor(userCap) : H3_IMAGE_LIMIT;
    const verified = evidence?.status === "verified" && Number.isInteger(evidence.limit) && evidence.limit! >= 0 ? evidence.limit! : H3_IMAGE_LIMIT;
    return Math.max(0,Math.min(H3_IMAGE_LIMIT,cap,verified)-(tail?1:0));
}
