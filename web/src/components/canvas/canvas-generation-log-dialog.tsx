import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Button, Empty, Modal, Segmented, Tag, message } from "antd";
import { ChevronDown, ChevronUp, Copy, Maximize2, Trash2 } from "lucide-react";

import { deleteBackendGenerationLogs, fetchBackendGenerationLogs, backendMediaUrl, type BackendGenerationLog as GenerationLog } from "@/services/backend-api";
import { useTranslation } from "react-i18next";

const PAGE_SIZE = 30;
const ESTIMATED_ROW_HEIGHT = 220;

type LogKind = "image" | "video" | "audio" | "text" | "workflow" | "other";
type LogFilterKind = LogKind | "all";

const KIND_TABS: Array<{ value: LogFilterKind; label: string }> = [
    { value: "all", label: "全部" },
    { value: "image", label: "生图" },
    { value: "video", label: "生视频" },
    { value: "audio", label: "生音频" },
    { value: "text", label: "生文" },
    { value: "workflow", label: "工作流" },
    { value: "other", label: "其他" },
];

const KIND_LABEL: Record<LogKind, string> = { image: "生图", video: "生视频", audio: "生音频", text: "生文", workflow: "工作流", other: "其他" };
const KIND_COLOR: Record<LogKind, string | undefined> = { image: "blue", video: "purple", audio: "orange", text: "cyan", workflow: "geekblue", other: undefined };

/** 归类单条日志：先看 outputs 的实际媒体，再用 platform/model 推断。
 *  卡片类型标签与筛选按钮共用这一个函数，保证两边永远一致。 */
function logKind(log: GenerationLog): LogKind {
    const platform = String(log.platform || "").toLowerCase();
    const model = String(log.model || "").toLowerCase();
    if (platform === "workflow" || /\.json$/.test(model)) return "workflow";
    if (/text|llm|chat|completion/.test(platform)) return "text";
    const media = outputMediaKind(log.outputs);
    if (media) return media;
    if (platform.includes("image")) return "image";
    if (platform.includes("h3") || platform.includes("video")) return "video";
    if (platform.includes("audio") || platform.includes("tts") || platform.includes("speech")) return "audio";
    return "other";
}

function outputMediaKind(outputs: Array<Record<string, unknown>> | undefined): "image" | "video" | "audio" | "" {
    for (const output of outputs || []) {
        const value = `${output?.mimeType || ""} ${output?.type || ""}`.toLowerCase();
        if (/video|mp4|webm|mov/.test(value)) return "video";
        if (/audio|mp3|wav|m4a/.test(value)) return "audio";
        if (/image|png|jpe?g|webp/.test(value)) return "image";
    }
    return "";
}

