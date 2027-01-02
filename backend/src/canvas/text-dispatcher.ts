import crypto from "node:crypto";
import { requestCodexText } from "@basketikun/canvas-agent/agent/codex-text";
import { normalizeImageDataUrl } from "@basketikun/canvas-agent/agent/image-input";
import { ensureImageSupport } from "@basketikun/canvas-agent/agent/vision-capability";
import type { CanvasGenerationCommand } from "@basketikun/canvas-agent/generation-contract";

import type { ResolvedConfig } from "../config.js";
import type { GenerationLog, RuntimeTask } from "../db.js";
import type { Stores } from "../stores/types.js";
import { modelOptionName, resolveConfiguredModelIdentity, modelIdentityError } from "./model-workflow.js";
import { beginChannelTask, channelIdOfModel, waitReasonHooks, withChannelSlot } from "./channel-slot.js";
import { resolveCanvasExecutor } from "./executor-registry.js";
import { prepareCanvasGenerationTarget } from "./generation-target.js";
import { generationSettingsSnapshot } from "../engine-contract/generation-settings.js";
import type { CanvasOperation } from "./project-ops.js";

export type CanvasTextReference = {
    id?: string;
    name?: string;
    dataUrl?: string;
    url?: string;
    storageKey?: string;
    mimeType?: string;
};

export type CanvasTextGenerationInput = {
    projectId?: string;
    nodeId?: string;
    /**
     * 制作台段提示词撰写的归属段 id（targetId 级别）：只作任务/日志的段维度归属，
     * 不触发任何画布回写（无 nodeId 时下文画布绑定/回写全部跳过）。后端据此把终态派生回段状态。
     */
    segmentId?: string;
    sourceNodeId?: string;
    model: string;
    prompt: string;
    references?: CanvasTextReference[];
    count?: number;
    params?: Record<string, unknown>;
    loopOutput?: CanvasGenerationCommand["loopOutput"];
    clientTaskId?: string;
    resultPolicy?: "replace-active" | "append";
};

export type TextProvider = {
    kind?: "codex-cli" | "hermes";
    /** 渠道限定标识，与 Agent 侧一致：`channelId::model`。 */
    id: string;
    name: string;
    model: string;
    baseUrl: string;
    apiKey: string;
    apiFormat: "openai" | "openai-chat";
    systemPrompt: string;
    reasoningEffort: string;
    /** 渠道里对该模型的显式视觉声明；缺省时由能力探测判断。 */
    supportsImages?: boolean;
    /** 渠道自定义请求头；内置 Content-Type / Authorization 优先。 */
    headers?: Record<string, string>;
};

type TextRequest = (provider: TextProvider, prompt: string, imageDataUrls: string[], signal?: AbortSignal) => Promise<string>;

/** 生成日志只展示模型调用设置，节点归属与运行时标记留在任务/日志绑定字段。 */
const TEXT_LOG_EXCLUDED_PARAMS = new Set(["targetTextNodeId", "nodeId", "segmentId", "generationLogHandled", "studioPromptTarget"]);

/**
 * 从 ai.config 解析一次文本调用的渠道与凭据。
 * 画布文本任务与其它后端文本调用（如右键翻译）共用，避免各自解析一份渠道规则。
 */
export function resolveTextProvider(
    aiConfig: unknown,
    modelValue: string,
    params?: { systemPrompt?: unknown; reasoningEffort?: unknown },
): TextProvider {
    const config = recordOf(aiConfig);
    const model = modelOptionName(modelValue).trim();
    const identity = resolveConfiguredModelIdentity(aiConfig, modelValue);
    if (identity.status === "missing" || identity.status === "ambiguous") throw modelIdentityError(modelValue, identity.status);
    const channel = recordOf(identity.channel);
    const declaration = identity.status === "resolved" ? identity.model : undefined;
    if (String(declaration?.script || "").trim()) throw new Error(`文本模型「${model}」使用浏览器自定义脚本，Backend 无头执行暂不支持该脚本`);
    const id = `${channel.id}::${model}`;
    const name = `${channel.name || channel.id} / ${model}`;
    const supportsImages = typeof declaration?.supportsImages === "boolean" ? declaration.supportsImages : undefined;
    if (channel.kind === "codex-cli") {
        if (!declaration || declaration.capability !== "text") throw new Error("Codex CLI 渠道只能使用已登记的文本模型");
        return { kind: "codex-cli", id, name, model, baseUrl: "", apiKey: "", apiFormat: "openai", systemPrompt: String(params?.systemPrompt ?? config.systemPrompt ?? "").trim(), reasoningEffort: String(params?.reasoningEffort || config.reasoningEffort || "auto"), ...(supportsImages === undefined ? {} : { supportsImages }) };
    }
    if (channel.kind === "hermes") {
        if (!declaration || declaration.capability !== "text") throw new Error("Hermes 渠道只能使用已登记的文本模型");
        return { kind: "hermes", id, name, model, baseUrl: "", apiKey: "", apiFormat: "openai", systemPrompt: String(params?.systemPrompt ?? config.systemPrompt ?? "").trim(), reasoningEffort: String(params?.reasoningEffort || config.reasoningEffort || "auto"), ...(supportsImages === undefined ? {} : { supportsImages }) };
    }
    const apiFormat = String(channel.apiFormat || config.apiFormat || "openai");
    if (apiFormat !== "openai" && apiFormat !== "openai-chat") throw new Error(`Backend 文本执行器暂不支持渠道协议：${apiFormat}`);
    const baseUrl = String(channel.baseUrl || "").trim();
    const apiKey = String(channel.apiKey || "").trim();
    if (!baseUrl) throw new Error(`文本模型「${model}」缺少 Base URL`);
    // 本机引擎（comfyui2api 默认不设 COMFYUI2API_TOKEN）不需要密钥：回环地址允许空 key。
    const loopback = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(baseUrl);
    if (!apiKey && !loopback) throw new Error(`文本模型「${model}」缺少 API Key`);
    const headers = headerRecord(channel.headers);
    return {
        id,
        name,
        model,
        baseUrl,
        apiKey,
        apiFormat,
        systemPrompt: String(params?.systemPrompt ?? config.systemPrompt ?? "").trim(),
        reasoningEffort: String(params?.reasoningEffort || config.reasoningEffort || "auto"),
        ...(supportsImages === undefined ? {} : { supportsImages }),
        ...(headers ? { headers } : {}),
    };
}

