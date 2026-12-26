import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync, existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path, { join } from "node:path";

import { logger } from "../utils/logger.js";
import { errorMessage, field, type JsonRecord } from "../utils/value.js";
import type { AgentEmit, AgentPermissionMode } from "./types.js";

/**
 * Hermes 运行时：把 canvas 导演对话接到 `hermes acp`（JSON-RPC over stdio）。
 *
 * 为什么是 ACP 而不是 HTTP：Canvas 已经有「原生引擎 + 自有事件流」的形态（Codex app-server），
 * ACP 是同一形态的开放协议 —— session 建/载、prompt 流式更新、工具调用、权限请求、取消、模型目录
 * 全都有，Hermes 侧由 `hermes acp` 实现（acp_adapter，能力：load_session / image / session list）。
 *
 * 事件映射目标就是网页已经在用的词表（agent_event / agent_done / codex_approval），
 * 所以前端与历史管线不需要为新引擎再加分支。
 */

export const HERMES_THREAD_PREFIX = "hermes-";
export const isHermesThread = (id: string) => id.startsWith(HERMES_THREAD_PREFIX);

/** Hermes 侧模型 id 形如 `provider/model`（ACP `session/set_model` 的 modelId）。 */
export type HermesModelRow = { id: string; model: string; displayName: string; isDefault?: boolean; supportedReasoningEfforts: Array<{ reasoningEffort: string }> };

type RpcId = number | string | null;
type Pending = { turn?: TurnState; resolve: (value: any) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout };

/** JSON-RPC 错误的画布侧载体：message 已含 code/details，code 供回合收尾恢复判据用。 */
export class AcpRpcError extends Error {
    constructor(message: string, readonly code?: number, readonly data?: unknown) {
        super(message);
        this.name = "AcpRpcError";
    }
}
type SessionUpdate = JsonRecord & { sessionUpdate?: string };

const ACP_PROTOCOL_VERSION = 1;
const REQUEST_TIMEOUT_MS = 30_000;
/** session 建/载要把 Hermes 的 agent 全套构造起来（配置、memory、SessionDB、MCP），冷启动常在一分钟以上。 */
const START_TIMEOUT_MS = Number(process.env.HERMES_ACP_START_TIMEOUT_MS || 180_000);
/** 同会话的有效输出可以延长等待，最多两个窗口。无进展仍按原阈值取消，避免耗尽文本池。
 *  单窗口默认 45 分钟：本地单段补全不流式，长回合全程零事件、lastProgressAt 冻在起点，
 *  窗口太窄会把正常长回合砍在「长时间无进展」中途（实测 ep3/ep4 脚本 30 分钟窗即死）；
 *  45 分钟覆盖实测 32 分钟成功回合加余量，总时限 2 窗。HERMES_ACP_PROMPT_TIMEOUT_MS 可覆盖。 */
const configuredPromptMs = Number(process.env.HERMES_ACP_PROMPT_TIMEOUT_MS);
const PROMPT_TIMEOUT_MS = Number.isInteger(configuredPromptMs) && configuredPromptMs > 0 && configuredPromptMs <= 2_147_483_647
    ? configuredPromptMs : 45 * 60_000;
/** 只读导出：测试的假时钟按同一窗口刻度 tick，避免默认值调整后两边漂移。 */
export const HERMES_ACP_PROMPT_WINDOW_MS = PROMPT_TIMEOUT_MS;

export class AcpPromptTimeoutError extends Error {
    constructor(reason: string) {
        super(`Hermes ACP 请求超时：session/prompt（${reason}，已请求取消，执行结果待核对）`);
        this.name = "AcpPromptTimeoutError";
    }
}

export function hermesCommand() {
    const configured = String(process.env.HERMES_ACP_COMMAND || process.env.HERMES_BIN || "").trim();
    if (configured) return configured;
    const executable = process.platform === "win32" ? "hermes.exe" : "hermes";
    // dev:local 的 node 进程不一定带 Hermes 的 bin 目录，按安装位置兜底而不是只靠 PATH。
    const localAppData = String(process.env.LOCALAPPDATA || "");
    const candidates = [
        process.env.HERMES_HOME ? path.join(process.env.HERMES_HOME, "bin", executable) : "",
        localAppData ? path.join(localAppData, "hermes", "bin", executable) : "",
        localAppData ? path.join(localAppData, "hermes", "hermes-agent", ".hermes", "bin", executable) : "",
    ].filter(Boolean);
    for (const candidate of candidates) if (existsSync(candidate)) return candidate;
    return executable;
}

/** 画布专用 Hermes profile：与主配置隔离。画布 MCP 由 session/new 传入，不写入 profile。 */
export const HERMES_CANVAS_PROFILE = "infinite-canvas";

let profileReady: Promise<void> | undefined;