type SelectHistoryResult = (log: GenerationLog, output: Record<string, unknown>) => void;
export function CanvasGenerationLogDialog({ open, projectId, projectIds, canvasLabels, nodeId, segmentId, objectTitle, currentStorageKey, currentGenerationLogId, onSelectResult, onClose, embedded = false, canvasLabel }: { open: boolean; projectId: string; projectIds?: string[]; canvasLabels?: Record<string, string>; nodeId?: string; segmentId?: string; objectTitle?: string; currentStorageKey?: string; currentGenerationLogId?: string; onSelectResult?: SelectHistoryResult; onClose: () => void; embedded?: boolean; canvasLabel?: string }) {
    const { t } = useTranslation();
    const scoped = Boolean(nodeId);
    const [logs, setLogs] = useState<GenerationLog[]>([]);
    const [loading, setLoading] = useState(false);
    const [loadingMore, setLoadingMore] = useState(false);
    const [hasMore, setHasMore] = useState(false);
    const [loadError, setLoadError] = useState("");
    const [kind, setKind] = useState<LogFilterKind>("all");
    const loadSequence = useRef(0);
    const offsets = useRef<Record<string, number>>({});
    const sourceIds = useMemo(() => projectIds?.length ? projectIds : projectId ? [projectId] : [], [projectIds, projectId]);
    const load = useCallback(async () => {
        if (!sourceIds.length) return;
        const sequence = ++loadSequence.current;
        setLogs([]); setHasMore(false); setLoadingMore(false); setLoadError("");
        offsets.current = {};
        setLoading(true);
        try {
            const pages = await Promise.all(sourceIds.map(async id => ({ id, logs: (await fetchBackendGenerationLogs({ projectId: id, nodeId, segmentId, limit: PAGE_SIZE, offset: 0 })).logs || [] })));
            if (sequence !== loadSequence.current) return;
            for (const page of pages) offsets.current[page.id] = page.logs.length;
            setLogs(pages.flatMap(page => page.logs).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)));
            setHasMore(pages.some(page => page.logs.length === PAGE_SIZE));
        } catch (error) { if (sequence === loadSequence.current) setLoadError(String(error)); }
        finally { if (sequence === loadSequence.current) setLoading(false); }
    }, [sourceIds, nodeId, segmentId]);
    const loadMore = useCallback(async () => {
        if (!sourceIds.length || loading || loadingMore || !hasMore) return;
        const sequence = loadSequence.current;
        setLoadingMore(true);
        try {
            const pages = await Promise.all(sourceIds.map(async id => ({ id, logs: offsets.current[id] >= 0 ? (await fetchBackendGenerationLogs({ projectId: id, nodeId, segmentId, limit: PAGE_SIZE, offset: offsets.current[id] || 0 })).logs || [] : [] })));
            if (sequence !== loadSequence.current) return;
            for (const page of pages) offsets.current[page.id] = (offsets.current[page.id] || 0) + page.logs.length;
            setLogs(current => [...current, ...pages.flatMap(page => page.logs).filter(item => !current.some(existing => existing.id === item.id))].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)));
            setHasMore(pages.some(page => page.logs.length === PAGE_SIZE));
        } catch (error) { if (sequence === loadSequence.current) message.error(String(error)); }
        finally { if (sequence === loadSequence.current) setLoadingMore(false); }
    }, [hasMore, loading, loadingMore, sourceIds, nodeId, segmentId]);
    useEffect(() => { if (open) void load(); return () => { loadSequence.current++; }; }, [load, open]);
    const remove = async (id?: string) => {
        try {
            if (id) await deleteBackendGenerationLogs({ id });
            else for (const sourceId of sourceIds) await deleteBackendGenerationLogs({ projectId: sourceId });
            await load();
        } catch (error) { message.error(String(error)); }
    };
    // 筛选只作用于视图：logs 始终保留后端已拉取的全量，分页 offset 不受筛选影响
    const visible = useMemo(() => kind === "all" ? logs : logs.filter((log) => logKind(log) === kind), [kind, logs]);
    const kindOptions = useMemo(() => {
        const counts: Record<LogFilterKind, number> = { all: logs.length, image: 0, video: 0, audio: 0, text: 0, workflow: 0, other: 0 };
        for (const log of logs) counts[logKind(log)] += 1;
        return KIND_TABS.map((tab) => ({ value: tab.value, label: `${tab.label} ${counts[tab.value]}` }));
    }, [logs]);
    const content = <>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            {!scoped && <><Segmented size="small" value={kind} options={kindOptions} onChange={(value) => setKind(value as LogFilterKind)} /><Button danger size="small" icon={<Trash2 className="size-3.5" />} disabled={!logs.length} onClick={() => void remove()}>清空日志</Button></>}
            {scoped && <p className="text-sm text-muted-foreground">{t("productionCanvas.objectHistoryHint")}</p>}
        </div>
        {canvasLabel ? <div className="mb-2 text-xs text-muted-foreground">画布：{canvasLabel}</div> : null}
        {loadError ? <Empty description={`读取生成日志失败：${loadError}`}><Button size="small" onClick={() => void load()}>重试</Button></Empty> : !logs.length ? <Empty description={loading ? t("productionCanvas.historyLoading") : scoped ? t("productionCanvas.noObjectHistory") : "暂无生成日志"} /> : visible.length ? <LogList logs={visible} compact={scoped} canvasLabels={canvasLabels} currentStorageKey={currentStorageKey} currentGenerationLogId={currentGenerationLogId} onSelectResult={onSelectResult} hasMore={hasMore} loadingMore={loadingMore} onLoadMore={() => void loadMore()} onDelete={scoped ? undefined : (id) => void remove(id)} /> : <Empty description="当前筛选下暂无日志">{hasMore ? <Button size="small" loading={loadingMore} onClick={() => void loadMore()}>继续加载更多</Button> : null}</Empty>}
    </>;
    if (embedded) return <div className="min-h-40">{content}</div>;
    return <Modal title={scoped ? `${objectTitle || ""} · ${t("productionCanvas.objectHistory")}` : `生成日志${logs.length ? ` (${logs.length}${hasMore ? "+" : ""})` : ""}`} open={open} onCancel={onClose} footer={null} width={860} destroyOnHidden>{content}</Modal>;
}