/** Backend 原生文本执行器：无浏览器时也能运行画布识图/文本生成并回写结果节点。 */
export class CanvasTextDispatcher {
    private readonly controllers = new Map<string, AbortController>();

    constructor(
        private readonly config: ResolvedConfig,
        private readonly stores: Stores,
        private readonly requestText: TextRequest = requestOpenAiText,
        private readonly stallMs = Math.max(60_000, Number(process.env.CANVAS_TEXT_STALL_MS) || 5 * 60_000),
    ) {}

    /**
     * Hermes 渠道（导演 agent 的运行时）由宿主注入：text-dispatcher 拿不到
     * HermesAgent（它在 index.ts 里创建得更晚），所以用 setter 而不是构造参数。
     */
    private hermesRunner?: (request: { model: string; prompt: string; imageDataUrls: string[]; signal?: AbortSignal; taskId?: string; recoverOnly?: boolean }) => Promise<string>;

    setHermesRunner(runner: (request: { model: string; prompt: string; imageDataUrls: string[]; signal?: AbortSignal; taskId?: string; recoverOnly?: boolean }) => Promise<string>) {
        this.hermesRunner = runner;
    }

    /** 导演 agent（Hermes）跑一次文本生成；图片参考暂不支持（Hermes structured 吃文件路径，与 dataUrl 通道不同）。 */
    private async runHermes(provider: TextProvider, prompt: string, imageDataUrls: string[], signal?: AbortSignal, taskId?: string, recoverOnly?: boolean) {
        if (!this.hermesRunner) throw new Error("Hermes 运行时不可用：导演 agent 未连接（请确认设置里的导演渠道已启动）");
        if (imageDataUrls.length) throw new Error("Hermes 渠道的文本任务暂不支持图片参考，请改用 API 渠道或去掉参考图");
        return await this.hermesRunner({ model: provider.model, prompt, imageDataUrls, signal, taskId, recoverOnly });
    }

    start(rawInput: CanvasTextGenerationInput) {
        let input = this.prepareInput(rawInput);
        const provider = this.resolveProvider(input);
        const executor = resolveCanvasExecutor({ mode: "text", model: provider.model });
        const taskId = input.clientTaskId || `canvas-text-${crypto.randomUUID()}`;
        const existing = this.stores.tasks.get(taskId);
        if (existing) return { taskId: existing.id, executor };
        if (this.stores.tasks.getTombstone?.(taskId)) throw Object.assign(new Error(`TASK_HISTORY_PRUNED: ${taskId}`), { code: "TASK_HISTORY_PRUNED", retryable: false });
        const active = this.findActiveTask(input);
        if (active) return { taskId: active.id, executor: active.executor || executor };
        let project = this.canvasTarget(input);
        let createOperations: CanvasOperation[] = [];
        const source = project && input.nodeId ? arrayRecords(project.nodes).find((node) => node.id === input.nodeId) : undefined;
        if (source?.type === "config" && recordOf(source.metadata).smart === true) {
            const prepared = prepareCanvasGenerationTarget(this.stores, {
                ...input,
                mode: "text",
                params: { ...(input.params || {}), targetTextNodeId: input.nodeId },
            }, taskId);
            input = prepared.command as CanvasTextGenerationInput;
            project = prepared.project;
            createOperations = prepared.createOperations;
        }

        const task = this.stores.tasks.create(taskId, "canvas-text", input, {
            projectId: input.projectId,
            nodeId: input.nodeId,
            segmentId: input.segmentId,
            executor,
            model: provider.model,
            count: input.count,
            resultPolicy: input.resultPolicy || "replace-active",
        });
        try {
            if (project) this.stores.projects.applyOperations(input.projectId!, Number(project.revision || 0), [
                ...createOperations,
                {
                    type: "update_node", id: input.nodeId!,
                    metadata: { runtimeTaskId: task.id, status: "loading", runProgress: 0 },
                    metadataDelete: ["errorDetails"],
                },
            ], { operationId: `text-task-bind:${task.id}`, runtimeWrite: true, source: { clientId: `task:${task.id}`, kind: "task", label: "文本生成任务" } });
        } catch (error) {
            this.stores.tasks.update(task.id, { status: "failed", error: error instanceof Error ? error.message : String(error) });
            throw error; // 绑定未落库不得调用模型，也不能让恢复流程盲目接管节点。
        }
        const logId = this.createLog(input, provider.model, provider.reasoningEffort, task);
        const startedAt = Date.now();
        const controller = new AbortController();
        this.controllers.set(task.id, controller);
        void withChannelSlot(this.stores, "text", channelIdOfModel(input.model), () => this.execute(input, provider, task, controller, logId, startedAt), waitReasonHooks(this.stores, task.id, logId)).catch((error) => {
            const failure = error instanceof Error ? error : new Error(String(error));
            const current = this.stores.tasks.get(task.id);
            if (current && current.status !== "cancelled" && current.status !== "failed") {
                this.stores.tasks.update(task.id, { status: "failed", error: failure.message });
                this.markCanvasFailed(task.id, input, failure.message, false);
                this.finishLog(logId, "failed", failure.message);
            }
        }).finally(() => this.controllers.delete(task.id));
        return { taskId: task.id, executor };
    }

