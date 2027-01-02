import { AgentSubagents } from "./agent-subagents";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";

import { canvasThemes } from "@/lib/canvas-theme";
import { summarizeCanvasAgentOps } from "@/lib/canvas/canvas-agent-ops";
import { useAgentStore, type AgentChatItem, type AgentPendingApproval, type AgentPendingToolCall, type AgentTokenUsage } from "@/stores/use-agent-store";
import { AgentApprovalCard, AgentChatMessage, AgentCommandGroup, AgentErrorGroup, AgentPendingToolCard, AgentPromptTimeout, AgentToolRunGroup, AgentWorkingMessage } from "./agent-chat-message";
import { agentMessageToChatMessage, isHermesPromptTimeout, isPlanMessage, toolCallDetail, toolName, workingActivity } from "./agent-event-formatters";
import { AgentScrollToBottom } from "./agent-scroll-to-bottom";

const SCROLL_BOTTOM_THRESHOLD = 48;
const historyMessageStyle = { contentVisibility: "auto", containIntrinsicSize: "0 80px" } as const;

export function AgentChatTimeline({
    theme,
    pendingTool,
    pendingApprovals,
    sending,
    waiting,
    onRejectTool,
    onApproveTool,
    onApprovalDecision,
}: {
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    pendingTool: AgentPendingToolCall | null;
    pendingApprovals: AgentPendingApproval[];
    sending: boolean;
    waiting: boolean;
    onRejectTool: () => void;
    onApproveTool: () => void;
    onApprovalDecision: (approval: AgentPendingApproval, decision: "accept" | "acceptForSession" | "decline") => void;
}) {
    const { t } = useTranslation();
    const messages = useAgentStore((state) => state.messages);
    const bootstrapStatus = useAgentStore((state) => state.bootstrapStatus);
    const mcpStartupStatuses = useAgentStore((state) => state.mcpStartupStatuses);
    const connectError = useAgentStore((state) => state.connectError);
    const timeline = useMemo(() => groupTimelineMessages(messages), [messages]);
    const listRef = useRef<HTMLDivElement>(null);
    const contentRef = useRef<HTMLDivElement>(null);
    const followMessagesRef = useRef(true);
    const [showScrollToBottom, setShowScrollToBottom] = useState(false);
    const streaming = messages.some((message) => message.streamId);
    const showBootstrap = Boolean(bootstrapStatus && !messages.some((message) => message.role === "user" || message.role === "assistant"));
    const working = waiting && connectError ? { key: "runtime-sync-error", text: connectError, status: "failed" as const } : showBootstrap ? bootstrapStatus! : workingActivity(messages.at(-1));
    const updateScrollState = useCallback(() => {
        const list = listRef.current;
        if (!list) return;
        const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight <= SCROLL_BOTTOM_THRESHOLD;
        followMessagesRef.current = atBottom;
        setShowScrollToBottom(!atBottom);
    }, []);
    const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
        const list = listRef.current;
        if (!list) return;
        followMessagesRef.current = true;
        list.scrollTo({ top: list.scrollHeight, behavior });
        setShowScrollToBottom(false);
    }, []);
    useEffect(() => {
        const frame = requestAnimationFrame(() => (followMessagesRef.current ? scrollToBottom("auto") : updateScrollState()));
        return () => cancelAnimationFrame(frame);
    }, [messages, pendingApprovals, pendingTool, scrollToBottom, updateScrollState, waiting]);
    useEffect(() => {
        const content = contentRef.current;
        if (!content) return;
        let frame = 0;
        const observer = new ResizeObserver(() => {
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(() => (followMessagesRef.current ? scrollToBottom("auto") : updateScrollState()));
        });
        observer.observe(content);
        return () => {
            observer.disconnect();
            cancelAnimationFrame(frame);
        };
    }, [scrollToBottom, updateScrollState]);
    return (
        <div className="relative min-h-0 flex-1">
            <div ref={listRef} className="thin-scrollbar h-full select-text overflow-y-auto" onScroll={updateScrollState}>
                <div ref={contentRef} className="space-y-3 px-4 pb-2 pt-3">
                    {timeline.map((entry) => entry.type === "commands"
                        ? <AgentCommandGroupRow key={entry.id} items={entry.items} theme={theme} />
                        : entry.type === "errors"
                            ? <AgentErrorGroup key={entry.id} items={entry.items} theme={theme} />
                            : entry.type === "tools"
                                ? <AgentToolRunGroup key={entry.id} items={entry.items} theme={theme} />
                                : entry.type === "timeout"
                                    ? <AgentPromptTimeout key={entry.item.id} item={entry.item} original={entry.original} theme={theme} />
                                    : <AgentChatMessageRow key={entry.item.id} item={entry.item} theme={theme} />)}
                    <AgentSubagents theme={theme} />
                    {pendingTool ? (
                        <AgentPendingToolCard
                            summary={summarizeCanvasAgentOps(pendingTool.input?.ops || []) || toolName(pendingTool.name)}
                            detail={toolCallDetail(pendingTool.name, pendingTool.input, "pending")}
                            theme={theme}
                            onReject={onRejectTool}
                            onApprove={onApproveTool}
                        />
                    ) : null}
                    {pendingApprovals.map((approval) => <AgentApprovalCard key={approval.requestId} approval={approval} theme={theme} onDecision={(decision) => onApprovalDecision(approval, decision)} />)}
                    {(sending || waiting || showBootstrap) && !streaming && !pendingTool && !pendingApprovals.length ? <AgentWorkingMessage text={working.text} detail={"detail" in working && typeof working.detail === "string" ? working.detail : undefined} status={showBootstrap ? bootstrapStatus?.status : undefined} mcpStatuses={showBootstrap ? Object.entries(mcpStartupStatuses).map(([name, item]) => ({ name, ...item })) : []} activityKey={working.key} theme={theme} /> : null}
                </div>
            </div>
            {showScrollToBottom ? (
                <AgentScrollToBottom theme={theme} title={t("agent.chat.latestMessages")} onClick={() => scrollToBottom()} />
            ) : null}
        </div>
    );
}

