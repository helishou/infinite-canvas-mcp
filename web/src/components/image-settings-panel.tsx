import { type ReactNode } from "react";
import { ConfigProvider, Radio, Switch } from "antd";
import { useTranslation } from "react-i18next";

import i18n from "@/i18n";
import { type CanvasTheme } from "@/lib/canvas-theme";
import { useConfigStore, type AiConfig } from "@/stores/use-config-store";
import type { WorkflowField } from "@/services/api/workflows";
import { WorkflowCustomFields } from "@/components/workflow-custom-fields";

const qualityOptions = [
    { value: "auto", labelKey: "auto" },
    { value: "low", labelKey: "low" },
    { value: "medium", labelKey: "medium" },
    { value: "high", labelKey: "high" },
    { value: "xhigh", labelKey: "xhigh" },
    { value: "max", labelKey: "max" },
];
const DIMENSION_STEP = 16;

const aspectOptions = [
    { value: "1:1", label: "1:1", width: 1024, height: 1024, icon: "square" },
    { value: "3:2", label: "3:2", width: 1536, height: 1024, icon: "landscape" },
    { value: "2:3", label: "2:3", width: 1024, height: 1536, icon: "portrait" },
    { value: "4:3", label: "4:3", width: 1360, height: 1024, icon: "landscape" },
    { value: "3:4", label: "3:4", width: 1024, height: 1360, icon: "portrait" },
    { value: "16:9", label: "16:9", width: 1824, height: 1024, icon: "landscape" },
    { value: "9:16", label: "9:16", width: 1024, height: 1824, icon: "portrait" },
    { value: "1:1-2k", label: "1:1(2k)", size: "2048x2048", width: 2048, height: 2048, icon: "square" },
    { value: "16:9-2k", label: "16:9(2k)", size: "2048x1152", width: 2048, height: 1152, icon: "landscape" },
    { value: "9:16-2k", label: "9:16(2k)", size: "1152x2048", width: 1152, height: 2048, icon: "portrait" },
    { value: "16:9-4k", label: "16:9(4k)", size: "3840x2160", width: 3840, height: 2160, icon: "landscape" },
    { value: "9:16-4k", label: "9:16(4k)", size: "2160x3840", width: 2160, height: 3840, icon: "portrait" },
    { value: "auto", label: "auto", width: 0, height: 0, icon: "auto" },
];

export const imageQualityOptions = qualityOptions.map((item) => ({
    value: item.value,
    get label() {
        return i18n.t(`settingsPanels.common.${item.labelKey}`);
    },
}));
export const imageAspectOptions = aspectOptions.map((item) => ({ value: item.size || item.value, label: item.label }));

type ImageSettingsPanelProps = {
    config: AiConfig;
    onConfigChange: (key: "quality" | "size" | "count" | "background", value: string) => void;
    theme: CanvasTheme;
    showTitle?: boolean;
    className?: string;
    maxCount?: number;
    quickCount?: number;
    customFields?: WorkflowField[];
    /** 自定义字段这一组的标题；默认是「工作流参数」，渠道上报的字段用「自定义参数」。 */
    customFieldsTitle?: string;
    customFieldValues?: Record<string, unknown>;
    onCustomFieldChange?: (id: string, value: unknown) => void;
    showRunTarget?: boolean;
    runTarget?: "local" | "cloud" | "hybrid";
    onRunTargetChange?: (value: "local" | "cloud" | "hybrid") => void;
    hideStandardImageOptions?: boolean;
    /** 引擎渠道模型（自定义参数与常用参数并存）：把自定义参数收进折叠块，排在常用/高级参数之后。 */
    collapseCustomFields?: boolean;
    /** ComfyUI 模型但没解析出工作流字段：提示原因，同时保持标准项可见。 */
    workflowParamsMissing?: boolean;
    /** 缺参数是因为该输入场景被模型配置标记为「不支持」，而不是配置读不到。 */
    workflowParamsBlockedByScenario?: boolean;
    /** 诊断：本次参考图数量与命中的输入场景。 */
    debugScenario?: string;
    /** Canvas node settings use a denser layout than the full-page image studio. */
    compact?: boolean;
};