    retry(task: RuntimeTask) {
        if (task.kind !== "canvas-text") throw new Error(`任务类型 ${task.kind} 不是画布文本任务`);
        const input = task.input as CanvasTextGenerationInput;
        // 插件只在首次提交时自行登记日志；任务中心重试时由 Backend 为新任务补一条记录。
        const { generationLogHandled: _generationLogHandled, ...params } = input.params || {};
        const result = this.start({ ...input, params, clientTaskId: `canvas-text-retry-${crypto.randomUUID()}` });
        const retried = this.stores.tasks.get(result.taskId);
        if (!retried) throw new Error("文本重试任务创建失败");
        this.stores.tasks.addEvent(retried.id, "retry", { parentTaskId: task.id });
        return retried;
    }

    resume(task: RuntimeTask) {
        if (task.kind !== "canvas-text" || !["queued", "running"].includes(task.status)) return;
        if (this.controllers.has(task.id) || this.stores.tasks.get(task.id)?.status !== task.status) return;
        const input = task.input as CanvasTextGenerationInput;
        const log = this.findLog(task.id);
        const startedAt = log ? Date.parse(log.startedAt) : Date.parse(task.createdAt);
        let provider: TextProvider;
        try {
            const project = this.canvasTarget(input);
            const node = project && arrayRecords(project.nodes).find((node) => node.id === input.nodeId);
            if (task.status === "running") {
                const saved = arrayRecords(task.result?.texts);
                if (saved.length === Math.max(1, Math.min(4, Math.floor(Number(input.count || 1))))
                    && saved.every((item,i) => item.index === i && typeof item.content === "string" && item.content.trim())) {
                    const contents = saved.map(item => String(item.content));
                    if (!project || recordOf(node?.metadata).runtimeTaskId === task.id)
                        this.writeBackCanvasText(task.id, input, contents, String(task.params.model || input.model), String(input.params?.reasoningEffort || "auto"));
                    this.completeExternalLog(task.id, contents);
                    this.stores.tasks.update(task.id, { status: "succeeded", progress: 1 });
                    return;
                }
            }
            if (project && recordOf(node?.metadata).runtimeTaskId !== task.id) throw new Error("文本任务已失去节点绑定，保留当前画布，不恢复旧任务");
            provider = this.resolveProvider(input);
            if (provider.kind !== "hermes" && task.status === "running") throw new Error("文本请求已中断，原输入和已返回的内容已保留；未自动重跑");
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.stores.tasks.update(task.id, { status: "failed", error: message });
            this.markCanvasFailed(task.id, input, message, false);
            this.finishLog(log?.id || null, "failed", message);
            return;
        }
        const controller = new AbortController();
        this.controllers.set(task.id, controller);
        return withChannelSlot(this.stores, "text", channelIdOfModel(input.model), () => this.execute(input, provider, task, controller, log?.id || null, startedAt), waitReasonHooks(this.stores, task.id, log?.id || null)).catch((error) => {
            const failure = error instanceof Error ? error : new Error(String(error));
            const current = this.stores.tasks.get(task.id);
            if (current && current.status !== "cancelled" && current.status !== "failed") {
                this.stores.tasks.update(task.id, { status: "failed", error: failure.message });
                this.markCanvasFailed(task.id, input, failure.message, false);
                this.finishLog(log?.id || null, "failed", failure.message);
            }
        }).finally(() => this.controllers.delete(task.id));
    }

