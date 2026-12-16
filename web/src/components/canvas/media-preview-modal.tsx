import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Button, Modal, message } from "antd";
import { BetweenHorizontalStart, ChevronLeft, ChevronRight, GalleryHorizontal, GalleryHorizontalEnd, Video } from "lucide-react";
import { useTranslation } from "react-i18next";

import { captureVideoFrame } from "@/lib/canvas/canvas-video-frame";
import type { CanvasMediaPreview } from "@/types/canvas-plugin";
import { CanvasVideoTrimPreview } from "./canvas-video-trim-preview";
import { mediaPreviewSources, mediaPreviewStartIndex } from "@/lib/canvas/media-preview-gallery";

/**
 * 画布里唯一的媒体预览弹窗：图片节点双击、插件素材库 / 参考弹窗的放大预览都走这里，
 * 插件不再自带灯箱 UI（通过 ctx.openMediaPreview 调起本弹窗）。
 * - image：单图；给 beforeUrl 时进入 Before / After 对比滑块
 * - video：播放与裁剪；audio：直接播放
 * - 标题统一显示名称 + 真实分辨率（从媒体自身量出，不依赖 metadata，避免陈旧或缺失）
 */
export type MediaPreviewItem = CanvasMediaPreview;

type Size = { width: number; height: number };

function loadImage(url: string): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error("image load failed"));
        img.src = url;
    });
}

function formatSize(size?: Size) {
    return size ? `${size.width} × ${size.height}` : "";
}

function MenuButton({ icon, label, onClick }: { icon: ReactNode; label: string; onClick: () => void }) {
    return <button type="button" role="menuitem" className="flex w-full items-center gap-2 rounded px-3 py-2 text-left text-xs transition-colors hover:bg-white/10" style={{ color: "#f8fafc" }} onClick={onClick}>
        {icon}<span>{label}</span>
    </button>;
}