export function ImageSettingsPanel({
    config,
    onConfigChange,
    theme,
    showTitle = true,
    className = "w-[320px] max-w-full space-y-4 rounded-2xl px-1 py-0.5",
    maxCount = 15,
    quickCount = 10,
    customFields,
    customFieldsTitle,
    customFieldValues,
    onCustomFieldChange,
    showRunTarget = false,
    runTarget = "local",
    onRunTargetChange,
    hideStandardImageOptions = false,
    collapseCustomFields = false,
    workflowParamsMissing = false,
    workflowParamsBlockedByScenario = false,
    debugScenario,
    compact = false,
}: ImageSettingsPanelProps) {
    const { t } = useTranslation();
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const snapDimensionToStep = config.imageAlign16 !== false;
    const quality = config.quality || "auto";
    const count = Math.max(1, Math.min(maxCount, Math.floor(Math.abs(Number(config.count)) || 1)));
    const activeSize = config.size || "auto";
    const transparentBackground = config.background === "transparent";
    const selectedAspect = aspectOptions.find((item) => (item.size || item.value) === activeSize || item.value === activeSize);
    const dimensions = readSizeDimensions(activeSize, selectedAspect || aspectOptions[0]);
    const selectAspect = (value: string) => {
        const option = aspectOptions.find((item) => item.value === value);
        onConfigChange("size", option?.size || option?.value || "auto");
    };
    const updateDimension = (key: "width" | "height", value: number | null) => {
        const next = Math.max(1, Math.floor(value || dimensions[key] || 1024));
        const width = key === "width" ? next : dimensions.width;
        const height = key === "height" ? next : dimensions.height;
        onConfigChange("size", `${alignDimension(width, snapDimensionToStep)}x${alignDimension(height, snapDimensionToStep)}`);
    };

    return (
        <ImageSettingsTheme theme={theme}>
            <div
                className={className}
                style={{ color: theme.node.text }}
                onMouseDown={(event) => {
                    event.stopPropagation();
                    if (event.target instanceof HTMLInputElement) return;
                    if (document.activeElement instanceof HTMLInputElement && event.currentTarget.contains(document.activeElement)) document.activeElement.blur();
                }}
            >
                {showTitle ? <div className={`${compact ? "text-sm" : "text-lg"} font-semibold`}>{t("settingsPanels.image.title")}</div> : null}
                {customFields && customFields.length > 0 && onCustomFieldChange && !collapseCustomFields ? (
                    <div className="space-y-2.5" role="group" aria-label={customFieldsTitle || t("settingsPanels.image.workflowFields")}>
                        <SettingTitle color={theme.node.muted} compact={compact}>{customFieldsTitle || t("settingsPanels.image.workflowFields")}</SettingTitle>
                        <WorkflowCustomFields fields={customFields} values={customFieldValues || {}} onChange={onCustomFieldChange} />
                    </div>
                ) : null}
                {showRunTarget ? (
                    <div className="space-y-1.5" role="group" aria-label={t("settingsPanels.image.runTarget")}>
                        <SettingTitle color={theme.node.muted} compact={compact}>{t("settingsPanels.image.runTarget")}</SettingTitle>
                        <Radio.Group
                            size="small"
                            optionType="button"
                            value={runTarget}
                            onChange={(event) => onRunTargetChange?.(event.target.value)}
                            options={[
                                { label: t("settingsPanels.image.runTargetLocal"), value: "local" },
                                { label: t("settingsPanels.image.runTargetCloud"), value: "cloud" },
                                { label: t("settingsPanels.image.runTargetHybrid"), value: "hybrid" },
                            ]}
                        />
                        <div className={compact ? "text-[11px]" : "text-xs"} style={{ color: theme.node.muted, opacity: 0.75 }}>
                            {t(runTarget === "hybrid" ? "settingsPanels.image.runTargetHintHybrid" : runTarget === "cloud" ? "settingsPanels.image.runTargetHintCloud" : "settingsPanels.image.runTargetHintLocal")}
                        </div>
                    </div>
                ) : null}
                {workflowParamsMissing ? (
                    <div className="space-y-1">
                        <SettingTitle color={theme.node.muted} compact={compact}>{t("settingsPanels.image.workflowFields")}</SettingTitle>
                    <div className={compact ? "text-[11px]" : "text-xs"} style={{ color: theme.node.muted, opacity: 0.75 }}>
                            {t(workflowParamsBlockedByScenario ? "settingsPanels.image.workflowFieldsScenarioUnsupported" : "settingsPanels.image.workflowFieldsMissing")}
                        </div>
                    </div>
                ) : null}
                {debugScenario ? (
                    <div className={compact ? "text-[11px]" : "text-xs"} style={{ color: theme.node.muted, opacity: 0.6 }}>
                        {debugScenario}
                    </div>
                ) : null}
                <SettingsSection title={t("settingsPanels.groups.common")} theme={theme} compact={compact}>
                    {!hideStandardImageOptions ? (
                        <>
                            <div className={compact ? "space-y-1.5" : "space-y-2.5"}>
                                <SettingTitle color={theme.node.muted} compact={compact}>{t("settingsPanels.image.quality")}</SettingTitle>
                                <div className={`grid grid-cols-3 ${compact ? "gap-1.5" : "gap-2.5"}`}>
                                    {qualityOptions.map((item) => (
                                        <OptionPill key={item.value} selected={quality === item.value} theme={theme} compact={compact} onClick={() => onConfigChange("quality", item.value)}>
                                            {t(`settingsPanels.common.${item.labelKey}`)}
                                        </OptionPill>
                                    ))}
                                </div>
                            </div>
                        </>
                    ) : null}
                    <div className={compact ? "space-y-1.5" : "space-y-2.5"}>
                        <SettingTitle color={theme.node.muted} compact={compact}>{t("settingsPanels.image.count")}</SettingTitle>
                        <div className={`grid grid-cols-3 ${compact ? "gap-1.5" : "gap-2"}`}>
                            {Array.from({ length: quickCount }, (_, index) => index + 1).map((value) => (
                                <OptionPill key={value} selected={count === value} theme={theme} compact={compact} onClick={() => onConfigChange("count", String(value))}>
                                    {t("settingsPanels.image.images", { count: value })}
                                </OptionPill>
                            ))}
                            <CountInput value={count} max={maxCount} theme={theme} compact={compact} onChange={(value) => onConfigChange("count", String(value || 1))} />
                        </div>
                    </div>
                    {!hideStandardImageOptions ? (
                        <>
                            <div className={compact ? "space-y-1.5" : "space-y-2.5"}>
                                <SettingTitle color={theme.node.muted} compact={compact}>{t("settingsPanels.image.aspectRatio")}</SettingTitle>
                                <div className={`grid grid-cols-3 ${compact ? "gap-1.5" : "gap-2"}`}>
                                    {aspectOptions
                                        .filter((item) => !item.size)
                                        .map((item) => (
                                            <button
                                                key={item.value}
                                                type="button"
                                                aria-pressed={selectedAspect?.value === item.value}
                                                className={`flex min-w-0 cursor-pointer flex-col items-center justify-center rounded-xl border bg-transparent transition hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${compact ? "h-10 gap-0 text-[11px]" : "h-16 gap-1.5 text-sm"}`}
                                                style={{ borderColor: selectedAspect?.value === item.value ? theme.node.text : theme.node.stroke, background: "transparent", color: theme.node.text }}
                                                onMouseDown={(event) => event.stopPropagation()}
                                                onClick={() => selectAspect(item.value)}
                                            >
                                                <AspectIcon type={item.icon} width={item.width} height={item.height} color={theme.node.text} compact={compact} />
                                                <span>{item.label}</span>
                                            </button>
                                        ))}
                                </div>
                            </div>
                        </>
                    ) : null}
                </SettingsSection>
                <SettingsDisclosure
                    title={t("settingsPanels.groups.imageAdvanced")}
                    summary={`${hideStandardImageOptions ? "" : `${imageSizeLabel(activeSize)} · `}${t(transparentBackground ? "settingsPanels.image.transparent" : "settingsPanels.groups.defaultBackground")}`}
                    theme={theme}
                    compact={compact}
                >
                    {!hideStandardImageOptions ? (
                        <>
                            <div className={compact ? "space-y-1.5" : "space-y-2.5"}>
                                <div className="flex items-center justify-between gap-3">
                                    <SettingTitle color={theme.node.muted} compact={compact}>{t("settingsPanels.image.size")}</SettingTitle>
                                    <div className="flex items-center gap-2">
                                        <span className={`${compact ? "text-[11px]" : "text-xs"} font-medium`} style={{ color: theme.node.muted }}>
                                            {t("settingsPanels.image.align16")} · {t("settingsPanels.groups.globalPreference")}
                                        </span>
                                        <span title={t("settingsPanels.image.align16Hint")} onMouseDown={(event) => event.stopPropagation()}>
                                            <Switch aria-label={t("settingsPanels.image.align16")} size="small" checked={snapDimensionToStep} onChange={(checked) => updateConfig("imageAlign16", checked)} />
                                        </span>
                                    </div>
                                </div>
                                <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2.5">
                                    <DimensionInput prefix="W" value={dimensions.width} disabled={activeSize === "auto"} theme={theme} alignToStep={snapDimensionToStep} compact={compact} onChange={(value) => updateDimension("width", value)} />
                                    <span className={`${compact ? "text-sm" : "text-lg"} opacity-45`}>↔</span>
                                    <DimensionInput prefix="H" value={dimensions.height} disabled={activeSize === "auto"} theme={theme} alignToStep={snapDimensionToStep} compact={compact} onChange={(value) => updateDimension("height", value)} />
                                </div>
                            </div>
                            <div className={compact ? "space-y-1.5" : "space-y-2.5"}>
                                <SettingTitle color={theme.node.muted} compact={compact}>{t("settingsPanels.groups.highResolution")}</SettingTitle>
                                <div className={`grid grid-cols-3 ${compact ? "gap-1" : "gap-2"}`}>
                                    {aspectOptions
                                        .filter((item) => item.size)
                                        .map((item) => (
                                            <button
                                                key={item.value}
                                                type="button"
                                                aria-pressed={selectedAspect?.value === item.value}
                                                className={`flex min-w-0 cursor-pointer flex-col items-center justify-center rounded-xl border bg-transparent transition hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${compact ? "h-10 gap-0 text-[11px]" : "h-16 gap-1.5 text-sm"}`}
                                                style={{ borderColor: selectedAspect?.value === item.value ? theme.node.text : theme.node.stroke, background: "transparent", color: theme.node.text }}
                                                onMouseDown={(event) => event.stopPropagation()}
                                                onClick={() => selectAspect(item.value)}
                                            >
                                                <AspectIcon type={item.icon} width={item.width} height={item.height} color={theme.node.text} compact={compact} />
                                                <span>{item.label}</span>
                                            </button>
                                        ))}
                                </div>
                            </div>
                        </>
                    ) : null}
                    <div className="flex items-center justify-between gap-3">
                        <div className="space-y-0.5">
                            <SettingTitle color={theme.node.muted} compact={compact}>{t("settingsPanels.image.transparent")}</SettingTitle>
                            <div className={compact ? "text-[11px]" : "text-xs"} style={{ color: theme.node.muted, opacity: 0.75 }}>
                                {t("settingsPanels.image.transparentHint")}
                            </div>
                        </div>
                        <span onMouseDown={(event) => event.stopPropagation()}>
                            <Switch aria-label={t("settingsPanels.image.transparent")} size="small" checked={transparentBackground} onChange={(checked) => onConfigChange("background", checked ? "transparent" : "")} />
                        </span>
                    </div>
                </SettingsDisclosure>
                {customFields && customFields.length > 0 && onCustomFieldChange && collapseCustomFields ? (
                    <SettingsDisclosure title={customFieldsTitle || t("settingsPanels.image.workflowFields")} summary={t("settingsPanels.image.workflowFieldsCount", { count: customFields.length })} theme={theme} compact={compact}>
                        <div role="group" aria-label={customFieldsTitle || t("settingsPanels.image.workflowFields")}>
                            <WorkflowCustomFields fields={customFields} values={customFieldValues || {}} onChange={onCustomFieldChange} />
                        </div>
                    </SettingsDisclosure>
                ) : null}
            </div>
        </ImageSettingsTheme>
    );
}

