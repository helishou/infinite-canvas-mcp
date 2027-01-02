/**
 * Read-only, transient preview of the exact engine task. Canvas task IDs and
 * engine task IDs are different namespaces; never follow a sibling or an
 * engine-advertised URL. No preview is written to media/history.
 */
import { createHash } from "node:crypto";
import type { RuntimeTask } from "../db.js";
import type { Stores } from "../stores/types.js";
import { CanvasEngineClient, type EngineTaskLivePreview } from "./engine-client.js";
import { resolveVideoEngineTarget } from "./workflow-revision-pin.js";

export type { EngineTaskLivePreview };
export type EngineSubmission = {
    engineTaskId: string; baseUrl: string; model?: string; channelId?: string;
    driver?: "tela" | "comfyui";
    sourceTaskId: string; parentTaskId?: string; projectId?: string; nodeId?: string; segmentId?: string;
};

const PREVIEW_TIMEOUT_MS = 5000;
const CACHE_TTL_MS = 300;
const cache = new Map<string, { at: number; value: EngineTaskLivePreview | null; inflight?: Promise<EngineTaskLivePreview | null> }>();
const active = (task?: RuntimeTask | null) => !!task && ["queued", "running", "awaiting_confirmation"].includes(task.status);
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const trimSlash = (value: string) => value.replace(/\/+$/, "");

/** Resolve credentials only from the originally submitted, still configured
 * channel AND address. Looking up a matching model on another host is unsafe. */
function targetFor(stores: Stores, submission: EngineSubmission) {
    if (!submission.model) return null;
    const target = resolveVideoEngineTarget(stores.settings.get("ai.config"), submission.model);
    if (!target || trimSlash(target.baseUrl) !== trimSlash(submission.baseUrl)
        || (submission.channelId && target.channelId !== submission.channelId)) return null;
    return target;
}

/** A parent can show only its current owned child. A direct child must never
 * recurse to its parent, which may already be processing a different Clip. */
export function engineSubmissionOf(stores: Pick<Stores, "tasks">, taskId: string): EngineSubmission | null {
    const task = stores.tasks.get(taskId);
    if (!task || !active(task)) return null;
    let source = task;
    if (task.kind === "canvas-h3-run") {
        const childId = text(task.result?.currentChildTaskId);
        const child = childId && childId !== taskId ? stores.tasks.get(childId) : null;
        if (!child || !active(child) || child.parentTaskId !== task.id
            || !child.projectId || child.projectId !== task.projectId || !child.nodeId || !child.segmentId) return null;
        source = child;
    } else if (task.parentTaskId) {
        const parent = stores.tasks.get(task.parentTaskId);
        if (!parent || !active(parent) || parent.result?.currentChildTaskId !== task.id
            || parent.projectId !== task.projectId) return null;
    }
    const events = stores.tasks.events(source.id);
    const accepted = events.findLast(event => event.type === "engine_submitted");
    if (!accepted) return null;
    const payload = accepted.payload;
    const engineTaskId = text(payload.engineTaskId), baseUrl = trimSlash(text(payload.baseUrl)), model = text(payload.model) || text(source.input?.model);
    if (!engineTaskId || engineTaskId === "." || engineTaskId === ".." || !baseUrl
        || (source.input?.model && model && source.input.model !== model)) return null;
    // Read the original submission evidence, not the currently selected model.
    // Recovery may append a receipt after the original POST; the request ID
    // binds driver/channel metadata to that same attempt.
    const requestId = text(payload.requestId);
    const original = requestId ? events.findLast(event => event.type === "engine_video_request" && event.payload.requestId === requestId) : undefined;
    if (original && (trimSlash(text(original.payload.baseUrl)) !== baseUrl || (model && original.payload.canvasModel !== model))) return null;
    const marker = events.findLast(event => event.type === "tela_submission_started");
    const rawDriver = payload.driver ?? original?.payload.driver ?? (marker ? "tela" : undefined);
    const channelId = text(original?.payload.channelId);
    return {
        engineTaskId, baseUrl, ...(model ? { model } : {}), ...(channelId ? { channelId } : {}),
        ...(rawDriver === "tela" || rawDriver === "comfyui" ? { driver: rawDriver } : {}),
        sourceTaskId: source.id,
        ...(source.parentTaskId ? { parentTaskId: source.parentTaskId } : {}),
        ...(source.projectId ? { projectId: source.projectId } : {}),
        ...(source.nodeId ? { nodeId: source.nodeId } : {}),
        ...(source.segmentId ? { segmentId: source.segmentId } : {}),
    };
}

