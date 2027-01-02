import { setTimeout as delay } from "node:timers/promises";
import { Readable } from "node:stream";
import { MISSING_RUNNER_NODE } from "../engine-contract/runner-correction.js";
import type { WorkflowConfig, WorkflowField } from "../db.js";
import type { MediaStore, SettingStore } from "../stores/types.js";
import type { TelaPreviewMode } from "./tela-video-input.js";
import { MUSE_IMAGE_MODEL_RE } from "./executor-registry.js";

/** 引擎 error 可能是 {code,message} 对象；直接进 task.error 会变成 [object Object]。
 *  与 h3-runner 的 describeFailure 同一口径：取 message 字段，否则 JSON 序列化。 */
function engineErrorText(error: unknown): string | undefined {
    if (error === null || error === undefined) return undefined;
    if (typeof error === "string") {
        const s = error.trim();
        // 引擎侧已把 error 对象 String 化时只剩这串，本地无法还原；至少留下可行动的排查提示。
        if (s === "[object Object]") return "引擎返回的错误对象无法解析（[object Object]）；请查引擎侧 :8300 任务日志或 ComfyUI :8188 日志确认真实失败原因";
        return s || undefined;
    }
    if (error instanceof Error) return error.message || error.name;
    if (typeof error === "object") {
        const e = error as { message?: unknown; error?: unknown; code?: unknown };
        for (const v of [e.message, e.error]) {
            if (typeof v === "string" && v.trim()) return v;
            if (v && typeof v === "object") {
                const nested = engineErrorText(v);
                if (nested) return nested;
            }
        }
        if (typeof e.code === "string" && e.code.trim()) return e.code;
        try { const json = JSON.stringify(error); if (json && json !== "{}") return json; } catch { /* ignore */ }
    }
    return String(error) || undefined;
}

/**
 * 画布 → 执行引擎的 HTTP 客户端。
 *
 * 这一层是「只走 OpenAI 协议」的落点：画布不再 import 引擎的任何模块，
 * 也不自己做工作流图转换 / 图片槽位推断，全部由引擎在 /v1/models 里报能力。
 */
export type EngineModelInfo = {
    id: string;
    title?: string;
    capability?: string;
    driver?: string;
    /** Tela 家族（h3 / magi2）；其他驱动缺省。 */
    family?: string;
    dynamicRouting?: boolean;
    executionOnlyAllowed?: boolean;
    fixedLocalPromptQueue?: string;
    fields: WorkflowField[];
    /** Version the engine can enforce for the discovered route. Absent on legacy/dynamic engines. */
    workflowRevision?: string;
    standardParams?: { roles?: Array<{ role: string; field?: string | null; bound?: boolean }> };
    /** Raw gateway geometry declaration. Validate its exact supported tiers before use. */
    videoSize?: unknown;
    outputNodes: string[];
    runTarget: WorkflowConfig["runTarget"] | string;
    imageInput: { counts: number[]; fieldIds: string[] };
    mediaInputs: { images: string[]; videos: string[]; audios: string[] };
    /** Explicit declarations, as opposed to the legacy empty-array execution fallbacks. */
    reportedMediaSlots?: { images: boolean; videos: boolean; audios: boolean };
};

export type EngineMedia = {
    url: string;
    storage_key?: string;
    mime_type?: string;
    filename?: string;
    duration_ms?: number;
};

/** 引擎任务详情里附带的生成态预览帧（KJ 逐帧桥 / 自定义工作流预览桥共用形状）。 */
export type EngineTaskLivePreview = {
    dataUrl: string;
    mime?: string;
    step?: number;
    total?: number;
    nodeId?: string;
    source?: "step" | "node";
    promptId?: string;
    updatedAt?: number;
    /** Canvas-side ownership: never confuse an engine task with another Clip. */
    sourceTaskId?: string;
    parentTaskId?: string;
    projectId?: string;
    canvasNodeId?: string;
    segmentId?: string;
};

export type EngineImageRequest = {
    model: string;
    executionOnly?: boolean;
    prompt?: string;
    fields: Record<string, unknown>;
    /** data URL 或 http(s) 地址，按工作流图片槽位顺序。 */
    images?: string[];
    /** OpenAI 标准参数：画布的尺寸/质量/张数也走这条，否则引擎只能用工作流默认值。 */
    size?: string;
    quality?: string;
    count?: number;
};

export type EngineVideoRequest = {
    model: string;
    executionOnly?: boolean;
    expectedWorkflowRevision?: string;
    continuation?: { mode?: "video" | "latent" | "auto"; save_latent: boolean; source_task_id?: string; source_video?: string; source_sha256?: string; source_frames?: number };
    requestId?: string;
    canvasBatch?: {id:string;key:string};
    fixedLocalPromptQueue?: string;
    prompt?: string;
    fields: Record<string, unknown>;
    images?: string[];
    videos?: string[];
    audios?: string[];
    firstFrame?: string;
    lastFrame?: string;
    nativeVideo?: { frames?: number; fps?: number; seed?: number; steps?: number; audio?: string; negative_prompt?: string; preview?: TelaPreviewMode };
    /** 时长（秒）；由引擎按工作流的 durationTarget 换算注入。 */
    seconds?: string | number;
    size?: string;
};