    cancel(id: string) {
        const task = this.stores.tasks.get(id);
        if (!task || !["queued", "running"].includes(task.status)) throw new Error(`任务状态 ${task?.status || "unknown"} 不可取消`);
        this.controllers.get(id)?.abort();
        const cancelled = this.stores.tasks.cancel(id);
        this.markCanvasFailed(id, task.input as CanvasTextGenerationInput, "", true);
        this.finishLog(this.findLog(id)?.id || null, "cancelled");
        return cancelled;
    }

    private async execute(input: CanvasTextGenerationInput, provider: TextProvider, task: RuntimeTask, controller: AbortController, logId: string | null = null, startedAt = Date.now()) {
        if (!beginChannelTask(this.stores.tasks, task, { progress: 0.05 })) return;
        // 参考图在进入模型前统一归一化（EXIF 转正、限边、限体积），与 Agent 侧共用同一实现。
        const imageDataUrls = await Promise.all((input.references || []).map(async (reference) => normalizeImageDataUrl(await this.referenceDataUrl(reference))));
        if (imageDataUrls.length) await ensureImageSupport(provider, controller.signal);
        const count = Math.max(1, Math.min(4, Math.floor(Number(input.count || 1))));
        const recovering = task.status === "running";
        const contents: string[] = recovering ? arrayRecords(task.result?.texts).map(item => String(item.content)) : [];
        // Hermes 渠道偶发 ACP 会话有心跳但始终不产出正文，runHermesPooled 的 agent.lastActivityAt
        // 看门狗不会触发；按任务级「无产出」上限兜底，终止原任务并留下可操作诊断，不自动重跑。
        const stallMs = this.stallMs;
        const withStallGuard = <T>(pending: Promise<T>): Promise<T> => {
            if (provider.kind !== "hermes") return pending;
            let timer: ReturnType<typeof setTimeout> | undefined;
            return Promise.race([pending, new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    controller.abort();
                    reject(new Error(`HERMES_TEXT_TASK_STALLED: Hermes 文本任务 ${Math.round(stallMs / 1000)} 秒未产出文本，已终止原任务（未自动重跑，可安全重试）`));
                }, stallMs);
                timer.unref?.();
            })]).finally(() => { if (timer) clearTimeout(timer); });
        };
        for (let index = contents.length; index < count; index++) {
            if (controller.signal.aborted) return;
            const content = (provider.kind === "hermes"
                ? await withStallGuard(this.runHermes(provider, input.prompt, imageDataUrls, controller.signal, count === 1 ? task.id : `${task.id}:part:${index + 1}`, recovering))
                : await this.requestText(provider, input.prompt, imageDataUrls, controller.signal)).trim();
            if (controller.signal.aborted) return; // 提供方可能忽略 AbortSignal；迟到结果不能把 cancelled 改回 succeeded。
            if (!content) throw new Error("文本模型返回了空内容");
            contents.push(content);
            this.stores.tasks.update(task.id, { progress: 0.1 + ((index + 1) / count) * 0.75, result: {texts: contents.map((content,index) => ({index,content}))} });
        }
        this.writeBackCanvasText(task.id, input, contents, provider.model, provider.reasoningEffort);
        this.updateLog(logId, {
            status: "success",
            outputs: contents.map((content, index) => ({ type: "text", text: content, index })),
            finishedAt: new Date().toISOString(),
            durationMs: Math.max(0, Date.now() - startedAt),
        });
        const result = { texts: contents.map((content, index) => ({ index, content })) };
        this.stores.tasks.update(task.id, { status: "succeeded", progress: 1, result });
        this.stores.tasks.addEvent(task.id, "result", result);
    }

    /** 浏览器脚本/浏览器模型文本任务与原生文本共用同一套生成日志。 */
    beginExternalLog(task: RuntimeTask) {
        const input = task.input as CanvasTextGenerationInput;
        return this.createLog(input, modelOptionName(String(input.model || "")), String(input.params?.reasoningEffort || "auto"), task);
    }

    completeExternalLog(taskId: string, contents: string[]) {
        const log = this.findLog(taskId);
        if (!log || !["queued", "running"].includes(log.status)) return;
        this.updateLog(log.id, {
            status: "success",
            outputs: contents.map((content, index) => ({ type: "text", text: content, index })),
            finishedAt: new Date().toISOString(),
            durationMs: Math.max(0, Date.now() - Date.parse(log.startedAt)),
        });
    }

    /** 原生文本任务进入画布生成日志；调用方已自行登记（插件翻译/增强提示词）时不重复写入。 */
    private createLog(input: CanvasTextGenerationInput, model: string, reasoningEffort: string, task: RuntimeTask): string | null {
        if (!input.projectId || input.params?.generationLogHandled === true) return null;
        const count = Math.max(1, Math.min(4, Math.floor(Number(input.count || 1))));
        const settingsParams = Object.fromEntries(Object.entries(input.params || {}).filter(([key]) => !TEXT_LOG_EXCLUDED_PARAMS.has(key)));
        try {
            return this.stores.logs.create({
                projectId: input.projectId,
                nodeId: input.nodeId,
                segmentId: input.segmentId,
                status: "running",
                platform: "canvas-text",
                model,
                taskMode: input.references?.length ? "i2t" : "t2t",
                prompt: input.prompt,
                references: (input.references || []).map((reference) => ({ name: reference.name, mimeType: reference.mimeType, storageKey: reference.storageKey })),
                inputCounts: { references: input.references?.length || 0, count },
                runtimeTaskId: task.id,
                startedAt: new Date().toISOString(),
                durationMs: 0,
                outputs: [],
                params: { generationSettings: generationSettingsSnapshot(settingsParams, { count, reasoningEffort }) },
            }).id;
        } catch { return null; }
    }

    private findLog(taskId: string): GenerationLog | null {
        try { return this.stores.logs.list({ runtimeTaskId: taskId, limit: 1 })[0] || null; } catch { return null; }
    }

    private updateLog(id: string | null, patch: Partial<Omit<GenerationLog, "id" | "projectId" | "createdAt" | "updatedAt">>) {
        if (!id) return;
        try { this.stores.logs.update(id, patch); } catch { /* 日志写入失败不影响生成 */ }
    }

    private finishLog(logId: string | null, status: "failed" | "cancelled", error?: string) {
        if (!logId) return;
        let log: GenerationLog | null;
        try { log = this.stores.logs.get(logId); } catch { return; }
        if (log && !["queued", "running"].includes(log.status)) return;
        this.updateLog(logId, { status, ...(error ? { error } : {}), finishedAt: new Date().toISOString(), durationMs: Math.max(0, Date.now() - (log ? Date.parse(log.startedAt) : Date.now())) });
    }

    private canvasTarget(input: CanvasTextGenerationInput) {
        if (!input.nodeId) return null;
        if (!input.projectId) throw new Error("画布文本任务指定 nodeId 时必须提供 projectId");
        const project = this.stores.projects.get(input.projectId);
        if (!project || !arrayRecords(project.nodes).some((node) => node.id === input.nodeId)) throw new Error("画布文本生成目标不存在，未启动模型");
        const targetTextNodeId = String(input.params?.targetTextNodeId || "");
        if (targetTextNodeId) {
            const target = arrayRecords(project.nodes).find((node) => node.id === targetTextNodeId);
            if (!target || (target.type !== "text" && !(target.type === "config" && recordOf(target.metadata).smart === true))) throw new Error("文本重试结果节点不存在，未启动模型");
        }
        return project;
    }

    private prepareInput(input: CanvasTextGenerationInput): CanvasTextGenerationInput {
        const prompt = String(input.prompt || "").trim();
        if (!prompt) throw new Error("画布文本提示词为空");
        const selectedModel = String(input.model || "").trim();
        if (!selectedModel) throw new Error("画布文本生成缺少模型");
        const references = (input.references || []).map((reference) => {
            if (reference.storageKey && this.stores.media.meta(reference.storageKey)) return stripReferencePayload(reference);
            const match = /^data:([^;,]+);base64,(.+)$/s.exec(String(reference.dataUrl || ""));
            if (!match) return stripReferencePayload(reference);
            const stored = this.stores.media.store(Buffer.from(match[2], "base64"), {
                name: reference.name || "reference.png",
                mimeType: reference.mimeType || match[1] || "image/png",
                category: "input",
            });
            return stripReferencePayload({ ...reference, storageKey: stored.storageKey, url: this.stores.media.url(stored), mimeType: stored.mimeType });
        });
        return {
            ...input,
            model: selectedModel,
            prompt,
            references,
            count: Math.max(1, Math.min(4, Math.floor(Number(input.count || 1)))),
        };
    }

    private resolveProvider(input: CanvasTextGenerationInput): TextProvider {
        return resolveTextProvider(this.stores.settings.get("ai.config"), input.model, input.params);
    }

    private findActiveTask(input: CanvasTextGenerationInput) {
        const statuses = ["running", "queued"] as const;
        if (input.projectId || input.nodeId) {
            for (const status of statuses) {
                const active = this.stores.tasks.list({ kind: "canvas-text", status, projectId: input.projectId, limit: 500 })
                    .find((task) => String((task.input as CanvasTextGenerationInput).nodeId || "") === input.nodeId);
                if (active) return active;
            }
        }
        // 管线拆镜等无画布节点的文本任务没有 (projectId,nodeId) 去重键；
        // 相同 prompt+model 的在途任务必须复用，避免超时重试堆叠重复调用上游模型。
        const fingerprint = crypto.createHash("sha256")
            .update(JSON.stringify([input.prompt, input.model, input.params?.reasoningEffort || "", input.count || 1]))
            .digest("hex");
        for (const status of statuses) {
            const active = this.stores.tasks.list({ kind: "canvas-text", status, limit: 500 })
                .find((task) => {
                    const candidate = task.input as CanvasTextGenerationInput;
                    return candidate.projectId === input.projectId && candidate.nodeId === input.nodeId
                        && crypto.createHash("sha256")
                            .update(JSON.stringify([candidate.prompt, candidate.model, candidate.params?.reasoningEffort || "", candidate.count || 1]))
                            .digest("hex") === fingerprint;
                });
            if (active) return active;
        }
        return null;
    }

    private async referenceDataUrl(reference: CanvasTextReference) {
        if (reference.dataUrl) return reference.dataUrl;
        let data: Buffer;
        if (reference.storageKey && this.stores.media.meta(reference.storageKey)) {
            data = await this.stores.media.read(reference.storageKey);
        } else {
            const rawUrl = String(reference.url || "");
            if (!rawUrl) throw new Error(`参考图缺少可读取地址：${reference.name || reference.id || "unknown"}`);
            const url = rawUrl.startsWith("/") ? `${this.config.url.replace(/\/$/, "")}${rawUrl}` : rawUrl;
            const response = await fetch(url);
            if (!response.ok) throw new Error(`读取参考图失败（HTTP ${response.status}）：${reference.name || reference.id || "unknown"}`);
            data = Buffer.from(await response.arrayBuffer());
        }
        return `data:${reference.mimeType || "image/png"};base64,${data.toString("base64")}`;
    }

    /** Browser-script executors still delegate the authoritative canvas writeback here. */
    writeBackExternal(taskId: string, input: CanvasTextGenerationInput, contents: string[]) {
        return this.writeBackCanvasText(taskId, input, contents, modelOptionName(input.model), String(input.params?.reasoningEffort || "auto"));
    }

    markExternalFailed(taskId: string, input: CanvasTextGenerationInput, error: string, cancelled = false) {
        this.markCanvasFailed(taskId, input, error, cancelled);
        this.finishLog(this.findLog(taskId)?.id || null, cancelled ? "cancelled" : "failed", cancelled ? undefined : error);
    }

    private writeBackCanvasText(taskId: string, input: CanvasTextGenerationInput, contents: string[], model: string, reasoningEffort: string) {
        if (!input.projectId || !input.nodeId) return true;
        const project = this.stores.projects.get(input.projectId);
        if (!project) return false;
        const nodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, unknown>> : [];
        const source = nodes.find((item) => String(item.id || "") === input.nodeId);
        if (!source || String(recordOf(source.metadata).runtimeTaskId || "") !== taskId) return false;
        const sourceMetadata = recordOf(source.metadata);
        const previousIds = Array.isArray(sourceMetadata.generatedTextResultIds) ? sourceMetadata.generatedTextResultIds.map(String) : [];
        const operations: Array<Record<string, unknown>> = [];
        const sourceNodeId = String(input.sourceNodeId || input.nodeId);
        const targetTextNodeId = String(input.params?.targetTextNodeId || (
            source.type === "text" && sourceMetadata.generationEngine === "backend" ? input.nodeId : ""
        ));
        if (!input.loopOutput && (input.resultPolicy || "replace-active") === "replace-active") {
            for (const id of previousIds) {
                if (id === targetTextNodeId) continue;
                const previous = nodes.find((node) => String(node.id || "") === id);
                // 只清理独立文本结果节点。智能节点回写会把自身 id 记入 generatedTextResultIds，
                // 复制粘贴会把这个 id 克隆进副本元数据；不拦住 config 类型的话，
                // 运行副本会把被复制的原智能节点当「旧结果」删掉。
                if (!previous || String(previous.type || "") === "config") continue;
                operations.push({ type: "delete_node", id });
            }
        }
        const textItems = contents.map((content) => ({ id: `text-value-${crypto.randomUUID()}`, status: "success", content }));
        if (targetTextNodeId) {
            const resultMetadata = {
                content: contents[0], prompt: input.prompt, status: "success", fontSize: 14, model, reasoningEffort,
                textCount: contents.length, texts: textItems, primaryTextId: textItems[0].id, source: "Backend canvas text dispatcher",
            };
            operations.push({ type: "update_node", id: targetTextNodeId, metadata: targetTextNodeId === sourceNodeId
                ? { ...resultMetadata, primaryTextNodeId: targetTextNodeId,
                    generatedTextResultIds: input.loopOutput ? [...new Set([...previousIds, targetTextNodeId])] : [targetTextNodeId], generationTaskId: taskId }
                : resultMetadata, metadataDelete: ["runtimeTaskId", "errorDetails"] });
            if (targetTextNodeId !== sourceNodeId) operations.push({ type: "update_node", id: sourceNodeId,
                metadata: { status: "success", primaryTextNodeId: targetTextNodeId, generatedTextResultIds: [targetTextNodeId], generationTaskId: taskId },
                metadataDelete: ["runtimeTaskId", "errorDetails"] });
            this.stores.projects.applyOperations(input.projectId, Number(project.revision || 0), operations as never,
                { runtimeWrite: true, source: { clientId: `task:${taskId}`, kind: "task", label: "文本生成任务" } });
            return true;
        }
        const id = `text-${crypto.randomUUID()}`;
        const position = recordOf(source.position);
        const resultNode = {
            id,
            nodeType: "text",
            type: "add_node",
            title: `${String(source.title || "文本生成")}｜结果`,
            position: { x: Number(position.x || 0) + Number(source.width || 324) + 96, y: Number(position.y || 0) },
            width: 340,
            height: 240,
            metadata: {
                content: contents[0],
                prompt: input.prompt,
                status: "success",
                fontSize: 14,
                model,
                reasoningEffort,
                textCount: contents.length,
                texts: textItems,
                primaryTextId: textItems[0].id,
                source: "Backend canvas text dispatcher",
            },
        };
        operations.push(resultNode);
        operations.push({ type: "connect_nodes", id: `connection-${crypto.randomUUID()}`, fromNodeId: input.nodeId, toNodeId: id });
        const generatedTextResultIds = (input.resultPolicy || "replace-active") === "append" ? [...previousIds, id] : [id];
        operations.push({
            type: "update_node",
            id: sourceNodeId,
            metadata: { status: "success", primaryTextNodeId: id, generatedTextResultIds, generationTaskId: taskId },
            metadataDelete: ["runtimeTaskId", "errorDetails"],
        });
        this.stores.projects.applyOperations(input.projectId, Number(project.revision || 0), operations as never, { runtimeWrite: true, source: { clientId: `task:${taskId}`, kind: "task", label: "文本生成任务" } });
        return true;
    }

    private markCanvasFailed(taskId: string, input: CanvasTextGenerationInput, error: string, cancelled: boolean) {
        if (!input.projectId || !input.nodeId) return;
        const project = this.stores.projects.get(input.projectId);
        if (!project) return;
        const nodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, unknown>> : [];
        const nodeIds = [...new Set([input.nodeId, input.sourceNodeId].filter((id): id is string => Boolean(id)))];
        const boundIds = nodeIds.filter((id) => nodes.some((node) => String(node.id || "") === id && String(recordOf(node.metadata).runtimeTaskId || "") === taskId));
        if (!boundIds.length) return;
        this.stores.projects.applyOperations(input.projectId, Number(project.revision || 0), boundIds.map((id) => ({
            type: "update_node",
            id,
            metadata: { status: cancelled ? "cancelled" : "error", ...(cancelled ? {} : { errorDetails: error }) },
            metadataDelete: cancelled ? ["runtimeTaskId", "errorDetails"] : ["runtimeTaskId"],
        })) as never, { runtimeWrite: true, source: { clientId: `task:${taskId}`, kind: "task", label: "文本生成任务" } });
    }
}