export function ImageSettingsTheme({ theme, children }: { theme: CanvasTheme; children: ReactNode }) {
    return (
        <ConfigProvider
            theme={{
                token: { colorBgContainer: theme.toolbar.panel, colorBgElevated: theme.toolbar.panel, colorBorder: theme.node.stroke, colorPrimary: theme.node.activeStroke, colorText: theme.node.text, colorTextLightSolid: theme.node.panel },
                components: { Button: { defaultBg: theme.toolbar.panel, defaultBorderColor: theme.node.stroke, defaultColor: theme.node.text } },
            }}
        >
            {children}
        </ConfigProvider>
    );
}

export function imageQualityLabel(value: string) {
    return qualityOptions.some((item) => item.value === value) ? i18n.t(`settingsPanels.common.${value}`) : value;
}

export function imageSizeLabel(size: string) {
    return aspectOptions.find((item) => (item.size || item.value) === size || item.value === size)?.label || size;
}

function OptionPill({ selected, theme, onClick, children, compact = false }: { selected: boolean; theme: CanvasTheme; onClick: () => void; children: ReactNode; compact?: boolean }) {
    return (
        <button
            type="button"
            aria-pressed={selected}
            className={`${compact ? "min-h-7 px-1 text-[11px]" : "min-h-9 px-2 text-sm"} min-w-0 cursor-pointer rounded-full border transition hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring`}
            style={{ background: "transparent", borderColor: selected ? theme.node.text : theme.node.stroke, color: theme.node.text }}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={onClick}
        >
            {children}
        </button>
    );
}

