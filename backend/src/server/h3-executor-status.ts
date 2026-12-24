import { extractParams, h3Defaults, recordOf, type H3Segment } from "../canvas/h3-run-input.js";
import { resolveVideoEngineTarget } from "../canvas/workflow-revision-pin.js";
import type { EngineTarget } from "../engine-contract/workflow-catalog.js";
import type { Stores } from "../stores/types.js";

export type H3ExecutorStatus = {
    ready: boolean;
    state: "online" | "on_demand" | "offline" | "unverified";
    driver?: "comfyui" | "tela";
    model?: string;
    phase?: string;
    failedStage?: string;
    httpStatus?: number;
};

export function h3StatusTarget(stores: Stores, scope?: { projectId: string; nodeId: string; segmentId: string }) {
    let segment: H3Segment = {};
    let metadata: Record<string, unknown> = {};
    if (scope) {
        const nodes = stores.projects.get(scope.projectId)?.nodes;
        const node = Array.isArray(nodes) ? nodes.map(recordOf).find(item => item.id === scope.nodeId) : undefined;
        metadata = recordOf(node?.metadata);
        const segments = Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : [];
        const match = segments.find(item => item.id === scope.segmentId);
        if (!match || !String(node?.type || "").includes("minimax")) return { failedStage: "clip_not_found" };
        segment = match;
    }
    const params = extractParams(segment, {}, metadata, h3Defaults(stores.settings));
    if (params.selectedVideoModelEnabled !== true) return {};
    const model = String(params.selectedVideoModel || "").trim();
    const target = resolveVideoEngineTarget(stores.settings.get("ai.config"), model);
    return target ? { model: target.model, target } : { model, failedStage: "model_route" };
}

/** Driver and local readiness come from the exact gateway used for dispatch. Do not follow any URL in its response. */
export async function probeH3VideoExecutor(target: EngineTarget, model: string): Promise<H3ExecutorStatus | undefined> {
    const root = target.baseUrl.trim().replace(/\/+$/, "").replace(/\/v1$/i, "");
    const get = (pathname: string) => fetch(`${root}${pathname}`, {
        headers: target.token ? { Authorization: `Bearer ${target.token}` } : {},
        signal: AbortSignal.timeout(3000), cache: "no-store", redirect: "error",
    });
    const unavailable = (failedStage: string, httpStatus?: number, driver?: "tela"): H3ExecutorStatus => ({
        model, ready: false, state: "unverified", failedStage,
        ...(driver ? { driver } : {}), ...(httpStatus === undefined ? {} : { httpStatus }),
    });
    let driver: "tela" | undefined;
    try {
        const response = await get(`/v1/models/${encodeURIComponent(model)}?video_workflow_plan=1&reference_count=0`);
        if (!response.ok) return unavailable("executor_model", response.status);
        const detail = recordOf(await response.json());
        if (typeof detail.id !== "string" || !detail.id.trim()) return unavailable("executor_model", response.status);
        const capability = detail.capability ?? detail.model_type;
        if (capability !== undefined && capability !== "video") return unavailable("executor_model", response.status);
        // Older ComfyUI workflow details omit capability. Keep the direct check for that path.
        if (detail.driver !== "tela") return undefined;
        if (capability !== "video" || detail.id !== model) return unavailable("executor_model", response.status);
        driver = "tela";
        if (detail.requires_reconversion === true || (Object.hasOwn(detail, "source_workflow") && !String(detail.checkpoint || "").trim())) {
            return unavailable("executor_model_configuration", undefined, driver);
        }
        const status = await get("/api/local-engines");
        if (!status.ok) return unavailable("executor_control", status.status, driver);
        const data = recordOf(await status.json()).data;
        const rows = Array.isArray(data) ? data.map(recordOf).filter(row => row.driver === driver) : [];
        const row = rows.length === 1 ? rows[0] : undefined;
        if (!row || !["disabled", "offline", "starting", "online", "stopping", "unreachable", "failed"].includes(String(row.phase))) {
            return unavailable("executor_control", status.status, driver);
        }
        const phase = String(row.phase);
        const runnable = row.generationEnabled !== false;
        const online = runnable && phase === "online";
        const onDemand = runnable && row.onDemand === true && row.configured === true && ["offline", "starting"].includes(phase);
        return { model, driver, phase, ready: online || onDemand,
            state: online ? "online" : onDemand ? "on_demand" : phase === "disabled" ? "unverified" : "offline" };
    } catch {
        return unavailable(driver ? "executor_control" : "executor_model", undefined, driver);
    }
}
