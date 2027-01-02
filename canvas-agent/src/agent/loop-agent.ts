import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Ajv } from "ajv";
import matter from "gray-matter";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AGENT_PROMPT } from "../config.js";
import { logger } from "../utils/logger.js";
import { errorMessage, type JsonRecord } from "../utils/value.js";
import { configuredAgentChannels, type AgentChannelModel } from "./agent-channels.js";
import type { AgentAttachment, AgentEmit, AgentPermissionMode } from "./types.js";

export const LOOP_THREAD_PREFIX = "loop-";
export const isLoopThread = (id: string) => String(id || "").startsWith(LOOP_THREAD_PREFIX);
/** 与 Hermes 线程同构的落盘会话；网页历史、审批与派发层按同一消息词表消费。 */
export type LoopSettings = { get(key: string): unknown; set(key: string, value: unknown): void };
type LoopChatMessage = { id: string; itemId: string; threadId: string; turnId: string; role: "user" | "assistant" | "tool" | "error"; title?: string; text: string; detail?: unknown };
type LoopTurn = { id: string; status: "running" | "completed" | "failed" | "interrupted"; prompt: string; display: LoopChatMessage[]; error?: string; usage?: JsonRecord; resultText?: string };
type LoopThread = { version: 1; id: string; cwd: string; model: string; preview: string; createdAt: number; updatedAt: number; archived?: boolean; silent?: boolean; turns: LoopTurn[] };
type OpenAiMessage = { role: "system" | "user" | "assistant" | "tool"; content: unknown; tool_call_id?: string; name?: string; tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }> };
type OpenAiToolCall = { id: string; name: string; arguments: string };
type LoopRunOptions = { threadId?: string; cwd?: string; model?: string; effort?: string; skill?: { name: string; path: string }; messageText?: string; contextText?: string; appEmit?: AgentEmit; onStart?: () => void; onThread?: (id: string) => void; onTurn?: (id: string) => void; onFinish?: () => void; permissionMode?: AgentPermissionMode };

const isRecord = (value: unknown): value is JsonRecord => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const threadKey = (id: string) => `agent.loop.thread:${id}`;
const INDEX_KEY = "agent.loop.index";
const MAX_TOOL_ROUNDS = 16;
const READ_ONLY_TOOL = /^(canvas_get_|canvas_inspect|production_get_|production_hash|drama_stage_status|drama_get_|drama_list_|h3_get_|h3_list_|h3_preview_run|agent_read_file|camera_get_|workflow_get|model_get)/;

/**
 * 自托管导演对话引擎：OpenAI 兼容 tool-calling 循环。
 *
 * 与 Hermes/Codex 渠道并行存在（A/B 对比），壳层接口保持同构：
 * startThread/list/read/run/interrupt/resolveApproval/models。
 * 工具面经 Backend /mcp（Streamable HTTP）注入；P1 阶段只放行只读工具，
 * 写类工具在 permissionMode=request 下走 codex_approval 审批词表。
 */
export class LoopAgent {
    private active?: { thread: LoopThread; turn: LoopTurn; emit: AgentEmit; messageText: string; itemId: string; controller: AbortController };
    private approvals = new Map<string, { toolName: string; arguments: JsonRecord; resolve: (accepted: boolean) => void }>();
    private sessionApproved = new Set<string>();
    private mcp?: Promise<Client>;
    lastActivityAt = 0;

    constructor(private settings: LoopSettings, private backendUrl: string, private backendToken: string) {}

    providers(): AgentChannelModel[] { return configuredAgentChannels(this.settings.get("ai.config")).filter((channel) => channel.kind === "agent-loop"); }

    provider(id?: string) {
        const providers = this.providers();
        const selected = String(id || "").trim() || this.defaultModel();
        return providers.find((provider) => provider.id === selected || provider.model === selected);
    }