function DimensionInput({ prefix, value, disabled, theme, alignToStep, compact = false, onChange }: { prefix: string; value: number; disabled: boolean; theme: CanvasTheme; alignToStep: boolean; compact?: boolean; onChange: (value: number | null) => void }) {
    const commit = (input: HTMLInputElement) => {
        const next = alignDimension(Math.max(1, Math.floor(Number(input.value) || value || 1024)), alignToStep);
        input.value = String(next);
        onChange(next);
    };

    return (
        <label className={`flex overflow-hidden rounded-xl focus-within:ring-2 focus-within:ring-ring ${compact ? "h-7 text-xs" : "h-9 text-sm"}`} style={{ background: theme.node.fill, color: theme.node.text, opacity: disabled ? 0.55 : 1 }}>
            <span className={`grid place-items-center ${compact ? "w-6" : "w-9"}`} style={{ color: theme.node.muted }}>
                {prefix}
            </span>
            <input
                type="number"
                min={1}
                disabled={disabled}
                className="min-w-0 flex-1 bg-transparent px-2 outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                defaultValue={value || ""}
                key={`${prefix}-${value}`}
                onBlur={(event) => commit(event.currentTarget)}
                onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                }}
                onMouseDown={(event) => event.stopPropagation()}
            />
        </label>
    );
}

