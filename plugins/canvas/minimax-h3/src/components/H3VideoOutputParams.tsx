import { useEffect, useRef, useState } from "@infinite-canvas/plugin-sdk";
import { scaleH3ShortEdge, type H3OutputSize } from "../services/h3-output-size";

// 画布 H3 的预设候选；实际尺寸和可选范围由当前工作流决定。
export const H3_STANDARD_SIZES = [
    { label: "横屏", w: 1280, h: 720 },
    { label: "竖屏", w: 720, h: 1280 },
    { label: "方形", w: 1024, h: 1024 },
    { label: "宽屏", w: 1792, h: 1024 },
    { label: "长图", w: 1024, h: 1792 },
];
export const H3_PRESET_SECONDS = [6, 10, 12, 15];
const H3_PRESET_QUALITIES = [480, 720, 900, 1080];
const H3_SIZE_PREVIEW_EDGE = 26;

type Props = {
    width?: number;
    height?: number;
    seconds?: number;
    secondsMax?: number;
    showSize?: boolean;
    applyCurrentToAll?: boolean;
    showSeconds?: boolean;
    resolveSize: (size: H3OutputSize, kind: "quality" | "ratio" | "exact") => H3OutputSize | null;
    onSize: (size: H3OutputSize, kind: "quality" | "ratio" | "exact") => void | Promise<void>;
    onSeconds: (seconds: number) => void;
};

function H3SizePreview({ width, height }: { width: number; height: number }) {
    const longSide = Math.max(width, height);
    return <span className="nfh3-size-preview" aria-hidden="true" style={{ width: Math.max(10, Math.round((width / longSide) * H3_SIZE_PREVIEW_EDGE)), height: Math.max(10, Math.round((height / longSide) * H3_SIZE_PREVIEW_EDGE)) }} />;
}

/**
 * 标准化「视频参数」分组：清晰度 → 尺寸 → 秒数 → 精确尺寸（折叠）。
 * 顺序、分组标题、pill/尺寸卡片形态与主项目视频参数面板一致；H3 面板不再自造方角按钮。
 */