    defaultModel() {
        const config = isRecord(this.settings.get("ai.config")) ? this.settings.get("ai.config") as JsonRecord : {};
        const saved = isRecord(this.settings.get("frontend.settings")) ? this.settings.get("frontend.settings") as JsonRecord : {};
        const providers = this.providers();
        const byEngine = isRecord(saved.agentModelByEngine) ? saved.agentModelByEngine as Record<string, unknown> : {};
        const engineModel = String(byEngine.loop || "").trim();
        return String(providers.find((provider) => provider.id === engineModel)?.id
            || providers.find((provider) => provider.id === saved.agentModel)?.id
            || providers.find((provider) => provider.id === config.textModel)?.id
            || providers[0]?.id || "");
    }

    /** 模型下拉行：与 hermes.models() 同构，runtime 标记为 loop。 */
    models() {
        const defaultModel = this.defaultModel();
        return { data: this.providers().map((provider) => ({ id: provider.id, model: provider.id, displayName: provider.name, defaultReasoningEffort: "", supportedReasoningEfforts: [], isDefault: provider.id === defaultModel, runtime: "loop" })) };
    }

    private index(): string[] {
        const value = this.settings.get(INDEX_KEY);
        if (value == null) return [];
        if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || !isLoopThread(id))) throw new Error("自托管会话索引格式不支持，保留原数据");
        return value as string[];
    }

    private load(id: string, cwd?: string): LoopThread {
        const value = this.settings.get(threadKey(id)) as LoopThread | null;
        if (!value || value.version !== 1 || value.id !== id || !Array.isArray(value.turns)) throw new Error("自托管会话不存在或格式不支持");
        if (cwd && path.resolve(value.cwd).toLowerCase() !== path.resolve(cwd).toLowerCase()) throw new Error("对话不属于当前工作空间");
        return structuredClone(value);
    }

    private save(thread: LoopThread) { thread.updatedAt = Date.now() / 1000; this.settings.set(threadKey(thread.id), thread); }

    private summary(thread: LoopThread) {
        return { id: thread.id, cwd: thread.cwd, model: thread.model, preview: thread.preview, createdAt: thread.createdAt, updatedAt: thread.updatedAt, status: thread.turns.at(-1)?.status || "idle", source: "loop" };
    }

    private display(threadId: string, turnId: string, itemId: string, role: LoopChatMessage["role"], text: string, title?: string, detail?: unknown): LoopChatMessage {
        return { id: `${threadId}:${turnId}:${itemId}`, itemId, threadId, turnId, role, text, title, detail };
    }

    startThread(cwd: string, model?: string, silent = false) {
        const provider = this.provider(model || this.defaultModel());
        if (!provider) throw new Error("没有可用的自托管 Agent 渠道，请先在 AI 配置中添加 agent-loop 渠道");
        const id = `${LOOP_THREAD_PREFIX}${crypto.randomUUID()}`;
        const thread: LoopThread = { version: 1, id, cwd, model: provider.id, preview: "", createdAt: Date.now() / 1000, updatedAt: Date.now() / 1000, turns: [], silent };
        this.save(thread);
        this.settings.set(INDEX_KEY, [...this.index(), id]);
        return this.summary(thread);
    }

    list(cwd: string, searchTerm = "") {
        const threads: ReturnType<LoopAgent["summary"]>[] = [];
        for (const id of this.index()) {
            try {
                const thread = this.load(id);
                if (thread.silent || thread.archived) continue;
                if (path.resolve(thread.cwd).toLowerCase() !== path.resolve(cwd).toLowerCase()) continue;
                if (searchTerm && !thread.preview.toLowerCase().includes(searchTerm.toLowerCase())) continue;
                threads.push(this.summary(thread));
            } catch { /* 索引里残留的无效行不阻塞列表 */ }
        }
        return { data: threads.sort((a, b) => b.updatedAt - a.updatedAt), nextCursor: null };
    }

    read(id: string, cwd?: string) {
        const thread = this.load(id, cwd);
        let changed = false;
        for (const turn of thread.turns) if (turn.status === "running") {
            turn.status = "interrupted";
            turn.error = "对话进程在中途被中断，本轮未完成；工具可能已执行，请核对回执和任务后再继续，未自动重跑";
            turn.display.push(this.display(thread.id, turn.id, "interruption", "tool", turn.error, "进程中断"));
            changed = true;
        }
        if (changed) this.save(thread);
        return { thread: this.summary(thread), messages: thread.turns.flatMap((turn) => turn.display), settledTurnIds: thread.turns.filter((turn) => turn.status !== "running").map((turn) => turn.id), historyReady: true };
    }

    archive(id: string, cwd: string) { const thread = this.load(id, cwd); thread.archived = true; this.save(thread); }

    async run(prompt: string, lifecycleEmit: AgentEmit, attachments: AgentAttachment[], options: LoopRunOptions = {}, projectId?: string) {
        const emit = options.appEmit || lifecycleEmit;
        const threadId = options.threadId || "";
        const thread = this.load(threadId, options.cwd);
        const lastTurn = thread.turns.at(-1);
        if (lastTurn?.status === "running") {
            // 残留的 running 回合没有对应活进程（重启/取消），标记后放行，避免线程永久 busy。
            lastTurn.status = "interrupted";
            lastTurn.error = "上一轮被中断（进程重启或任务取消），已自动恢复";
            this.save(thread);
        }
        const permissionMode = options.permissionMode || "request";
        const provider = this.provider(options.model || thread.model);
        if (!provider || provider.kind !== "agent-loop") throw new Error("该对话不是自托管 Agent 渠道，请新建对话");
        if (provider.id !== thread.model) thread.model = provider.id;
        const turn: LoopTurn = { id: crypto.randomUUID(), status: "running", prompt: options.messageText || prompt, display: [this.display(thread.id, "", "synthetic:user", "user", options.messageText || prompt)] };
        thread.turns.push(turn);
        thread.preview ||= options.messageText || prompt;
        this.save(thread);
        options.onStart?.();
        options.onThread?.(thread.id);
        options.onTurn?.(turn.id);
        const itemId = crypto.randomUUID();
        const controller = new AbortController();
        this.active = { thread, turn, emit: (type, payload) => lifecycleEmit(type, payload), messageText: "", itemId, controller };
        try {
            const result = await this.runLoop(thread, turn, prompt, attachments, options, projectId || "", permissionMode, controller.signal);
            turn.status = "completed";
            if (result.usage) turn.usage = result.usage;
            const lastAssistant = turn.display.filter((message) => message.role === "assistant").at(-1);
            if (!lastAssistant) {
                const text = this.active?.messageText || "";
                if (text.trim()) turn.display.push(this.display(thread.id, turn.id, itemId, "assistant", text.trim()));
            }
            return { status: "completed", text: turn.display.filter((message) => message.role === "assistant").at(-1)?.text || "", ...(turn.usage ? { usage: turn.usage } : {}) };
        } catch (error) {
            const aborted = controller.signal.aborted;
            turn.status = aborted ? "interrupted" : "failed";
            turn.error = errorMessage(error);
            turn.display.push(this.display(thread.id, turn.id, "synthetic:error", "error", turn.error));
            if (!aborted) emit("agent_error", { message: turn.error, threadId: thread.id, turnId: turn.id });
            throw error;
        } finally {
            this.active = undefined;
            this.approvals.clear();
            this.save(thread);
            emit("agent_done", { agent: "loop", threadId: thread.id, turnId: turn.id, status: turn.status, ...(turn.usage ? { usage: turn.usage } : {}) });
            options.onFinish?.();
        }
    }

    private async runLoop(thread: LoopThread, turn: LoopTurn, prompt: string, attachments: AgentAttachment[], options: LoopRunOptions, projectId: string, permissionMode: AgentPermissionMode, signal: AbortSignal) {
        const emit = (type: string, payload: unknown) => this.active?.emit(type, payload);
        const delegation = `导演委派上下文：parentThreadId=${thread.id}，parentTurnId=${turn.id}，projectId=${projectId || "未绑定"}。调用 director_subagent 时使用这些身份；子代理只返回建议，结果由你核对后保存。`;
        const system = [AGENT_PROMPT, delegation, "画布工具通过 infinite-canvas MCP 提供；写操作前先用 production_get_* / h3_get_* 读当前状态，不要凭记忆。"].join("\n\n");
        const messages: OpenAiMessage[] = [{ role: "system", content: system }];
        // 历史压缩：工具结果只保留标题摘要，避免多轮后上下文被工具回执撑爆。
        for (const past of thread.turns.filter((item) => item.id !== turn.id)) {
            for (const message of past.display) {
                if (message.itemId.startsWith("synthetic:")) continue;
                if (message.role === "user") messages.push({ role: "user", content: message.text });
                else if (message.role === "assistant" && message.text.trim()) messages.push({ role: "assistant", content: message.text });
                else if (message.role === "tool") messages.push({ role: "user", content: `[工具 ${message.title || ""} 已完成] ${String(message.text || "").slice(0, 300)}` });
            }
        }
        const contextText = String(options.contextText || "").trim();
        const skillText = options.skill ? `\n\n本轮用户调用的 Skill：\n${await fs.readFile(options.skill.path, "utf8")}` : "";
        const userContent: unknown[] = [];
        for (const attachment of attachments) if (attachment.dataUrl) userContent.push({ type: "image_url", image_url: { url: attachment.dataUrl } });
        userContent.push({ type: "text", text: `${contextText ? `${contextText}\n\n---\n用户请求：\n` : ""}${prompt}${skillText}` });
        messages.push({ role: "user", content: userContent });

        const tools = await this.readOnlyTools().catch((error) => {
            logger.warn("自托管引擎读取 MCP 工具清单失败，本轮无工具可用", { error: errorMessage(error) });
            return [] as Array<{ name: string; description?: string; parameters?: JsonRecord }>;
        });
        const openaiTools = tools.map((tool) => ({ type: "function" as const, function: { name: tool.name, description: tool.description || "", parameters: (tool.parameters || { type: "object", properties: {} }) as JsonRecord } }));
        let usage: JsonRecord | undefined;
        for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
            if (signal.aborted) throw new Error("本轮已被中断");
            this.lastActivityAt = Date.now();
            const stream = await this.chat(messages, openaiTools, thread.model, signal);
            // 流被 abort 掐断时 chat 可能正常返回空结果；以信号为准判定本轮已中断。
            if (signal.aborted) throw new Error("本轮已被中断");
            usage = stream.usage || usage;
            const text = stream.text.trim();
            // 一轮工具循环里每段助手文本都是独立消息：复用同一 itemId 会让后续轮次被当成重复而丢弃。
            const roundItemId = crypto.randomUUID();
            if (text) {
                if (this.active) this.active.messageText += text;
                emit("agent_event", { agent: "loop", type: "item.started", item: { id: roundItemId, type: "agent_message", delta: text, model: thread.model } });
                emit("agent_event", { agent: "loop", type: "item.completed", item: { id: roundItemId, type: "agent_message", text, model: thread.model } });
                turn.resultText = text;
                this.save(thread);
            }
            if (!stream.toolCalls.length) {
                if (text && !turn.display.some((message) => message.role === "assistant" && message.itemId === roundItemId)) {
                    turn.display.push(this.display(thread.id, turn.id, roundItemId, "assistant", text));
                }
                emit("agent_event", { agent: "loop", type: "turn.completed", status: "completed", ...(usage ? { usage } : {}) });
                return { status: "completed", text, ...(usage ? { usage } : {}) };
            }
            if (text) turn.display.push(this.display(thread.id, turn.id, roundItemId, "assistant", text));
            messages.push({ role: "assistant", content: text || null, tool_calls: stream.toolCalls.map((call) => ({ id: call.id, type: "function" as const, function: { name: call.name, arguments: call.arguments } })) });
            for (const call of stream.toolCalls) {
                if (signal.aborted) throw new Error("本轮已被中断");
                let argumentsJson: JsonRecord = {};
                try { argumentsJson = (JSON.parse(call.arguments || "{}") || {}) as JsonRecord; } catch { argumentsJson = { _raw: call.arguments }; }
                const toolItemId = crypto.randomUUID();
                emit("agent_event", { agent: "loop", type: "item.started", item: { id: toolItemId, type: "mcp_tool_call", tool: call.name, arguments: argumentsJson, model: thread.model } });
                const approved = await this.approveToolCall(call.name, argumentsJson, permissionMode);
                let resultText: string;
                if (!approved) {
                    resultText = "用户拒绝了这次工具调用。不要重试同一调用；改用其他方式或向用户说明。";
                } else {
                    try { resultText = await this.callMcpTool(call.name, argumentsJson, signal); }
                    catch (error) { resultText = `工具执行失败：${errorMessage(error)}`; }
                }
                emit("agent_event", { agent: "loop", type: "item.completed", item: { id: toolItemId, type: "mcp_tool_call", tool: call.name, arguments: argumentsJson, result: resultText.slice(0, 4000), model: thread.model } });
                turn.display.push(this.display(thread.id, turn.id, toolItemId, "tool", resultText.slice(0, 2000), call.name, { arguments: argumentsJson }));
                this.save(thread);
                messages.push({ role: "tool", tool_call_id: call.id, name: call.name, content: resultText.slice(0, 12000) });
            }
        }
        throw new Error(`工具调用轮数超过上限 ${MAX_TOOL_ROUNDS}，已停止本轮；请缩小任务范围后重试`);
    }

    private async approveToolCall(toolName: string, argumentsJson: JsonRecord, permissionMode: AgentPermissionMode) {
        if (permissionMode === "full") return true;
        if (permissionMode === "automatic" || READ_ONLY_TOOL.test(toolName)) return true;
        if (this.sessionApproved.has(toolName)) return true;
        const requestId = `loop-approval-${crypto.randomUUID()}`;
        const decision = await new Promise<boolean>((resolve) => {
            this.approvals.set(requestId, { toolName, arguments: argumentsJson, resolve });
            this.active?.emit("codex_approval", { agent: "loop", requestId, method: "tool_call", summary: `${toolName} ${JSON.stringify(argumentsJson).slice(0, 200)}`, options: [], threadId: this.active?.thread.id || "" });
        });
        this.approvals.delete(requestId);
        this.active?.emit("codex_approval_resolved", { agent: "loop", requestId, accepted: decision, threadId: this.active?.thread.id || "" });
        return decision;
    }

    resolveApproval(requestId: string, decision: string) {
        const entry = this.approvals.get(requestId);
        if (!entry) return false;
        this.approvals.delete(requestId);
        if (decision === "accept" || decision === "acceptForSession") {
            if (decision === "acceptForSession") this.sessionApproved.add(entry.toolName);
            entry.resolve(true);
        } else entry.resolve(false);
        return true;
    }

    interrupt(id?: string) {
        if (!this.active) return false;
        if (id && this.active.thread.id !== id) return false;
        this.active.controller.abort();
        return true;
    }

    /** 结构化产出（子代理 / 技能草稿）：单轮 JSON，无工具；断连恢复沿用落盘正文。 */
    async structured(request: { cwd: string; prompt: string; schema: JsonRecord; model?: string; threadId?: string; turnId?: string; recoverOutput?: boolean; historyVisible?: boolean; historyTitle?: string; images?: string[]; onThread: (id: string) => void; onTurn?: (id: string) => void; signal?: AbortSignal; allowRawText?: boolean }) {
        const validate = new Ajv({ strict: false, allErrors: true }).compile(request.schema);
        const threadId = request.threadId || this.startThread(request.cwd, request.model, !request.historyVisible).id;
        const thread = this.load(threadId, request.cwd);
        if (request.historyVisible) {
            let changed = false;
            if (thread.silent) { thread.silent = false; changed = true; }
            if (request.historyTitle && !thread.preview) { thread.preview = request.historyTitle; changed = true; }
            if (changed) this.save(thread);
        }
        if (!request.threadId) request.onThread(threadId);
        if (request.recoverOutput) {
            const turn = thread.turns.find((item) => item.id === request.turnId);
            if (!turn) throw new Error("AGENT_RECOVERY_REQUIRED: 找不到原回合，未自动重跑");
            const last = turn.resultText || turn.display.filter((message) => message.role === "assistant").at(-1)?.text;
            if (!last || !String(last).trim()) throw new Error("AGENT_RECOVERY_REQUIRED: 原回合没有可恢复的完整文本，未自动重跑");
            return { threadId, output: parseValidated(String(last), validate) };
        }
        const provider = this.provider(request.model || thread.model);
        if (!provider) throw new Error("没有可用的自托管 Agent 渠道");
        const turn: LoopTurn = { id: crypto.randomUUID(), status: "running", prompt: request.prompt, display: [] };
        thread.turns.push(turn);
        this.save(thread);
        request.onTurn?.(turn.id);
        const itemId = crypto.randomUUID();
        try {
            const instruction = `严格只输出一个 JSON（不要代码块、不要解释），必须符合 JSON Schema：\n${JSON.stringify(request.schema)}`;
            const content: unknown[] = [{ type: "text", text: `${request.prompt}\n\n${instruction}` }];
            for (const image of request.images || []) content.push({ type: "image_url", image_url: { url: image } });
            const result = await this.chat([{ role: "system", content: "你是严格的 JSON 输出器。" }, { role: "user", content }], [], provider.model, request.signal);
            let output: unknown;
            try { output = parseValidated(result.text, validate); }
            catch (error) {
                if (!request.allowRawText || !String(result.text || "").trim()) throw error;
                output = { text: String(result.text).trim(), rawTextFallback: true };
            }
            turn.display.push(this.display(thread.id, turn.id, itemId, "assistant", result.text));
            turn.status = "completed";
            return { threadId, output };
        } catch (error) {
            turn.status = "failed";
            turn.error = errorMessage(error);
            this.save(thread);
            throw error;
        } finally {
            this.save(thread);
        }
    }

    async skills(cwd: string): Promise<{ skills: Array<{ name: string; description: string; path: string; scope: string; enabled: boolean }>; errors: Array<{ message: string; path?: string }> }> {
        const root = path.join(cwd, ".agents", "skills");
        const skills: Array<{ name: string; description: string; path: string; scope: string; enabled: boolean }> = [], errors: Array<{ message: string; path?: string }> = [];
        let entries;
        try { entries = await fs.readdir(root, { withFileTypes: true }); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") errors.push({ message: "无法读取 Skill 目录", path: root });
            return { skills, errors };
        }
        for (const entry of entries.filter((item) => item.isDirectory())) {
            const file = path.join(root, entry.name, "SKILL.md");
            try {
                const parsed = matter(await fs.readFile(file, "utf8"));
                skills.push({ name: String(parsed.data.name || entry.name), description: String(parsed.data.description || ""), path: file, scope: "repo", enabled: true });
            } catch { errors.push({ message: "Skill 文件不可读", path: file }); }
        }
        return { skills, errors };
    }

    async resolveSkill(cwd: string, selector: { name: string; path: string }, requireEnabled = false): Promise<{ name: string; path: string; enabled: boolean; [key: string]: unknown }> {
        const skill = (await this.skills(cwd)).skills.find((item) => item.name === selector.name && path.resolve(String(item.path)).toLowerCase() === path.resolve(selector.path).toLowerCase());
        if (!skill || (requireEnabled && !skill.enabled)) throw new Error("指定 Skill 不存在或已停用，请刷新列表");
        return skill as { name: string; path: string; enabled: boolean; [key: string]: unknown };
    }

    async configureSkill(cwd: string, selector: { name: string; path: string }, enabled: boolean) {
        const skill = await this.resolveSkill(cwd, selector);
        this.settings.set(`agent.loop.skill-disabled:${skill.path}`, !enabled);
        return { effectiveEnabled: enabled, skill: { ...skill, enabled } };
    }

    private async mcpClient(): Promise<Client> {
        if (!this.mcp) {
            this.mcp = (async () => {
                const client = new Client({ name: "infinite-canvas-loop-agent", version: "1" });
                const transport = new StreamableHTTPClientTransport(new URL("/mcp", this.backendUrl), { requestInit: { headers: { authorization: `Bearer ${this.backendToken}` } } });
                await client.connect(transport);
                return client;
            })().catch((error) => { this.mcp = undefined; throw error; });
        }
        return await this.mcp;
    }

    /** P1：只放行只读工具；写类工具在 P2 接入审批后放开。 */
    private async readOnlyTools() {
        const client = await this.mcpClient();
        const listed = await client.listTools();
        return listed.tools.filter((tool) => READ_ONLY_TOOL.test(tool.name)).map((tool) => ({ name: tool.name, description: tool.description, parameters: (tool.inputSchema || {}) as JsonRecord }));
    }

    private async callMcpTool(name: string, argumentsJson: JsonRecord, signal: AbortSignal) {
        if (signal.aborted) throw new Error("本轮已被中断");
        try {
            return await this.invokeMcpTool(await this.mcpClient(), name, argumentsJson);
        } catch (error) {
            // 后端 dev watch 重启会清空内存里的 MCP 会话表，缓存客户端攥着的 sessionId 随即作废（HTTP 404）。
            // 会话失效不是业务失败，且 404 表示请求未被处理：丢弃缓存客户端、重建会话后原样重放一次，重放安全。
            if (!isMcpSessionInvalidated(error) || signal.aborted) throw error;
            this.mcp = undefined;
            return await this.invokeMcpTool(await this.mcpClient(), name, argumentsJson);
        }
    }

    private async invokeMcpTool(client: Client, name: string, argumentsJson: JsonRecord) {
        const result = await client.callTool({ name, arguments: argumentsJson });
        if (result.isError) {
            const text = Array.isArray(result.content) ? result.content.map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text?: unknown }).text ?? "") : "")).join("\n") : "";
            throw new Error(text || "工具返回错误");
        }
        const content = Array.isArray(result.content) ? result.content : [];
        const text = content.map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text?: unknown }).text ?? "") : "")).join("\n");
        return text || JSON.stringify(result.structuredContent ?? {});
    }

    private async chat(messages: OpenAiMessage[], tools: Array<{ type: "function"; function: { name: string; description: string; parameters: JsonRecord } }>, channelModelId: string, signal?: AbortSignal) {
        const provider = this.provider(channelModelId) || this.providers()[0];
        if (!provider) throw new Error("没有可用的自托管 Agent 渠道");
        const config = isRecord(this.settings.get("ai.config")) ? this.settings.get("ai.config") as JsonRecord : {};
        const channel = (Array.isArray(config.channels) ? config.channels : []).find((item) => isRecord(item) && String(item.id) === provider.channelId) || {};
        const baseUrl = String(channel.baseUrl || config.baseUrl || "").trim().replace(/\/+$/, "");
        if (!baseUrl) throw new Error(`自托管渠道 ${provider.channelId} 没有配置 baseUrl`);
        const apiKey = String(channel.apiKey || config.apiKey || "").trim();
        const url = /\/v\d+(\/|$)/.test(baseUrl) ? `${baseUrl}/chat/completions` : `${baseUrl}/v1/chat/completions`;
        const body: JsonRecord = { model: provider.model, messages, stream: true };
        if (tools.length) body.tools = tools;
        const response = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
            body: JSON.stringify(body),
            signal,
        });
        if (!response.ok || !response.body) {
            const detail = await response.text().catch(() => "");
            throw new Error(`模型请求失败（HTTP ${response.status}）：${detail.slice(0, 500)}`);
        }
        return parseChatCompletionsStream(response.body);
    }
}