function LogList({ logs, compact, canvasLabels, currentStorageKey, currentGenerationLogId, onSelectResult, hasMore, loadingMore, onLoadMore, onDelete }: { logs: GenerationLog[]; compact?: boolean; canvasLabels?: Record<string, string>; currentStorageKey?: string; currentGenerationLogId?: string; onSelectResult?: SelectHistoryResult; hasMore: boolean; loadingMore: boolean; onLoadMore: () => void; onDelete?: (id: string) => void }) {
    // 普通文档流渲染（每页 30 条，无需虚拟化）。之前的手写虚拟列表用 absolute+top 定位，
    // 行高靠 getBoundingClientRect 测量——antd Modal 打开动画（transform 缩放）期间测得
    // 偏小的行高且 ResizeObserver 事后不重报，导致条目相互重叠错位；删除/刷新后按索引
    // 缓存的高度也会错配。改回流式布局后此类错位不存在。
    const onScroll = (event: React.UIEvent<HTMLDivElement>) => {
        const element = event.currentTarget;
        if (hasMore && element.scrollTop + element.clientHeight >= element.scrollHeight - 600) onLoadMore();
    };
    return <div onScroll={onScroll} className="max-h-[65vh] overflow-y-auto pr-1">
        <div className="flex flex-col gap-3">
            {logs.map((log) => <LogCard key={log.id} log={log} compact={compact} canvasLabel={canvasLabels?.[log.projectId]} currentStorageKey={currentStorageKey} currentGenerationLogId={currentGenerationLogId} onSelectResult={onSelectResult} onDelete={onDelete ? () => onDelete(log.id) : undefined} />)}
        </div>
        {loadingMore ? <div className="py-2 text-center text-xs text-muted-foreground">加载更多…</div> : null}
    </div>;
}

function collectReferences(log: GenerationLog): Array<Record<string, unknown>> {
    const refs = Array.isArray(log.references) ? [...log.references] : [];
    const hasUrl = (item: Record<string, unknown>) => (typeof item.url === "string" && item.url) || (typeof item.storageKey === "string" && item.storageKey);
    const add = (item: Record<string, unknown>) => { if (item && !refs.some((ref) => ref.url === item.url && ref.storageKey === item.storageKey)) refs.push(item); };
    const pushRefs = (source: unknown) => {
        if (!source || typeof source !== "object") return;
        if (Array.isArray(source)) { source.filter((item) => item && typeof item === "object").forEach((item) => add(item as Record<string, unknown>)); return; }
        const record = source as Record<string, unknown>;
        for (const key of ["image", "video", "audio"]) {
            const list = record[key];
            if (Array.isArray(list)) list.filter((item) => item && typeof item === "object").forEach((item) => add({ ...item, type: typeof (item as Record<string, unknown>).type === "string" ? (item as Record<string, unknown>).type : key } as Record<string, unknown>));
        }
        if (Array.isArray(record.refItems)) record.refItems.filter((item) => item && typeof item === "object").forEach((item) => add(item as Record<string, unknown>));
    };
    const params = typeof log.params === "object" && log.params ? (log.params as Record<string, unknown>) : {};
    if (params.refs) pushRefs(params.refs);
    if (params.refItems) pushRefs(params.refItems);
    // 旧 H3 日志中的运行时尾帧只有本地 resolved 路径；媒体索引失效时也保留名称，不把已提交的输入隐藏。
    const visible = refs.filter(hasUrl);
    return visible.length ? refs.filter((ref) => hasUrl(ref) || (ref.runtime === true && String(ref.id || "").startsWith("runtime-tail-"))) : refs;
}