// H3 自定义工作流出片常需 20-40 分钟（多步扩散 + llm 预解析），15 分钟会把
// 仍在引擎里正常生成的任务误判超时，导致同一 Clip 被反复重提、comfyui2api 重复出片却无人取回。
// 超时不取消任务（见 waitVideo），调大后给足出片时间。
export const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000;

function consistentReceiptField(...values: unknown[]): string | undefined {
    const present = values.filter(value => value != null);
    return typeof present[0] === "string" && present.every(value => value === present[0]) ? present[0] : undefined;
}

function engineJobId(value: unknown): string | undefined {
    const id = typeof value === "string" ? value.trim() : "";
    return id && id !== "." && id !== ".." ? id : undefined;
}

export const TELA_OBSERVATION_ARCHIVED = "tela_observation_archived";
export const ENGINE_ARCHIVE_PENDING = "generation_archive_pending";

export class EngineRequestError extends Error {
    constructor(message: string, readonly status: number, readonly taskId?: string, readonly workflowRevision?: string, readonly hasTaskRef = Boolean(taskId), readonly code?: string) {
        super(message);
        this.name = "EngineRequestError";
    }
}

const engineCancelMessages = {
    awaiting_receipt: "网关已登记取消，等待原 Tela 回执",
    awaiting_state: "正在核实原 Tela 任务状态",
    sending: "网关正在取消原排队任务",
    confirmed: "Tela 已确认取消原任务",
    running_not_interruptible: "Tela 已开始运行，不支持中断；画布已停止，原任务仍在引擎执行",
    already_terminal: "原任务已结束；结果仅保留在原任务历史",
    unconfirmed: "远端取消未得到确认",
    gateway_cancelled: "网关任务已取消，未提供上游停止回执",
} as const;

export class CanvasEngineClient {
    constructor(
        private readonly baseUrl: string,
        readonly token?: string,
        private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
    ) {}

