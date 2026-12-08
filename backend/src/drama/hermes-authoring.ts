/**
 * Hermes 创作驱动层（分镜拆镜 / 拆集）。
 *
 * 影策流程为主：每一步是「派发 → Hermes 多轮思考 → 真实数据校验 → 不达标自动追问 →
 * 达标后写正式稿并推进 stage」。Hermes 固定 beam-contributor（上游 beam-free 已于 2026-12
 * 弃用并提示改用该模型），原生加载 Acheng 技能；
 * 驱动层负责持久作业、串行、监视、按数据校验，并在校验通过后用真写入口回写。
 *
 * 实验范围由 ALLOWED_DRAMA_IDS 限定（第1、2集），第3集不动。
 */
import type { Router } from "express";
import { createHash } from "node:crypto";
import type { HermesAgent } from "@basketikun/canvas-agent/agent/hermes-agent";
import type { RuntimeTask } from "../db.js";
import type { Stores } from "../stores/types.js";
import type { BackendEventBus } from "../events.js";

export const HERMES_AUTHOR_KIND = "drama-hermes-author";
export const HERMES_AUTHOR_MODEL = "hermes-local::opencode-go:beam-contributor";
const MAX_ROUNDS = 5;
const ALLOWED_DRAMA_IDS = new Set(["VamH8sPw4qM_1H3Y0zWVb"]);

type Step = "storyboard" | "grouping";
type AuthorInput = {
    dramaId: string; episodeId?: string; step: Step;
    instruction?: string; expectedRevision?: number;
};
type Round = { at: string; prompt: string; output: string; threadId: string; turnId: string; validation: string[] };
type AuthorResult = {
    threadId?: string; turnId?: string; rounds: Round[]; validation: string[];
    written?: { shots?: number; segments?: number }; nextAction?: unknown;
    /** ACP 断连后从线程历史恢复的完整正文，保留供人工核对/重试写回。 */
    recoveredOutput?: string;
};

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const text = (value: unknown) => String(value || "").trim();

export class HermesAuthoring {
    private readonly active = new Set<string>();
    private queue: Promise<unknown> = Promise.resolve();
    constructor(
        private readonly stores: Stores,
        private readonly events: BackendEventBus,
        private readonly hermes: HermesAgent,
        private readonly baseUrl: string,
        private readonly token: string,
        private readonly cwd = process.cwd(),
    ) {}

