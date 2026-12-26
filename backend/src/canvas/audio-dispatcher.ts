import crypto from "node:crypto";

import type { CanvasProject, RuntimeTask } from "../db.js";
import type { DirectAudioBackend, DirectAudioInput } from "../engine-contract/direct-audio.js";
import type { Stores } from "../stores/types.js";
import { prepareCanvasGenerationTarget } from "./generation-target.js";
import { beginChannelTask, waitReasonHooks, withChannelSlot } from "./channel-slot.js";
import { generationSettingsSnapshot } from "../engine-contract/generation-settings.js";
import type { CanvasOperation } from "./project-ops.js";

export type CanvasAudioGenerationInput = DirectAudioInput & {
    projectId?: string;
    nodeId?: string;
    sourceNodeId?: string;
    clientTaskId?: string;
    executor?: "direct-audio" | "comfyui";
    referenceAudio?: string;
    params?: Record<string, unknown>;
};

/** Backend 权威的普通音频任务；配置节点触发时自动创建稳定的音频结果节点。 */
export class CanvasAudioDispatcher {
    private readonly children = new Map<string, string>();

    constructor(private readonly stores: Stores, private readonly directAudio?: DirectAudioBackend) {}

    start(raw: CanvasAudioGenerationInput) {
        let input = normalize(raw);
        const executor = input.executor || "direct-audio";
        if (executor === "comfyui") throw new Error("本地 ComfyUI 音频执行已下线：请改用执行引擎的音频模型");
        if (!this.directAudio) throw new Error("Backend 直连音频执行器未初始化");
        const taskId = input.clientTaskId || `canvas-audio-${crypto.randomUUID()}`;
        const existing = this.stores.tasks.get(taskId);
        if (existing) return { taskId: existing.id, executor };
        if (this.stores.tasks.getTombstone?.(taskId)) throw Object.assign(new Error(`TASK_HISTORY_PRUNED: ${taskId}`), { code: "TASK_HISTORY_PRUNED", retryable: false });
        const active = this.findActive(input);
        if (active) return { taskId: active.id, executor: String(active.executor || "direct-audio") };
        const prepared = prepareCanvasGenerationTarget(this.stores, { ...input, mode: "audio" }, taskId);
        input = prepared.command as CanvasAudioGenerationInput;
        const task = this.stores.tasks.create(taskId, "canvas-audio", input, {
            projectId: input.projectId,
            nodeId: input.nodeId,
            executor,
            model: input.model,
            ...(prepared.targetSize ? { audioTargetSize: prepared.targetSize } : {}),
        });
        if (prepared.project) {
            try {
                this.stores.projects.applyOperations(input.projectId!, Number(prepared.project.revision || 0), [
                    ...prepared.createOperations,
                    { type: "update_node", id: input.nodeId!, metadata: { runtimeTaskId: task.id, status: "loading", runProgress: 0 }, metadataDelete: ["errorDetails"] },
                    ...bindSource(prepared.project, input, task.id),
                ], { operationId: `audio-task-bind:${task.id}`, runtimeWrite: true, source: { clientId: `task:${task.id}`, kind: "task", label: "音频生成任务" } });
            } catch (error) {
                this.stores.tasks.update(task.id, { status: "failed", error: messageOf(error) });
                throw error;
            }
        }
        const startedAt = Date.now();
        const { canvasCallerHash: _hash, canvasProductionTarget: _target, ...settings } = input.params || {};
        const logId = input.projectId ? this.stores.logs.create({
            projectId: input.projectId, nodeId: input.nodeId, status: "running", platform: "canvas-audio", model: input.model,
            taskMode: "tts", prompt: input.prompt,
            references: input.referenceAudio ? [{ type: "audio", name: "referenceAudio" }] : [],
            inputCounts: { audio: input.referenceAudio ? 1 : 0 }, runtimeTaskId: task.id,
            startedAt: new Date(startedAt).toISOString(), durationMs: 0, outputs: [],
            params: { generationSettings: generationSettingsSnapshot(settings, {
                voice: input.voice ?? input.params?.voice ?? (executor === "direct-audio" ? "alloy" : undefined),
                format: input.format ?? input.params?.format ?? (executor === "direct-audio" ? "mp3" : undefined),
                speed: input.speed ?? input.params?.speed ?? (executor === "direct-audio" ? "1" : undefined),
                instructions: input.instructions ?? input.params?.instructions,
                executor, ...(input.referenceAudio ? { referenceAudio: input.referenceAudio } : {}),
            }) },
        }).id : null;
        void withChannelSlot(this.stores, "audio", input.channelId, () => this.execute(task, input, logId, startedAt), waitReasonHooks(this.stores, task.id, logId)).catch((error) => this.fail(task, input, error, logId, startedAt));
        return { taskId: task.id, executor };
    }

