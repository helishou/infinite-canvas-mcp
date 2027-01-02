import crypto from "node:crypto";
import { isReferenceNameEcho } from "@basketikun/canvas-agent/plugins/minimax-h3/prompt-rules";
import { referenceAnalysisSchema } from "@basketikun/canvas-agent/collaboration-api";

import { compileReferenceSubmission, inferReferenceMediaType, inferReferenceRole, referenceCatalogOf, type ProjectReferenceAsset } from "@basketikun/canvas-agent/reference-contract";
import type { Stores } from "../stores/types.js";
import { ReferenceWriteMonitor, type ReferenceWriteMonitorAlert } from "./write-monitor.js";

export class CanvasReferenceService {
    private readonly writeMonitor: ReferenceWriteMonitor;

    constructor(private readonly stores: Stores, onWriteAlert?: (alert: ReferenceWriteMonitorAlert) => void) {
        this.writeMonitor = new ReferenceWriteMonitor(onWriteAlert);
    }

    list(projectId: string) {
        const project = this.project(projectId);
        return referenceCatalogOf(project);
    }

    upsert(projectId: string, input: Record<string, unknown>) {
        const project = this.project(projectId);
        const result = this.buildUpsert(projectId, project, input);
        if (result.changed) {
            this.stores.projects.applyOperations(projectId, undefined, [{ type: "upsert_reference_asset", asset: result.asset }], { source: { clientId: "system:references", kind: "system", label: "参考资产" } });
        }
        return result.asset;
    }

    upsertMany(projectId: string, inputs: Array<Record<string, unknown>>) {
        const project = this.project(projectId);
        const existing = new Map(referenceCatalogOf(project).map((asset) => [asset.id, asset]));
        const latest = new Map<string, Record<string, unknown>>();
        const ids = inputs.map((input) => {
            const id = String(input.id || `reference-${crypto.randomUUID()}`);
            latest.set(id, { ...input, id });
            return id;
        });
        const operations: Array<{ type: "upsert_reference_asset"; asset: ProjectReferenceAsset }> = [];
        for (const input of latest.values()) {
            const result = this.buildUpsert(projectId, project, input, existing);
            if (result.changed) operations.push({ type: "upsert_reference_asset", asset: result.asset });
            existing.set(result.asset.id, result.asset);
        }
        if (operations.length) {
            this.stores.projects.applyOperations(projectId, undefined, operations, { source: { clientId: "system:references", kind: "system", label: "参考资产" } });
        }
        return ids.map((id) => existing.get(id)!);
    }

    private buildUpsert(projectId: string, project: ReturnType<CanvasReferenceService["project"]>, input: Record<string, unknown>, existingById?: Map<string, ProjectReferenceAsset>) {
        const now = new Date().toISOString();
        const id = String(input.id || `reference-${crypto.randomUUID()}`);
        const existing = existingById ? existingById.get(id) : referenceCatalogOf(project).find((asset) => asset.id === id);
        // subjectId belongs to the binding context. One project asset can be reused
        // by clips that map the same media to different character subjects; do not
        // let those bindings overwrite each other in the shared catalog.
        const subjectId = existing?.subjectId || (typeof input.subjectId === "string" ? input.subjectId.trim() : "") || undefined;
        const merged = { ...existing, ...input, ...(subjectId ? { subjectId } : {}) };
        const asset: ProjectReferenceAsset = {
            ...merged,
            id,
            label: String(input.label || input.name || existing?.label || id),
            mediaType: inferReferenceMediaType(merged),
            role: inferReferenceRole(merged),
            tags: Array.isArray(input.tags) ? input.tags.map(String) : existing?.tags || [],
            createdAt: existing?.createdAt || now,
            updatedAt: now,
        } as ProjectReferenceAsset;
        if (input.analysis && typeof input.analysis === "object") {
            const summary = (input.analysis as { summary?: unknown }).summary;
            if (typeof summary === "string" && summary && isReferenceNameEcho(summary, [asset.label, asset.id]))
                throw new Error(`summary 不能是素材名回显（${asset.label}），请写视觉内容摘要`);
        }
        if (existing && sameReferenceAsset(existing, asset)) {
            this.writeMonitor.record({ projectId, assetId: id, changed: false });
            return { asset: existing, changed: false };
        }
        this.writeMonitor.record({ projectId, assetId: id, changed: true });
        return { asset, changed: true };
    }

    analyze(projectId: string, raw: unknown) {
        const input = referenceAnalysisSchema.parse(raw);
        const asset = this.list(projectId).find(item => item.id === input.assetId);
        if (!asset) throw new Error(`参考资产不存在:${input.assetId}`);
        if (input.summary && isReferenceNameEcho(input.summary, [asset.label, asset.id])) throw new Error(`summary 不能是素材名回显（${asset.label}），请写视觉内容摘要`);
        const role = inferReferenceRole({ ...asset, role: input.role });
        const model = input.model || "MCP caller";
        const previous = asset.analysis;
        const analysis = { summary: input.summary, suggestedRole: role, suggestedTags: input.tags, model };
        // Stable replays do not manufacture a new analysis timestamp/revision.
        const unchanged = previous && previous.summary === analysis.summary && previous.suggestedRole === role
            && previous.model === model && JSON.stringify(previous.suggestedTags) === JSON.stringify(input.tags);
        return this.upsert(projectId, { id: asset.id, role, tags: input.tags, analysis: unchanged ? previous : { ...analysis, updatedAt: new Date().toISOString() } });
    }

    revision(projectId: string) { return Number(this.project(projectId).revision ?? 0); }

    monitor(projectId: string) {
        this.project(projectId);
        return this.writeMonitor.snapshot(projectId);
    }

    remove(projectId: string, assetId: string) {
        this.project(projectId);
        const result = this.stores.projects.applyOperations(projectId, undefined, [{ type: "delete_reference_asset", assetId }], { source: { clientId: "system:references", kind: "system", label: "参考资产" } });
        return !Boolean((result.operationResults[0] as { skipped?: boolean } | undefined)?.skipped);
    }

    validate(projectId: string, nodeId: string, segmentId: string) {
        const project = this.project(projectId);
        const node = (Array.isArray(project.nodes) ? project.nodes : []).find((item) => String((item as Record<string, unknown>).id || "") === nodeId) as Record<string, unknown> | undefined;
        if (!node) throw new Error(`找不到 H3 节点：${nodeId}`);
        const metadata = recordOf(node.metadata);
        const segments = Array.isArray(metadata.segments) ? metadata.segments as Array<Record<string, unknown>> : [];
        const segment = segments.find((item) => String(item.id || "") === segmentId);
        if (!segment) throw new Error(`找不到 H3 Clip：${segmentId}`);
        return compileReferenceSubmission(project, segment);
    }

    private project(projectId: string) {
        const project = this.stores.projects.get(projectId);
        if (!project) throw new Error(`画布不存在：${projectId}`);
        return project;
    }

}

function sameReferenceAsset(left: ProjectReferenceAsset, right: ProjectReferenceAsset) {
    const keys = new Set([...Object.keys(left), ...Object.keys(right)].filter((key) => key !== "createdAt" && key !== "updatedAt"));
    return [...keys].every((key) => sameValue((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]));
}

function sameValue(left: unknown, right: unknown) {
    if (Object.is(left, right)) return true;
    if ((left && typeof left === "object") || (right && typeof right === "object")) {
        try { return JSON.stringify(left) === JSON.stringify(right); } catch { return false; }
    }
    return String(left ?? "") === String(right ?? "");
}

function recordOf(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