function generationSettingsText(params: unknown) {
    const root = params && typeof params === "object" ? params as Record<string, unknown> : {};
    const settings = root.generationSettings;
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) return "";
    const rows: string[] = [];
    const visit = (value: unknown, path: string) => {
        if (value && typeof value === "object" && !Array.isArray(value)) {
            for (const [key, child] of Object.entries(value as Record<string, unknown>)) visit(child, path ? `${path}.${key}` : key);
        } else if (Array.isArray(value)) {
            rows.push(`${path}：${value.map((item) => typeof item === "string" ? item : JSON.stringify(item)).join("，")}`);
        } else if (value !== undefined) {
            rows.push(`${path}：${value === null ? "null" : String(value)}`);
        }
    };
    visit(settings, "");
    return rows.join("\n");
}

function actualSubmissionText(params: unknown) {
    const submission = params && typeof params === "object" ? (params as Record<string, unknown>).actualSubmission : undefined;
    if (!submission || typeof submission !== "object") return "";
    const value = submission as Record<string, unknown>;
    const loras = Array.isArray(value.loras) ? value.loras.map((item) => item && typeof item === "object" ? `${String((item as Record<string, unknown>).name || "")} @ ${String((item as Record<string, unknown>).strength ?? "")}`.trim() : "").filter(Boolean).join("，") : "";
    // 媒体槽位：图片N/视频N/音频N 是「上一段成品被当成视频1 塞进来」这类隐式注入唯一的可见证据。
    const media = value.mediaInputs && typeof value.mediaInputs === "object" ? value.mediaInputs as Record<string, unknown> : undefined;
    const slotText = (key: string, prefix: string) => {
        const list = media && Array.isArray(media[key]) ? media[key] as unknown[] : [];
        const names = list.map((item) => String(item || "")).filter(Boolean);
        return `${prefix}${names.length}：${names.length ? names.map((name, index) => `${prefix}${index + 1}=${name}`).join("，") : "无"}`;
    };
    return [
        `ComfyUI promptId：${String(value.promptId || "-")}`,
        `Seed：${String(value.seed ?? "-")}（${value.seedMode === "fixed" ? "固定" : "随机"}）`,
        `帧数：${String(value.frames ?? "-")}`,
        `分辨率：${value.width && value.height ? `${value.width} × ${value.height}` : "-"}`,
        ...(value.steps !== undefined ? [`采样：${String(value.sampler || "-")} / ${String(value.scheduler || "-")} / ${String(value.steps)} 步`] : []),
        `LoRA：${loras || "无"}`,
        `注意力：${String(value.attention || "-")}`,
        `Sigma：${String(value.sigma || "-")}`,
        ...(media ? [slotText("images", "图片"), slotText("videos", "视频"), slotText("audios", "音频")] : []),
    ].join("\n");
}

function videoContinuationText(params: unknown) {
    const root = params && typeof params === "object" ? params as Record<string, unknown> : {};
    const value = root.videoContinuation;
    if (!value || typeof value !== "object" || Array.isArray(value)) return "";
    const summary = value as Record<string, unknown>;
    if (summary.mode === "v15-reference") {
        return [
            "已生效（回退）：无潜变量种子，把上一段成片填入 V15 视频参考槽续写，存储的原工作流未改动",
            `上一段成片：${String(summary.prevVideoFile || "-")}`,
            `主节点：${String(summary.targetNode || "-")}；参考槽：${String(summary.slot || "-")}`,
        ].join("\n");
    }
    if (summary.mode === "reference-slot") {
        return [
            "已生效（回退）：潜空间机制不适用，把上一段成片载入工作流视频参考输入续写，存储的原工作流未改动",
            `上一段成片：${String(summary.prevVideoFile || "-")}`,
            `视频加载器：${String(summary.targetNode || "-")}；参考槽：${String(summary.slot || "-")}`,
            summary.replaced ? "方式：替换源视频（人物替换/动作迁移的 motion 源即上一段）" : "方式：填入空参考槽",
            ...(summary.audioWired ? ["已顺带接入同序号参考视频音频"] : []),
        ].join("\n");
    }
    return [
        "已生效：非侵入动态加节点，存储的原工作流未改动",
        `上一段成片：${String(summary.prevVideoFile || "-")}`,
        `动态追加节点：${String(summary.addedNodes ?? "-")} 个`,
        `循环入口：${String(summary.loopId || "-")}；起始段号 ${String(summary.startSegmentNode || "-")}=1；结束段号 ${String(summary.endSegmentNode || "-")}=1`,
        `续段/多段判定改写：${String(summary.continuationRewires ?? "-")} 处；重叠帧规划改写：${String(summary.overlapRewires ?? "-")} 处`,
    ].join("\n");
}