    private publish(task: RuntimeTask, type = "task.updated") {
        this.events.publish({ type, entityId: task.id, payload: { taskId: task.id, kind: HERMES_AUTHOR_KIND, status: task.status, step: text(task.input.step), episodeId: text(task.input.episodeId), rounds: ((task.result?.rounds || []) as Round[]).length, error: task.error } });
    }
    private update(id: string, patch: Parameters<Stores["tasks"]["update"]>[1]) {
        const task = this.stores.tasks.update(id, patch);
        this.publish(task);
        return task;
    }
    private request = async (method: string, path: string, body?: unknown): Promise<any> => {
        const res = await fetch(`${this.baseUrl}${path}`, {
            method,
            headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data?.ok === false) throw new Error(data?.error || `HTTP ${res.status} ${method} ${path}`);
        return data;
    };

    /** 幂等启动：同 drama/step/episode 复用作业，已 succeeded 直接返回。 */
    start(input: AuthorInput) {
        const { dramaId, episodeId, step } = input;
        if (!ALLOWED_DRAMA_IDS.has(dramaId)) throw new Error("该剧目不在 Hermes 创作实验范围内");
        if (step === "storyboard" && !episodeId) throw new Error("分镜作业需要 episodeId");
        const id = `${HERMES_AUTHOR_KIND}:${hash([dramaId, episodeId || "", step]).slice(0, 24)}`;
        const prior = this.stores.tasks.get(id);
        if (prior) {
            if (prior.kind !== HERMES_AUTHOR_KIND) throw new Error("作业 ID 冲突");
            if (prior.status === "succeeded") return { ok: true, task: this.summary(prior), replayed: true };
            if (["queued", "running"].includes(prior.status)) return { ok: true, task: this.summary(prior), replayed: true };
        }
        const sourceHash = hash(input);
        const task = this.stores.tasks.create(id, HERMES_AUTHOR_KIND, { ...input, sourceHash }, { model: HERMES_AUTHOR_MODEL });
        this.publish(task, "task.created");
        this.enqueue(task.id);
        return { ok: true, task: this.summary(task), replayed: false, nextAction: { tool: "canvas_wait_tasks", input: { taskIds: [id] } } };
    }

    private summary(task: RuntimeTask) {
        const r = (task.result || {}) as AuthorResult;
        return { taskId: task.id, dramaId: text(task.input.dramaId), episodeId: text(task.input.episodeId), step: text(task.input.step), status: task.status,
            rounds: (r.rounds || []).length, validation: r.validation || [], written: r.written, error: task.error,
            createdAt: task.createdAt, updatedAt: task.updatedAt };
    }

    /** 实验用：只读最后成功轮的 Hermes 输出，重做写回+画布同步，不重跑会话。 */
    async sync(taskId: string) {
        const task = this.stores.tasks.get(taskId);
        if (!task || task.kind !== HERMES_AUTHOR_KIND) throw new Error("Hermes 创作作业不存在");
        const rounds = ((task.result || {}) as AuthorResult).rounds || [];
        const last = [...rounds].reverse().find(r => r.output && !r.validation?.length);
        if (!last) throw new Error("没有通过校验的轮次可同步；请先跑完作业");
        const input = task.input as unknown as AuthorInput;
        const output = last.output;
        // rounds 里 output 被截断到 4000 字；完整输出从 Hermes thread 的最后一轮 display 读。
        const threadId = ((task.result || {}) as AuthorResult).threadId;
        const thread = threadId ? this.stores.settings.get(`agent.hermes.thread:${threadId}`) as { turns?: Array<{ display?: Array<{ text?: string; content?: string }>; text?: string }> } | undefined : undefined;
        const turns = Array.isArray(thread?.turns) ? thread!.turns! : [];
        const lastTurn = turns[turns.length - 1];
        const full = (lastTurn?.display || []).map((d: any) => String(d.text || d.content || "")).find(t => t.trim().startsWith("{"));
        return this.writeBack(input, full || output);
    }

    /** 实验用：把失败作业重置为 queued 重跑（保留原轮次，便于观察多轮修正）。 */
    retry(taskId: string, resetRounds = false) {
        const task = this.stores.tasks.get(taskId);
        if (!task || task.kind !== HERMES_AUTHOR_KIND) throw new Error("Hermes 创作作业不存在");
        if (["queued", "running"].includes(task.status)) throw new Error("作业仍在执行");
        const result = { ...(task.result || {}) } as AuthorResult;
        if (resetRounds) { result.rounds = []; result.validation = []; }
        const next = this.update(taskId, { status: "queued", progress: 0, error: null, result });
        this.enqueue(taskId);
        return { ok: true, task: this.summary(next) };
    }

    get(taskId: string) {
        const task = this.stores.tasks.get(taskId);
        if (!task || task.kind !== HERMES_AUTHOR_KIND) throw new Error("Hermes 创作作业不存在");
        return { ok: true, task: this.summary(task), rounds: ((task.result || {}) as AuthorResult).rounds || [] };
    }

    private enqueue(taskId: string) {
        this.queue = this.queue.then(() => this.run(taskId), () => this.run(taskId));
    }

    /** 重启对账：悬空作业标失败（保留 threadId 供人工恢复，不自动重跑）。 */
    reconcileStartup() {
        for (let offset = 0; ; offset += 500) {
            const tasks = this.stores.tasks.list({ kind: HERMES_AUTHOR_KIND, limit: 500, offset });
            for (const task of tasks) {
                if (["queued", "running"].includes(task.status) && !this.active.has(task.id)) {
                    this.update(task.id, { status: "failed", error: "AGENT_INTERRUPTED: Backend 重启，原 Hermes 会话不可核验；可从队列查看已完成的轮次" });
                }
            }
            if (tasks.length < 500) break;
        }
    }

    private async run(taskId: string) {
        if (this.active.has(taskId)) return;
        this.active.add(taskId);
        let input: AuthorInput | undefined;
        try {
            let task = this.stores.tasks.get(taskId);
            if (!task || !["queued", "running"].includes(task.status)) return;
            input = task.input as unknown as AuthorInput;
            const result = (task.result || {}) as AuthorResult;
            result.rounds ||= [];
            for (let round = result.rounds.length; round < MAX_ROUNDS; round++) {
                task = this.stores.tasks.get(taskId)!;
                if (!["queued", "running"].includes(task.status)) return;
                this.update(taskId, { status: "running", progress: Math.min(0.9, round / MAX_ROUNDS), result });
                const previous = result.rounds[result.rounds.length - 1];
                const prompt = this.buildPrompt(input, previous);
                // run() 要求会话已存在（load 校验）；首轮先建一个真 Hermes thread。
                if (!result.threadId) result.threadId = this.hermes.startThread(this.cwd, HERMES_AUTHOR_MODEL, false).id;
                const response = await this.hermes.run(prompt, () => undefined, [], {
                    cwd: this.cwd, model: HERMES_AUTHOR_MODEL, threadId: result.threadId,
                    // 无人值守的批量创作不等网页端点审批；交互对话仍由网页端传 request。
                    permissionMode: "full",
                    onThread: id => { result.threadId = id; }, onTurn: id => { result.turnId = id; },
                }, text(input.episodeId));
                result.threadId = response.threadId || result.threadId;
                const output = text(response.text);
                const validation = await this.validate(input, output);
                result.rounds.push({ at: new Date().toISOString(), prompt, output: output.slice(0, 4000), threadId: result.threadId || "", turnId: result.turnId || "", validation });
                result.validation = validation;
                this.update(taskId, { result });
                if (!validation.length) {
                    const written = await this.writeBack(input, output);
                    result.written = written;
                    this.update(taskId, { status: "succeeded", progress: 1, result, error: null });
                    return;
                }
            }
            this.update(taskId, { status: "failed", error: `Hermes 创作 ${MAX_ROUNDS} 轮后仍未达标：${result.validation.join("；")}`, result });
        } catch (error) {
            const current = this.stores.tasks.get(taskId);
            if (current && ["queued", "running"].includes(current.status)) {
                const reason = error instanceof Error ? error.message : String(error);
                const priorResult = { ...((current.result || {}) as AuthorResult) };
                // ACP 断连时 Hermes 已把正文落盘，画布却拿不到 session/prompt 响应。
                // 从线程历史恢复最后一条 assistant 正文；能过校验就直接写回，不让这一轮白跑。
                const recovered = priorResult.threadId ? this.recoveredOutput(priorResult.threadId) : "";
                if (recovered && input) {
                    try {
                        const validation = await this.validate(input, recovered);
                        priorResult.recoveredOutput = recovered.slice(0, 4000);
                        if (!validation.length) {
                            const written = await this.writeBack(input, recovered);
                            priorResult.written = written;
                            this.update(taskId, { status: "succeeded", progress: 1, result: priorResult, error: null });
                            return;
                        }
                        priorResult.validation = validation;
                        this.update(taskId, { status: "failed", error: `${reason}；线程里已恢复结果但未达标：${validation.join("；")}`, result: priorResult });
                        return;
                    } catch (recoverError) {
                        // 恢复链路失败时保留原始错误，不把真实断连原因盖掉。
                        console.warn(`[hermes-author] 断连恢复失败（保留原始错误）：${recoverError instanceof Error ? recoverError.message : String(recoverError)}`);
                    }
                }
                this.update(taskId, { status: "failed", error: reason });
            }
        } finally {
            this.active.delete(taskId);
        }
    }

    /** ACP 断连后从画布线程历史取最后一条完整 assistant 正文，供结果兜底。 */
    private recoveredOutput(threadId: string): string {
        try {
            const messages = this.hermes.read(threadId)?.messages || [];
            const last = messages[messages.length - 1];
            if (!last) return "";
            // 只认与最后一条消息同轮的 assistant：断连若发生在工具阶段、本轮没产出正文，
            // 倒序盲找会把上一轮旧草稿当成这一轮结果写回。
            const assistant = [...messages].reverse().find(
                (message) => message.turnId === last.turnId && message.role === "assistant" && text(message.text),
            );
            return assistant ? text(assistant.text) : "";
        } catch {
            return "";
        }
    }

    /** 提示词：原生加载技能 + 影策步骤目标 + 写回约定（不拼 SKILL.md 正文）。 */
    private buildPrompt(input: AuthorInput, previous?: Round): string {
        // 方法论用 acheng-shots 的多切镜规范，输出 JSON 仍走 drama-05-board 的 shots schema（写回依赖它）。
        const skill = input.step === "storyboard" ? "acheng-shots（多切镜分镜模块）/ drama-05-board（JSON 输出格式）" : "drama-01-outline（创作大纲）";
        const base = input.step === "storyboard"
            ? `为分集写出正式分镜表。原生加载并使用 ${skill}，按 acheng-shots 的多切镜方法穷尽思考，只按 drama-05-board 的 JSON 结构输出。
【切镜密度·硬要求】多切镜，不要少切镜：换景、换机位、换视点、景别意图变化、正反打才是硬切镜，各登记独立一镜；一集按剧情密度拆出足够镜头（通常二十镜以上），禁止全靠几个十秒长镜堆完。
【避免过度切碎】同一场景、同一机位下前后连贯的一串小动作（如「挑布→披上肩→指尖摩挲」「商客叹气→放碗」）合成一镜，按时间顺序写进同一个 action，不要每个小动作都切成独立的 4 秒镜；只有观看对象或机位真正变化才另起一镜。相邻镜头的视点/距离/景别/运动/停顿必须有叙事原因的变化，禁止同一种中景推进复制全段；默认中近景/近景/特写，用全景/大远景必须交代空间的具体理由。
【时长分配·硬要求】每镜 durationSec 按剧情分量分配，不要全切 4 秒：过场/简单动作 3–5 秒，含对白或情绪的镜 5–9 秒，关键场面可到 10–15 秒；一集镜头时长相加要贴近该场大约秒数，不要明显更长或更短。
【分场·硬要求】每个镜头必须写 sceneName（本镜所属场次名，如「北县街市」「七绝山道」「山涧巨石台」，2–10 字地名/空间名，不要带「场 1」「第 N 场」编号）。同一场次内连续推进的镜头 sceneName 必须逐字相同，换到另一个地点/空间才改；一集至少拆出 2 个以上场次（短集也至少分内外/日夜两场），严禁整集只写一个场次名。
【每镜内容】title 用 2–8 字画面词不许写镜号；**不要写 beats 时间轴，也不要写 visual（画面描述）——影策分镜用「时长 + 动作 + 起幅 + 镜内时序」**：时长写 durationSec（秒，1–15），动作写 action，起幅静止构图写 framePrompt，镜内按时间顺序的动作与运镜写 videoPrompt（如「0-2 秒……，2-5 秒……」），四者分工不重复；对白逐字用中文引号「角色名：“原句”」，说话人放 voiceNames、出场放 characterNames、道具放 propNames、场景放 sceneName。
【环境与外貌·硬要求·防重复】影策靠结构分层避免每镜重复环境：sceneName 只写场景名（不写整段环境）；完整环境/空间布置只在**该场次首次出现的镜头 framePrompt** 写一次，同一场次后续镜头的 framePrompt 只写「本镜新增/变化的部分」（如「灯灭后的空位」「巨蟒盘踞的右侧近景」），**严禁每镜都把「夜色笼罩…两侧黑林…湿滑石阶…」这类整段环境复述一遍**。人物外貌/服装/发型用 characterNames/参考图锚定，action 与 framePrompt 里只用角色名指代，禁止每镜重复描写外貌；同一场景连续镜头缺少新环境信息时 framePrompt 可留空。
【动作·硬要求】每镜 action 只写**本镜可见的身体动作因果链**（预备→发力/接触→收势，如「攥紧榜文、抬臂揭下、转身扛鞭迈步」），文戏写眼神/呼吸/肩颈/手部的细微动作，武戏写力量来源→轨迹→接触→受力→收势；**action 不得写场景环境、构图、景别、光线、人物外貌**（那是 framePrompt 的事），也不得每镜开头都复述同一句环境。禁止写「心中一凛」「下定决心」这类不可拍的心理判断，改成可见的肢体表现。
【连续性】跨镜姿态/位置变化（起身、坐下、转身、行走、伸手接触）安排在明确的下一镜，前一镜写到可见尾态、下一镜从该姿态继续，不要从「躺着」直接切到「坐起后的结果」。`
            : `把原著章节拆成剧集。原生加载并使用 ${skill} 技能，按其方法穷尽思考：保证章节全覆盖、每集有钩子与悬念、梗概连贯。`;
        const rules = [
            base,
            `剧目 ${input.dramaId}${input.episodeId ? `，分集 ${input.episodeId}` : ""}。`,
            "先用只读工具读当前正式稿/章节真值，不要凭记忆；不要自行发布或生成媒体。",
            ...(input.step === "storyboard" ? [
                "【原文边界·硬要求】本集分镜只能覆盖本集章节正文（当场读到的 chapter body / 分场脚本），到本章最后一个事件为止。严禁续写后续章节、严禁编造原文没有的情节或镜头：例如本章以『重归于好』结尾，就不得再生成之后章节的『上街买布、置办刀剑、百姓资助』等镜头。每个镜头的 sourceQuote 必须逐字摘自本集原文；原文里找不到依据的镜头直接删掉。宁可少几镜，绝不超出原文边界。",
            ] : []),
            "输出必须是技能规定的完整 JSON（分镜：shots 数组；拆集：episodes 数组），不要 Markdown 围栏、不要解释。",
            ...(input.instruction ? [`补充要求：${input.instruction}`] : []),
            ...(previous ? [`上一轮未达标：${previous.validation.join("；")}。请在同一会话里针对这些问题重做。你的下一步输出必须是且只是一个完整 JSON 对象（分镜：{"shots":[...]}），不要任何解释、不要 Markdown 围栏、不要对话文本——上一轮就是因为输出不是 JSON 而失败。`] : []),
        ];
        return rules.join("\n\n");
    }

    /** 校验只看真实数据，不看对话文本。此处先校验 Hermes 输出结构，达标再由 writeBack 落库后复核。 */
    private async validate(input: AuthorInput, output: string): Promise<string[]> {
        const problems: string[] = [];
        let parsed: any;
        try { parsed = JSON.parse(output.replace(/^```[a-z]*\n?/i, "").replace(/```$/i, "")); }
        catch { return ["输出不是合法 JSON"]; }
        if (input.step === "storyboard") {
            const shots = Array.isArray(parsed?.shots) ? parsed.shots : [];
            if (!shots.length) problems.push("没有 shots");
            for (const [i, s] of shots.slice(0, 100).entries()) {
                const title = text(s?.title);
                if (!title || /^节拍\s*\d+$/.test(title)) problems.push(`第 ${i + 1} 镜 title 是镜号/节拍，不是画面词`);
                // 影策分镜只有「时长 + 动作」：画面内容在 action，起幅构图在 framePrompt。
                // 旧校验还要求 framePrompt 或 visual 二选一，visual 已停用，只认 framePrompt/action。
                if (!text(s?.framePrompt)) problems.push(`第 ${i + 1} 镜缺 framePrompt（起幅画面）`);
                if (!text(s?.action)) problems.push(`第 ${i + 1} 镜缺 action（本镜可见的身体动作与画面）`);
                // beats 时间轴已停用：下游从不读取，只认 durationSec（每镜时长真值）。
                const duration = Number(s?.durationSec);
                if (!(duration >= 1 && duration <= 15)) problems.push(`第 ${i + 1} 镜 durationSec 不在 1-15`);
            }
        } else {
            const episodes = Array.isArray(parsed?.episodes) ? parsed.episodes : [];
            if (!episodes.length) problems.push("没有 episodes");
            for (const [i, e] of episodes.entries()) {
                if (!text(e?.synopsis)) problems.push(`第 ${i + 1} 集缺 synopsis`);
                if (!Array.isArray(e?.chapters) || !e.chapters.length) problems.push(`第 ${i + 1} 集缺 chapters`);
            }
        }
        return problems.slice(0, 12);
    }

    /** 驱动层写回（Hermes MCP 写回困难时的备选）：把通过校验的 JSON 转成正式 ops。 */
    /**
     * 写回新分镜后，把画布 H3 节点上不属于新 Clip 集合的旧段显式删掉。
     * 影策语义是完全替换；production 自动投影的 orphan 清理会被 manuallyChanged/在跑任务保护住，
     * 重拆镜（新 Clip ID）时旧段因此残留。这里只删有正式投影 targetId、无在跑任务、且不在新集合的段。
     */
    private async retireOrphanCanvasSegments(episodeId: string, activeTargetIds: ReadonlySet<string>): Promise<number> {
        const episodeRes = await this.request("GET", `/drama/episodes/${encodeURIComponent(episodeId)}`);
        const canvasId = String(episodeRes?.episode?.canvasId || "");
        if (!canvasId) return 0;
        const canvas = this.stores.projects.get(canvasId);
        if (!canvas) return 0;
        const activeTasks = new Set(
            this.stores.tasks.list({ projectId: canvasId })
                .filter(task => ["queued", "running", "awaiting_confirmation"].includes(task.status))
                .map(task => task.id),
        );
        const ops: Array<{ type: "delete_h3_segment"; nodeId: string; segmentId: string }> = [];
        for (const node of (Array.isArray(canvas.nodes) ? canvas.nodes : []) as Array<Record<string, any>>) {
            if (!String(node.type || "").startsWith("minimax-h3:")) continue;
            const segments = Array.isArray(node.metadata?.segments) ? node.metadata.segments as Array<Record<string, unknown>> : [];
            for (const segment of segments) {
                const targetId = String((segment.productionClipProjection as Record<string, unknown> | undefined)?.targetId || "");
                if (!targetId || activeTargetIds.has(targetId)) continue;
                if (activeTasks.has(String(segment.runtimeTaskId || ""))) continue;
                ops.push({ type: "delete_h3_segment", nodeId: String(node.id || ""), segmentId: String(segment.id || "") });
            }
        }
        if (ops.length) {
            this.stores.projects.applyOperations(canvasId, Number(canvas.revision || 0), ops as Parameters<typeof this.stores.projects.applyOperations>[2], {
                operationId: `hermes-author-retire-${hash([episodeId, Date.now()]).slice(0, 16)}`,
                source: { kind: "system", clientId: "production:hermes-author" },
            });
        }
        return ops.length;
    }

    private async writeBack(input: AuthorInput, output: string): Promise<{ shots?: number; segments?: number; retired?: number }> {
        if (input.step !== "storyboard" || !input.episodeId) return {};
        const parsed = JSON.parse(output.replace(/^```[a-z]*\n?/i, "").replace(/```$/i, ""));
        const shots = parsed.shots as Array<Record<string, unknown>>;
        const prod = await this.request("GET", `/drama/episodes/${encodeURIComponent(input.episodeId)}/production`);
        const revision = Number(prod?.production?.revision || 0);
        // 用正式稿里真实登记的场次（script_scenes）承接 Hermes 的镜头，不能用假 sceneId。
        const source = (prod?.production?.draft?.director?.source || {}) as Record<string, unknown>;
        const sourceRows = (value: unknown) => Array.isArray(value)
            ? value.filter(item => item && typeof item === "object" && !Array.isArray(item)) as Array<Record<string, any>>
            : [];
        const formalScenes = sourceRows(source.script_scenes);
        const firstScene = formalScenes[0] || {};
        const environmentByRowId = new Map(sourceRows(source.scene_registry).map(row => [String(row.id || ""), row]));
        const environmentByName = new Map(sourceRows(source.scene_registry).map(row => [text(row.name ?? row.scene_name), row]));
        // 名字→ID 白名单索引：Hermes 给的是角色/道具/场景名，绑定链路只认已登记 ID。
        const { buildReferenceIndex, hermesShotToBeat, hermesRefNameTraces } = await import("./hermes-reference-map.js");
        const refIndex = buildReferenceIndex(source);

        // 分场：对齐影策 script-view.tsx:26-34 的 groupScenes —— 按每镜场景名「连续同名」切场。
        // 旧实现把解析不到场次的镜头全部塞回 firstSceneId，整集只剩「场 1」，
        // 制作台就永远读不到不同场（截图里影策有场 2/3/4，本地只有一个巨场）。
        // Hermes 每镜给 sceneName；某镜没给就沿用上一镜场名，整集都没有才退回章节场次。
        const sceneGroups: Array<{ name: string; shots: Array<Record<string, unknown>> }> = [];
        for (const shot of shots) {
            const name = text(shot.sceneName ?? shot.scene_name ?? shot.sceneId ?? shot.scene_id)
                || sceneGroups.at(-1)?.name || text(firstScene.scene_name) || "未命名场景";
            const last = sceneGroups.at(-1);
            if (last && last.name === name) last.shots.push(shot);
            else sceneGroups.push({ name, shots: [shot] });
        }
        // 一场一行正式剧本场次，且场次行 ID 直接等于环境 ID：
        // productionSceneEntries 的 environmentId = scene_id || id，而 replace_director_scene_storyboard
        // 要求镜头 scene_id 与该场 environmentId 相等；两者取同一 ID 就天然一致，不必再拆一次场。
        const sceneRows: Array<Record<string, any>> = [];
        const addedEnvironments: Array<Record<string, any>> = [];
        const sceneEnvById = new Map<string, string>();
        const seenEnvNames = new Set<string>();
        for (const [index, group] of sceneGroups.entries()) {
            // 顺序修复（对齐影策 buildDramaSegmentDrafts 只合并相邻同段）：同名场景非连续返场时用独立环境 ID，
            // 否则 toSceneStoryboardOps 的 byScene 会把 A→B→A 合并成 A(全部)→B，偏离原文剧情顺序。
            // 首次出现保持原环境 ID（资产绑定依赖它），仅返场才加 #index。
            const baseEnvId = text(environmentByName.get(group.name)?.id) || text(refIndex.scenes.get(group.name));
            const revisit = seenEnvNames.has(group.name);
            seenEnvNames.add(group.name);
            const envId = baseEnvId
                ? (revisit ? `${baseEnvId}#${index}` : baseEnvId)
                : `env-${hash([input.episodeId, group.name, index]).slice(0, 16)}`;
            if (!environmentByRowId.has(envId)) {
                const created = { id: envId, name: group.name };
                addedEnvironments.push(created);
                environmentByRowId.set(envId, created);
            }
            // 同名旧场次的正文（本章改编剧本）沿用，避免重拆镜把剧本正文冲掉。
            const previousText = text(formalScenes.find(row => text(row.scene_name ?? row.heading) === group.name)?.text);
            sceneRows.push({ id: envId, scene_name: group.name, ...(previousText ? { text: previousText } : {}) });
            sceneEnvById.set(envId, envId);
        }
        // 名字留痕索引：分镜 stage 早于 assets stage，此刻名字可能映射不到 ID。
        // 把 Hermes 原始名字按 title 记下，写回时挂到 shot；prompts 阶段资产齐全后兜底映射，
        // 从根本上避免「引用随写回静默丢失、段绑定永远为空」。
        const tracesByTitle = new Map<string, Record<string, unknown>>();
        for (const group of sceneGroups) for (const shot of group.shots) {
            const title = text(shot.title);
            if (title) tracesByTitle.set(title, hermesRefNameTraces(shot));
        }
        const storyboard = await import("@basketikun/canvas-agent/drama/chapter-storyboard");
        const plan = storyboard.planChapterStoryboard({
            chapterId: input.episodeId!,
            scenes: sceneGroups.map((group, index) => ({
                sceneKey: String(sceneRows[index].id), environmentId: sceneEnvById.get(String(sceneRows[index].id))!,
                sceneName: group.name, beats: group.shots.map(shot => hermesShotToBeat(shot, refIndex)),
            })),
            fps: 24, clipSeconds: 10,
        });
        // Map 键是 plan.shots[].scene_id（= 各场 environmentId），值是正式 sceneId（本方案下两者同一 ID）。
        const environmentOfScene = new Map<string, string>();
        for (const [sid, envId] of sceneEnvById) environmentOfScene.set(envId, sid);
        const ops: Array<Record<string, unknown>> = storyboard.toSceneStoryboardOps(plan, environmentOfScene) as unknown as Array<Record<string, unknown>>;
        // 把 Hermes 原始名字留痕挂到落库 shot：即使当下 ID 映射为空，名字也在；
        // prompts 阶段 deriveSegmentReferenceBindings 会在资产齐全后按名字兜底解析。
        for (const op of ops) {
            if (op.type !== "replace_director_scene_storyboard" || !Array.isArray(op.shots)) continue;
            for (const shot of op.shots as Array<Record<string, unknown>>) {
                const traces = tracesByTitle.get(text(shot.title));
                if (traces) Object.assign(shot, traces);
            }
        }
        // 影策资产关联：Hermes 写回也必须登记 subject_registry（带 pictureBindings）和每镜
        // subject_usages，否则镜头只有 characters ID、没有真正的资产绑定（截图里参考图全空）。
        // 复用 pipeline 的唯一真值构造函数，避免两套实现漂移。
        let subjectRegistry: Record<string, any>[] | undefined;
        try {
            const pipeline = await import("./pipeline.js");
            const episodeRes = await this.request("GET", `/drama/episodes/${encodeURIComponent(input.episodeId)}`);
            const canvasId = String(episodeRes?.episode?.canvasId || "");
            // 不用 pipeline.provenLookAssets 的严格 provenance（要求 selectedResult.taskId + succeeded task）：
            // 本地早期/手动生成的资产有真实归档 storageKey 和实体 nodeId，但未必带 taskId，
            // 严格门禁会把它们全过滤掉、导致 pictureBindings 全空。这里有 nodeId+storageKey 即可绑定。
            const rawAssets = (prod?.production?.draft?.director?.assets || {}) as Record<string, any>;
            const lookAssets: Record<string, unknown> = {};
            for (const [assetId, asset] of Object.entries(rawAssets)) {
                if (asset && String(asset.nodeId || "").trim() && String(asset.storageKey || "").trim()) lookAssets[assetId] = asset;
            }
            subjectRegistry = pipeline.registerStoryboardSubjects(source, ops, input.episodeId!, canvasId, lookAssets);
        } catch (error) {
            console.warn(`[hermes-author] 登记主体绑定失败（不影响分镜落库）：${error instanceof Error ? error.message : String(error)}`);
        }
        // 与 pipeline.runScript 同款：重拆镜时先在同一批次清空本集 shots/segments/utterances，
        // 否则已有场次的「保留原 Clip ID 集合」契约会拒绝新 Clip 分组。
        // 场次结构必须一起替换：旧实现只清镜头、script_scenes 仍是一条章节场次，
        // 制作台就永远只显示「场 1」。这里同批写入新场次行与新增环境，同一批次写入主体绑定。
        {
            const director = structuredClone(prod?.production?.draft?.director || {}) as Record<string, any>;
            director.source ||= {};
            director.source.shots = [];
            director.source.segments = [];
            director.source.utterances = [];
            director.source.script_scenes = sceneRows;
            if (addedEnvironments.length) director.source.scene_registry = [...sourceRows(director.source.scene_registry), ...addedEnvironments];
            if (subjectRegistry) director.source.subject_registry = subjectRegistry;
            ops.unshift({ type: "set_director_production", director });
        }
        await this.request("POST", `/drama/episodes/${encodeURIComponent(input.episodeId)}/production/ops`, {
            operationId: `hermes-author-${hash([input.episodeId, shots.length, Date.now()]).slice(0, 16)}`,
            expectedRevision: revision,
            ops,
        });
        // 写回即同步画布：删掉不属于新分镜 Clip 集合的旧段，实现完全替换。
        // clipGroups 是 projectDirector 运行时派生、不落库；落库真值是 source.segments[].id，
        // 画布段的 productionClipProjection.targetId 正是这个 segment id。
        const after = await this.request("GET", `/drama/episodes/${encodeURIComponent(input.episodeId)}/production`);
        const afterSource = (after?.production?.draft?.director?.source || {}) as Record<string, unknown>;
        const sourceSegments = (Array.isArray(afterSource.segments) ? afterSource.segments : []) as Array<Record<string, unknown>>;
        const activeTargetIds = new Set([
            ...sourceSegments.map(segment => String(segment.id || "")),
            ...sourceSegments.map(segment => String(segment.entity_id || segment.entityId || "")).filter(Boolean),
        ]);
        const retired = await this.retireOrphanCanvasSegments(input.episodeId!, activeTargetIds);
        return { shots: plan.shots.length, segments: plan.segments.length, retired };
    }
}

export function registerHermesAuthoringRoutes(router: Router, service: HermesAuthoring) {
    router.post("/drama/hermes/author", (req, res) => {
        try { res.json(service.start(req.body || {})); }
        catch (error) { res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    });
    router.get("/drama/hermes/author/:taskId", (req, res) => {
        try { res.json(service.get(req.params.taskId)); }
        catch (error) { res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    });
    router.post("/drama/hermes/author/:taskId/retry", (req, res) => {
        try { res.json(service.retry(req.params.taskId, Boolean((req.body || {})?.resetRounds))); }
        catch (error) { res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    });
    router.post("/drama/hermes/author/:taskId/sync", async (req, res) => {
        try { res.json({ ok: true, written: await service.sync(req.params.taskId) }); }
        catch (error) { res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    });
}
