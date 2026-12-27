import { z } from "zod";
const id = z.string().min(1);
const revision = z.number().int().nonnegative();
export const WORK_ASSET_IMPORT_ROUTE = "/drama/projects/:dramaId/import-work-assets";
export const workAssetImportPath = (dramaId: string) => WORK_ASSET_IMPORT_ROUTE.replace(":dramaId", encodeURIComponent(dramaId));
export const workAssetReplacementSchema = z.object({
    targetNodeId: id, sourceAssetId: id, targetAssetId: id,
    sourceIdentityRevision: revision, sourceRevision: revision,
    targetIdentityRevision: revision, targetSourceRevision: revision,
    confirmed: z.literal(true),
}).strict();
export const workAssetItemSchema = z.object({
    sourceNodeId: id, kind: z.enum(["character", "scene", "prop"]), name: id,
    description: z.string().optional(), aliases: z.array(z.string()).optional(),
    storageKeys: z.array(z.string()), independent: z.boolean().optional(),
    replacement: workAssetReplacementSchema.optional(),
});
export const workAssetImportSchema = z.object({
    sourceDramaId: id, assets: z.array(workAssetItemSchema).min(1),
    matchByName: z.boolean().optional(), replaceExisting: z.boolean().optional(),
    previewOnly: z.boolean().optional(),
});
export type ImportWorkReplacement = z.infer<typeof workAssetReplacementSchema>;
export type ImportWorkAsset = z.infer<typeof workAssetItemSchema>;
export type ImportWorkAssetsInput = z.infer<typeof workAssetImportSchema>;
export type ImportWorkCandidate = {
    sourceNodeId: string; kind: ImportWorkAsset["kind"]; name: string;
    sourceAssetId: string; sourceIdentityRevision: number; sourceRevision: number;
    targets: Array<{ targetNodeId: string; name: string; assetId: string; targetIdentityRevision: number;
        targetSourceRevision: number; storageKey?: string; selectable: boolean; reason?: string }>;
};
export type ImportWorkAssetsResult = {
    ok: true; imported: number; replaced: number; skipped: Array<{ item: string; reason: string }>;
    skippedCount: number; candidates: ImportWorkCandidate[]; nodes: Array<{ nodeId: string; kind: string; name: string }>;
};