    private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        timer.unref?.();
        try {
            // The API model channel can be configured with either the gateway root
            // or its OpenAI /v1 prefix. Gateway-specific /api routes share that root.
            const root = this.baseUrl.trim().replace(/\/+$/, "").replace(/\/v1$/i, "");
            const response = await fetch(`${root}${path}`, {
                ...init,
                signal: init.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal,
                headers: {
                    ...(init.body ? { "content-type": "application/json" } : {}),
                    ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
                    ...(init.headers ?? {}),
                },
            });
            const text = await response.text();
            if (!response.ok) {
                let message = text || `HTTP ${response.status}`;
                let taskId: string | undefined, workflowRevision: string | undefined, hasTaskRef = false;
                let code: string | undefined;
                try {
                    const parsed = JSON.parse(text);
                    message = engineErrorText(parsed?.error) || engineErrorText(parsed) || message;
                    const rawCode = parsed?.error?.code ?? parsed?.code;
                    if (typeof rawCode === "string") code = rawCode;
                    // Some engines return an original job ID alongside an error message. A prose
                    // diagnostic is not a receipt, and conflicting identities must never be guessed.
                    hasTaskRef = parsed?.error?.task_id != null || parsed?.task_id != null;
                    taskId = engineJobId(consistentReceiptField(parsed?.error?.task_id, parsed?.task_id));
                    workflowRevision = consistentReceiptField(parsed?.error?.workflow_revision, parsed?.workflow_revision);
                } catch { /* 非 JSON 错误体 */ }
                throw new EngineRequestError(message, response.status, taskId, workflowRevision, hasTaskRef, code);
            }
            return (text ? JSON.parse(text) : {}) as T;
        } catch (error) {
            init.signal?.throwIfAborted();
            if (error instanceof EngineRequestError) throw error;
            const reason = error instanceof Error ? error.message : String(error);
            throw new EngineRequestError(`执行引擎不可用：${reason}`, 0);
        } finally {
            clearTimeout(timer);
        }
    }

    async registerCanvasBatch(manifest:import("./engine-batch-journal.js").EngineBatchManifest):Promise<boolean>{
        await this.request("/api/canvas-video-batches",{method:"POST",headers:{"x-comfyui2api-local-engine":"1"},body:JSON.stringify(manifest)});return true;
    }
    batchGatewayBase(){return this.baseUrl;}
    async renewCanvasBatch(id:string):Promise<boolean>{
        const result=await this.request<{ok?:boolean}>(`/api/canvas-video-batches/${encodeURIComponent(id)}/lease`,{method:"POST",headers:{"x-comfyui2api-local-engine":"1"},body:"{}"});return result.ok===true;
    }
    async releaseCanvasBatch(id:string):Promise<boolean>{
        const result=await this.request<{ok?:boolean}>(`/api/canvas-video-batches/${encodeURIComponent(id)}/release`,{method:"POST",headers:{"x-comfyui2api-local-engine":"1"},body:"{}"});return result.ok===true;
    }
    async reportCanvasBatch(id:string,report:{key:string;state:string;error?:string}):Promise<boolean>{
        await this.request(`/api/canvas-video-batches/${encodeURIComponent(id)}/report`,{method:"POST",headers:{"x-comfyui2api-local-engine":"1"},body:JSON.stringify(report)});return true;
    }

    async exactContinuationEvidence(taskId:string):Promise<{saved?:boolean;loaded?:boolean;mechanism?:string}|null>{
        try {
            const row=await this.request<{taskId?:string;status?:string;continuation?:{saved?:boolean;loaded?:boolean;mechanism?:string}}>("/api/runs/"+encodeURIComponent("task:"+taskId),{cache:"no-store",redirect:"error",signal:AbortSignal.timeout(3000)});
            return row.taskId===taskId&&row.status==="succeeded"?row.continuation??null:null;
        } catch{return null;}
    }
    /** Read-only consecutive-submission format hint: consecutive streams use latent, isolated ones use video.
     *  Best-effort; the gateway remains authoritative via mode:"auto" on the continuation request. */
    async canvasVideoStreamMode(): Promise<"latent" | "video"> {
        try {
            const body = await this.request<{ continuationMode?: unknown }>("/v1/canvas-video-stream", { cache: "no-store", redirect: "error" });
            return body.continuationMode === "latent" ? "latent" : "video";
        } catch {
            return "video";
        }
    }

    /** Read-only union capacity evidence, never resolves or pins a dynamic route. */
    async omniReferenceBudget(name: string): Promise<unknown> {
        return this.request<unknown>(`/v1/models/${encodeURIComponent(name)}?omni_reference_budget=1`, { cache: "no-store", redirect: "error" });
    }

    async modelInfo(name: string, videoPlan?: { referenceCount: number; executionOnly?: boolean; image?: boolean }): Promise<EngineModelInfo> {
        const body = await this.request<{
            id: string; title?: string; capability?: string; model_type?: string; driver?: string; family?: string; routing_mode?: string; workflow_capability_provisional?: boolean; execution_only?: {allowed?: boolean;textCalls?: number}; workflow_revision?: string; fields?: WorkflowField[]; output_nodes?: string[]; standard_params?: EngineModelInfo["standardParams"];
            video_size?: unknown; run_target?: string; fixed_local_prompt_queue?:unknown; image_input?: { counts?: number[]; field_ids?: string[] };
            media_inputs?: { images?: string[]; videos?: string[]; audios?: string[] };
        }>(`/v1/models/${encodeURIComponent(name)}${videoPlan ? `?${videoPlan.image ? "" : "video_workflow_plan=1&"}reference_count=${videoPlan.referenceCount}${videoPlan.executionOnly ? "&executionOnly=1" : ""}` : ""}`, videoPlan ? { cache: "no-store", redirect: "error" } : {});
        if (!body || typeof body.id !== "string" || !body.id.trim()
            || (body.workflow_revision != null && !(typeof body.workflow_revision === "string" && /^v1:[a-f0-9]{64}$/.test(body.workflow_revision)))) {
            throw new EngineRequestError("执行引擎返回的模型或工作流版本标识无效", 502);
        }
        const executionOnlyAllowed = body.execution_only?.allowed === true && body.execution_only?.textCalls === 0 && body.routing_mode !== "llm";
        if (videoPlan?.executionOnly && !executionOnlyAllowed) throw new EngineRequestError("当前执行引擎未确认纯执行能力，请更新引擎或选择固定工作流", 409, undefined, undefined, false, "execution_only_workflow_unverified");
        return {
            id: body.id,
            ...(executionOnlyAllowed ? {executionOnlyAllowed} : {}),
            ...(executionOnlyAllowed&&typeof body.fixed_local_prompt_queue==="string"&&/^v1:[a-f0-9]{64}$/.test(body.fixed_local_prompt_queue)?{fixedLocalPromptQueue:body.fixed_local_prompt_queue}:{}),
            title: body.title,
            ...(typeof (body.capability ?? body.model_type) === "string" ? { capability: body.capability ?? body.model_type } : {}),
            fields: body.fields ?? [],
            ...(body.routing_mode === "llm" && body.workflow_capability_provisional === true ? { dynamicRouting: true } : {}),
            ...(typeof body.driver === "string" ? { driver: body.driver } : {}),
            ...(typeof body.family === "string" && body.family.trim() ? { family: body.family.trim() } : {}),
            ...(typeof body.workflow_revision === "string" && /^v1:[a-f0-9]{64}$/.test(body.workflow_revision) ? { workflowRevision: body.workflow_revision } : {}),
            standardParams: body.standard_params,
            videoSize: body.video_size,
            outputNodes: body.output_nodes ?? [],
            runTarget: body.run_target ?? "local",
            imageInput: { counts: body.image_input?.counts ?? [], fieldIds: body.image_input?.field_ids ?? [] },
            ...(videoPlan ? { reportedMediaSlots: {
                images: body.media_inputs?.images != null || body.image_input?.field_ids != null,
                videos: body.media_inputs?.videos != null, audios: body.media_inputs?.audios != null,
            } } : {}),
            mediaInputs: {
                images: body.media_inputs?.images ?? body.image_input?.field_ids ?? [],
                videos: body.media_inputs?.videos ?? [],
                audios: body.media_inputs?.audios ?? [],
            },
        };
    }

    /**
     * 按本次的参考图张数 + 提示词，取引擎真正会执行的那条工作流的能力。
     *
     * `/v1/models/<模型名>` 固定按 0 张图解析模型（详情里明说"与参考图张数无关"），
     * 全能模型于是返回用户设定的「0 图 → 文生图流」；直接拿它预检带参考图的请求，
     * 会把本来能跑的单图/多图任务误判成「只有 0 个图片输入槽」。
     * dry_run 让引擎用和真正生成完全相同的路由逻辑选出工作流（不提交 GPU、不落任务），
     * 再读那条流的真实槽位；路由失败则退回默认详情，由调用方给出原有可读错误。
     */
    async modelInfoForRequest(name: string, options: { prompt?: string; referenceCount: number }): Promise<EngineModelInfo> {
        const catalog = await this.modelInfo(name);
        // A modern dynamic engine must resolve exactly once against the actual
        // uploaded inputs. The catalog's first candidate isn't a capability proof.
        if (catalog.dynamicRouting) return catalog;
        const placeholder = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==";
        let resolved = "";
        try {
            const preview = await this.request<{ model?: string }>("/v1/images/generations", {
                method: "POST",
                body: JSON.stringify({
                    model: name,
                    prompt: options.prompt ?? "",
                    images: Array.from({ length: Math.max(0, options.referenceCount) }, () => placeholder),
                    dry_run: true,
                }),
            });
            resolved = String(preview.model ?? "").trim();
        } catch (error) {
            // A server's negative route decision is authoritative, never
            // replace it with a zero-reference catalog descriptor.
            if (error instanceof EngineRequestError && error.status !== 404 && error.status !== 405) throw error;
            return catalog;
        }
        return resolved ? this.modelInfo(resolved) : catalog;
    }

    /** 异步视频：提交即返回任务 id，进度用 `waitVideo` 轮询。 */
    async createVideo(request: EngineVideoRequest): Promise<{ taskId: string; workflowRevision?: string; executionRoute?: Record<string, unknown> }> {
        const expected = request.expectedWorkflowRevision;
        if (expected !== undefined && !/^v1:[a-f0-9]{64}$/.test(expected)) throw new EngineRequestError("无效的工作流版本", 400);
        // A separate path fails closed on old engines. Never retry a rejected pin as an ordinary POST.
        const body = await this.request<{ id?: string; workflow_revision?: string; execution_route?: Record<string, unknown> }>(request.continuation ? (expected ? "/v1/videos/pinned-continuation" : "/v1/videos/continuation") : expected ? "/v1/videos/pinned" : "/v1/videos", {
            method: "POST", redirect: "error",
            ...(request.requestId ? { headers: { "x-canvas-video-request-id": request.requestId,
                ...(request.canvasBatch ? {"x-canvas-batch-id":request.canvasBatch.id,"x-canvas-batch-segment":request.canvasBatch.key,"x-comfyui2api-local-engine":"1"} : {}),
                ...(request.fixedLocalPromptQueue?{"x-canvas-fixed-local-queue":request.fixedLocalPromptQueue}:{}) } } : {}),
            body: JSON.stringify({
                model: request.model,
                ...(request.executionOnly === true ? { executionOnly: true } : {}),
                ...(expected ? { expected_workflow_revision: expected } : {}),
                prompt: request.prompt,
                fields: request.fields,
                ...(request.continuation ? { continuation: request.continuation } : {}),
                ...(request.images?.length ? { images: request.images } : {}),
                ...(request.videos?.length ? { videos: request.videos } : {}),
                ...(request.audios?.length ? { audios: request.audios } : {}),
                ...(request.firstFrame ? { first_frame: request.firstFrame } : {}),
                ...(request.lastFrame ? { last_frame: request.lastFrame } : {}),
                ...request.nativeVideo,
                ...(request.executionOnly && !request.nativeVideo?.negative_prompt?.trim() ? {negative_prompt:undefined} : {}),
                ...(request.seconds ? { seconds: request.seconds } : {}),
                ...(request.size ? { size: request.size } : {}),
            }),
        });
        const taskId = engineJobId(body?.id);
        if (!taskId) throw new EngineRequestError("执行引擎没有返回视频任务 id", 500);
        // Keep the real task ID even for an incomplete receipt. A missing or mismatched
        // revision is unknown, never evidence that the workflow matched or should be rerun.
        return { taskId, ...(expected && body.workflow_revision === expected ? { workflowRevision: expected } : {}), ...(body.execution_route && typeof body.execution_route === "object" ? { executionRoute: body.execution_route } : {}) };
    }

    /** Only the exact, versioned engine receipt is evidence. A missing row/HTTP 404 is not rejection. */
    async lookupVideoSubmission(requestId: string, model: string, expected?: string): Promise<
        { outcome: "accepted"; taskId: string; workflowRevision?: string } | { outcome: "not_submitted" } | null> {
        const body = await this.request<{
            object?: string; request_id?: string; model?: string; workflow_revision?: string;
            outcome?: string; task_id?: string;
        }>(`/v1/video-submissions/${encodeURIComponent(requestId)}`, { cache: "no-store", redirect: "error" });
        if (body?.object !== "canvas.video_submission.v1" || body.request_id !== requestId || body.model !== model
            || (body.workflow_revision ?? undefined) !== expected) return null;
        if (body.outcome === "not_submitted" && body.task_id == null) return { outcome: "not_submitted" };
        const taskId = engineJobId(body.task_id);
        return body.outcome === "accepted" && taskId ? { outcome: "accepted", taskId, ...(expected ? { workflowRevision: expected } : {}) } : null;
    }

    /** 轮询中可重试的瞬时错误：网络断线(status=0)、请求超时/冲突/过早/限流、5xx、任务暂不可见(404)。 */
    private static isTransientPollError(error: unknown): boolean {
        if (!(error instanceof EngineRequestError)) return false;
        const s = error.status;
        if (s === 0) return true;                       // 网络断线 / fetch failed
        if (s === 404) return true;                     // 任务刚提交、查询侧还没可见
        if ([408, 409, 425, 429].includes(s)) return true;
        return s >= 500;
    }

    /** 轮询视频任务到终态；瞬时断线沿原 taskId 继续查询，不重新提交（对齐影策断线重连）。 */
    async waitVideo(taskId: string, options: { timeoutMs?: number; pollMs?: number; maxTransient?: number; signal?: AbortSignal; requireTaskId?: boolean; singleObservation?: boolean } = {}): Promise<{ status: string; media: EngineMedia[]; error?: string; errorCode?: typeof MISSING_RUNNER_NODE | typeof TELA_OBSERVATION_ARCHIVED | typeof ENGINE_ARCHIVE_PENDING }> {
        const timeoutMs = options.timeoutMs ?? this.timeoutMs;
        const pollMs = options.pollMs ?? 500;
        const maxTransient = options.maxTransient ?? 12;   // 连续瞬时错误上限，防死循环
        const deadline = Date.now() + timeoutMs;
        const { signal } = options;
        let transientFailures = 0;
        while (Date.now() < deadline) {
            let body: { id?: string; status?: string; media?: EngineMedia[]; error?: unknown };
            try {
                body = await this.request(`/v1/videos/${encodeURIComponent(taskId)}`, {
                    signal, ...(options.requireTaskId ? { cache: "no-store", redirect: "error" } : {}),
                });
            } catch (error) {
                // 断线/限流等瞬时错误：重试查询原任务，绝不抛出让上层重新提交（否则同一段重复出片）。
                if (!CanvasEngineClient.isTransientPollError(error)) throw error;
                transientFailures++;
                if (transientFailures > maxTransient) throw error;
                // 退避：pollMs → 最多 8×pollMs，和影策指数退避同思路。
                const backoff = Math.min(pollMs * Math.pow(2, transientFailures - 1), 8 * pollMs);
                await delay(backoff, undefined, { signal });
                continue;
            }
            transientFailures = 0;   // 查询成功即清零，允许后续再次断线重连
            if (!body || typeof body !== "object" || Array.isArray(body)) throw new EngineRequestError("无效的引擎视频状态回执", 502, taskId);
            if ((options.requireTaskId || body.id !== undefined) && body.id !== taskId) throw new EngineRequestError("引擎状态回执与所查询的视频任务不符", 502, taskId);
            const status = String(body.status ?? "");
            if (options.requireTaskId && !["queued", "pending", "running", "in_progress", "succeeded", "completed", "failed", "cancelled", "canceled"].includes(status)) {
                throw new EngineRequestError("引擎未确认原视频任务的状态", 502, taskId);
            }
            // 引擎按 OpenAI 词表返回 queued/in_progress/completed/failed；
            // 老代码只认内部词 succeeded，会一直等到超时（节点永远停在 loading）。
            if (["succeeded", "completed", "failed", "cancelled", "canceled"].includes(status)) {
                const normalized = status === "completed" ? "succeeded" : status === "canceled" ? "cancelled" : status;
                const code = status === "failed" && body.error && typeof body.error === "object" && "code" in body.error ? body.error.code : undefined;
                const errorCode = code === MISSING_RUNNER_NODE || code === TELA_OBSERVATION_ARCHIVED || code === ENGINE_ARCHIVE_PENDING ? code : undefined;
                if (errorCode && body.id !== taskId) throw new EngineRequestError("引擎错误回执未标明原视频任务", 502, taskId);
                return { status: normalized, media: body.media ?? [], error: engineErrorText(body.error), ...(errorCode ? { errorCode } : {}) };
            }
            if (options.singleObservation) return { status, media: [] };
            await delay(pollMs, undefined, { signal });
        }
        throw new EngineRequestError("等待视频任务超时；任务仍在运行，可用 task_id 轮询", 504, taskId);
    }

    async generateImages(request: EngineImageRequest): Promise<{ taskId: string; media: EngineMedia[]; seed?: number }> {
        const body = await this.request<{ data?: Array<{ url?: string }>; task_id?: string; seed?: number }>("/v1/images/generations", {
            method: "POST",
            body: JSON.stringify({
                model: request.model,
                ...(request.executionOnly === true ? { executionOnly: true } : {}),
                prompt: request.prompt,
                fields: request.fields,
                ...(request.images?.length ? { images: request.images } : {}),
                ...(request.size ? { size: request.size } : {}),
                ...(request.quality ? { quality: request.quality } : {}),
                ...(request.count && request.count > 1 ? { n: request.count } : {}),
            }),
        });
        return {
            taskId: String(body.task_id ?? ""),
            media: (body.data ?? []).map((item) => ({ url: String(item.url ?? "") })),
            ...(typeof body.seed === "number" && Number.isFinite(body.seed) ? { seed: body.seed } : {}),
        };
    }

    async exactTaskStatus(taskId: string, signal?: AbortSignal): Promise<string> {
        const body = await this.request<{ id?: string; status?: string }>(`/v1/tasks/${encodeURIComponent(taskId)}`, { cache: "no-store", redirect: "error", signal });
        if (body?.id !== taskId || typeof body.status !== "string") {
            throw new EngineRequestError("引擎状态回执与原任务不符", 502, taskId);
        }
        return body.status;
    }

    /** Read or send cancellation for exactly one gateway job. A gateway status alone
     * cannot establish that Tela deleted its upstream job. Never follow redirects. */
    async cancellationReceipt(taskId: string, send = false) {
        const body = await this.request<{ id?: string; status?: string; remoteCancellation?: Record<string,unknown> }>(
            `/v1/tasks/${encodeURIComponent(taskId)}${send ? "/cancel" : ""}`,
            { method: send ? "POST" : "GET", redirect: "error", cache: "no-store", ...(send ? {headers:{"x-canvas-cancel-once":"1"}} : {}) });
        if (body?.id !== taskId || !["queued","pending","running","in_progress","succeeded","completed","failed","cancelled","canceled"].includes(body.status ?? "")) {
            throw new EngineRequestError("取消回执与原引擎任务不符", 502, taskId);
        }
        const remote = body.remoteCancellation;
        const known = remote?.provider === "tela" && typeof remote.state === "string" && remote.state !== "gateway_cancelled"
            && Object.hasOwn(engineCancelMessages, remote.state);
        const state = known ? remote!.state as keyof typeof engineCancelMessages
            : ["cancelled","canceled"].includes(body.status!) ? "gateway_cancelled"
            : ["succeeded","completed","failed"].includes(body.status!) ? "already_terminal" : "unconfirmed";
        const mechanism = known && state === "confirmed" && (remote?.mechanism === "native_delete" || remote?.mechanism === "managed_process_exit") ? remote.mechanism : undefined;
        const message = mechanism === "managed_process_exit" ? "原任务的受管 Tela 进程已退出，端口已释放"
            : known && typeof remote?.message === "string" && remote.message.length > 0 && remote.message.length <= 240 ? remote.message : engineCancelMessages[state];
        return { state, message, ...(mechanism ? {mechanism} : {}), gatewayStatus:body.status!, gatewayRecorded:known,
            ...(known && typeof remote!.taskId === "string" ? {providerTaskId:remote!.taskId} : {}) };
    }

    async cancel(taskId: string): Promise<void> {
        // Legacy best-effort image callers have no durable cancellation outbox.
        await this.request(`/v1/tasks/${encodeURIComponent(taskId)}/cancel`, { method: "POST", redirect: "error" }).catch(() => undefined);
    }

    /** 失败/取消后按 clientId 接回引擎里仍在执行的同一次 prompt（不重新提交）。 */
    async reclaimTask(taskId: string): Promise<{ status: "running" | "noop"; promptId?: string; remoteTaskId?: string }> {
        const body = await this.request<unknown>(`/api/tasks/${encodeURIComponent(taskId)}/reclaim`, { method: "POST", redirect: "error" });
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new EngineRequestError("无效的原任务回捞回执", 502, taskId);
        const envelope = body as { id?: unknown; reclaim?: unknown; status?: unknown; error?: unknown };
        if (envelope.id !== undefined && envelope.id !== taskId) throw new EngineRequestError("回捞回执与原任务不符", 502, taskId);
        // The task summary can retain its previous archive error during recovery.
        // Only the nested action describes whether reclaim itself was accepted.
        const action = Object.hasOwn(envelope, "reclaim") ? envelope.reclaim : envelope;
        if (!action || typeof action !== "object" || Array.isArray(action)) throw new EngineRequestError("无效的原任务回捞操作回执", 502, taskId);
        const outcome = action as { status?: unknown; promptId?: unknown; remoteTaskId?: unknown; error?: unknown };
        if (outcome.error) throw new EngineRequestError(`执行引擎回捞失败：${engineErrorText(outcome.error)}`, 502, taskId);
        if (outcome.status !== "running" && outcome.status !== "noop") throw new EngineRequestError("引擎未确认原任务回捞操作", 502, taskId);
        return { status: outcome.status, ...(typeof outcome.promptId === "string" ? { promptId: outcome.promptId } : {}),
            ...(typeof outcome.remoteTaskId === "string" ? { remoteTaskId: outcome.remoteTaskId } : {}) };
    }

    /**
     * 任务详情（含生成态预览帧）。预览帧只在引擎内存里、随轮询现取，
     * 仅供画布节点生成态显示，绝不参与产物回写或归档。
     */
    async taskDetail(taskId: string): Promise<{ id?: string; kind?: string; status?: string; preview?: EngineTaskLivePreview | null }> {
        return await this.request<{ id?: string; kind?: string; status?: string; preview?: EngineTaskLivePreview | null }>(`/api/tasks/${encodeURIComponent(taskId)}`, { cache: "no-store", redirect: "error" });
    }

    /** Tela has a separate binary preview endpoint. The advertised URL is only
     * an availability signal; never fetch it (or forward credentials to it). */
    async telaLivePreview(taskId: string): Promise<EngineTaskLivePreview | null> {
        if (!engineJobId(taskId)) return null;
        const path = `/v1/videos/${encodeURIComponent(taskId)}`;
        const status = await this.request<{ id?: string; status?: string; preview?: { source?: string; mime?: string; url?: string }; preview_url?: string }>(path, { cache: "no-store", redirect: "error" });
        if (status?.id !== taskId || !["queued", "running", "in_progress"].includes(String(status.status))
            || status.preview?.source !== "tela" || status.preview?.mime !== "image/png") return null;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        timer.unref?.();
        try {
            const response = await fetch(new URL(`${this.baseUrl}${path}/preview`), {
                cache: "no-store", redirect: "error", signal: controller.signal,
                headers: { accept: "image/png", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
            });
            const limit = 8 * 1024 * 1024;
            const length = Number(response.headers.get("content-length") || 0);
            if (!response.ok || response.headers.get("content-type")?.split(";")[0].trim() !== "image/png" || length > limit || !response.body) {
                await response.body?.cancel();
                return null;
            }
            const reader = response.body.getReader();
            const chunks: Uint8Array[] = [];
            let bytes = 0;
            for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                bytes += value.byteLength;
                if (bytes > limit) { await reader.cancel(); return null; }
                chunks.push(value);
            }
            const png = Buffer.concat(chunks, bytes);
            if (png.length < 24 || !png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return null;
            const readInteger = (name: string) => {
                const text = response.headers.get(name);
                return text && /^\d+$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : undefined;
            };
            // Same normalized shape as Comfy/KJ. Preview is transient, not media.
            return { dataUrl: `data:image/png;base64,${png.toString("base64")}`, mime: "image/png", source: "step",
                step: readInteger("x-tela-preview-step"), total: readInteger("x-tela-preview-steps"), updatedAt: Date.now() };
        } finally {
            clearTimeout(timer);
        }
    }

    /** 服务端到服务端转发（画布 `/api/engine/*` 代理用），令牌只在这条链路里出现。 */
    async proxyFetch(url: string, init: { method: string; body?: string; contentType?: string }): Promise<{ status: number; contentType: string; body: Buffer }> {
        const response = await fetch(url, {
            method: init.method,
            ...(init.body ? { body: init.body } : {}),
            headers: {
                ...(init.body ? { "content-type": init.contentType ?? "application/json" } : {}),
                ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
            },
        });
        return {
            status: response.status,
            contentType: response.headers.get("content-type") ?? "application/json",
            body: Buffer.from(await response.arrayBuffer()),
        };
    }

    /** Persist only stable gateway-local output addresses, never signed or foreign URLs.
     * Unsupported descriptors can be recovered by re-querying the original receipt. */
    recoverableVideoMedia(items: EngineMedia[]): EngineMedia[] {
        let origin: string;
        try { origin = new URL(this.baseUrl).origin; } catch { return []; }
        if (!items.length || !items.every(item => {
            try { const u = new URL(item.url); return u.origin === origin && !u.username && !u.password && !u.hash && !u.search; } catch { return false; }
        })) return [];
        return items.map(({url,storage_key,mime_type,filename})=>({url,...(storage_key?{storage_key}:{}),...(mime_type?{mime_type}:{}),...(filename?{filename}:{})}));
    }

    /** 带鉴权地下载引擎产物（`/media/` 同样受 Bearer 保护）。 */
    async fetchMedia(url: string): Promise<Response> {
        const response = await fetch(url, { headers: this.token ? { authorization: `Bearer ${this.token}` } : {} });
        if (!response.ok || !response.body) throw new EngineRequestError(`产物下载失败：${url}`, response.status);
        return response;
    }
}