/** 后端会话被重启/回收作废时的错误特征。命中才可安全重放：404 表示请求未被处理，重建会话后重放不会重复执行。 */
function isMcpSessionInvalidated(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    if (/session is no longer available|session not found|Mcp-Session-Id/i.test(message)) return true;
    // SDK 的 StreamableHTTPError 把 HTTP 状态码放在 .code；兼容可能被包装的情况再查 status/statusCode。
    const e = error as { code?: unknown; status?: unknown; statusCode?: unknown } | null;
    return e?.code === 404 || e?.status === 404 || e?.statusCode === 404;
}

function parseValidated(text: string, validate: (value: unknown) => boolean) {
    const raw = extractJson(text);
    if (!raw) throw new Error("模型没有返回可解析的 JSON");
    if (!validate(raw)) throw new Error("模型返回的 JSON 不符合 Schema");
    return raw;
}

function extractJson(text: string): unknown {
    const fenced = String(text || "").match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1] : String(text || "");
    const start = candidate.indexOf("{"), end = candidate.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try { return JSON.parse(candidate.slice(start, end + 1)); } catch { return null; }
}

/** 解析 OpenAI 兼容 SSE：累积文本增量与跨 chunk 分裂的 tool_calls 参数。 */
export function parseChatCompletionsStream(body: ReadableStream<Uint8Array>) {
    return (async () => {
        const reader = body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let text = "";
        let usage: JsonRecord | undefined;
        const calls: Array<{ id: string; name: string; arguments: string }> = [];
        const byIndex = new Map<number, { id: string; name: string; arguments: string }>();
        const consume = (line: string) => {
            const payload = line.slice(6).trim();
            if (!payload || payload === "[DONE]") return;
            let chunk: JsonRecord;
            try { chunk = JSON.parse(payload) as JsonRecord; } catch { return; }
            if (chunk.usage && typeof chunk.usage === "object") usage = chunk.usage as JsonRecord;
            const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
            const delta = (isRecord(choice) ? isRecord(choice.delta) ? choice.delta : {} : {}) as JsonRecord;
            const piece = typeof delta.content === "string" ? delta.content : "";
            if (piece) text += piece;
            if (Array.isArray(delta.tool_calls)) {
                for (const raw of delta.tool_calls) {
                    const call = isRecord(raw) ? raw : {};
                    const index = Number(call.index ?? 0);
                    let entry = byIndex.get(index);
                    if (!entry) { entry = { id: "", name: "", arguments: "" }; byIndex.set(index, entry); calls.push(entry); }
                    if (typeof call.id === "string" && call.id) entry.id = call.id;
                    const fn = isRecord(call.function) ? call.function : {};
                    if (typeof fn.name === "string" && fn.name) entry.name = fn.name;
                    if (typeof fn.arguments === "string") entry.arguments += fn.arguments;
                }
            }
        };
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let boundary = buffer.search(/\r?\n/);
            while (boundary >= 0) {
                const line = buffer.slice(0, boundary).replace(/\r$/, "");
                buffer = buffer.slice(boundary + 1);
                if (line.startsWith("data:")) consume(line);
                boundary = buffer.search(/\r?\n/);
            }
        }
        return { text, toolCalls: calls.filter((call) => call.name), ...(usage ? { usage } : {}) };
    })();
}