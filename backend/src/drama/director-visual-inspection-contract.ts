import {z} from "zod";
import {directorVisualInspectionInput} from "@basketikun/canvas-agent/drama/director-review-api";
export {directorVisualInspectionInput};
export const directorVisualObservationSchema=z.object({
    verdict:z.enum(["consistent_in_samples","possible_mismatch","uncertain"]),
    observations:z.array(z.object({sampleIndex:z.number().int().nonnegative(),referenceIndex:z.number().int().positive().nullable(),
        note:z.string().trim().min(1).max(500)}).strict()).max(20),
    limitations:z.array(z.string().max(400)).min(1).max(12),
}).strict();
export const visualInspectionReceipt=z.object({version:z.literal(1),basis:directorVisualInspectionInput.shape.basis,model:z.string(),inspectedAt:z.string(),
    source:z.literal("model_sample_observation"),sampleTimesMs:z.array(z.number().int().nonnegative()),referenceCount:z.number().int().nonnegative(),
    referenceEvidence:z.array(z.object({
        referenceIndex:z.number().int().positive(),source:z.enum(["current","historical","both"]),
        currentOrdinal:z.number().int().positive().optional(),historicalOrdinal:z.number().int().positive().optional(),
        storageKey:z.string(),sha256:z.string(),role:z.string(),usage:z.string(),purposes:z.array(z.string()),subjectId:z.string().nullable(),
    }).strict()).optional(),
    observation:directorVisualObservationSchema}).strict();
export type DirectorVisualInspectionReceipt=z.infer<typeof visualInspectionReceipt>;