/**
 * 引擎产物落到画布媒体库：画布侧下游（回写、生成日志、前端 URL）都按本地 storageKey 工作，
 * 所以先下载再入库。两份库同时存在是当前阶段已确认的代价；换成纯引用要连带改回写链路。
 */
export async function importEngineMedia(
    media: MediaStore,
    items: EngineMedia[],
    fetchMedia: (url: string) => Promise<Response> = async (url) => {
        const response = await fetch(url);
        if (!response.ok || !response.body) throw new EngineRequestError(`产物下载失败：${url}`, response.status);
        return response;
    },
): Promise<Array<{ url: string; storageKey: string; mimeType: string; filename?: string; bytes?: number }>> {
    const imported = [];
    for (const item of items) {
        if (!item.url) continue;
        const response = await fetchMedia(item.url);
        if (!response.body) throw new EngineRequestError(`产物响应没有内容：${item.url}`, response.status);
        const stored = await media.storeStream(Readable.fromWeb(response.body as never), {
            name: item.filename,
            mimeType: item.mime_type || response.headers.get("content-type") || "",
            category: "output",
            ...(Number.isFinite(item.duration_ms) && Number(item.duration_ms) > 0 ? { durationMs: Math.round(Number(item.duration_ms)) } : {}),
        });
        imported.push({
            url: media.url(stored),
            storageKey: stored.storageKey,
            mimeType: stored.mimeType,
            filename: item.filename,
            bytes: stored.bytes,
            ...(stored.durationMs ? { durationMs: stored.durationMs } : {}),
        });
    }
    return imported;
}

