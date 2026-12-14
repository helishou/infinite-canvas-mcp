import type { JsonRecord } from "../utils/value.js";

/**
 * 导演（Agent 对话）可用的渠道。
 *
 * 三种运行方式：
 *   - `codex-cli` ：本机 Codex app-server（原生 Codex 线程）
 *   - `hermes`    ：`hermes acp`（ACP over stdio，模型 id 形如 `provider/model`）
 *   - `agent-loop`：canvas-agent 进程内的自托管 OpenAI 兼容 tool-calling 循环
 *     （LoopAgent；与原生引擎 A/B 对比，工具面走 Backend /mcp）
 *
 * agent-loop 只认 OpenAI 兼容 chat/completions 口径，不为它保留其他协议分支。
 * 图像/视频生成、文案翻译等仍走 Backend 侧的渠道配置，与这里无关。
 */
export type AgentChannelKind = "codex-cli" | "hermes" | "agent-loop";

export type AgentChannelModel = {
    /** 渠道限定 id：`<channelId>::<modelName>`，与网页选择器一致。 */
    id: string;
    /** 引擎模型名：codex-cli 传原生模型名，hermes 传 ACP modelId。 */
    model: string;
    kind: AgentChannelKind;
    channelId: string;
    name: string;
    displayName: string;
};

const record = (value: unknown): JsonRecord => (value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {});
const rows = (value: unknown): JsonRecord[] => (Array.isArray(value) ? value.map(record) : []);

export function configuredAgentChannels(config: unknown): AgentChannelModel[] {
    const root = record(config);
    return rows(root.channels).flatMap((channel) => {
        const kind = String(channel.kind || "");
        if (kind !== "codex-cli" && kind !== "hermes" && kind !== "agent-loop") return [];
        const channelId = String(channel.id || "");
        if (!channelId) return [];
        return rows(channel.models)
            .filter((model) => String(model.capability || "text") === "text" && !String(model.script || "").trim())
            .map((model) => {
                const name = String(model.name || "").trim();
                return {
                    id: `${channelId}::${name}`,
                    model: name,
                    kind: kind as AgentChannelKind,
                    channelId,
                    name: `${String(channel.name || channelId)} / ${name}`,
                    displayName: `${String(channel.name || channelId)} / ${name}`,
                };
            })
            .filter((model) => Boolean(model.model));
    });
}

export function resolveAgentChannel(config: unknown, id?: string): AgentChannelModel | undefined {
    const channels = configuredAgentChannels(config);
    const selected = String(id || "").trim();
    if (selected) {
        const hit = channels.find((channel) => channel.id === selected || channel.model === selected);
        if (hit) return hit;
    }
    return channels.find((channel) => channel.id === String(record(config).textModel || "")) || channels[0];
}

export function hasHermesChannel(config: unknown) {
    return configuredAgentChannels(config).some((channel) => channel.kind === "hermes");
}