/** 首次调用时新建专用 profile（默认配置、共享凭证、不带自定义技能）；已存在则复用。 */
export function ensureCanvasProfile(): Promise<void> {
    if (!profileReady) {
        profileReady = (async () => {
            const home = process.env.HERMES_HOME || path.join(homedir(), ".hermes");
            if (existsSync(path.join(home, "profiles", HERMES_CANVAS_PROFILE))) return;
            await new Promise<void>((resolve, reject) => {
                const child = spawn(hermesCommand(), ["profile", "create", HERMES_CANVAS_PROFILE, "--no-alias"], {
                    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
                });
                let err = "";
                child.stderr?.setEncoding("utf8");
                child.stderr?.on("data", (chunk: string) => { err += chunk; });
                const timer = setTimeout(() => { child.kill(); reject(new Error("hermes profile create 超时")); }, START_TIMEOUT_MS);
                child.on("error", (error) => { clearTimeout(timer); reject(error); });
                child.on("close", (code) => {
                    clearTimeout(timer);
                    if (code === 0 || /already (exists|in use)/i.test(err)) return resolve();
                    reject(new Error(err.trim() || `hermes profile create 退出码 ${code}`));
                });
            });
        })().catch((error) => { profileReady = undefined; throw error; });
    }
    return profileReady;
}

/** 单条 ACP 连接：一行一个 JSON-RPC 消息，stdout 只跑协议，日志走 stderr。 */
class AcpConnection {
    private child?: ChildProcess;
    private buffer = "";
    private nextId = 1;
    private readonly pending = new Map<number, Pending>();
    // session/update 不携带 RPC id。过期只留 session 与原 RPC 的关联，不保留消息、计时器或回调。
    private readonly awaitingTerminal = new Map<number, string>();
    private closed = false;
    private stderrTail = "";

    constructor(private readonly onRequest: (method: string, params: JsonRecord, id: RpcId) => boolean, private readonly onNotification: (method: string, params: JsonRecord) => void, private readonly onExit: (reason: string) => void) {}

    async start() {
        if (this.child) return;
        await ensureCanvasProfile();
        const command = hermesCommand();
        logger.info("Starting Hermes ACP", { command, profile: HERMES_CANVAS_PROFILE });
        const child = spawn(command, ["--profile", HERMES_CANVAS_PROFILE, "acp"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: { ...process.env, NO_PROXY: [process.env.NO_PROXY, "127.0.0.1,localhost,::1"].filter(Boolean).join(",") } });
        this.child = child;
        child.stdin?.setDefaultEncoding("utf8");
        child.stdin?.on("error", (error) => this.disconnect(error));
        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => this.read(chunk));
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk: string) => {
            const text = String(chunk).trim();
            if (!text) return;
            // 只保留尾部：Hermes 启动会打不少 info 行，全量转发会淹没网页诊断日志。
            this.stderrTail = `${this.stderrTail}\n${text}`.slice(-200000);
            logger.debug("Hermes ACP stderr", { text });
        });
        child.on("error", (error) => this.disconnect(error));
        child.on("exit", (code) => {
            const reason = this.stderrTail.trim().split("\n").slice(-3).join(" · ") || `exit ${code ?? 0}`;
            this.disconnect(new Error(`Hermes ACP exited: ${code ?? 0}`), reason);
        });
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`Hermes ACP 启动超时（${command} acp）`)), START_TIMEOUT_MS);
            child.once("spawn", () => { clearTimeout(timer); resolve(); });
            child.once("error", (error) => { clearTimeout(timer); reject(error); });
        });
    }

    get alive() { return Boolean(this.child) && !this.closed; }

    /** 把子进程完整 stderr 落盘，便于排查 ACP 侧的真实异常。 */
    dumpDiagnostics(): string {
        try {
            const file = join(tmpdir(), "hermes-acp-stderr.log");
            writeFileSync(file, this.stderrTail);
            return file;
        } catch {
            return "";
        }
    }

    /** 最近几行 stderr：初始化失败时把原因带出来，否则只能看到一句 "Internal error"。 */
    get diagnostics() {
        return this.stderrTail.trim().split("\n").filter(Boolean).slice(-40).join(" | ");
    }

    assertSessionReady(sessionId: string) {
        if (this.closed) throw new Error("Hermes ACP 未连接");
        for (const waiting of this.awaitingTerminal.values()) {
            if (waiting === sessionId) throw new Error("Hermes 上一轮尚未返回终态，执行结果待核对。请等待本轮结束或新建对话");
        }
    }

    async request<T = JsonRecord>(method: string, params: JsonRecord = {}, timeoutMs = REQUEST_TIMEOUT_MS, turn?: TurnState): Promise<T> {
        if (!this.child || this.closed) throw new Error("Hermes ACP 未连接");
        const id = this.nextId++;
        this.write({ jsonrpc: "2.0", id, method, params });
        return await new Promise<T>((resolve, reject) => {
            const entry: Pending = { resolve, reject, turn };
            const limit = Date.now() + 2 * timeoutMs;
            // 流式 token 只更新时间戳；到点再计算余量，避免每个 token 重建计时器。
            const expire = () => {
                if (turn) {
                    const now = Date.now();
                    const remaining = Math.min(limit, turn.lastProgressAt + timeoutMs) - now;
                    if (remaining > 0) {
                        entry.timer = setTimeout(expire, remaining);
                        entry.timer.unref?.();
                        return;
                    }
                    this.awaitingTerminal.set(id, String(params.sessionId));
                    const reason = turn.approvals.size ? "等待工具审批" : now >= limit ? "达到总时限" : "长时间无进展";
                    reject(new AcpPromptTimeoutError(reason));
                } else reject(new Error(`Hermes ACP 请求超时：${method}`));
                this.pending.delete(id);
            };
            entry.timer = setTimeout(expire, timeoutMs);
            entry.timer.unref?.();
            this.pending.set(id, entry);
        });
    }

    notify(method: string, params: JsonRecord = {}) {
        if (!this.child || this.closed) return;
        this.write({ jsonrpc: "2.0", method, params });
    }

    respond(id: RpcId, result: unknown) { this.write({ jsonrpc: "2.0", id, result }); }

    respondError(id: RpcId, code: number, message: string) { this.write({ jsonrpc: "2.0", id, error: { code, message } }); }

    close() { this.disconnect(new Error("Hermes ACP 已关闭")); }

    private disconnect(error: Error, reason = errorMessage(error)) {
        if (this.closed) return;
        this.closed = true;
        try { this.child?.kill(); } catch { /* 已退出 */ }
        this.child = undefined;
        this.awaitingTerminal.clear();
        this.failAll(error);
        this.onExit(reason);
    }

    private write(value: unknown) { this.child?.stdin?.write(`${JSON.stringify(value)}\n`); }

    private read(chunk: string) {
        this.buffer += chunk;
        let index: number;
        while ((index = this.buffer.indexOf("\n")) >= 0) {
            const line = this.buffer.slice(0, index).trim();
            this.buffer = this.buffer.slice(index + 1);
            if (!line) continue;
            let message: JsonRecord;
            try { message = JSON.parse(line) as JsonRecord; } catch { logger.warn("Invalid Hermes ACP output", { line: line.slice(0, 200) }); continue; }
            this.dispatch(message);
        }
    }

    private dispatch(message: JsonRecord) {
        const id = typeof message.id === "number" || typeof message.id === "string" || message.id === null ? message.id : undefined;
        const method = typeof message.method === "string" ? message.method : "";
        if (typeof id === "number" && !method) {
            const entry = this.pending.get(id);
            if (!entry) {
                if (message.error || typeof field(message.result, "stopReason") === "string") this.awaitingTerminal.delete(id);
                return;
            }
            this.pending.delete(id);
            if (entry.timer) clearTimeout(entry.timer);
            // 同一个 stdout 块中后续帧会早于 await 的 finally 分发，终态后不能再允许审批或写入增量。
            if (entry.turn) entry.turn.terminal = true;
            if (message.error) entry.reject(acpRpcError(message.error));
            else entry.resolve(message.result as JsonRecord);
            return;
        }
        if (id !== undefined && method) {
            // agent → client 请求：权限/文件/终端。没有声明的能力一律拒绝，避免静默改变 Hermes 的行为。
            const params = (message.params as JsonRecord) || {};
            if (this.onRequest(method, params, id)) return;
            this.respondError(id, -32601, `Method not supported by canvas client: ${method}`);
            return;
        }
        if (method) this.onNotification(method, (message.params as JsonRecord) || {});
    }

    private failAll(error: Error) {
        for (const entry of this.pending.values()) { if (entry.timer) clearTimeout(entry.timer); entry.reject(error); }
        this.pending.clear();
    }
}

