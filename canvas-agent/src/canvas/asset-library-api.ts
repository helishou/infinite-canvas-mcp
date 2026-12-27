import { z } from "zod";

export const ASSET_LIBRARY_PATH = "/canvas/assets";
export const ASSET_LIBRARY_ITEM_ROUTE = `${ASSET_LIBRARY_PATH}/:id` as const;
export const ASSET_LIBRARY_BATCH_PATH = `${ASSET_LIBRARY_PATH}/mcp-upsert-batch` as const;
export const ASSET_LIBRARY_FOLDERS_PATH = `${ASSET_LIBRARY_PATH}/folders` as const;
export const assetScopeSchema = z.object({
    kind: z.string().min(1).optional().describe("素材类型，如 character、scene、prop、text、image、video、audio；all=全部"),
    folderId: z.string().min(1).optional(),
    dramaId: z.string().min(1).optional(),
});
export const assetPageSchema = assetScopeSchema.extend({
    keyword: z.string().optional(),
    page: z.number().int().positive().optional(),
    pageSize: z.number().int().positive().optional(),
});
export type AssetScope = z.infer<typeof assetScopeSchema>;
export type AssetPage = z.infer<typeof assetPageSchema>;
export const assetLibraryPath = (options: AssetPage = {}, view: "full" | "summary" = "full") => {
    const query = new URLSearchParams();
    if (view === "summary") query.set("view", view);
    for (const key of ["kind", "folderId", "dramaId", "keyword", "page", "pageSize"] as const) {
        const value = options[key];
        if (value !== undefined && value !== "") query.set(key, String(value));
    }
    return ASSET_LIBRARY_PATH + (query.size ? "?" + query : "");
};
export const assetLibraryItemPath = (id: string, source?: { sourceProjectId: string; sourceNodeId: string }) =>
    ASSET_LIBRARY_PATH + "/" + encodeURIComponent(id) + (source ? "?" + new URLSearchParams(source) : "");
export const assetLibraryFolderPath = (id: string) => ASSET_LIBRARY_FOLDERS_PATH + "/" + encodeURIComponent(id);
export const assetWriteContextSchema = z.object({
    operationId: z.string().min(1),
    canvasSource: z.object({ projectId: z.string().min(1), nodeId: z.string().min(1) }).optional(),
    discardLocal: z.boolean().optional(),
    resolveConflicts: z.literal("local").optional(),
    expectedFields: z.record(z.unknown()).optional(),
    createOnly: z.boolean().optional(),
    creationIntent: z.enum(["automatic-shared-registration", "manual"]).optional(),
    assetBase: z.object({ title: z.string(), data: z.record(z.unknown()) }).optional(),
});
export type AssetWriteContext = z.infer<typeof assetWriteContextSchema>;
export const assetPatchSchema = z.object({
    title: z.string().optional(),
    data: z.record(z.unknown()).optional(),
    coverUrl: z.string().optional(),
    tags: z.array(z.string()).optional(),
    folderId: z.string().nullable().optional(),
    dramaId: z.string().nullable().optional(),
    note: z.string().nullable().optional(),
    source: z.string().nullable().optional(),
    metadata: z.record(z.unknown()).optional(),
}).strict();
export const assetPatchCommandSchema = assetWriteContextSchema.extend({
    id: z.string().min(1), patch: assetPatchSchema,
}).strict();
export const assetWriteReceiptPath = (operationId: string) => ASSET_LIBRARY_PATH + "/write-receipts/" + encodeURIComponent(operationId);
export const ASSET_WRITE_RECEIPT_ROUTE = `${ASSET_LIBRARY_PATH}/write-receipts/:operationId` as const;
export type AssetWriteReceipt = {
    ok: true; asset: Record<string, unknown>; operationId?: string; replayed: boolean;
    source?: { dramaId: string; assetId: string; sourceProjectId: string; sourceNodeId: string };
    sourceRevision?: number;
};
export const assetBatchEnvelopeSchema = z.object({
    operationId: z.string().min(1),
    tool: z.string().min(1),
    request: z.record(z.unknown()),
    assets: z.array(z.record(z.unknown())),
});
