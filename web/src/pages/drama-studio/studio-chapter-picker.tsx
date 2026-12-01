import { useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { App, Button, Checkbox, InputNumber, Modal } from "antd";
import { AlertTriangle, X } from "lucide-react";

import { analyzeNovelChapters } from "@basketikun/canvas-agent/drama/novel-chapters";
import { buildEpisodeGroups, chapterCharsOf, groupSynopsis, type AdaptChapterRow } from "@/lib/drama/adapt";
import {
    createBackendDramaEpisode,
    ensureEpisodeCanvas,
    upsertBackendCanvasFolder,
    type DramaEpisode,
} from "@/services/backend-api";
import { useCanvasStore, type CanvasFolder } from "@/stores/canvas/use-canvas-store";
import { cn } from "@/lib/utils";
import "./studio-chapter-picker.css";

const DEFAULT_MAX_CHARS = 3000;
const DEFAULT_MIN_CHARS = 200;
/** 影策 novel-parse：单章原文上限（一次提示词读不完，超出必须拆开或取消选中）。 */
const EPISODE_SOURCE_CHARS = 12_000;
/** 影策 novel-parse：按章合并成集时每集原文上限。 */
const EPISODE_GROUP_CHARS = 40_000;
/** 影策 chapter-selection：章节多时默认只选“接下来”的 N 章，其余留给制作台再加。 */
const DEFAULT_SELECTED_CHAPTERS = 10;
const MAX_CHAPTERS_PER_EPISODE = 12;
const PREVIEW_CHARS = 8000;
const ROW_HEIGHT = 34;

/** 影策 drama-shared.tsx:173-176 formatCount：万级用 x.x万，否则千分位。 */
function formatChapterCount(value: number): string {
    if (value >= 10_000) return `${(value / 10_000).toFixed(value >= 100_000 ? 0 : 1)}万`;
    return value.toLocaleString("zh-CN");
}

/**
 * 影策 ChapterPickerModal（projects/studio/chapter-picker.tsx）的本地实现：
 * 左侧勾选目录 + 右侧只读原文预览 + 底部「每集 N 章 / 计数 / 加入制作」。
 * 真值只有一份：folder.productionPlan.sourceScript（原文）+ sourceSplit.excluded（预留章序号）。
 * 勾选预留章 → 写回 excluded → 按共享拆章口径建集 → 立即建画布。
 */
export function StudioChapterPickerModal({ folder, episodes, open, onClose, onDone, onProduced }: {
    folder: CanvasFolder | null;
    episodes: DramaEpisode[];
    open: boolean;
    onClose: () => void;
    onDone: () => void | Promise<void>;
    /** 父组件可接线：新集建立后触发逐集改编（入参为新集 id）。未接线时只给出提示。 */
    onProduced?: (episodeIds: string[]) => void | Promise<void>;
}) {
    const { message } = App.useApp();
    const [creating, setCreating] = useState(false);
    const [perEpisodeDraft, setPerEpisodeDraft] = useState(1);
    const [previewIndex, setPreviewIndex] = useState<number | null>(null);
    const [quickCount, setQuickCount] = useState(DEFAULT_SELECTED_CHAPTERS);
    const listRef = useRef<HTMLDivElement>(null);

    const plan = (folder?.productionPlan || {}) as Record<string, unknown>;
    const sourceScript = String(plan.sourceScript || "");
    const split = (plan.sourceSplit || {}) as Record<string, unknown>;
    const excluded = Array.isArray(split.excluded) ? (split.excluded as number[]) : [];
    const perEpisode = perEpisodeDraft;
    const maxChars = Number(split.maxChars) || DEFAULT_MAX_CHARS;
    const excludedKey = excluded.join(",");
    const reserved = useMemo(() => new Set(excluded), [excludedKey]);

    const analysis = useMemo(() => {
        if (!sourceScript.trim()) return null;
        return analyzeNovelChapters(sourceScript, { maxChars, minChars: DEFAULT_MIN_CHARS });
    }, [sourceScript, maxChars]);

    const rows = useMemo<AdaptChapterRow[]>(() => (analysis?.chapters || []).map((chapter) => ({
        ...chapter,
        selected: false,
        titleOverride: "",
    })), [analysis]);
    const reservedRows = useMemo(() => rows.filter((row) => reserved.has(row.index)), [rows, reserved]);
    const virtualizer = useVirtualizer({ count: rows.length, getScrollElement: () => listRef.current, estimateSize: () => ROW_HEIGHT, overscan: 12 });

    // 默认只选“接下来”的 N 章（第一个预留章起连续的预留章），用户仍可手动勾选更多。
    const [selected, setSelected] = useState<Set<number>>(
        () => new Set(reservedRows.slice(0, DEFAULT_SELECTED_CHAPTERS).map((row) => row.index)),
    );
    const chosenRows = useMemo(() => reservedRows.filter((row) => selected.has(row.index)), [reservedRows, selected]);

    // 打开弹窗/换剧目时把可编辑字段同步回后端真值，避免上一次的草稿串到别的剧目。
    useEffect(() => {
        if (!open) return;
        const reservedSet = new Set(excluded);
        setSelected(new Set(
            (analysis?.chapters || [])
                .filter((chapter) => reservedSet.has(chapter.index))
                .slice(0, DEFAULT_SELECTED_CHAPTERS)
                .map((chapter) => chapter.index),
        ));
        setPreviewIndex(null);
        setQuickCount(DEFAULT_SELECTED_CHAPTERS);
        setPerEpisodeDraft(Math.max(1, Math.min(MAX_CHAPTERS_PER_EPISODE, Number(split.perEpisode) || 1)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, folder?.id, excludedKey, split.perEpisode]);

    // 原文预览：本地原文只有 folder.productionPlan.sourceScript 一份，章节由同一份拆章逻辑派生，body 即该章真实正文。
    const previewTarget = previewIndex ?? reservedRows[0]?.index ?? rows[0]?.index;
    const previewChapter = reservedRows.find((row) => row.index === previewTarget) ?? rows.find((row) => row.index === previewTarget);

    // 已归属第几集：从现有 episodes 派生。本地 groupSynopsis 把每章写成「【章】标题」，据此回查真实落库的集号；
    // 老数据没有该标记时，未 reserved 的章只能确认「已加入」，不编造集号。
    const chapterEpisode = useMemo(() => {
        const map = new Map<string, number>();
        for (const ep of [...episodes].sort((a, b) => a.episodeNumber - b.episodeNumber)) {
            for (const segment of String(ep.synopsis || "").split("【章】").slice(1)) {
                const title = segment.split("\n")[0].trim();
                if (title && !map.has(title)) map.set(title, ep.episodeNumber);
            }
        }
        return map;
    }, [episodes]);

    // 分析层把超长章二次切开时会记 issue；列表把它显式标出来（真值 chapter-picker 的 warn 语义）。
    const oversizedIssues = useMemo(() => new Set(
        (analysis?.issues || [])
            .filter((issue) => issue.kind === "oversized_split" && typeof issue.chapterIndex === "number")
            .map((issue) => issue.chapterIndex as number),
    ), [analysis]);

    const charsOf = (row: AdaptChapterRow) => chapterCharsOf(row);
    const isWarn = (row: AdaptChapterRow) => charsOf(row) > EPISODE_SOURCE_CHARS || oversizedIssues.has(row.index);
    const noteOf = (row: AdaptChapterRow) => {
        if (reserved.has(row.index)) return undefined; // 预留章还没加入制作
        const episodeNumber = chapterEpisode.get(row.title.trim());
        return episodeNumber ? `第 ${episodeNumber} 集` : "已加入";
    };
    const selectedChars = chosenRows.reduce((sum, row) => sum + charsOf(row), 0);

    const startNumber = episodes.reduce((max, ep) => Math.max(max, ep.episodeNumber), 0) + 1;
    const groups = useMemo(() => buildEpisodeGroups(
        chosenRows.map((row) => ({ ...row, selected: true })),
        { perEpisode, startNumber },
    ), [chosenRows, perEpisode, startNumber]);

    // 与影策 chapter-picker 的 problem 同源：单章超限（拆不开）或每集合计超限都要拦下，不再静默截断原文。
    const longChapters = chosenRows.filter((row) => charsOf(row) > EPISODE_SOURCE_CHARS).length;
    const oversizedGroup = groups.find((group) => group.chars > EPISODE_GROUP_CHARS);
    // 影策 chapter-picker.tsx:77-82：用 formatCount 万级口径，超长提示带「该集的」。
    const problem = longChapters
        ? `选中的 ${longChapters} 章原文超过 ${EPISODE_SOURCE_CHARS / 10_000} 万字，请先在该集的原文里拆开或取消选中`
        : oversizedGroup
            ? `${oversizedGroup.title}合计 ${formatChapterCount(oversizedGroup.chars)} 字，每集原文不超过 ${formatChapterCount(EPISODE_GROUP_CHARS)} 字，请减少每集章数`
            : "";

    const toggle = (index: number, checked: boolean) => {
        if (!reserved.has(index)) return; // 已加入制作的章不可改
        setSelected((current) => {
            const next = new Set(current);
            if (checked) next.add(index);
            else next.delete(index);
            return next;
        });
    };
    const selectAll = (checked: boolean) => {
        setSelected(checked ? new Set(reservedRows.map((row) => row.index)) : new Set());
    };

    const handleOk = async () => {
        if (!folder || !sourceScript.trim() || !chosenRows.length || problem) return;
        setCreating(true);
        try {
            // 1) 先把 excluded 写回剧目规划（与 planning-source-tab 同源，显式 patch，避免集建好原文没落库）。
            const newlyAdded = new Set(chosenRows.map((row) => row.index));
            const newExcluded = excluded.filter((n) => !newlyAdded.has(n));
            const productionPlan = { ...plan, sourceSplit: { ...split, excluded: newExcluded, perEpisode } };
            const result = await upsertBackendCanvasFolder({
                ...folder,
                productionPlan,
                expectedPlanningUpdatedAt: folder.updatedAt || folder.createdAt,
                updatedAt: new Date().toISOString(),
            });
            useCanvasStore.setState((state) => ({
                folders: state.folders.map((item) => item.id === folder.id ? result.folder as unknown as CanvasFolder : item),
            }));

            // 2) 按共享拆章口径建集 + 立即建画布。校验已拦下超限的章/组，这里传完整原文，不再静默截断。
            const createdIds: string[] = [];
            let created = 0;
            for (const group of groups) {
                try {
                    const res = await createBackendDramaEpisode(folder.id, {
                        episodeNumber: group.episodeNumber,
                        title: group.title.slice(0, 60),
                        synopsis: groupSynopsis(chosenRows, group, Number.MAX_SAFE_INTEGER),
                    });
                    if (res.episode) {
                        createdIds.push(res.episode.id);
                        if (!res.episode.canvasId) {
                            await ensureEpisodeCanvas(res.episode.id).catch(() => undefined);
                        }
                    }
                    created += 1;
                } catch (error) {
                    message.error(`${group.title}：${error instanceof Error ? error.message : String(error)}`);
                    break;
                }
            }
            if (created) {
                message.success(`已加入 ${chosenRows.length} 章，新建 ${created} 集，开始改编`);
                setSelected(new Set());
                onClose();
                await onDone();
                if (onProduced) {
                    try {
                        await onProduced(createdIds);
                    } catch (error) {
                        message.error(`改编触发失败：${error instanceof Error ? error.message : String(error)}`);
                    }
                } else {
                    message.info("新集已建立，可在制作页逐集改编");
                }
            }
        } catch (error) {
            message.error(`加入失败：${error instanceof Error ? error.message : String(error)}`);
        } finally {
            setCreating(false);
        }
    };

    return (
        <Modal
            open={open}
            onCancel={onClose}
            footer={null}
            title={null}
            closable={false}
            centered
            width="min(1120px, calc(100vw - 48px))"
            className="studio-chapter-picker-modal"
            styles={{ body: { padding: 0 } }}
            destroyOnClose
        >
            <div className="scp">
                <header className="scp-head">
                    <div className="min-w-0">
                        <strong>原著章节</strong>
                        <span>勾选导入时未加入制作的章节，按章节顺序建成新的集追加在末尾；已做好的集不受影响</span>
                    </div>
                    <button type="button" aria-label="关闭" onClick={onClose} className="scp-close"><X className="size-4" /></button>
                </header>
                <div className="scp-body">
                    <aside className="scp-side">
                        <div className="scp-pick">
                            <div className="scp-pick-bar">
                                <span aria-live="polite">已选 <b>{selected.size}</b> / {reservedRows.length} 章 · {selectedChars.toLocaleString("zh-CN")} 字</span>
                                <span className="scp-quick">
                                    接下来
                                    <InputNumber size="small" min={1} max={Math.max(1, reservedRows.length)} precision={0} value={quickCount}
                                        onChange={(value) => setQuickCount(value || 1)} aria-label="接下来几章" />
                                    章
                                    <Button size="small" disabled={!reservedRows.length}
                                        onClick={() => setSelected(new Set(reservedRows.slice(0, quickCount).map((row) => row.index)))}>选取</Button>
                                </span>
                                <span className="scp-actions">
                                    <Button size="small" type="text" disabled={!reservedRows.length || selected.size === reservedRows.length} onClick={() => selectAll(true)}>全选</Button>
                                    <Button size="small" type="text" disabled={!selected.size} onClick={() => selectAll(false)}>清空</Button>
                                </span>
                            </div>
                            <div ref={listRef} className="scp-list thin-scrollbar" aria-label="章节">
                                <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
                                    {virtualizer.getVirtualItems().map((item) => {
                                        const row = rows[item.index]!;
                                        const disabled = !reserved.has(row.index);
                                        const note = noteOf(row);
                                        return (
                                            <div key={row.index} className={cn("scp-pick-row", !disabled && selected.has(row.index) && "is-picked")}
                                                style={{ height: item.size, transform: `translateY(${item.start}px)` }}>
                                                <Checkbox checked={!disabled && selected.has(row.index)} disabled={disabled} aria-label={`选择第 ${row.index} 章`}
                                                    onChange={(e) => toggle(row.index, e.target.checked)} />
                                                <button type="button" className={cn("scp-row", isWarn(row) && "is-warn")}
                                                    aria-current={previewTarget === row.index ? "true" : undefined} onClick={() => setPreviewIndex(row.index)}>
                                                    <span className="scp-num">{String(row.index).padStart(3, "0")}</span>
                                                    <span className="truncate text-left" title={row.title}>{row.title}</span>
                                                    <span className="scp-count">{note || `${charsOf(row).toLocaleString("zh-CN")} 字`}</span>
                                                </button>
                                            </div>
                                        );
                                    })}
                                </div>
                            </div>
                        </div>
                    </aside>
                    <section className="scp-editor">
                        {problem ? <div className="scp-notice" role="alert"><AlertTriangle className="size-4 shrink-0" />{problem}</div> : null}
                        <div className="scp-preview thin-scrollbar" aria-label="原文预览">
                            {previewChapter ? (
                                <>
                                    <h3>
                                        {previewChapter.title}
                                        <small>
                                            {charsOf(previewChapter).toLocaleString("zh-CN")} 字
                                            {noteOf(previewChapter) ? ` · ${noteOf(previewChapter)}` : reserved.has(previewChapter.index) ? " · 未加入制作" : ""}
                                        </small>
                                    </h3>
                                    <p>{previewChapter.body.slice(0, PREVIEW_CHARS)}</p>
                                </>
                            ) : <p>没有原著章节</p>}
                        </div>
                    </section>
                </div>
                <footer className="scp-foot">
                    <span className="scp-size">
                        每集
                        <InputNumber size="small" min={1} max={MAX_CHAPTERS_PER_EPISODE} precision={0} value={perEpisode}
                            onChange={(value) => setPerEpisodeDraft(Math.max(1, Math.min(MAX_CHAPTERS_PER_EPISODE, Number(value) || 1)))} aria-label="每集章数" />章
                    </span>
                    <span className="scp-total">
                        {reservedRows.length
                            ? `未加入制作 ${reservedRows.length} 章 · 选中 ${chosenRows.length} 章将建成 ${groups.length} 集`
                            : "原著章节已全部加入制作"}
                    </span>
                    <span className="flex-1" />
                    <Button onClick={onClose}>取消</Button>
                    <Button type="primary" disabled={creating || !chosenRows.length || Boolean(problem)} loading={creating} onClick={() => void handleOk()}>加入制作</Button>
                </footer>
            </div>
        </Modal>
    );
}