export function H3VideoOutputParams({ width, height, seconds, secondsMax = 15, showSize = true, showSeconds = true, applyCurrentToAll = false, resolveSize, onSize, onSeconds }: Props) {
    const hasSize = showSize && Number(width) > 0 && Number(height) > 0;
    const sizeWidth = hasSize ? Number(width) : 1280;
    const sizeHeight = hasSize ? Number(height) : 720;
    const quality = hasSize ? Math.min(sizeWidth, sizeHeight) : undefined;
    const [qualityDraft, setQualityDraft] = useState(String(quality ?? ""));
    const [secondsDraft, setSecondsDraft] = useState(seconds == null ? "" : String(seconds));
    useEffect(() => { setQualityDraft(String(quality ?? "")); }, [quality]);
    useEffect(() => { setSecondsDraft(seconds == null ? "" : String(seconds)); }, [seconds]);
    const [widthDraft, setWidthDraft] = useState(String(sizeWidth));
    const [heightDraft, setHeightDraft] = useState(String(sizeHeight));
    const [sizeError, setSizeError] = useState(false);
    const [saveStatus, setSaveStatus] = useState("");
    const saveAttempt = useRef(0);
    useEffect(() => { setWidthDraft(String(sizeWidth)); setHeightDraft(String(sizeHeight)); setSizeError(false); }, [sizeWidth, sizeHeight]);
    const size = { width: sizeWidth, height: sizeHeight };
    const sameSize = (other: H3OutputSize | null) => other?.width === sizeWidth && other.height === sizeHeight;
    const scaled = (value: number) => scaleH3ShortEdge(size, value);
    const tiers = H3_PRESET_QUALITIES.map(value => ({ value, size: resolveSize(scaled(value), "quality") }));
    const selectedTier = tiers.find(tier => tier.value === quality && sameSize(tier.size)) ?? tiers.find(tier => sameSize(tier.size));
    const commit = (requested: H3OutputSize, kind: "quality" | "ratio" | "exact") => {
        const resolved = resolveSize(requested, kind);
        setSizeError(!resolved);
        setQualityDraft(String(quality ?? ""));
        setWidthDraft(String(sizeWidth));
        setHeightDraft(String(sizeHeight));
        if (resolved && (applyCurrentToAll || !sameSize(resolved))) {
            const attempt = ++saveAttempt.current;
            setSaveStatus("正在保存清晰度…");
            void (async () => {
                try {
                    await onSize(requested, kind);
                    if (saveAttempt.current === attempt) setSaveStatus("清晰度已保存");
                } catch (error) {
                    const detail = error instanceof Error ? error.message : "";
                    if (saveAttempt.current === attempt) setSaveStatus(`清晰度未获保存确认，请重试。${detail ? ` ${detail}` : ""}`);
                }
            })();
        }
    };
    const commitQualityDraft = () => {
        const next = Number(qualityDraft);
        if (qualityDraft === String(quality ?? "")) return;
        if (hasSize && Number.isFinite(next) && next > 0) commit(scaled(next), "quality");
        else setQualityDraft(String(quality ?? ""));
    };
    const resetSeconds = () => setSecondsDraft(seconds == null ? "" : String(seconds));
    const commitSecondsDraft = (explicit: boolean) => {
        const next = Number(secondsDraft);
        // Tabbing past the field must not copy this Clip's duration to the whole node.
        // Enter, like a preset button, can deliberately apply an unchanged value to all.
        if (!Number.isFinite(next) || next < 1 || (next === seconds && !(explicit && applyCurrentToAll))) {
            resetSeconds();
            return;
        }
        const value = Math.min(secondsMax, next);
        setSecondsDraft(String(value));
        if (value !== seconds || applyCurrentToAll) onSeconds(value);
    };
    const writeEdge = (edge: "w" | "h") => {
        const value = Number(edge === "w" ? widthDraft : heightDraft);
        const requested = edge === "w" ? { ...size, width: value } : { ...size, height: value };
        if (!sameSize(requested)) commit(requested, "exact");
    };
    return <div className="nfh3-video-params">
        {showSize ? <div className="nfh3-video-group">
            <span className="nfh3-video-group-title">清晰度</span>
            <div className="nfh3-video-pills">
                {tiers.map(({ value, size: actual }) => <button
                    key={`quality-${value}`} type="button" aria-pressed={selectedTier?.value === value} disabled={!actual}
                    title={actual ? `${actual.width}×${actual.height}` : "当前工作流不支持此档位"}
                    className={`nfh3-pill${selectedTier?.value === value ? " is-active" : ""}`}
                    onMouseDown={(event) => event.stopPropagation()}
                    onClick={() => commit(scaled(value), "quality")}
                >{value}p</button>)}
                <label className="nfh3-pill-input">
                    <input
                        type="number" min={1} aria-label="自定义清晰度" placeholder="自定义"
                        value={qualityDraft}
                        onMouseDown={(event) => event.stopPropagation()}
                        onChange={(event) => setQualityDraft(event.target.value)}
                        onBlur={commitQualityDraft}
                        onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); event.currentTarget.blur(); } }}
                    />
                    <span>p</span>
                </label>
            </div>
            {tiers.some(tier => !tier.size) ? <small className="nfh3-hint">
                {applyCurrentToAll ? "灰色档位超出至少一个 Clip 的模型限制；可改用「当前 Clip」。" : "灰色档位超出当前模型限制。"}
            </small> : null}
            {saveStatus ? <small role="status">{saveStatus}</small> : null}
            {sizeError ? <small role="alert">当前工作流不支持该尺寸</small> : null}
        </div> : null}
        {showSize ? <div className="nfh3-video-group">
            <span className="nfh3-video-group-title">尺寸</span>
            <div className="nfh3-video-sizes">
                {H3_STANDARD_SIZES.map((option) => {
                    const requested = scaleH3ShortEdge({ width: option.w, height: option.h }, selectedTier?.value ?? quality ?? 720);
                    const actual = resolveSize(requested, "ratio");
                    const active = sameSize(actual);
                    return <button key={option.label} type="button" aria-pressed={active} disabled={!actual}
                        title={actual ? `${actual.width}×${actual.height}` : "当前工作流不支持此尺寸"}
                        className={`nfh3-size-card${active ? " is-active" : ""}`}
                        onMouseDown={(event) => event.stopPropagation()}
                        onClick={() => commit(requested, "ratio")}
                    ><H3SizePreview width={option.w} height={option.h} /><span>{option.label}</span></button>;
                })}
            </div>
        </div> : null}
        {showSeconds ? <div className="nfh3-video-group">
            <span className="nfh3-video-group-title">秒数</span>
            <div className="nfh3-video-pills">
                {H3_PRESET_SECONDS.map((value) => <button
                    key={`seconds-${value}`} type="button" aria-pressed={seconds === value}
                    className={`nfh3-pill${seconds === value ? " is-active" : ""}`}
                    onMouseDown={(event) => event.stopPropagation()}
                    onClick={() => onSeconds(value)}
                >{value}s</button>)}
                <label className="nfh3-pill-input">
                    <input
                        type="number" min={1} max={secondsMax} step={0.1} aria-label="自定义秒数" placeholder="自定义"
                        value={secondsDraft}
                        onMouseDown={(event) => event.stopPropagation()}
                        onChange={(event) => setSecondsDraft(event.target.value)}
                        onBlur={() => commitSecondsDraft(false)}
                        onKeyDown={(event) => {
                            if (event.key === "Escape") {
                                event.preventDefault();
                                event.stopPropagation();
                                resetSeconds();
                            } else if (event.key === "Enter") {
                                event.preventDefault();
                                commitSecondsDraft(true);
                            }
                        }}
                    />
                    <span>s</span>
                </label>
            </div>
        </div> : null}
        {showSize ? <details className="nfh3-video-precise">
            <summary onMouseDown={(event) => event.stopPropagation()}>精确尺寸<small>{sizeWidth}×{sizeHeight}</small></summary>
            <div className="nfh3-video-dims">
                <label>W<input type="number" min={1} aria-label="宽度" value={widthDraft} onMouseDown={(event) => event.stopPropagation()} onChange={(event) => setWidthDraft(event.target.value)} onBlur={() => writeEdge("w")} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); event.currentTarget.blur(); } }} /></label>
                <span>↔</span>
                <label>H<input type="number" min={1} aria-label="高度" value={heightDraft} onMouseDown={(event) => event.stopPropagation()} onChange={(event) => setHeightDraft(event.target.value)} onBlur={() => writeEdge("h")} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); event.currentTarget.blur(); } }} /></label>
            </div>
        </details> : null}
    </div>;
}