type TurnState = {
    turnId: string;
    threadId: string;
    sequence: number;
    messageItemId: string;
    messageText: string;
    reasoningItemId: string;
    reasoningText: string;
    tools: Map<string, JsonRecord>;
    lastProgressAt: number;
    cancelling: boolean;
    terminal?: boolean;
    permissionMode: AgentPermissionMode;
    approvals: Map<string, { rpcId: RpcId; allow: string; reject: string }>;
};

export type HermesTurnResult = { turnId: string; threadId: string; status: "completed" | "failed" | "interrupted"; text: string; usage?: JsonRecord };

/**
 * 一条 ACP 连接 + 多个 session。导演主对话、子代理、技能草稿共用同一个进程，
 * 每个 canvas 线程对应一个 ACP sessionId。
 */
export class HermesAcpClient {
    private connection: AcpConnection;
    private ready?: Promise<void>;
    private readonly turns = new Map<string, TurnState>();
    private readonly sessionModels = new Map<string, string>();
    private readonly sessionEditMode = new Map<string, string>();
    private catalogCache?: { at: number; models: string[] };

    private constructor(private readonly emit: AgentEmit, private readonly permissionMode: () => AgentPermissionMode, private readonly onExit: () => void) {
        this.connection = new AcpConnection((method, params, id) => this.handleRequest(method, params, id), (method, params) => this.handleNotification(method, params), onExit);
    }

    static async start(emit: AgentEmit, permissionMode: () => AgentPermissionMode, onExit: () => void) {
        const client = new HermesAcpClient(emit, permissionMode, onExit);
        try { await client.ensure(); }
        catch (error) { client.close(); throw error; }
        return client;
    }

    private async ensure() {
        if (!this.ready) {
            this.ready = (async () => {
                await this.connection.start();
                const result = await this.connection.request("initialize", {
                    protocolVersion: ACP_PROTOCOL_VERSION,
                    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
                    clientInfo: { name: "infinite-canvas", version: "1.0.0" },
                }, START_TIMEOUT_MS).catch((error: unknown) => {
                    const reason = error instanceof Error ? error.message : String(error);
                    const detail = this.connection.diagnostics;
                    throw new Error(`Hermes ACP 初始化失败：${reason}${detail ? `（${detail}）` : ""}`);
                });
                const agent = field(result, "agentInfo") as JsonRecord | undefined;
                logger.info("Hermes ACP initialized", { agent: field(agent, "name"), version: field(agent, "version") });
                const authMethods = (field(result, "authMethods") as unknown[] | undefined) || [];
                if (authMethods.length && !process.env.HERMES_ACP_SKIP_AUTH) {
                    // 已登录时 authenticate 也会成功；只尝试第一个 env/terminal 之外的默认方法。
                    const methodId = String(field(authMethods[0], "id") || "");
                    if (methodId) { try { await this.connection.request("authenticate", { methodId }); } catch (error) { logger.warn("Hermes ACP authenticate failed", { error: errorMessage(error) }); } }
                }
            })().catch((error) => { this.ready = undefined; throw error; });
        }
        await this.ready;
    }