function CountInput({ value, max, theme, onChange, compact = false }: { value: number; max: number; theme: CanvasTheme; onChange: (value: number | null) => void; compact?: boolean }) {
    const { t } = useTranslation();
    return (
        <label className={`col-span-2 flex ${compact ? "h-7 text-[11px]" : "h-9 text-sm"} overflow-hidden rounded-full border focus-within:ring-2 focus-within:ring-ring`} style={{ borderColor: theme.node.stroke, color: theme.node.text }}>
            <input
                type="number"
                min={1}
                max={max}
                aria-label={t("settingsPanels.image.count")}
                className={`min-w-0 flex-1 bg-transparent ${compact ? "px-2" : "px-3"} text-center outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none`}
                style={{ color: theme.node.text, WebkitTextFillColor: theme.node.text }}
                value={value || ""}
                onChange={(event) => onChange(Number(event.target.value) || null)}
                onMouseDown={(event) => event.stopPropagation()}
            />
        </label>
    );
}

function AspectIcon({ type, width, height, color, compact = false }: { type: string; width: number; height: number; color: string; compact?: boolean }) {
    if (type === "auto") return null;
    const ratio = width / Math.max(1, height);
    const iconSize = compact ? 14 : 24;
    const boxWidth = ratio >= 1 ? iconSize : Math.max(compact ? 6 : 10, iconSize * ratio);
    const boxHeight = ratio >= 1 ? Math.max(compact ? 6 : 10, iconSize / ratio) : iconSize;
    return (
        <span className={`grid place-items-center ${compact ? "h-4 w-6" : "h-7 w-9"}`}>
            <span className={compact ? "border" : "border-2"} style={{ width: boxWidth, height: boxHeight, borderColor: color }} />
        </span>
    );
}

