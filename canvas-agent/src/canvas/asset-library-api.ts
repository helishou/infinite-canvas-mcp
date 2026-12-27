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
export type AssetWriteContext = {
    operationId: string;
    canvasSource?: { projectId: string; nodeId: string };
    discardLocal?: boolean;
    resolveConflicts?: "local";
    assetBase?: { title: string; data: Record<string, unknown> };
};
export const assetBatchEnvelopeSchema = z.object({
    operationId: z.string().min(1),
    tool: z.string().min(1),
    request: z.record(z.unknown()),
    assets: z.array(z.record(z.unknown())),
});