function latentContinuationText(params: unknown) {
    const root = params && typeof params === "object" ? params as Record<string, unknown> : {};
    const value = root.latentContinuation;
    if (!value || typeof value !== "object" || Array.isArray(value)) return "";
    const summary = value as Record<string, unknown>;
    if (summary.family === "v15") {
        return [
            "已生效：V15 主节点内置潜空间续写，仅填开关与任务描述符，存储的原工作流未改动",
            `主节点：${String(summary.generatorNode || "-")}${summary.renamedFrom ? `（由 ${String(summary.renamedFrom)} 改号）` : ""}`,
            `运行目录：${String(summary.folder || "-")}`,
            Number(summary.index) === 2 ? "模式：载入上一段种子续写（输出收口后归一到 1 号槽）" : "模式：仅导出本段潜变量供下一段续写",
        ].join("\n");
    }
    return [
        summary.loadedVideoFrom
            ? "已生效（回退）：无潜变量种子，加载上一段成片经 VAE 编码钉帧续写，存储的原工作流未改动"
            : "已生效：非侵入动态加节点，存储的原工作流未改动",
        `运行目录：${String(summary.folder || "-")}`,
        summary.loadedFrom ? `载入上一段潜变量：${String(summary.loadedFrom)}`
            : summary.loadedVideoFrom ? `载入上一段成片（像素回退）：${String(summary.loadedVideoFrom)}`
            : "仅导出本段潜变量供下一段续写",
        `动态追加节点：${String(summary.addedNodes ?? "-")} 个；条件改写：${String(summary.conditioningRewires ?? "-")} 处；输出改写：${String(summary.outputRewires ?? "-")} 处`,
        ...(summary.loopForced && typeof summary.loopForced === "object" ? [`循环强制单段：起始 ${String((summary.loopForced as Record<string, unknown>).startNode || "-")}=1；结束 ${String((summary.loopForced as Record<string, unknown>).endNode || "-")}=1`] : []),
    ].join("\n");
}