export function SettingTitle({ children, color, compact = false }: { children: string; color: string; compact?: boolean }) {
    return (
        <div className={`${compact ? "text-[11px]" : "text-xs"} font-medium`} style={{ color }}>
            {children}
        </div>
    );
}

function readSizeDimensions(size: string, fallback: { width: number; height: number }) {
    const match = size?.match(/^(\d+)x(\d+)$/);
    return {
        width: match ? Number(match[1]) : fallback.width,
        height: match ? Number(match[2]) : fallback.height,
    };
}

function alignDimension(value: number, enabled: boolean) {
    return enabled ? Math.ceil(value / DIMENSION_STEP) * DIMENSION_STEP : value;
}

/** Shared semantic groups: parent workspaces own the configuration scope. */
export function SettingsSection({ title, theme, children, compact = false }: { title: string; theme: CanvasTheme; children: ReactNode; compact?: boolean }) {
    return (
        <fieldset className={`min-w-0 ${compact ? "space-y-2" : "space-y-3"} border-0 p-0`}>
            <legend className={`${compact ? "mb-1 text-[11px]" : "mb-2 text-sm"} w-full font-semibold`} style={{ color: theme.node.text }}>
                {title}
            </legend>
            {children}
        </fieldset>
    );
}

export function SettingsDisclosure({ title, summary, theme, children, compact = false }: { title: string; summary?: string; theme: CanvasTheme; children: ReactNode; compact?: boolean }) {
    return (
        <details className={`min-w-0 border-t ${compact ? "pt-2" : "pt-3"}`} style={{ borderColor: theme.node.stroke }}>
            <summary className={`cursor-pointer rounded-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${compact ? "text-[11px]" : "text-sm"}`}>
                {title}
                {summary ? (
                    <span className={`${compact ? "mt-0.5 pl-3 text-[11px]" : "mt-1 pl-4 text-xs"} block break-words font-normal`} style={{ color: theme.node.muted }}>
                        {summary}
                    </span>
                ) : null}
            </summary>
            <div className={compact ? "mt-2 space-y-2" : "mt-4 space-y-4"}>{children}</div>
        </details>
    );
}