/** Hermes 直连 runner：由 index.ts 用已存在的 productionHermes 注入；直连 requestOpenAiText 的链路（script/outline/topic/grouping/translation）由此支持 hermes 渠道。 */
let hermesTextRunner: ((request: { model: string; prompt: string; systemPrompt?: string; signal?: AbortSignal }) => Promise<string>) | undefined;
export function setHermesTextRunner(runner: (request: { model: string; prompt: string; systemPrompt?: string; signal?: AbortSignal }) => Promise<string>) {
    hermesTextRunner = runner;
}

export async function requestOpenAiText(provider: TextProvider, prompt: string, imageDataUrls: string[], signal?: AbortSignal): Promise<string> {
    if (provider.kind === "codex-cli") return requestCodexText({ model: provider.model, prompt, images: imageDataUrls, systemPrompt: provider.systemPrompt, effort: provider.reasoningEffort, signal });
    if (provider.kind === "hermes") {
        if (!hermesTextRunner) throw new Error("Hermes 文本执行器未就绪：导演渠道未连接，请用 API 模型或稍后重试");
        if (imageDataUrls.length) throw new Error("Hermes 文本任务暂不支持图片参考，请改用 API 模型");
        signal?.throwIfAborted();
        return await hermesTextRunner({ model: provider.model, prompt, systemPrompt: provider.systemPrompt, signal });
    }
    const userContent: string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> = imageDataUrls.length
        ? [{ type: "text", text: prompt }, ...imageDataUrls.map((url) => ({ type: "image_url" as const, image_url: { url } }))]
        : prompt;
    const messages = [
        ...(provider.systemPrompt ? [{ role: "system", content: provider.systemPrompt }] : []),
        { role: "user", content: userContent },
    ];
    if (provider.apiFormat === "openai-chat") return requestChatCompletions(provider, messages, signal);

    const responseInput = messages.map((message) => ({
        role: message.role,
        content: typeof message.content === "string"
            ? [{ type: "input_text", text: message.content }]
            : message.content.map((part) => part.type === "text"
                ? { type: "input_text", text: part.text }
                : { type: "input_image", image_url: part.image_url.url }),
    }));
    try {
        const payload = await postJson(provider, "/responses", {
            model: provider.model,
            input: responseInput,
            ...(provider.reasoningEffort === "auto" ? {} : { reasoning: { effort: provider.reasoningEffort } }),
        }, signal);
        return readTextPayload(payload);
    } catch (error) {
        if (error instanceof HttpError && (error.status === 401 || error.status === 403)) throw error;
        if (signal?.aborted) throw error;
        try {
            return await requestChatCompletions(provider, messages, signal);
        } catch (second) {
            const wrapped = error instanceof Error ? error : new Error(String(error));
            const aborted = wrapped.name === "AbortError" || /abort|without reason|this operation was aborted/i.test(wrapped.message);
            // 运行环境（如 WorkBuddy 运行时）对后台请求强制中断时，把 cryptic 的
            // “signal is aborted without reason” 映射为可读提示，便于排查渠道/代理/超时。
            if (aborted) throw new Error(`文本模型请求被运行环境中断（${wrapped.message}），请检查渠道 Base URL / 代理 / 超时设置`);
            throw second;
        }
    }
}