const AgentChatMessageRow = memo(function AgentChatMessageRow({ item, theme }: { item: AgentChatItem; theme: (typeof canvasThemes)[keyof typeof canvasThemes] }) {
    const { t } = useTranslation();
    const endpoint = useAgentStore((state) => state.url);
    const token = useAgentStore((state) => state.token);
    return (
        <div style={item.streamId ? undefined : historyMessageStyle}>
            {item.incomplete && <p className="text-xs" style={{ color: theme.node.muted }}>{t("agent.timeout.incomplete")}</p>}
            <AgentChatMessage item={agentMessageToChatMessage(item, endpoint, token)} theme={theme} />
        </div>
    );
});

const AgentCommandGroupRow = memo(function AgentCommandGroupRow({ items, theme }: { items: AgentChatItem[]; theme: (typeof canvasThemes)[keyof typeof canvasThemes] }) {
    return (
        <div style={items.some((item) => item.streamId) ? undefined : historyMessageStyle}>
            <AgentCommandGroup items={items} theme={theme} />
        </div>
    );
});

type AgentTimelineEntry = { type: "message"; item: AgentChatItem } | { type: "timeout"; item: AgentChatItem; original?: AgentChatItem } | { type: "commands"; id: string; items: AgentChatItem[] } | { type: "tools"; id: string; items: AgentChatItem[] } | { type: "errors"; id: string; items: AgentChatItem[] };

function groupTimelineMessages(messages: AgentChatItem[]) {
    const timeline: AgentTimelineEntry[] = [];
    let commands: AgentChatItem[] = [];
    let tools: AgentChatItem[] = [];
    let errors: AgentChatItem[] = [];
    let lastUser: AgentChatItem | undefined;
    let commandScope = "";
    const flushCommands = () => {
        if (!commands.length) return;
        timeline.push({ type: "commands", id: `commands:${commands[0].id}`, items: commands });
        commands = [];
        commandScope = "";
    };
    const flushTools = () => {
        if (tools.length < 2) tools.forEach((item) => timeline.push({ type: "message", item }));
        else timeline.push({ type: "tools", id: `tools:${tools[0].id}`, items: tools });
        tools = [];
    };
    const flushErrors = () => {
        if (errors.length < 2) errors.forEach((item) => timeline.push({ type: "message", item }));
        else timeline.push({ type: "errors", id: `errors:${errors[0].id}`, items: errors });
        errors = [];
    };
    const flushAll = () => { flushCommands(); flushTools(); flushErrors(); };
    messages.forEach((item) => {
        if (isPlanMessage(item)) return;
        if (item.role === "user") lastUser = item;
        if (isHermesPromptTimeout(item)) {
            flushAll();
            const original = item.threadId && item.turnId && lastUser?.threadId === item.threadId && lastUser.turnId === item.turnId ? lastUser : undefined;
            timeline.push({ type: "timeout", item, original });
            return;
        }
        if (isCommandMessage(item)) {
            flushTools(); flushErrors();
            const scope = item.threadId && item.turnId ? `${item.threadId}\0${item.turnId}` : item.id;
            if (commands.length && scope !== commandScope) flushCommands();
            commands.push(item);
            commandScope = scope;
            return;
        }
        if (item.role === "tool" && !item.streamId) {
            flushCommands(); flushErrors();
            tools.push(item);
            return;
        }
        if (item.role === "error") {
            flushCommands(); flushTools();
            errors.push(item);
            return;
        }
        flushAll();
        timeline.push({ type: "message", item });
    });
    flushAll();
    return timeline;
}

function isCommandMessage(item: AgentChatItem) {
    return item.role === "tool" && item.detail && typeof item.detail === "object" && (item.detail as { kind?: unknown }).kind === "command";
}

export function AgentUsageBar({ usage, theme }: { usage: AgentTokenUsage; theme: (typeof canvasThemes)[keyof typeof canvasThemes] }) {
    const { t } = useTranslation();
    return (
        <details className="group/usage mx-3 shrink-0 text-[11px] tabular-nums" style={{ color: theme.node.muted }}>
            <summary className="ml-auto w-fit cursor-pointer list-none rounded focus-visible:outline-2 focus-visible:outline-current [&::-webkit-details-marker]:hidden">
                <span className="inline-flex min-h-6 items-center gap-1 px-1">{t("agent.chat.tokenUsage")}<ChevronDown aria-hidden className="size-3 transition-transform group-open/usage:rotate-180" /></span>
            </summary>
            <dl className="m-0 flex flex-wrap justify-end gap-x-3 gap-y-1 pb-1">
                {(["input", "cached", "output"] as const).map(key => <div key={key} className="flex items-baseline gap-1">
                    <dt>{t(`agent.chat.${key}`)}</dt><dd className="m-0" style={{ color: theme.node.text }}>{usage[key].toLocaleString()}</dd>
                </div>)}
            </dl>
        </details>
    );
}
