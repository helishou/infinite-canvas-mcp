import crypto from "node:crypto";
import fs from "node:fs";
import type { BackendDatabase } from "../db.js";
import type { Stores } from "../stores/types.js";
import { H3RunPlanner } from "./h3-run-planner.js";

export class SelectedOutputConfirmError extends Error {
    constructor(readonly status: number, readonly code: string, message: string, readonly details: Record<string, unknown> = {}) {
        super(message);
    }
}

export type SelectedOutputConfirmReceipt = {
    ok: true;
    confirmed: boolean;
    alreadyCounted?: boolean;
    state: string;
    revision: number;
};

/**
 * 用户播放完选中视频后的显式确认。
 * 只对当前已选且“未核实”的成片生效；确认证据绑定真实视频字节、take 与现行输入。
 * 任一证据变化都不会把旧确认当成当前版本的核对结果。
 */
export function confirmSelectedH3Output(
    db: Pick<BackendDatabase, "getCanvasProject" | "applyCanvasProjectOperations">,
    stores: Stores,
    projectId: string,
    raw: unknown,
): SelectedOutputConfirmReceipt {
    const body = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    const nodeId = typeof body.nodeId === "string" ? body.nodeId.trim() : "";
    const segmentId = typeof body.segmentId === "string" ? body.segmentId.trim() : "";
    const storageKey = typeof body.storageKey === "string" ? body.storageKey.trim() : "";
    if (!nodeId || !segmentId) throw new SelectedOutputConfirmError(400, "INVALID_INPUT", "nodeId 和 segmentId 必填");
    const project = db.getCanvasProject(projectId);
    if (!project) throw new SelectedOutputConfirmError(404, "NOT_FOUND", "画布不存在");
    const currentRevision = Number(project.revision || 0);
    const expectedRevision = body.expectedRevision === undefined ? currentRevision : Number(body.expectedRevision);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new SelectedOutputConfirmError(400, "INVALID_INPUT", "expectedRevision 必须是非负整数");
    if (expectedRevision !== currentRevision) {
        throw new SelectedOutputConfirmError(409, "REVISION_CONFLICT", "画布已更新，请刷新后重试", { revision: currentRevision, expectedRevision });
    }
    const node=(project.nodes as Array<Record<string,any>>).find(n=>n.id===nodeId);
    if(node?.metadata?.segments?.some((s:Record<string,unknown>)=>s.id===segmentId&&s.archived===true))throw new SelectedOutputConfirmError(409,"CLIP_ARCHIVED","段已归档，请先取消归档");
    const planner = new H3RunPlanner(stores);
    const state = planner.selectedOutputStates(project, nodeId).find(row => row.segmentId === segmentId);
    if (!state) throw new SelectedOutputConfirmError(404, "OUTPUT_NOT_FOUND", "找不到该剧情段的已选视频");
    const expectedDigest = typeof body.expectedOutputSha256 === "string" ? body.expectedOutputSha256 : "";
    const expectedTake = typeof body.expectedTakeIdentity === "string" ? body.expectedTakeIdentity : "";
    if ((expectedDigest || expectedTake) && (!expectedDigest || !expectedTake
        || !/^[a-f0-9]{64}$/.test(expectedDigest) || !/^[a-f0-9]{64}$/.test(expectedTake))) {
        throw new SelectedOutputConfirmError(400, "INVALID_INPUT", "视频核验证据不完整");
    }
    if (state.state === "current" && !expectedDigest && !expectedTake) {
        return { ok: true, confirmed: false, alreadyCounted: true, state: state.state, revision: currentRevision };
    }
    if (state.state !== "unverified" && state.state !== "current") {
        throw new SelectedOutputConfirmError(409, "OUTPUT_NOT_CONFIRMABLE", "当前视频尚未就绪或已过期，不能通过播放确认", { state: state.state });
    }
    const target = planner.confirmableOutput(project, nodeId, segmentId);
    if (!target?.storageKey) throw new SelectedOutputConfirmError(409, "OUTPUT_NOT_CONFIRMABLE", "当前剧情段没有可确认的已选视频");
    if (storageKey && storageKey !== target.storageKey) {
        throw new SelectedOutputConfirmError(409, "OUTPUT_CHANGED", "当前选中的视频已变化，请重新播放后再确认", { storageKey: target.storageKey });
    }
    if ((expectedDigest && expectedDigest !== target.outputSha256) || (expectedTake && expectedTake !== target.takeIdentity)) {
        throw new SelectedOutputConfirmError(409, "OUTPUT_CHANGED", "视频版本已变化，请重新播放当前视频后再确认");
    }
    // Establish the verdict from real bytes; catalog metadata alone is not visual evidence.
    const media = stores.media.meta(target.storageKey);
    let actualDigest = "";
    try {
        if (!media) throw new Error("missing archive");
        const fd = fs.openSync(media.filePath, "r");
        try {
            const hash = crypto.createHash("sha256");
            const buffer = Buffer.allocUnsafe(1024 * 1024);
            for (let n = fs.readSync(fd, buffer, 0, buffer.length, null); n > 0; n = fs.readSync(fd, buffer, 0, buffer.length, null)) {
                hash.update(buffer.subarray(0, n));
            }
            actualDigest = hash.digest("hex");
        } finally { fs.closeSync(fd); }
    } catch {
        throw new SelectedOutputConfirmError(409, "OUTPUT_NOT_CONFIRMABLE", "无法核验现行视频归档，请刷新后重新预览");
    }
    if (actualDigest !== target.outputSha256) throw new SelectedOutputConfirmError(409, "OUTPUT_CHANGED", "视频实际字节与归档记录不一致，请先核对归档");
    if (state.state === "current") return { ok: true, confirmed: false, alreadyCounted: true, state: state.state, revision: currentRevision };
    const confirmation = { ...target, confirmedAt: new Date().toISOString() };
    try {
        const result = db.applyCanvasProjectOperations(projectId, expectedRevision, [{
            type: "update_h3_segment", nodeId, segmentId, patch: { outputConfirmation: confirmation },
        }], {
            operationId: crypto.randomUUID(),
            runtimeWrite: true,
            source: { kind: "system", clientId: "studio:selected-output-confirm", label: "确认已看视频" },
        });
        return { ok: true, confirmed: true, state: "current", revision: result.revision };
    } catch (error) {
        const value = error as Error & { code?: string; revision?: number };
        if (value.code === "REVISION_CONFLICT") {
            throw new SelectedOutputConfirmError(409, "REVISION_CONFLICT", value.message, { revision: value.revision ?? currentRevision });
        }
        throw error;
    }
}