function LogCard({ log, compact, canvasLabel, currentStorageKey, currentGenerationLogId, onSelectResult, onDelete }: { log: GenerationLog; compact?: boolean; canvasLabel?: string; currentStorageKey?: string; currentGenerationLogId?: string; onSelectResult?: SelectHistoryResult; onDelete?: () => void }) {
    const { t } = useTranslation();
    const [expanded, setExpanded] = useState(false);
    const [preview, setPreview] = useState<{ url: string; video: boolean; name?: string } | null>(null);
    const copy = async (value: string) => { await navigator.clipboard?.writeText(value); message.success("已复制"); };
    const currentLog = currentGenerationLogId === undefined || currentGenerationLogId === log.id;
    const statusColor = log.status === "success" ? "green" : log.status === "failed" ? "red" : log.status === "running" ? "processing" : "default";
    const references = collectReferences(log);
    const logParams = log.params && typeof log.params === "object" ? log.params as Record<string, unknown> : {};
    const loopInputs = Array.isArray(logParams.loopInputImages) ? logParams.loopInputImages.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item))) : [];
    const actualSubmission = actualSubmissionText(log.params);
    // 生图日志的 seed 走 backend 写回的 params.actualSubmission；缺失（老日志/非引擎渠道）显示「-」。
    const submissionSeed = logParams.actualSubmission && typeof logParams.actualSubmission === "object"
        ? (logParams.actualSubmission as Record<string, unknown>).seed
        : undefined;
    const imageSeedText = typeof submissionSeed === "number" && Number.isFinite(submissionSeed) ? String(submissionSeed) : "-";
    const generationSettings = generationSettingsText(log.params);
    const videoContinuation = videoContinuationText(log.params);
    const latentContinuation = latentContinuationText(log.params);
    const kind = logKind(log);
    // 生文类日志（插件翻译/增强提示词等）把模型输出存进 outputs，这里渲染成可展开的文本段
    const textOutputs = log.outputs.filter((output) => String(output.type || "") === "text" && String(output.text || "").trim());
    const typeLabel = kind === "other" ? String(log.platform || "其他") : KIND_LABEL[kind];
    const openPreview = useCallback((url: string, video: boolean, name?: string) => {
        if (!url) return;
        setPreview({ url, video, name });
    }, []);
    return <div className="rounded-lg border border-border p-3 ">
        <div className="flex items-start justify-between gap-3"><div className="flex flex-wrap items-center gap-1.5">{!compact && <Tag color={KIND_COLOR[kind]}>{typeLabel}</Tag>}<Tag color={statusColor}>{compact ? t(`productionCanvas.historyStatus.${log.status}`) : log.status}</Tag>{canvasLabel ? <Tag>{canvasLabel}</Tag> : null}{!compact && <><Tag>{log.platform}</Tag>{log.taskMode ? <Tag>{log.taskMode}</Tag> : null}{log.model ? <Tag>{log.model}</Tag> : null}</>}<span className="text-xs text-muted-foreground">{new Date(log.createdAt).toLocaleString()} · {Math.round(log.durationMs / 1000)}s</span></div>{onDelete && <Button type="text" danger size="small" icon={<Trash2 className="size-3.5" />} onClick={onDelete} />}</div>
        <details open={!compact || undefined}><summary className={compact ? "mt-3 cursor-pointer text-xs text-muted-foreground" : "hidden"}>{t("productionCanvas.historyInputs")}</summary>
        <div className="mt-2 flex flex-wrap gap-3 text-xs text-muted-foreground"><span>节点：{log.nodeId || "-"}</span><span>Clip：{log.segmentId || "-"}</span><span>任务：{log.runtimeTaskId || log.promptId || "等待任务 ID"}</span>{kind === "image" ? <span>Seed：{imageSeedText}</span> : null}</div>
        {references.length ? <div className="mt-2 flex flex-wrap items-center gap-2 text-xs"><span className="self-start pt-1 text-muted-foreground">输入 refs：</span>{references.map((reference, index) => <ReferencePreview key={`${log.id}-ref-${index}`} reference={reference} index={index} onPreview={openPreview} />)}</div> : null}
        {loopInputs.length ? <div className="mt-2 flex flex-wrap items-center gap-2 text-xs"><span className="self-start pt-1 text-muted-foreground">本轮组图：</span>{loopInputs.map((image, index) => <ReferencePreview key={`${log.id}-loop-${index}`} reference={image} index={index} onPreview={openPreview} />)}</div> : null}
        {!loopInputs.length && Number(log.inputCounts?.loopInputs || 0) > 0 ? <div className="mt-2 text-xs text-muted-foreground">本轮组图：{log.inputCounts.loopInputs} 张（此历史日志未保存缩略图）</div> : null}
        {log.prompt ? <ExpandableText label="提示词" value={log.prompt} expanded={expanded} onToggle={() => setExpanded((value) => !value)} onCopy={() => void copy(log.prompt || "")} /> : null}
        {textOutputs.map((output, index) => <ExpandableText key={`${log.id}-text-${index}`} label="输出文本" value={String(output.text || "")} expanded={expanded} onToggle={() => setExpanded((value) => !value)} onCopy={() => void copy(String(output.text || ""))} />)}
        {generationSettings ? <ExpandableText label="生成参数" value={generationSettings} expanded={expanded} onToggle={() => setExpanded((value) => !value)} onCopy={() => void copy(generationSettings)} /> : null}
        {videoContinuation ? <ExpandableText label="视频续写" value={videoContinuation} expanded={expanded} onToggle={() => setExpanded((value) => !value)} onCopy={() => void copy(videoContinuation)} /> : null}
        {latentContinuation ? <ExpandableText label="潜空间续写" value={latentContinuation} expanded={expanded} onToggle={() => setExpanded((value) => !value)} onCopy={() => void copy(latentContinuation)} /> : null}
        {actualSubmission ? <ExpandableText label="实际提交配置" value={actualSubmission} expanded={expanded} onToggle={() => setExpanded((value) => !value)} onCopy={() => void copy(actualSubmission)} /> : null}
        </details>
        {log.error ? <ExpandableText label="错误" value={log.error} expanded={expanded} error onToggle={() => setExpanded((value) => !value)} onCopy={() => void copy(log.error || "")} /> : null}
        {log.outputs.length ? <div className="mt-3 grid grid-cols-4 gap-2">{log.outputs.map((output, index) => <Output key={`${log.id}-${index}`} output={output} onPreview={openPreview} />)}</div> : null}
        {onSelectResult && log.outputs.filter(output => typeof output.storageKey === "string" && /^(image|video)\//.test(String(output.mimeType || ""))).map((output, index) => <Button key={`${log.id}:select:${index}`} className="mt-3 mr-2" size="small" disabled={log.status !== "success" || !log.runtimeTaskId || (currentLog && output.storageKey === currentStorageKey)} onClick={() => onSelectResult(log, output)}>{t((currentLog && output.storageKey === currentStorageKey) ? "productionCanvas.currentResult" : "productionCanvas.selectResult")}{log.outputs.length > 1 ? ` ${index + 1}` : ""}</Button>)}
        <Modal open={!!preview} onCancel={() => setPreview(null)} footer={null} width="80%" destroyOnHidden title={preview?.name} centered>
            {preview?.video
                ? <video src={preview.url} controls autoPlay playsInline style={{ width: "100%", maxHeight: "70vh", display: "block", background: "#000" }} />
                : <img src={preview?.url} alt={preview?.name || "preview"} style={{ width: "100%", maxHeight: "70vh", display: "block", objectFit: "contain", background: "#111" }} />}
        </Modal>
    </div>;
}

function ReferencePreview({ reference, index, onPreview }: { reference: Record<string, unknown>; index: number; onPreview?: (url: string, video: boolean, name?: string) => void }) {
    const isRuntimeTail = reference.runtime === true && String(reference.id || "").startsWith("runtime-tail-");
    const storageKey = typeof reference.storageKey === "string" && reference.storageKey ? reference.storageKey : "";
    const url = storageKey ? backendMediaUrl(storageKey) : String(reference.url || "");
    const rawType = String(reference.type || "").toLowerCase();
    const mimeType = String(reference.mimeType || "").toLowerCase();
    const name = String(reference.name || "").toLowerCase();
    const inferred = inferMediaType(rawType, mimeType, url, name);
    const label = `${inferred.label} ${index + 1}`;
    const fallbackName = typeof reference.name === "string" && reference.name.trim() ? reference.name.trim() : undefined;
    const openPreview = (event: React.MouseEvent) => {
        event.stopPropagation();
        onPreview?.(url, inferred.kind === "video", fallbackName || label);
    };
    const previewButton = onPreview && (inferred.kind === "image" || inferred.kind === "video") ? (
        <button
            type="button"
            onClick={openPreview}
            aria-label="放大预览"
            title={fallbackName ? `放大预览：${fallbackName}` : "放大预览"}
            className="absolute right-1 top-1 inline-flex size-6 items-center justify-center rounded border border-white/15 bg-black/60 text-white/85 opacity-0 transition hover:border-sky-300 hover:bg-sky-700 hover:text-white group-hover:opacity-100 focus-visible:opacity-100"
        >
            <Maximize2 className="size-3.5" />
        </button>
    ) : null;
    if (!url) return <Tag title={fallbackName || label}>{fallbackName || label}</Tag>;
    // 固定预览框尺寸，预留布局空间，避免缩略图陆续加载时反复触发重排/重绘
    if (inferred.kind === "image") return <div className="group relative" style={{ width: 96, height: 64, flex: "0 0 auto", borderRadius: 6, overflow: "hidden", background: "rgba(120,120,120,0.10)" }}><img src={url} alt={fallbackName || label} title={fallbackName || label} loading="lazy" decoding="async" style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />{isRuntimeTail ? <span className="absolute bottom-1 left-1 rounded bg-black/70 px-1 text-[11px] leading-4 text-white">接续尾帧</span> : null}{previewButton}</div>;
    if (inferred.kind === "video") return <div className="group relative" style={{ width: 112, height: 64, flex: "0 0 auto", borderRadius: 6, overflow: "hidden", background: "#000" }}><video src={url} title={fallbackName || label} controls muted playsInline preload="metadata" style={{ width: "100%", height: "100%", objectFit: "cover" }} />{previewButton}</div>;
    if (inferred.kind === "audio") return <audio src={url} title={fallbackName || label} controls preload="metadata" className="h-8 w-52" />;
    return <Tag title={fallbackName || label}>{fallbackName || label}</Tag>;
}

function inferMediaType(rawType: string, mimeType: string, url: string, name = "") {
    if (rawType.includes("image") || mimeType.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp|avif|svg)(?:\?|#|$)/i.test(url) || /\.(png|jpe?g|webp|gif|bmp|avif|svg)(?:\?|#|$)/i.test(name)) return { kind: "image" as const, label: "图片" };
    if (rawType.includes("video") || mimeType.startsWith("video/") || /\.(mp4|mov|mkv|webm|avi|m4v|flv)(?:\?|#|$)/i.test(url) || /\.(mp4|mov|mkv|webm|avi|m4v|flv)(?:\?|#|$)/i.test(name)) return { kind: "video" as const, label: "视频" };
    if (rawType.includes("audio") || mimeType.startsWith("audio/") || /\.(mp3|wav|flac|aac|ogg|m4a|wma)(?:\?|#|$)/i.test(url) || /\.(mp3|wav|flac|aac|ogg|m4a|wma)(?:\?|#|$)/i.test(name)) return { kind: "audio" as const, label: "音频" };
    return { kind: "unknown" as const, label: "参考" };
}

function ExpandableText({ label, value, expanded, error, onToggle, onCopy }: { label: string; value: string; expanded: boolean; error?: boolean; onToggle: () => void; onCopy: () => void }) {
    const collapsible = value.split(/\r?\n/).length > 5 || value.length > 360;
    return <div className={`mt-2 rounded ${error ? "bg-red-50 text-red-600 dark:bg-red-950/30 dark:text-red-300" : ""}`}><div className="flex gap-2 p-2 text-sm"><div className={`min-w-0 flex-1 whitespace-pre-wrap break-words ${collapsible && !expanded ? "line-clamp-5" : ""}`}><span className="mr-1 text-xs text-muted-foreground">{label}：</span>{value}</div><Button type="text" size="small" icon={<Copy className="size-3.5" />} onClick={onCopy} /></div>{collapsible ? <Button type="text" size="small" className="!h-7 !w-full !text-xs" icon={expanded ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />} onClick={onToggle}>{expanded ? "收起" : "展开"}</Button> : null}</div>;
}

function Output({ output, onPreview }: { output: Record<string, unknown>; onPreview?: (url: string, video: boolean, name?: string) => void }) {
    const storageKey = typeof output.storageKey === "string" && output.storageKey ? output.storageKey : "";
    const url = storageKey ? backendMediaUrl(storageKey) : String(output.url || output.localUrl || "");
    const video = String(output.mimeType || output.type || "").startsWith("video");
    const [failed, setFailed] = useState(false);
    const name = typeof output.name === "string" && output.name.trim() ? output.name.trim() : undefined;
    if (!url) return null;
    if (failed) return <a href={url} target="_blank" rel="noreferrer" className="block truncate text-xs text-sky-500 hover:underline">{name || url}（加载失败，点击新窗口打开）</a>;
    const openPreview = (event: React.MouseEvent) => {
        event.stopPropagation();
        onPreview?.(url, video, name);
    };
    const mediaProps = {
        onError: () => setFailed(true),
        title: name || "output",
        className: "aspect-video w-full rounded object-cover",
    };
    const previewButton = (
        <button
            type="button"
            onClick={openPreview}
            aria-label="放大预览"
            title={name ? `放大预览：${name}` : "放大预览"}
            className="absolute right-1 top-1 inline-flex size-6 items-center justify-center rounded border border-white/15 bg-black/60 text-white/85 opacity-0 transition hover:border-sky-300 hover:bg-sky-700 hover:text-white group-hover:opacity-100 focus-visible:opacity-100"
        >
            <Maximize2 className="size-3.5" />
        </button>
    );
    return video ? (
        <div className="group relative">
            <video src={url} controls muted playsInline {...mediaProps} />
            {previewButton}
        </div>
    ) : (
        <div className="group relative">
            <img src={url} alt={name || "output"} loading="lazy" decoding="async" {...mediaProps} />
            {previewButton}
        </div>
    );
}