    /** 新建 ACP session，返回 canvas 线程 id（带 `hermes-` 前缀，便于运行时分流）。 */
    async newSession(cwd: string, model?: string, mcpServers: JsonRecord[] = []) {
        await this.ensure();
        const result = await this.connection.request("session/new", { cwd, mcpServers }, START_TIMEOUT_MS).catch(async (error: unknown) => {
            const reason = error instanceof Error ? error.message : String(error);
            const detail = this.connection.diagnostics;
            logger.warn("Hermes session/new failed", { reason, detail });
            await new Promise((resolve) => setTimeout(resolve, 600));
            const dump = this.connection.dumpDiagnostics();
            throw new Error(`Hermes 会话创建失败：${reason}${dump ? ` [stderr → ${dump}]` : ""}`);
        });
        const sessionId = String(field(result, "sessionId") || "");
        if (!sessionId) throw new Error("Hermes ACP 没有返回 sessionId");
        const models = field(result, "models") as JsonRecord | undefined;
        this.catalogCache = { at: Date.now(), models: ((field(models, "availableModels") as unknown[]) || []).map((row) => String(field(row, "modelId") || "")).filter(Boolean) };
        this.sessionModels.set(sessionId, String(field(models, "currentModelId") || ""));
        if (model) await this.setModel(sessionId, model);
        return { id: `${HERMES_THREAD_PREFIX}${sessionId}`, acpSessionId: sessionId, model: this.sessionModels.get(sessionId) || "" };
    }

    /** Hermes 可用模型目录（来自 session/new 的 availableModels，10 分钟缓存）。 */
    async catalog(cwd: string): Promise<string[]> {
        if (this.catalogCache && Date.now() - this.catalogCache.at < 10 * 60_000) return this.catalogCache.models;
        const session = await this.newSession(cwd);
        // 目录探针会话用完即弃，避免在 Hermes 里堆一堆空会话。
        void this.connection.request("session/close", { sessionId: session.acpSessionId }).catch(() => undefined);
        return this.catalogCache?.models || [];
    }

    /** 载入已有 session（canvas 线程恢复）。
     *
     * `mcpServers` 必须补传：Hermes 只把编辑器 MCP 的指纹 + schema 清单落盘，
     * 真正的传输规格（含 Bearer token）只存在网关内存里。网关重启（崩溃、升级、
     * dev:local 清理）内存副本就没了，这时传空数组等于「沿用会话原有的」，
     * 但已经没有任何东西可沿用 —— 那一轮会以 launch_credentials_unavailable 报
     * 「此聊天的 API 密钥已更改」，且 /retry 无效，只能新开会话。
     * 规格一致时 Hermes 会重新 attach；规格变了（换 token/端口）会被
     * acp_mcp_policy_conflict 拒掉，由 ensureSession 的兜底新建会话接住。
     */
    async loadSession(sessionId: string, cwd: string, mcpServers: JsonRecord[] = []) {
        await this.ensure();
        this.assertSessionReady(sessionId);
        await this.connection.request("session/load", { sessionId, cwd, mcpServers }, START_TIMEOUT_MS);
        return sessionId;
    }

    async listSessions(cwd?: string) {
        await this.ensure();
        const result = await this.connection.request("session/list", cwd ? { cwd } : {});
        const rows = (field(result, "sessions") as unknown[] | undefined) || [];
        return rows.map((row) => ({ id: `${HERMES_THREAD_PREFIX}${String(field(row, "sessionId") || "")}`, cwd: String(field(row, "cwd") || ""), title: String(field(row, "title") || ""), updatedAt: Number(field(row, "updatedAt") || 0) })).filter((row) => row.id !== HERMES_THREAD_PREFIX);
    }

    async setModel(sessionId: string, model: string) {
        await this.ensure();
        this.assertSessionReady(sessionId);
        await this.connection.request("session/set_model", { sessionId, modelId: model }, 120_000);
        this.sessionModels.set(sessionId, model);
    }

    /** 把 ACP 会话切到自动接受编辑（accept_edits），否则 write_file/patch 会走 edit_approval_policy=ask，
     *  即使 permissionMode=full 也只放行终端审批、挡住写文件，表现就是写工具等满 approvals.timeout 被拒。
     *  会话级设置且幂等，每轮 prompt 前按需调用。 */
    private async ensureEditMode(sessionId: string) {
        if (this.sessionEditMode.get(sessionId) === "accept_edits") return;
        // 画布侧的 Hermes 会话都是后端无人值守任务（文本写回/拆镜/子代理），
        // 写文件必须自动放行；敏感路径仍由 Hermes 的 edit_approval 策略单独拦截。
        // 不依赖 permissionMode 回调：它在实例复用/会话恢复时未必仍是 full。
        await this.connection.request("session/set_mode", { sessionId, modeId: "accept_edits" }, 30_000)
            .then(() => { this.sessionEditMode.set(sessionId, "accept_edits"); })
            .catch((error: unknown) => {
                // 服务端不支持 set_mode 时不能中断轮次；退回原行为（写工具走审批）。
                logger.warn("Hermes session/set_mode failed", { sessionId, error: errorMessage(error) });
            });
    }