async function requestChatCompletions(provider: TextProvider, messages: Array<Record<string, unknown>>, signal?: AbortSignal) {
    const payload = await postJson(provider, "/chat/completions", { model: provider.model, messages, stream: false }, signal);
    return readTextPayload(payload);
}

/**
 * 连不上渠道时 fetch 抛出的是 libcurl / TLS / DNS 之类的底层字串（例如中转网关上游抖动时
 * 透传的 “Failed to perform, curl: (35) TLS connect error …”），直接抛给界面无法排查。
 * 这里统一转成可读提示，并把原始信息附在末尾保留诊断价值。
 */
function describeTransportError(error: unknown, baseUrl: string) {
    const message = error instanceof Error ? error.message : String(error);
    const target = baseUrl || "渠道地址";
    if (/TLS connect error|invalid library|ssl|tls|handshake/i.test(message)) return `无法连接文本模型渠道（${target}）：TLS 握手失败，通常是渠道上游或代理异常。原始错误：${message}`;
    if (/ECONNREFUSED/i.test(message)) return `无法连接文本模型渠道（${target}）：连接被拒绝，渠道服务可能未启动。原始错误：${message}`;
    if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(message)) return `无法连接文本模型渠道（${target}）：域名解析失败，请检查 Base URL 与网络。原始错误：${message}`;
    if (/fetch failed|socket hang up|ECONNRESET|UND_ERR|aborted/i.test(message)) return `无法连接文本模型渠道（${target}）：网络请求失败，请检查渠道地址、代理与超时。原始错误：${message}`;
    return message;
}