    retry(task: RuntimeTask) {
        if (task.kind !== "canvas-audio") throw new Error(`任务类型 ${task.kind} 不是画布音频任务`);
        const result = this.start({ ...(task.input as CanvasAudioGenerationInput), clientTaskId: `canvas-audio-retry-${crypto.randomUUID()}` });
        const retried = this.stores.tasks.get(result.taskId)!;
        this.stores.tasks.addEvent(retried.id, "retry", { parentTaskId: task.id });
        return retried;
    }

    resume(task: RuntimeTask) {
        if (this.children.has(task.id) || task.kind !== "canvas-audio" || !["queued", "running"].includes(task.status)) return;
        const input = task.input as CanvasAudioGenerationInput;
        try {
            const project = this.target(input);
            const node = project && (project.nodes as Array<Record<string, any>>).find((item) => item.id === input.nodeId);
            if (project && node?.metadata?.runtimeTaskId !== task.id) throw new Error("音频任务已失去节点绑定，不恢复旧任务");
            const logId = this.stores.logs.list({ runtimeTaskId: task.id, limit: 1 })[0]?.id || null;
            return withChannelSlot(this.stores, "audio", input.channelId, () => this.execute(task, input, logId, Date.parse(this.stores.logs.get(logId || "")?.startedAt || task.createdAt)), waitReasonHooks(this.stores, task.id, logId)).catch((error) => this.fail(task, input, error, logId, Date.parse(task.createdAt)));
        } catch (error) { this.fail(task, input, error); }
    }

    cancel(id: string) {
        const task = this.stores.tasks.get(id);
        if (!task || !["queued", "running"].includes(task.status)) throw new Error(`任务状态 ${task?.status || "unknown"} 不可取消`);
        const storedChild = this.stores.tasks.get(`audio-child-${id}`);
        const child = this.children.get(id) || (storedChild?.kind === "direct-audio" && storedChild.parentTaskId === id ? storedChild.id : undefined);
        if (child) try { if (task.executor !== "comfyui") this.directAudio?.cancel(child); } catch {}
        const cancelled = this.stores.tasks.cancel(id);
        const input = task.input as CanvasAudioGenerationInput;
        const log = this.stores.logs.list({ runtimeTaskId: id, limit: 1 })[0];
        if (log) this.stores.logs.update(log.id, { status: "cancelled", finishedAt: new Date().toISOString(), durationMs: Math.max(0, Date.now() - Date.parse(log.startedAt)) });
        if (input.projectId && input.nodeId) this.stores.projects.markCanvasAudioTaskFailed(cancelled, { projectId: input.projectId, nodeId: input.nodeId }, "");
        return cancelled;
    }

    private async execute(task: RuntimeTask, input: CanvasAudioGenerationInput, logId: string | null, startedAt: number) {
        if (!beginChannelTask(this.stores.tasks, task, { progress: 0.05 })) return;
        const childId = `audio-child-${task.id}`;
        this.children.set(task.id, childId);
        try {
            if (input.executor === "comfyui") throw new Error("本地 ComfyUI 音频执行已下线：请改用执行引擎的音频模型");
            const existing = this.stores.tasks.get(childId);
            if (!existing && this.stores.tasks.getTombstone?.(childId))
                throw new Error("原音频子任务已归档；未自动重跑");
            if (existing && (existing.kind !== "direct-audio" || existing.parentTaskId !== task.id))
                throw new Error("音频子任务归属不符；已保留原记录，未接管或重跑");
            const child = this.directAudio!.run(input, childId, { parentTaskId: task.id, channelId: input.channelId });
            for (;;) {
                if (this.stores.tasks.get(task.id)?.status !== "running") return;
                const current = this.stores.tasks.get(child.id);
                if (!current) throw new Error("音频子任务不存在");
                if (current.status === "succeeded") {
                    if (this.stores.tasks.get(task.id)?.status === "cancelled") return;
                    const media = firstMedia(current);
                    if (input.projectId && input.nodeId) {
                        const written = this.stores.projects.writeBackCanvasAudioTask({ ...task, status: "succeeded", result: { media: [media] } }, { projectId: input.projectId, nodeId: input.nodeId, prompt: input.prompt, model: input.model }, media);
                        if (!written) throw new Error("音频任务已失去节点绑定，放弃迟到结果");
                    }
                    if (this.stores.tasks.get(task.id)?.status === "cancelled") return;
                    this.stores.tasks.update(task.id, { status: "succeeded", progress: 1, result: { media: [media] } });
                    this.stores.tasks.addEvent(task.id, "result", { media: [media] });
                    if (logId) this.stores.logs.update(logId, { status: "success", outputs: [media], finishedAt: new Date().toISOString(), durationMs: Math.max(0, Date.now() - startedAt) });
                    return;
                }
                if (["failed", "cancelled"].includes(current.status)) throw new Error(current.error || `音频任务${current.status}`);
                this.stores.tasks.update(task.id, { progress: Math.min(0.95, Number(current.progress || 0) * 0.9) });
                await new Promise((resolve) => setTimeout(resolve, 250));
            }
        } finally { this.children.delete(task.id); }
    }