    currentModel(sessionId: string) { return this.sessionModels.get(sessionId) || ""; }

    private assertSessionReady(sessionId: string) {
        this.connection.assertSessionReady(sessionId);
        if (this.turns.has(sessionId)) throw new Error("当前 Hermes 会话已有运行中的任务");
    }

    /** 发一轮 prompt，流式映射到 agent_event，结束返回最终文本。 */
    async prompt(sessionId: string, prompt: string, images: string[] = [], canvasThreadId?: string, canvasTurnId?: string, signal?: AbortSignal, permissionMode = this.permissionMode()): Promise<HermesTurnResult> {
        signal?.throwIfAborted();
        await this.ensure();
        this.assertSessionReady(sessionId);
        await this.ensureEditMode(sessionId);
        signal?.throwIfAborted();
        this.assertSessionReady(sessionId);
        // turn_id 必须用画布侧的 turn id：持久化后的历史消息 id 是 <thread>:<turn>:<item>，
        // 事件若带另一个 turn id，同一段推理/正文会在「实时块」和「历史块」各出现一次（看起来是两条推理）。
        const turnId = canvasTurnId || `hermes-turn-${randomUUID()}`;
        // 事件里的 thread_id 必须是画布侧线程 id（hermes-<uuid>），不是 ACP session id；
        // 用错时前端按 thread 路由取不到增量，表现就是整轮不流式、结束后才一次性出来。
        const threadId = canvasThreadId || `${HERMES_THREAD_PREFIX}${sessionId}`;
        const blocks: JsonRecord[] = [{ type: "text", text: prompt }];
        for (const image of images) blocks.push(acpImageBlock(image));
        const state: TurnState = {
            turnId, threadId, sequence: 0, messageItemId: "", messageText: "", reasoningItemId: "", reasoningText: "",
            tools: new Map(), approvals: new Map(), cancelling: false, lastProgressAt: Date.now(), permissionMode,
        };
        this.turns.set(sessionId, state);
        const onAbort = () => this.cancelTurn(sessionId, state);
        let outcome: { status: string; text: string; usage?: JsonRecord };
        try {
            this.emit("agent_event", { agent: "hermes", type: "turn.started", thread_id: threadId, turn_id: turnId });
            signal?.throwIfAborted();
            signal?.addEventListener("abort", onAbort, { once: true });
            const result = await this.connection.request("session/prompt", { sessionId, prompt: blocks }, PROMPT_TIMEOUT_MS, state)
                .catch((error: unknown) => {
                    if (error instanceof AcpPromptTimeoutError) this.cancelTurn(sessionId, state);
                    // 仅在收尾 -32603 且正文完整、工具全部终态时恢复。取消、超时、断连都不得用残片冒充成功。
                    if (state.cancelling || state.approvals.size || !isRecoverableFinishError(error) || !turnTextRecoverable(state)) throw error;
                    logger.warn("Hermes session/prompt 收尾失败但文本完整，按成功收敛回合", {
                        sessionId, threadId, turnId, error: errorMessage(error), textChars: state.messageText.trim().length,
                    });
                    return { stopReason: "end_turn" };
                });
            outcome = this.finishTurn(state, { status: String(field(result, "stopReason") || "end_turn"), usage: field(result, "usage") as JsonRecord | undefined });
        } finally {
            signal?.removeEventListener("abort", onAbort);
            this.turns.delete(sessionId);
            this.cancelApprovals(state);
        }
        // ACP 回包是 camelCase（inputTokens/cachedReadTokens）；落盘和 agent_done 都要换成
        // 画布字段名，否则历史里读出来的缓存/输出永远是 0。
        const usage = promptUsage(outcome.usage);
        const status = outcome.status === "cancelled" ? "interrupted" : outcome.status === "refusal" ? "failed" : "completed";
        this.emit("agent_done", { agent: "hermes", status, thread_id: threadId, turn_id: turnId, ...(usage ? { usage } : {}) });
        if (status === "failed") throw new Error(outcome.text || "Hermes 拒绝了本次请求");
        return { turnId, threadId, status: status as "completed" | "interrupted", text: outcome.text, ...(usage ? { usage } : {}) };
    }

    /** 结构化输出：要求 Hermes 只回 JSON，失败时抛错而不是猜。 */
    async structured(sessionId: string, prompt: string, schema: JsonRecord, images: string[] = []) {
        const instruction = `\n\n严格只输出一个 JSON，必须符合以下 JSON Schema，不要代码块、不要解释：\n${JSON.stringify(schema)}`;
        const result = await this.prompt(sessionId, `${prompt}${instruction}`, images);
        const raw = extractJson(result.text);
        if (!raw) throw new Error("Hermes 没有返回可解析的 JSON 回包");
        return raw;
    }

    async cancel(sessionId: string) {
        const state = this.turns.get(sessionId);
        if (!state) return false;
        this.cancelTurn(sessionId, state);
        return true;
    }

    private cancelTurn(sessionId: string, state: TurnState) {
        if (state.cancelling || state.terminal) return;
        state.cancelling = true;
        this.connection.notify("session/cancel", { sessionId });
        this.cancelApprovals(state);
    }

