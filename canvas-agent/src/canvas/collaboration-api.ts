import { z } from "zod";

export const CANVAS_COLLABORATION_API_VERSION = 1;
export const CANVAS_PROJECT_ROUTE = "/canvas/projects/:id" as const;
export const CANVAS_OPS_ROUTE = `${CANVAS_PROJECT_ROUTE}/ops` as const;
export const CANVAS_RECEIPT_ROUTE = `${CANVAS_OPS_ROUTE}/:operationId/receipt` as const;
export const CANVAS_COLLABORATION_ROUTE = `${CANVAS_PROJECT_ROUTE}/collaboration` as const;
export const CANVAS_TEXT_ROUTE = `${CANVAS_PROJECT_ROUTE}/text` as const;
export const CANVAS_TEXT_SUGGESTIONS_ROUTE = `${CANVAS_PROJECT_ROUTE}/text-suggestions` as const;
export const CANVAS_REFERENCE_ASSETS_ROUTE = `${CANVAS_PROJECT_ROUTE}/reference-assets` as const;
export const CANVAS_REFERENCE_ANALYSIS_ROUTE = `${CANVAS_REFERENCE_ASSETS_ROUTE}/analysis` as const;

export const canvasProjectPath = (projectId: string) => "/canvas/projects/" + encodeURIComponent(projectId);
export const canvasOpsPath = (projectId: string, response: "full" | "delta" = "full") =>
    canvasProjectPath(projectId) + "/ops" + (response === "delta" ? "?response=delta" : "");
export const canvasReceiptPath = (projectId: string, operationId: string) =>
    canvasOpsPath(projectId) + "/" + encodeURIComponent(operationId) + "/receipt";
export const canvasCollaborationPath = (projectId: string) => canvasProjectPath(projectId) + "/collaboration";
export const canvasTextPath = (projectId: string, target: Record<string, unknown>, suggestions = false) =>
    canvasProjectPath(projectId) + (suggestions ? "/text-suggestions" : "/text") + "?" +
    new URLSearchParams(Object.entries(target).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
export const canvasReferenceAssetsPath = (projectId: string) => canvasProjectPath(projectId) + "/reference-assets";
export const canvasReferenceAnalysisPath = (projectId: string) => canvasReferenceAssetsPath(projectId) + "/analysis";

export const canvasOperationSchema = z.object({ type: z.string().min(1) }).passthrough();
export type CanvasWireOperation = z.infer<typeof canvasOperationSchema>;
export const canvasOperationIdSchema = z.string().min(1);
export const canvasRevisionSchema = z.number().int().nonnegative();
export const canvasCommandFields = {
    operationId: canvasOperationIdSchema,
    baseRevision: canvasRevisionSchema,
};
export type CanvasCommandBody = {
    operationId: string;
    operations: readonly Record<string, unknown>[];
    source?: { clientId: string; kind: string; label?: string };
    expectedRevision?: number;
    baseRevision?: number;
    strictRevision?: boolean;
    mcpCommand?: { tool: string; targetId: string; projectId?: string; request: unknown };
};

/** Preserve exact legacy revision fields: they form part of the durable receipt hash.
 * No normalization, revision substitution or generation is performed here. */
export function canvasCommandBody(input: CanvasCommandBody) {
    return { ...input };
}

/** HTTP accepts old numeric strings and omitted IDs, but rejects malformed operations
 * before entering the database transaction. Operation payloads remain opaque here. */
export function parseCanvasCommandBody(raw: unknown, nextId: () => string) {
    const body = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    const operations = z.array(canvasOperationSchema).min(1, "operations 不能为空").parse(body.operations ?? []);
    const revision = (value: unknown) => value === undefined ? undefined : canvasRevisionSchema.parse(typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value);
    const expectedRevision = revision(body.expectedRevision);
    const baseRevision = revision(body.baseRevision);
    return {
        operations, expectedRevision, baseRevision,
        operationId: canvasOperationIdSchema.parse(String(body.operationId || nextId())),
        source: body.source,
        strictRevision: body.strictRevision === true,
        mcpCommand: body.mcpCommand && typeof body.mcpCommand === "object" ? body.mcpCommand as CanvasCommandBody["mcpCommand"] : undefined,
    };
}

export type CanvasCommandReceipt<Project = Record<string, unknown>> = {
    ok: boolean;
    projectId: string;
    revision: number;
    operationId: string;
    duplicated: boolean;
    operationResults: unknown[];
    operations: CanvasWireOperation[];
    project?: Project;
    updatedAt?: string;
};
export type CanvasOperationReceipt = { ok: boolean; committed: boolean; revision?: number; snapshotAvailable?: boolean };
export const referenceAnalysisSchema = z.object({
    assetId: z.string().min(1), role: z.string(), tags: z.array(z.string()),
    summary: z.string(), model: z.string().optional(),
});
