import {z} from "zod";
const id=z.string().trim().min(1).max(256);
const basis=z.string().regex(/^[a-f0-9]{64}$/);
export const directorVisualReviewInput=z.object({targetId:id,basis,decision:z.enum(["consistent","needs_repair","uncertain"]),note:z.string().trim().min(1).max(2000),operationId:z.string().trim().min(1).max(128)}).strict();
export const directorVisualInspectionInput=z.object({targetId:id,basis,model:z.string().trim().min(1).max(1024)}).strict();
export const directorVisualRepairInput=z.object({episodeId:id,targetId:id,basis,editOperationId:id.optional()}).strict();
export const directorVisualRepairEditInput=z.object({targetId:id,basis,prompt:z.string().trim().min(1).max(100000),operationId:id}).strict();
export const directorReviewPath=(episodeId:string,action:"director-prompt-audit"|"director-visual-review"|"director-visual-inspection"|"director-visual-repair-edit")=>"/drama/episodes/"+encodeURIComponent(episodeId)+"/production/"+action;
export const directorVisualRepairPath=(dramaId?:string)=>"/drama/"+(dramaId===undefined?":dramaId":encodeURIComponent(dramaId))+"/pipeline/segments/visual-repair";