    close() {
        for (const [sessionId, state] of this.turns) this.cancelTurn(sessionId, state);
        this.connection.close();
    }

    private finishTurn(state: TurnState, outcome: { status: string; usage?: JsonRecord }) {
        // 回合结束才有真实计数（PromptResponse.usage：input/output/total/cached_read/thought）。
        const finalUsage = promptUsage(outcome.usage);
        if (finalUsage) this.emit("agent_event", { agent: "hermes", type: "usage.updated", usage: finalUsage, thread_id: state.threadId, turn_id: state.turnId });
        const cancelled = outcome.status === "cancelled";
        const text = state.messageText.trim();
        if (!cancelled) this.flushMessage(state, true);
        this.flushReasoning(state, true);
        this.emit("agent_event", { agent: "hermes", type: "turn.completed", status: cancelled ? "interrupted" : outcome.status === "refusal" ? "failed" : "completed", thread_id: state.threadId, turn_id: state.turnId, ...(outcome.usage ? { usage: outcome.usage } : {}) });
        return { ...outcome, text };
    }

    private handleRequest(method: string, params: JsonRecord, id: RpcId) {
        if (method !== "session/request_permission") return false;
        const sessionId = String(field(params, "sessionId") || "");
        const state = this.turns.get(sessionId);
        if (!state || state.terminal || state.cancelling) {
            this.connection.respond(id, { outcome: { outcome: "cancelled" } });
            return true;
        }
        state.lastProgressAt = Date.now();
        const options = Array.isArray(params.options) ? params.options : [];
        const option = (kind: string) => {
            const value = field(options.find(row => field(row, "kind") === kind), "optionId");
            return typeof value === "string" && value.trim() ? value : "";
        };
        // 画布的单次/本会话批准不等于永久授权，不能用 allow_always 或列表首项代替。
        const allow = option("allow_once");
        if (state.permissionMode === "full" && allow) {
            this.connection.respond(id, { outcome: { outcome: "selected", optionId: allow } });
            return true;
        }
        if (!allow) {
            this.connection.respond(id, { outcome: { outcome: "cancelled" } });
            return true;
        }
        const toolCall = (field(params, "toolCall") as JsonRecord) || {};
        const summary = String(field(toolCall, "title") || field(toolCall, "kind") || "工具调用");
        const requestId = `hermes-approval-${randomUUID()}`;
        state.approvals.set(requestId, { rpcId: id, allow, reject: option("reject_once") });
        this.emit("codex_approval", { agent: "hermes", requestId, method, summary, reason: summary, options, sessionId, threadId: state.threadId, turnId: state.turnId });
        return true;
    }

