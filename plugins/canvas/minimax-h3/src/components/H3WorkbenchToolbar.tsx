import { h3ClipNumber } from "../services/h3-data";
import type { CanvasNodeContext } from "@infinite-canvas/plugin-sdk";
import { useState } from "@infinite-canvas/plugin-sdk";
import { saveAs } from "file-saver";
import type { H3Segment } from "../types";
import { defaultPrompt } from "../constants";
import { h3Label, useH3Locale } from "../h3-locale";
import { compactSegmentStarts } from "../hooks/useH3Segments";
import { useDefaultParams } from "../services/h3-defaults";
import { applyH3GlobalSettings, effectiveH3VideoModel } from "../services/h3-global-settings";
import { resultUrl } from "../services/h3-data";
import { H3Icon } from "./H3Icon";

type Props = {
    ctx: CanvasNodeContext;
    metadata: Record<string, unknown>;
    segments: H3Segment[];
    selected?: H3Segment;
    selectedIndex: number;
    playhead: number;
    total: number;
    fmt: (value: number) => string;
    onPlayAll: () => void;
    patchSelected: (patch: Partial<H3Segment>) => void;
};

export function H3WorkbenchToolbar({ ctx, metadata, segments, selected, selectedIndex, playhead, total, fmt, patchSelected }: Props) {
    const [timelineDownloading, setTimelineDownloading] = useState(false);
    const locale = useH3Locale();
    const defaults = useDefaultParams();
    const videoModels = ctx.ai.listModels("video");
    // Model selection belongs to the scoped settings panel. The toolbar only reports this Clip.
    const liveSelected = (Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : []).find(segment => segment.id === selected?.id) || selected;
    const videoModelValue = liveSelected ? effectiveH3VideoModel(liveSelected, metadata, defaults) : "";
    const videoModelLabel = videoModels.find(option => option.value === videoModelValue)?.label || videoModelValue;
    const addSegment = () => {
        const next = compactSegmentStarts([...segments, applyH3GlobalSettings({ id: `segment-${Date.now()}`, prompt: String(metadata.prompt || defaultPrompt), duration: 5, status: "idle" }, ctx.getNode(ctx.node.id)?.metadata || ctx.node.metadata || metadata)]);
        ctx.updateMetadata({ segments: next, selectedSegmentId: next[next.length - 1].id });
    };
    const timelineVideos: Array<{ name: string; url: string; storageKey?: string }> = segments.flatMap((segment, index) => {
        const url = resultUrl(segment.result) || segment.results?.find((item) => item.type === "video")?.url || "";
        return url ? [{ name: `Clip-${h3ClipNumber(ctx, segment, index)}.mp4`, url, storageKey: segment.resultStorageKey }] : [];
    });
    const downloadTimeline = async () => {
        if (!timelineVideos.length || timelineDownloading) return;
        setTimelineDownloading(true);
        try {
            const result = timelineVideos.length === 1 ? timelineVideos[0] : await ctx.ai.runVideoConcat(timelineVideos);
            saveAs(result.url, "H3-timeline.mp4");
        } finally {
            setTimelineDownloading(false);
        }
    };
    // 依次下载全部输出 = 每个 Clip 的最终成稿（segment.result），不是历史输出全量。
    // 按 Clip1→N 顺序逐个触发下载；URL 优先走 ctx.mediaUrl(storageKey)（与素材卡单图下载一致，ref.url 可能过期或缺 token）。
    const [allOutputsDownloading, setAllOutputsDownloading] = useState(false);
    const downloadAllOutputs = () => {
        if (!timelineVideos.length || allOutputsDownloading) return;
        setAllOutputsDownloading(true);
        timelineVideos.forEach((item, index) => {
            setTimeout(() => {
                const media = item.storageKey ? ctx.mediaUrl(item.storageKey) : item.url;
                if (media) saveAs(media, item.name || `Clip-${index + 1}.mp4`);
                if (index === timelineVideos.length - 1) setAllOutputsDownloading(false);
            }, index * 400);
        });
    };
    return <>
        <div className="minimax-wb-toolbar" data-canvas-node-drag-handle>
            <div className="minimax-brand">
                <H3Icon name="clapperboard" />
                <span className="minimax-brand-name">MiniMax H3</span>
                <em title="已加载新版 H3 插件">v1.3</em>
                {ctx.node.title ? <span className="minimax-brand-node" title={ctx.node.title}>{ctx.node.title}</span> : null}
                <b>{fmt(playhead)} / {fmt(total)}</b>
            </div>
            <div className="minimax-top-actions">
                <span className="minimax-video-model-label" title={videoModelLabel || h3Label(locale, "selectedVideoModelHint")}>
                    {videoModelLabel || h3Label(locale, "selectedVideoModelUnset")}
                </span>
                <button type="button" title="下载当前片段" disabled={!selected?.result} onClick={() => { if (selected?.result) saveAs(resultUrl(selected.result), `Clip-${h3ClipNumber(ctx, selected, selectedIndex)}.mp4`); }}><H3Icon name="download" /></button><button type="button" title={timelineVideos.length > 1 ? "拼接并下载完整时间轴" : "下载完整时间轴"} disabled={!timelineVideos.length || timelineDownloading} onClick={() => void downloadTimeline()}><H3Icon name="output" /></button><button type="button" title="依次下载全部输出（每个 Clip 的最终成稿）" disabled={!timelineVideos.length || allOutputsDownloading} onClick={downloadAllOutputs}><H3Icon name="folder" /></button><button type="button" title="打开参数" onClick={() => ctx.openPanel()}><H3Icon name="settings" /></button></div>
        </div>
    </>;
}