/**
 * 通用 OpenAI 图片调用（不依赖引擎包里的 provider）。
 *
 * 画布对「任意 OpenAI 兼容服务」的图片能力就走这一条：有参考图打 `/v1/images/edits`，
 * 没有打 `/v1/images/generations`；`data[].url` 与 `data[].b64_json` 都支持。
 * 这样画布不再需要 import 引擎的 chatgpt-image，渠道填个 baseUrl 就能接。
 */
export type OpenAIImageInput = {
    baseUrl: string;
    token?: string;
    model: string;
    prompt?: string;
    size?: string;
    quality?: string;
    count?: number;
    references?: Array<{ mimeType: string; data: Buffer }>;
    /** 渠道级额外参数：原样并进请求体（引擎认 params / overrides / 任意字段名；普通 OpenAI 服务会忽略未知键）。 */
    extra?: Record<string, unknown>;
};

export async function generateImagesOpenAI(input: OpenAIImageInput): Promise<{ urls: string[]; blobs: Array<{ mimeType: string; data: Buffer }> }> {
    const base = input.baseUrl.replace(/\/+$/, "").replace(/\/v1$/i, "");
    const headers: Record<string, string> = input.token ? { authorization: `Bearer ${input.token}` } : {};
    const count = Math.max(1, Math.min(4, Math.floor(input.count || 1)));
    const references = input.references ?? [];

    let response: Response;
    // Muse2API 的网关别名与 Meta 官方版本号（muse-image-1.0/2.0）共用同一条
    // generations JSON 通道：参考图放进有序 images 数组，不依赖 multipart edits。
    if (MUSE_IMAGE_MODEL_RE.test(input.model)) {
        const size = input.size?.trim();
        response = await fetch(`${base}/v1/images/generations`, {
            method: "POST", headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify({ ...(input.extra ?? {}), model: input.model, prompt: input.prompt ?? "",
                ...(size ? { size } : {}), n: count, response_format: "b64_json",
                ...(references.length ? { images: references.map(reference => ({ url: `data:${reference.mimeType || "image/png"};base64,${reference.data.toString("base64")}` })) } : {}),
            }), signal: AbortSignal.timeout(600_000),
        });
    } else if (references.length) {
        const form = new FormData();
        form.append("model", input.model);
        if (input.prompt) form.append("prompt", input.prompt);
        if (input.size) form.append("size", input.size);
        if (input.quality) form.append("quality", input.quality);
        form.append("n", String(count));
        if (input.extra && Object.keys(input.extra).length) form.append("params", JSON.stringify(input.extra));
        references.forEach((reference, index) => {
            const ext = reference.mimeType.includes("jpeg") ? "jpg" : reference.mimeType.split("/").pop() || "png";
            form.append("image", new Blob([new Uint8Array(reference.data)], { type: reference.mimeType || "image/png" }), `ref-${index}.${ext}`);
        });
        response = await fetch(`${base}/v1/images/edits`, { method: "POST", headers, body: form, signal: AbortSignal.timeout(600_000) });
    } else {
        response = await fetch(`${base}/v1/images/generations`, {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify({
                model: input.model,
                prompt: input.prompt ?? "",
                ...(input.size ? { size: input.size } : {}),
                ...(input.quality ? { quality: input.quality } : {}),
                n: count,
                response_format: "url",
                ...(input.extra && Object.keys(input.extra).length ? input.extra : {}),
            }),
            signal: AbortSignal.timeout(600_000),
        });
    }

    if (!response.ok) {
        const text = await response.text().catch(() => "");
        const route = MUSE_IMAGE_MODEL_RE.test(input.model) || !references.length ? "/v1/images/generations" : "/v1/images/edits";
        throw new Error(`图片接口 ${route} 返回 HTTP ${response.status}：${text.slice(0, 300)}${response.status === 404 ? "；请核对所选渠道的 Base URL 与接口版本" : ""}`);
    }
    const payload = await response.json() as { data?: Array<{ url?: string; b64_json?: string }> };
    const urls: string[] = [];
    const blobs: Array<{ mimeType: string; data: Buffer }> = [];
    for (const item of payload.data ?? []) {
        if (item.url) urls.push(item.url);
        else if (item.b64_json) blobs.push({ mimeType: "image/png", data: Buffer.from(item.b64_json, "base64") });
    }
    if (!urls.length && !blobs.length) throw new Error("图片接口没有返回任何产物");
    return { urls, blobs };
}