export function MediaPreviewModal({ item: request, onClose, projectId }: { item: MediaPreviewItem | null; onClose: () => void; projectId?: string }) {
    const { t } = useTranslation();
    const sources = useMemo(() => mediaPreviewSources(request), [request]);
    const startIndex = mediaPreviewStartIndex(request, sources);
    const [cursor, setCursor] = useState<{ request: MediaPreviewItem | null; index: number } | null>(null);
    const index = Math.min(Math.max(0, cursor?.request === request ? cursor.index : startIndex), Math.max(0, sources.length - 1));
    const item = sources[index];
    const url = item?.url || "";
    const beforeUrl = item?.beforeUrl || "";
    const type = item?.type || "image";
    const open = Boolean(url);
    const autoPlayPreview = cursor?.request !== request;
    // 对比模式的统一显示尺寸（两张图取较大自然高度对齐）
    const [compareSize, setCompareSize] = useState<Size | null>(null);
    const [resolution, setResolution] = useState<{ before?: Size; after?: Size } | null>(null);
    const [sliderPos, setSliderPos] = useState(0);
    const containerRef = useRef<HTMLDivElement>(null);
    const draggingRef = useRef(false);
    const videoRef = useRef<HTMLVideoElement>(null);
    const audioRef = useRef<HTMLAudioElement>(null);
    const previewRef = useRef<HTMLDivElement>(null);
    const [videoMenu, setVideoMenu] = useState<{ x: number; y: number } | null>(null);
    const [copying, setCopying] = useState<string | null>(null);
    const movePreview = useCallback((direction: -1 | 1) => {
        if (index + direction < 0 || index + direction >= sources.length) return;
        videoRef.current?.pause();
        audioRef.current?.pause();
        setVideoMenu(null);
        setCursor((current) => {
            const at = current?.request === request ? current.index : startIndex;
            return { request, index: Math.max(0, Math.min(sources.length - 1, at + direction)) };
        });
    }, [index, sources.length, request, startIndex]);
    useEffect(() => { if (!request) setCursor(null); }, [request]);
    useEffect(() => {
        if (!open || sources.length < 2) return;
        const navigate = (event: KeyboardEvent) => {
            if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing || videoMenu) return;
            const target = event.target;
            const dialog = previewRef.current?.closest('[role="dialog"]');
            if (!(target instanceof Element) || !dialog?.contains(target)) return;
            if (target.closest("input,textarea,select,[contenteditable='true'],[role='slider'],video,audio")) return;
            if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                event.preventDefault();
                movePreview(event.key === "ArrowLeft" ? -1 : 1);
            }
        };
        window.addEventListener("keydown", navigate);
        return () => window.removeEventListener("keydown", navigate);
    }, [open, sources.length, movePreview, videoMenu]);

    const closeVideoMenu = useCallback(() => setVideoMenu(null), []);
    const copyVideo = useCallback(async () => {
        closeVideoMenu();
        setCopying("视频");
        try {
            const response = await fetch(url);
            if (!response.ok) throw new Error("video fetch failed");
            const blob = await response.blob();
            await navigator.clipboard.write([new ClipboardItem({ [blob.type || "video/mp4"]: blob })]);
        } catch {
            await navigator.clipboard.writeText(url).catch(() => undefined);
        } finally {
            setCopying(null);
        }
    }, [closeVideoMenu, url]);
    const copyVideoFrame = useCallback(async (position: "first" | "last" | "current") => {
        const label = position === "first" ? "首帧" : position === "last" ? "尾帧" : "当前帧";
        closeVideoMenu();
        setCopying(label);
        try {
            const blob = await captureVideoFrame(url, position, videoRef.current?.currentTime || 0);
            await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        } catch {
            setCopying(null);
            return;
        } finally {
            setCopying(null);
        }
    }, [closeVideoMenu, url]);

    const addFrameToStoryboard = useCallback(async (position: "current" | "first" | "last") => {
        const nodeId = request?.canvasNodeId;
        if (!nodeId) return;
        closeVideoMenu();
        setCopying("分镜板");
        try {
            const video = videoRef.current;
            const sourceTime = position === "first" ? 0 : position === "last"
                ? Math.max(0, Number(video?.duration || 0) - 0.001)
                : Number(video?.currentTime || 0);
            const blob = await captureVideoFrame(url, position, sourceTime);
            window.dispatchEvent(new CustomEvent("minimax-h3-quick-storyboard-add-frame", { detail: {
                nodeId,
                blob,
                sourceTime,
                name: item?.name || "H3 输出视频",
                position,
            } }));
            // 目前没有任何监听器接收这个事件（分镜板写入尚未接入），明确告知而不是静默失败。
            message.warning("当前帧已截取，但画布这边还没有接收分镜板写入的逻辑，帧没保存。");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "当前帧截取失败。");
        } finally {
            setCopying(null);
        }
    }, [closeVideoMenu, item?.name, request?.canvasNodeId, url]);

    const extractStoryboardFrames = useCallback(() => {
        const nodeId = item?.canvasNodeId;
        const times = item?.storyboardFrameTimes || [];
        if (!nodeId || !times.length) {
            message.error("当前 Clip 没有可提取的分镜轨首帧。");
            return;
        }
        closeVideoMenu();
        window.dispatchEvent(new CustomEvent("minimax-h3-quick-storyboard-capture", { detail: {
            nodeId,
            url,
            name: item?.name || "H3 输出视频",
            duration: Number(videoRef.current?.duration || 0),
            times,
        } }));
        message.warning("分镜轨提取同样卡在分镜板写入这一环，画布还没接入。");
    }, [closeVideoMenu, item?.canvasNodeId, item?.name, item?.storyboardFrameTimes, url]);

    useEffect(() => {
        if (!videoMenu) return;
        const close = (event: PointerEvent) => {
            const target = event.target;
            if (target instanceof Element && target.closest(".media-preview-video-menu")) return;
            closeVideoMenu();
        };
        window.addEventListener("pointerdown", close, true);
        return () => window.removeEventListener("pointerdown", close, true);
    }, [closeVideoMenu, videoMenu]);

    // 换素材时清掉上一份测量结果，避免旧分辨率短暂串图
    useEffect(() => {
        setResolution(null);
        setCompareSize(null);
        setSliderPos(0);
        setVideoMenu(null);
    }, [url, beforeUrl, type]);

    // 弹窗里 `<audio autoPlay>` / `<video autoPlay>` 在节点被关闭、url 切空、
    // 模态层销毁时会从 DOM 移除——多数浏览器会自己暂停，但部分情况下音频会
    // 留在后台继续播放。这里捕获当前 ref 在 setup 时拿到的节点，cleanup
    // 主动 pause()，把「关掉预览弹窗后还在偷偷响」的概率压到最小。
    useEffect(() => {
        const video = videoRef.current;
        const audio = audioRef.current;
        return () => {
            video?.pause();
            audio?.pause();
        };
    }, [url]);

    // 对比模式：量出同高显示尺寸，顺带记录前后图分辨率
    useEffect(() => {
        if (!open || !beforeUrl || type !== "image") return;
        let cancelled = false;
        Promise.all([loadImage(beforeUrl), loadImage(url)]).then(([before, after]) => {
            if (cancelled) return;
            const maxH = window.innerHeight * 0.8;
            const maxW = window.innerWidth * 0.92;
            const targetH = Math.min(maxH, Math.max(before.naturalHeight, after.naturalHeight));
            const neededW = Math.max((before.naturalWidth * targetH) / before.naturalHeight, (after.naturalWidth * targetH) / after.naturalHeight);
            setCompareSize(neededW <= maxW ? { width: neededW, height: targetH } : { width: maxW, height: targetH * (maxW / neededW) });
            setResolution({
                before: { width: before.naturalWidth, height: before.naturalHeight },
                after: { width: after.naturalWidth, height: after.naturalHeight },
            });
        }).catch(() => {
            if (cancelled) return;
            setCompareSize({ width: window.innerWidth * 0.92, height: window.innerHeight * 0.8 });
            setResolution(null);
        });
        return () => {
            cancelled = true;
        };
    }, [open, beforeUrl, url, type]);

    // 单图模式：异步量出自然尺寸
    useEffect(() => {
        if (!open || beforeUrl || type !== "image") return;
        let cancelled = false;
        loadImage(url).then((img) => {
            if (!cancelled) setResolution({ after: { width: img.naturalWidth, height: img.naturalHeight } });
        }).catch(() => {
            if (!cancelled) setResolution(null);
        });
        return () => {
            cancelled = true;
        };
    }, [open, beforeUrl, url, type]);

    const updateSliderPos = useCallback((clientX: number) => {
        if (!containerRef.current) return;
        const rect = containerRef.current.getBoundingClientRect();
        const pct = Math.max(0, Math.min(100, ((clientX - rect.left) / rect.width) * 100));
        setSliderPos(pct);
    }, []);

    const handleMouseDown = useCallback((event: React.MouseEvent) => {
        event.preventDefault();
        draggingRef.current = true;
        updateSliderPos(event.clientX);
    }, [updateSliderPos]);

    const handleTouchStart = useCallback((event: React.TouchEvent) => {
        draggingRef.current = true;
        updateSliderPos(event.touches[0].clientX);
    }, [updateSliderPos]);

    useEffect(() => {
        if (!open || !beforeUrl) return;
        const handleMove = (event: MouseEvent) => {
            if (!draggingRef.current) return;
            event.preventDefault();
            updateSliderPos(event.clientX);
        };
        const handleTouchMove = (event: TouchEvent) => {
            if (!draggingRef.current) return;
            updateSliderPos(event.touches[0].clientX);
        };
        const end = () => { draggingRef.current = false; };
        window.addEventListener("mousemove", handleMove);
        window.addEventListener("mouseup", end);
        window.addEventListener("touchmove", handleTouchMove);
        window.addEventListener("touchend", end);
        return () => {
            window.removeEventListener("mousemove", handleMove);
            window.removeEventListener("mouseup", end);
            window.removeEventListener("touchmove", handleTouchMove);
            window.removeEventListener("touchend", end);
        };
    }, [open, beforeUrl, updateSliderPos]);

    // 视频预览不显示分辨率：视频有原生 controls，额外标注尺寸只是噪音。
    const sizeText = type === "video" ? ""
        : resolution?.before && resolution?.after
            ? `前 ${formatSize(resolution.before)} · 后 ${formatSize(resolution.after)}`
            : formatSize(resolution?.after || resolution?.before);

    return (
        <Modal
            title={
                <span style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", paddingRight: 24 }}>
                    <span>{item?.name || (type === "video" ? "视频" : type === "audio" ? "音频" : "图片")}</span>
                    {sizeText ? (
                        <span style={{ fontSize: 12, fontWeight: 400, color: "#94a3b8", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>{sizeText}</span>
                    ) : null}
                    {sources.length > 1 ? <span className="inline-flex items-center gap-1" style={{ marginLeft: "auto" }}>
                        <Button type="text" size="small" icon={<ChevronLeft size={18} />} aria-label={t("canvas.mediaPreview.previous")} title={t("canvas.mediaPreview.previous")} disabled={index === 0} onClick={() => movePreview(-1)} />
                        <span role="status" aria-label={t("canvas.mediaPreview.position", { current: index + 1, total: sources.length })} className="text-xs tabular-nums">{index + 1} / {sources.length}</span>
                        <Button type="text" size="small" icon={<ChevronRight size={18} />} aria-label={t("canvas.mediaPreview.next")} title={t("canvas.mediaPreview.next")} disabled={index === sources.length - 1} onClick={() => movePreview(1)} />
                    </span> : null}
                </span>
            }
            open={open}
            centered
            onCancel={onClose}
            footer={null}
            destroyOnHidden
            modalRender={(content) => <div ref={previewRef} data-canvas-shortcuts-ignore>{content}</div>}
            width="auto"
            styles={{ body: { padding: 0, display: "flex", justifyContent: "center", alignItems: type === "video" ? "flex-start" : "center", maxHeight: "80vh", overflowY: "auto" } }}
        >
            {type === "audio" ? (
                <audio key={url} ref={audioRef} src={url} controls autoPlay={autoPlayPreview} style={{ width: "min(640px, 92vw)", margin: 24 }} />
            ) : type === "video" ? (
                <CanvasVideoTrimPreview
                    key={`${projectId}:${url}`}
                    videoRef={videoRef}
                    url={url}
                    name={item?.name || "video"}
                    projectId={projectId}
                    autoPlay={autoPlayPreview}
                    onContextMenu={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        setVideoMenu({ x: event.clientX, y: event.clientY });
                    }}
                />
            ) : beforeUrl ? (
                compareSize ? (
                    <div
                        ref={containerRef}
                        style={{ position: "relative", width: compareSize.width, height: compareSize.height, overflow: "hidden", cursor: "ew-resize", userSelect: "none" }}
                        onMouseDown={handleMouseDown}
                        onTouchStart={handleTouchStart}
                    >
                        {/* 标签与对应图片共用裁切层，位置始终相对完整画幅固定。 */}
                        <div style={{ position: "absolute", inset: 0, clipPath: `inset(0 0 0 ${sliderPos}%)`, pointerEvents: "none" }}>
                            <img src={url} alt={item?.name} style={{ display: "block", width: "100%", height: "100%", objectFit: "contain", pointerEvents: "none" }} />
                            <div style={{ position: "absolute", top: 12, right: 12, background: "rgba(0,0,0,0.6)", color: "#fff", padding: "2px 8px", borderRadius: 4, fontSize: 12, pointerEvents: "none" }}>After</div>
                        </div>
                        <div style={{ position: "absolute", inset: 0, clipPath: `inset(0 ${100 - sliderPos}% 0 0)`, pointerEvents: "none" }}>
                            <img src={beforeUrl} alt={`${item?.name || ""} (before)`} style={{ display: "block", width: "100%", height: "100%", objectFit: "contain", pointerEvents: "none" }} />
                            <div style={{ position: "absolute", top: 12, left: 12, background: "rgba(0,0,0,0.6)", color: "#fff", padding: "2px 8px", borderRadius: 4, fontSize: 12, pointerEvents: "none" }}>Before</div>
                        </div>
                        <div style={{ position: "absolute", top: 0, bottom: 0, left: `${sliderPos}%`, width: 2, background: "#fff", boxShadow: "0 0 6px rgba(0,0,0,0.5)", transform: "translateX(-50%)", pointerEvents: "none" }} />
                        <div style={{ position: "absolute", top: "50%", left: `${sliderPos}%`, width: 28, height: 28, borderRadius: "50%", background: "#fff", boxShadow: "0 0 6px rgba(0,0,0,0.5)", transform: "translate(-50%, -50%)", pointerEvents: "none", display: "flex", alignItems: "center", justifyContent: "center" }}>
                            <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M5 3L2 8L5 13" stroke="#333" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /><path d="M11 3L14 8L11 13" stroke="#333" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
                        </div>
                    </div>
                ) : (
                    <div style={{ width: 480, height: 320, display: "flex", alignItems: "center", justifyContent: "center", color: "#94a3b8" }}>加载中…</div>
                )
            ) : (
                <img src={url} alt={item?.name} style={{ maxWidth: "100%", maxHeight: "80vh", objectFit: "contain" }} />
            )}
            {type === "video" && videoMenu ? (
                <div
                    className="media-preview-video-menu"
                    role="menu"
                    style={{
                        position: "fixed",
                        left: Math.min(videoMenu.x, window.innerWidth - 190),
                        top: Math.min(videoMenu.y, window.innerHeight - 250),
                        zIndex: 1200,
                        minWidth: 176,
                        padding: 4,
                        borderRadius: 8,
                        background: "rgba(15, 23, 42, .97)",
                        border: "1px solid rgba(148, 163, 184, .35)",
                        boxShadow: "0 10px 30px rgba(0, 0, 0, .4)",
                        color: "#f8fafc",
                        fontSize: 12,
                    }}
                    onPointerDown={(event) => event.stopPropagation()}
                >
                    <MenuButton icon={<Video className="size-4" />} label={copying === "视频" ? "正在复制视频…" : "复制视频"} onClick={() => void copyVideo()} />
                    <MenuButton icon={<BetweenHorizontalStart className="size-4" />} label={copying === "首帧" ? "正在复制首帧…" : "复制首帧"} onClick={() => void copyVideoFrame("first")} />
                    <MenuButton icon={<GalleryHorizontalEnd className="size-4" />} label={copying === "尾帧" ? "正在复制尾帧…" : "复制尾帧"} onClick={() => void copyVideoFrame("last")} />
                    <MenuButton icon={<GalleryHorizontal className="size-4" />} label={copying === "当前帧" ? "正在复制当前帧…" : "复制当前帧"} onClick={() => void copyVideoFrame("current")} />
                    {item?.canvasNodeId ? <>
                        <MenuButton icon={<BetweenHorizontalStart className="size-4" />} label={copying === "分镜板" ? "正在加入分镜板…" : "首帧截取到分镜板"} onClick={() => void addFrameToStoryboard("first")} />
                        <MenuButton icon={<GalleryHorizontalEnd className="size-4" />} label={copying === "分镜板" ? "正在加入分镜板…" : "尾帧截取到分镜板"} onClick={() => void addFrameToStoryboard("last")} />
                        <MenuButton icon={<GalleryHorizontal className="size-4" />} label={copying === "分镜板" ? "正在加入分镜板…" : "当前帧截取到分镜板"} onClick={() => void addFrameToStoryboard("current")} />
                        {item.storyboardFrameTimes?.length ? <MenuButton icon={<BetweenHorizontalStart className="size-4" />} label="截取全部分镜首帧" onClick={extractStoryboardFrames} /> : null}
                    </> : null}
                </div>
            ) : null}
        </Modal>
    );
}