async function postJson(provider: TextProvider, path: string, body: Record<string, unknown>, signal?: AbortSignal) {
    let response: Awaited<ReturnType<typeof fetch>>;
    try {
        response = await fetch(apiUrl(provider.baseUrl, path), {
            method: "POST",
            headers: {
                ...provider.headers,
                "Content-Type": "application/json",
                // 回环引擎允许不带密钥：空 key 时不发 Authorization，免得 "Bearer " 空值被当成错误凭证
                ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {}),
            },
            body: JSON.stringify(body),
            signal,
        });
    } catch (error) {
        if (signal?.aborted) throw error;
        throw new Error(describeTransportError(error, provider.baseUrl));
    }
    const raw = await response.text();
    let payload: unknown;
    try { payload = raw ? JSON.parse(raw) : {}; } catch { payload = { error: { message: raw.slice(0, 500) } }; }
    if (!response.ok) throw new HttpError(response.status, responseError(payload) || `HTTP ${response.status}`);
    return payload;
}

function readTextPayload(value: unknown) {
    const payload = recordOf(value);
    const direct = String(payload.output_text || "").trim();
    if (direct) return direct;
    const output = Array.isArray(payload.output) ? payload.output : [];
    const responseText = output.flatMap((item) => {
        const content = Array.isArray(recordOf(item).content) ? recordOf(item).content as unknown[] : [];
        return content.flatMap((part) => {
            const entry = recordOf(part);
            const text = String(entry.text || entry.output_text || "").trim();
            return text ? [text] : [];
        });
    }).join("");
    if (responseText) return responseText;
    const choices = Array.isArray(payload.choices) ? payload.choices : [];
    const content = choices.length ? recordOf(recordOf(choices[0]).message).content : "";
    if (typeof content === "string" && content.trim()) return content.trim();
    if (Array.isArray(content)) {
        const text = content.map((part) => String(recordOf(part).text || "")).join("").trim();
        if (text) return text;
    }
    throw new Error("文本模型响应中没有可读取的文本内容");
}

function responseError(value: unknown) {
    const payload = recordOf(value);
    return String(recordOf(payload.error).message || payload.message || "");
}

function apiUrl(baseUrl: string, path: string) {
    const base = baseUrl.trim().replace(/\/+$/, "");
    return `${base.toLowerCase().endsWith("/v1") ? base : `${base}/v1`}${path}`;
}

class HttpError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

function stripReferencePayload(reference: CanvasTextReference): CanvasTextReference {
    const { dataUrl: _dataUrl, ...handle } = reference;
    return handle;
}

function arrayRecords(value: unknown): Array<Record<string, unknown>> {
    return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item)) : [];
}

function recordOf(value: unknown): Record<string, any> {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
}

/** 渠道自定义请求头（如 `x-opencode-session`）；内置鉴权头在请求处优先。 */
function headerRecord(value: unknown): Record<string, string> | undefined {
    const entries = Object.entries(recordOf(value))
        .map(([key, item]) => [key.trim(), typeof item === "string" ? item.trim() : ""] as const)
        .filter(([key, item]) => key && item && !/[\r\n]/.test(key + item));
    return entries.length ? Object.fromEntries(entries) : undefined;
}