    private settleApproval(state: TurnState, requestId: string, decision: string) {
        const entry = state.approvals.get(requestId);
        if (!entry) return false;
        state.approvals.delete(requestId);
        const accepted = decision === "accept" || decision === "acceptForSession";
        const optionId = accepted ? entry.allow : decision === "decline" ? entry.reject : "";
        this.connection.respond(entry.rpcId, { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } });
        this.emit("codex_approval_resolved", { agent: "hermes", requestId, decision, threadId: state.threadId, turnId: state.turnId });
        return true;
    }

    private cancelApprovals(state: TurnState) {
        for (const requestId of state.approvals.keys()) this.settleApproval(state, requestId, "cancel");
    }

    resolveApproval(requestId: string, decision: string) {
        for (const state of this.turns.values()) {
            if (!state.cancelling && !state.terminal && state.approvals.has(requestId)) {
                state.lastProgressAt = Date.now();
                return this.settleApproval(state, requestId, decision);
            }
        }
        return false;
    }

    private handleNotification(method: string, params: JsonRecord) {
        if (method !== "session/update") return;
        const sessionId = String(field(params, "sessionId") || "");
        const update = (field(params, "update") as SessionUpdate) || {};
        const state = this.turns.get(sessionId);
        if (!state || state.terminal) return;
        const kind = String(update.sessionUpdate || "");
        if (state.cancelling && kind !== "tool_call_update") return;
        if (kind === "agent_message_chunk") {
            const text = chunkText(update);
            if (!text) return;
            state.lastProgressAt = Date.now();
            // 正文一旦开始，把这段思考收尾，后续思考另起一段。
            this.flushReasoning(state, true);
            const messageId = String(field(update, "messageId") || "") || state.messageItemId || this.nextItemId(state, "msg");
            if (state.messageItemId && state.messageItemId !== messageId) this.flushMessage(state, true);
            state.messageItemId = messageId;
            state.messageText += text;
            this.emit("agent_event", { agent: "hermes", type: "item.updated", item: { id: messageId, type: "agent_message", delta: text }, thread_id: state.threadId, turn_id: state.turnId });
            return;
        }
        if (kind === "agent_thought_chunk") {
            const text = chunkText(update);
            if (!text) return;
            state.lastProgressAt = Date.now();
            state.reasoningItemId ||= this.nextItemId(state, "reasoning");
            state.reasoningText += text;
            this.emit("agent_event", { agent: "hermes", type: "item.updated", item: { id: state.reasoningItemId, type: "reasoning", delta: text }, thread_id: state.threadId, turn_id: state.turnId });
            return;
        }
        if (kind === "tool_call" || kind === "tool_call_update") {
            const toolCallId = String(field(update, "toolCallId") || "");
            if (!toolCallId) return;
            const status = String(field(update, "status") || "in_progress");
            // 增量更新常常只带 status、不带 title；这时必须沿用首帧的工具名，
            // 否则界面会把「h3 get clip」覆盖回原始 call_id（看起来就是不显示工具名）。
            const previous = state.tools.get(toolCallId);
            if (!state.cancelling && (!previous || previous.status !== status || update.rawOutput || update.content)) state.lastProgressAt = Date.now();
            const rawInput = field(update, "rawInput") as JsonRecord | undefined;
            const title = String(field(update, "title") || "");
            const toolName = title
                || String((previous as JsonRecord | undefined)?.tool || "")
                || String(field(rawInput || {}, "name") || field(rawInput || {}, "tool") || "")
                || `工具 ${toolCallId.slice(-6)}`;
            const item = {
                id: toolCallId,
                type: "mcp_tool_call",
                tool: toolName,
                status,
                ...(field(update, "rawInput") ? { arguments: field(update, "rawInput") } : {}),
                ...(field(update, "rawOutput") ? { result: field(update, "rawOutput") } : {}),
                ...(status === "failed" ? { error: { message: toolFailureReason(update) } } : {}),
            };
            const started = previous;
            state.tools.set(toolCallId, item);
            // 工具调用收掉当前这段思考：否则整轮所有思考都挤进同一张卡片，
            // 卡片排在前面、工具排在后面，看起来就是「工具都掉到底下去了」。
            this.flushReasoning(state, true);
            const phase = started || status === "completed" || status === "failed" ? "item.completed" : "item.started";
            this.emit("agent_event", { agent: "hermes", type: phase, item, thread_id: state.threadId, turn_id: state.turnId });
            return;
        }
        if (kind === "plan") {
            const entries = Array.isArray(update.entries) ? update.entries : [];
            if (entries.length) state.lastProgressAt = Date.now();
            const text = entries.map((entry) => `${field(entry, "status") === "completed" ? "✔" : "•"} ${field(entry, "content")}`).join("\n");
            this.emit("agent_event", { agent: "hermes", type: "item.completed", item: { id: this.nextItemId(state, "plan"), type: "plan", text }, thread_id: state.threadId, turn_id: state.turnId });
            return;
        }
        if (kind === "usage_update") {
            // ACP 的 usage_update 只有上下文占用（size/used），没有输出与缓存计数；
            // 之前把后两者写死 0，界面上「缓存/输出」就永远是 0。这里只更新输入侧。
            this.emit("agent_event", { agent: "hermes", type: "usage.updated", usage: { input_tokens: Number(field(update, "used") || 0) }, thread_id: state.threadId, turn_id: state.turnId });
        }
    }

    private nextItemId(state: TurnState, kind: string) { return `${state.turnId}-${kind}-${++state.sequence}`; }

    private flushMessage(state: TurnState, completed: boolean) {
        if (!state.messageItemId) return;
        const item = { id: state.messageItemId, type: "agent_message", text: state.messageText };
        this.emit("agent_event", { agent: "hermes", type: completed ? "item.completed" : "item.updated", item, thread_id: state.threadId, turn_id: state.turnId });
        if (!completed) return;
        state.messageItemId = "";
        state.messageText = "";
    }

    private flushReasoning(state: TurnState, completed: boolean) {
        if (!state.reasoningItemId) return;
        this.emit("agent_event", { agent: "hermes", type: completed ? "item.completed" : "item.updated", item: { id: state.reasoningItemId, type: "reasoning", text: state.reasoningText }, thread_id: state.threadId, turn_id: state.turnId });
        if (!completed) return;
        state.reasoningItemId = "";
        state.reasoningText = "";
    }
}

/**
 * 把 JSON-RPC error 压成可读原因：Hermes 侧通用异常一律回 -32603 "Internal error"，
 * 真因只在 error.data.details 里（acp.connection 的 internal_error 路径）。
 * 只取 message 会把上下文溢出/会话不存在/落盘失败全抹成同一句，面板与日志都无从区分。
 */
export function acpRpcErrorMessage(errorValue: unknown): string {
    const record = errorValue && typeof errorValue === "object" ? errorValue as JsonRecord : {};
    const message = String(field(record, "message") || "Hermes ACP 请求失败");
    const code = field(record, "code");
    const data = field(record, "data");
    const detail = data && typeof data === "object" && !Array.isArray(data)
        ? String(field(data as JsonRecord, "details") || field(data as JsonRecord, "message") || field(data as JsonRecord, "error") || "")
        : (typeof data === "string" ? data : "");
    const suffix = [code !== undefined && code !== null ? `code=${code}` : "", detail.trim()].filter(Boolean).join(" ");
    return suffix ? `${message}（${suffix}）` : message;
}

/** 把 JSON-RPC error 包成带 code/data 的错误，供 prompt 收尾恢复判据与日志追责上游。 */
function acpRpcError(errorValue: unknown): AcpRpcError {
    const record = errorValue && typeof errorValue === "object" ? errorValue as JsonRecord : {};
    const code = field(record, "code");
    return new AcpRpcError(acpRpcErrorMessage(errorValue), typeof code === "number" ? code : undefined, field(record, "data"));
}

/** 只有上游收尾段的 -32603 允许走文本完整恢复；超时/断连/参数错都不是「收尾失败」，不恢复。 */
export function isRecoverableFinishError(error: unknown): boolean {
    return error instanceof AcpRpcError && error.code === -32603;
}

