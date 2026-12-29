import {z} from "zod";
export const directorVisualInspectionInput=z.object({
    targetId:z.string().trim().min(1).max(256),basis:z.string().regex(/^[a-f0-9]{64}$/),model:z.string().trim().min(1).max(1024),
}).strict();
export const directorVisualObservationSchema=z.object({
    verdict:z.enum(["consistent_in_samples","possible_mismatch","uncertain"]),
    observations:z.array(z.object({sampleIndex:z.number().int().nonnegative(),referenceIndex:z.number().int().positive().nullable(),
        note:z.string().trim().min(1).max(500)}).strict()).max(20),
    limitations:z.array(z.string().max(400)).min(1).max(12),
}).strict();
export const visualInspectionReceipt=z.object({version:z.literal(1),basis:directorVisualInspectionInput.shape.basis,model:z.string(),inspectedAt:z.string(),
    source:z.literal("model_sample_observation"),sampleTimesMs:z.array(z.number().int().nonnegative()),referenceCount:z.number().int().positive(),
    observation:directorVisualObservationSchema}).strict();
export type DirectorVisualInspectionReceipt=z.infer<typeof visualInspectionReceipt>;