function isPreview(value: unknown): value is EngineTaskLivePreview {
    if (!value || typeof value !== "object") return false;
    const dataUrl = String((value as { dataUrl?: unknown }).dataUrl ?? "");
    return /^data:(image|video)\//.test(dataUrl);
}

export type PreviewFetcher = (submission: EngineSubmission, token: string | undefined) => Promise<EngineTaskLivePreview | null>;

const defaultFetcher: PreviewFetcher = async (submission, token) => {
    const client = new CanvasEngineClient(submission.baseUrl, token, PREVIEW_TIMEOUT_MS);
    if (submission.driver === "tela") return client.telaLivePreview(submission.engineTaskId);
    // Existing Comfy/KJ image and MP4 previews keep their existing contract.
    const detail = await client.taskDetail(submission.engineTaskId);
    // A recovered dynamic submission has only its original gateway task ID,
    // not an execution-route receipt. Resolve the driver from that exact task,
    // rather than treating every unknown route as a ComfyUI preview.
    if (!submission.driver && detail.id === submission.engineTaskId && detail.kind === "tela:video"
        && ["queued", "running", "in_progress"].includes(String(detail.status))) {
        return client.telaLivePreview(submission.engineTaskId);
    }
    return isPreview(detail.preview) ? detail.preview : null;
};

function boundPreview(submission: EngineSubmission, value: EngineTaskLivePreview | null) {
    return isPreview(value) ? { ...value,
        sourceTaskId: submission.sourceTaskId, parentTaskId: submission.parentTaskId,
        projectId: submission.projectId, canvasNodeId: submission.nodeId, segmentId: submission.segmentId,
    } : null;
}

/** A fetch failure / first frame not ready / preview off is normal. Never
 * block a generation on preview and never expose stale ownership after await. */
export async function resolveTaskLivePreview(
    stores: Stores, taskId: string, fetcher: PreviewFetcher = defaultFetcher,
): Promise<EngineTaskLivePreview | null> {
    const submission = engineSubmissionOf(stores, taskId);
    if (!submission) return null;
    const target = targetFor(stores, submission);
    if (!target && fetcher === defaultFetcher) return null;
    const token = target?.token;
    const identity = JSON.stringify(submission);
    const key = createHash("sha256").update(JSON.stringify([identity, token ?? ""])).digest("hex");
    const stillOwned = () => JSON.stringify(engineSubmissionOf(stores, taskId)) === identity
        && (fetcher !== defaultFetcher || targetFor(stores, submission)?.token === token && Boolean(targetFor(stores, submission)));
    const hit = cache.get(key);
    if (hit?.inflight) {
        const value = await hit.inflight;
        return stillOwned() ? boundPreview(submission, value) : null;
    }
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return boundPreview(submission, hit.value);

    const inflight = Promise.resolve().then(() => fetcher(submission, token)).catch(() => null);
    cache.set(key, { at: Date.now(), value: null, inflight });
    const value = await inflight;
    cache.set(key, { at: Date.now(), value });
    // Limit memory retained by completed transient frames as well as entry count.
    let retained = 0, count = 0;
    for (const [k, entry] of [...cache.entries()].sort((a, b) => b[1].at - a[1].at)) {
        if (entry.inflight) continue;
        retained += entry.value?.dataUrl.length ?? 0;
        if (++count > 64 || retained > 32 * 1024 * 1024) cache.delete(k);
    }
    return stillOwned() ? boundPreview(submission, value) : null;
}