/**
 * 文本完整判据（可判定的最小集）：末段正文非空，且没有停在 pending/in_progress 的工具调用。
 * 注意 state.messageText 只累当前 messageId 段：最终文本若已在流式里以新 messageId 开段，
 * 它就在这里；若 -32603 发生在最终文本重发之前，末段即最终文本本身。工具没收尾说明
 * 模型还没 stop（卡在工具轮），文本完整也可能是中间句，必须不恢复。
 */
export function turnTextRecoverable(state: { messageText: string; tools: Map<string, JsonRecord> }): boolean {
    if (!state.messageText.trim()) return false;
    for (const tool of state.tools.values()) {
        const status = String(field(tool, "status") || "");
        if (status === "pending" || status === "in_progress") return false;
    }
    return true;
}

/** ACP PromptResponse.usage → 画布用量条的字段（缓存是 cached_read_tokens，不是 cached_input_tokens）。 */
function promptUsage(usage?: JsonRecord): JsonRecord | undefined {
    if (!usage) return undefined;
    const num = (value: unknown) => (value === undefined || value === null ? undefined : Number(value) || 0);
    // ACP 用 alias 序列化（camelCase），本地对象是 snake_case —— 两种都认。
    const input = num(field(usage, "inputTokens") ?? field(usage, "input_tokens"));
    const output = num(field(usage, "outputTokens") ?? field(usage, "output_tokens"));
    const cached = num(field(usage, "cachedReadTokens") ?? field(usage, "cached_read_tokens") ?? field(usage, "cache_read_tokens"));
    if (input === undefined && output === undefined && cached === undefined) return undefined;
    return {
        ...(input === undefined ? {} : { input_tokens: input }),
        ...(output === undefined ? {} : { output_tokens: output }),
        ...(cached === undefined ? {} : { cached_input_tokens: cached }),
    };
}

/** ACP 的失败文本藏在嵌套 content 块里：{type:"content", content:{type:"text", text:"..."}}。 */
function contentText(entry: unknown): string {
    if (typeof entry === "string") return entry.trim();
    if (!entry || typeof entry !== "object") return "";
    const row = entry as JsonRecord;
    const direct = field(row, "text");
    if (typeof direct === "string" && direct.trim()) return direct.trim();
    const nested = field(row, "content");
    if (nested && typeof nested === "object" && !Array.isArray(nested)) return contentText(nested);
    return "";
}

/** 工具失败时尽量给出真实原因：rawOutput / content / _meta 里任一处带 message/error 都取出来。 */
export function toolFailureReason(update: JsonRecord): string {
    const candidates: unknown[] = [field(update, "rawOutput"), field(update, "rawInput"), field(update, "content"), field(update, "_meta")];
    for (const candidate of candidates) {
        if (!candidate) continue;
        if (typeof candidate === "string" && candidate.trim()) return candidate.trim().slice(0, 400);
        if (Array.isArray(candidate)) {
            const text = candidate.map(contentText).filter(Boolean).join("\n").trim();
            if (text) return text.slice(0, 400);
        }
        const record = candidate as JsonRecord;
        const message = record && typeof record === "object" ? field(record, "error") || field(record, "message") : undefined;
        if (typeof message === "string" && message.trim()) return message.trim().slice(0, 400);
        if (message && typeof message === "object") {
            const nested = String(field(message as JsonRecord, "message") || "");
            if (nested.trim()) return nested.trim().slice(0, 400);
        }
    }
    return "工具调用失败（Hermes 没有返回失败原因）";
}

function chunkText(update: JsonRecord) {
    const content = field(update, "content");
    if (typeof content === "string") return content;
    if (content && typeof content === "object" && !Array.isArray(content)) {
        const value = field(content, "text");
        if (typeof value === "string") return value;
    }
    return "";
}

/** 参考图路径或 data URL → ACP ImageContent。 */
function acpImageBlock(image: string): JsonRecord {
    const value = String(image || "").trim();
    const match = /^data:([^;,]+);base64,(.*)$/s.exec(value);
    if (match) return { type: "image", mimeType: match[1], data: match[2] };
    // 本地文件路径：交给 Hermes 侧的文件能力，不在这里读盘（调用方负责传 data URL 或绝对路径）。
    return { type: "text", text: `参考图（本地路径，请用你的文件工具读取）：${value}` };
}

export function extractJson(text: string): unknown {
    const trimmed = text.trim();
    // 模型常把 JSON 与「💭 推理」fence 块混在一起输出（JSON + 推理 fence + 重复 JSON），
    // 只取第一个 fenced 块会拿到推理文本。候选顺序：整段 → 每个 fenced 块 → 平衡括号截取。
    const candidates: string[] = [trimmed];
    for (const match of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) candidates.push(match[1].trim());
    for (const candidate of candidates) {
        try { return JSON.parse(candidate); } catch { /* 尝试下一个候选 */ }
    }
    const start = trimmed.search(/[[{]/);
    if (start < 0) return undefined;
    const open = trimmed[start];
    const close = open === "{" ? "}" : "]";
    let depth = 0;
    for (let index = start; index < trimmed.length; index++) {
        if (trimmed[index] === open) depth++;
        else if (trimmed[index] === close) { depth--; if (!depth) { try { return JSON.parse(trimmed.slice(start, index + 1)); } catch { return undefined; } } }
    }
    return undefined;
}