    private target(input: CanvasAudioGenerationInput) {
        if (!input.nodeId) return null;
        if (!input.projectId) throw new Error("画布音频任务指定 nodeId 时必须提供 projectId");
        const project = this.stores.projects.get(input.projectId);
        const node = project && (project.nodes as Array<Record<string, unknown>>).find((item) => item.id === input.nodeId);
        if (!project || (node?.type !== "audio" && !(node?.type === "config" && (node.metadata as Record<string, unknown> | undefined)?.smart === true))) throw new Error("画布音频生成目标不存在，未恢复模型");
        return project;
    }

    private findActive(input: CanvasAudioGenerationInput) {
        if (!input.projectId) return null;
        const source = input.sourceNodeId || input.nodeId;
        return this.stores.tasks.list({ kind: "canvas-audio", projectId: input.projectId, limit: 500 }).find((task) => ["queued", "running"].includes(task.status) && ((task.input as CanvasAudioGenerationInput).sourceNodeId || task.nodeId) === source) || null;
    }

    private fail(task: RuntimeTask, input: CanvasAudioGenerationInput, error: unknown, logId?: string | null, startedAt?: number) {
        const current = this.stores.tasks.get(task.id);
        if (!current || current.status === "cancelled") return;
        const message = messageOf(error);
        const failed = this.stores.tasks.update(task.id, { status: "failed", error: message });
        const log = logId ? this.stores.logs.get(logId) : this.stores.logs.list({ runtimeTaskId: task.id, limit: 1 })[0];
        if (log) this.stores.logs.update(log.id, { status: "failed", error: message, finishedAt: new Date().toISOString(), durationMs: Math.max(0, Date.now() - (startedAt || Date.parse(log.startedAt))) });
        if (input.projectId && input.nodeId) this.stores.projects.markCanvasAudioTaskFailed(failed, { projectId: input.projectId, nodeId: input.nodeId }, message);
    }
}

function normalize(input: CanvasAudioGenerationInput): CanvasAudioGenerationInput { return { ...input, prompt: String(input.prompt || "").trim() }; }
function bindSource(project: CanvasProject, input: CanvasAudioGenerationInput, taskId: string): CanvasOperation[] {
    if (!input.sourceNodeId || input.sourceNodeId === input.nodeId) return [];
    const source = (project.nodes as Array<Record<string, any>>).find((node) => node.id === input.sourceNodeId);
    return source?.type === "config" ? [{ type: "update_node", id: input.sourceNodeId, metadata: { status: "loading", runtimeTaskId: taskId }, metadataDelete: ["errorDetails"] }] : [];
}
function firstMedia(task: RuntimeTask) { const values = Array.isArray(task.result?.media) ? task.result!.media : []; const media = values[0]; if (!media || typeof media !== "object") throw new Error("音频任务完成但没有返回媒体"); return media as Record<string, unknown>; }
function messageOf(error: unknown) { return error instanceof Error ? error.message : String(error); }

/** 画布音频模型 → ComfyUI preset。Drama3 用 T8 session（文本 + direction），其余沿用 IndexTTS 参考音频克隆。 */
function audioPreset(input: CanvasAudioGenerationInput) {
    return /drama3/i.test(String(input.model || "")) ? "drama3-tts" : "indextts-2.5";
}

function comfyAudioRequest(input: CanvasAudioGenerationInput) {
    const preset = audioPreset(input);
    if (preset === "drama3-tts") {
        // 只把真正给了值的键带进 params，免得 undefined 键污染既有断言/日志
        const params: Record<string, unknown> = { ...(input.params || {}) };
        // 工作流字段写到 metadata.comfyParams，键名就是 field.id（voice / direction）
        const voice = input.params?.voice ?? input.voice;
        const direction = input.params?.direction ?? input.instructions;
        if (typeof voice === "string" && voice) params.voice = voice;
        if (typeof direction === "string" && direction) params.direction = direction;
        // 连了参考音频 = 用这段音频现场克隆自定义音色；没连就用 session 文件
        return { preset, input: { prompt: input.prompt, ...(input.referenceAudio ? { referenceAudio: input.referenceAudio } : {}) }, params };
    }
    return {
        preset,
        input: { prompt: input.prompt, referenceAudio: input.referenceAudio },
        params: { ...(input.params || {}), speed: input.speed },
    };
}
