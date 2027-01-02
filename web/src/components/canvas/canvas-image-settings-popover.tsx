import { useEffect, useRef, useState, type RefObject } from "react";
import { CanvasPortal, useCanvasTransientEscape } from "@/lib/canvas/canvas-host";
import { canvasSettingsPosition } from "./canvas-settings-position";
import { Settings2 } from "lucide-react";
import { Button } from "antd";
import { useTranslation } from "react-i18next";

import { ImageSettingsPanel, imageQualityLabel, imageSizeLabel } from "@/components/image-settings-panel";
import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";
import { modelScenarioUnsupported, resolveModelChannel, resolveModelWorkflow, resolveModelWorkflowParams, useConfigStore, type AiConfig } from "@/stores/use-config-store";
import { fetchWorkflowDetail, isWorkflowImageField, workflowRequiresPrompt, type WorkflowDetail } from "@/services/api/workflows";
import { fetchChannelModelDetail } from "@/services/api/image";
import type { WorkflowField } from "@/types/workflow";
import { migrateWorkflowParams, reconcileWorkflowParams, syncEngineDimensionValues, workflowAspectOption, workflowDimensionSize } from "@/lib/canvas/canvas-workflow-params";
import { resolveComfyImageSize } from "@/services/api/comfyui";

type CanvasImageSettingsPopoverProps = {
    config: AiConfig;
    targetLabel?: string;
    onConfigChange: (key: "quality" | "size" | "count" | "background", value: string) => void;
    runTargetOverride?: "local" | "cloud" | "hybrid";
    onRunTargetChange?: (value: "local" | "cloud" | "hybrid") => void;
    onMissingConfig?: () => void;
    onOpenChange?: (open: boolean) => void;
    buttonClassName?: string;
    getPopupContainer?: (triggerNode: HTMLElement) => HTMLElement;
    placement?: "topLeft" | "top" | "topRight" | "bottomLeft" | "bottom" | "bottomRight";
    autoAdjustOverflow?: boolean;
    // 选中本地 ComfyUI 工作流时，把工作流的非 image / 非 prompt 自定义字段渲染到面板顶部；
    // comfyParams 存在 node.metadata，运行时由 runLocalComfyImage 合并进 workflow fields。
    comfyParams?: Record<string, unknown>;
    onComfyParamsChange?: (value: Record<string, unknown>, size?: string) => void;
    onPromptRequiredChange?: (required: boolean) => void;
    // 本次将带上的参考图数量：决定输入场景（0 = 文生 / 1 = 单图 / ≥2 = 多图），从而决定读哪个工作流的参数。
    referenceCount?: number;
};

export function CanvasImageSettingsPopover({ config, targetLabel, onConfigChange, runTargetOverride, onRunTargetChange, onOpenChange, buttonClassName, placement = "topLeft", comfyParams, onComfyParamsChange, onPromptRequiredChange, referenceCount = 0 }: CanvasImageSettingsPopoverProps) {
    const { t } = useTranslation();
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const buttonRef = useRef<HTMLSpanElement>(null);
    const panelRef = useRef<HTMLDivElement>(null);
    const [open, setOpen] = useState(false);
    useCanvasTransientEscape(open, () => { setOpen(false); onOpenChange?.(false); });
    const [buttonRect, setButtonRect] = useState<DOMRect | null>(null);
    const [workflowDetail, setWorkflowDetail] = useState<WorkflowDetail | null>(null);
    // OpenAI 兼容渠道（如本地 media-engine）在 /v1/models/{id} 里上报字段，用它渲染「自定义参数」。
    const [channelFields, setChannelFields] = useState<WorkflowField[]>([]);
    // 记录「哪个模型已经用默认值铺过」：只铺一次，用户清空后不再强行填回。
    const seededChannelRef = useRef<string>("");
    const workflowDetailRef = useRef<WorkflowDetail | null>(null);
    const comfyParamsRef = useRef(comfyParams);
    const onComfyParamsChangeRef = useRef(onComfyParamsChange);
    comfyParamsRef.current = comfyParams;
    onComfyParamsChangeRef.current = onComfyParamsChange;
    // 已按哪个「模型 + 场景工作流」把参数落进节点 metadata：切换后要改用渠道配置重新铺一遍，
    // 否则同一字段名（如 steps）会沿用上一个场景的值。
    const appliedWorkflowRef = useRef("");
    const quality = config.quality || "auto";
    const count = Math.max(1, Math.min(15, Math.floor(Math.abs(Number(config.count)) || 1)));
    const activeSize = config.size || "auto";
    const updateOpen = (nextOpen: boolean) => {
        setOpen(nextOpen);
        onOpenChange?.(nextOpen);
    };

    useEffect(() => {
        if (!open) return;
        const syncPosition = () => setButtonRect(buttonRef.current?.getBoundingClientRect() || null);
        const closeOnOutsidePointer = (event: PointerEvent) => {
            const target = event.target;
            if (!(target instanceof Node)) return;
            if (buttonRef.current?.contains(target) || panelRef.current?.contains(target)) return;
            if (target instanceof Element && target.closest(".ant-select-dropdown")) return;
            if (document.activeElement instanceof HTMLElement && panelRef.current?.contains(document.activeElement)) document.activeElement.blur();
            setOpen(false);
            onOpenChange?.(false);
        };

        syncPosition();
        window.addEventListener("resize", syncPosition);
        window.addEventListener("scroll", syncPosition, true);
        window.addEventListener("pointerdown", closeOnOutsidePointer, true);
        return () => {
            window.removeEventListener("resize", syncPosition);
            window.removeEventListener("scroll", syncPosition, true);
            window.removeEventListener("pointerdown", closeOnOutsidePointer, true);
        };
    }, [onOpenChange, open]);

    // 按「本次带几张参考图」解析该场景实际会跑的工作流（渠道模型挂多个工作流时逐场景不同），
    // 再拉它的字段渲染到面板顶部；模型切回云端 / 无可用工作流时清空。
    const comfyChannel = resolveModelChannel(config, config.model);
    const isLocalCustomWorkflow = comfyChannel.kind === "comfyui";
    const workflowName = isLocalCustomWorkflow ? resolveModelWorkflow(config, config.model, referenceCount) : "";

    useEffect(() => {
        if (!workflowName) {
            workflowDetailRef.current = null;
            setWorkflowDetail(null);
            return;
        }
        // 首次挂载时加载提示词要求；面板每次打开时重新取字段，避免使用已过期的字段 ID。
        if (!open && workflowDetailRef.current?.name === workflowName) return;
        let cancelled = false;
        fetchWorkflowDetail(workflowName)
            .then((detail) => {
                if (cancelled) return;
                const previous = workflowDetailRef.current;
                if (previous?.name === detail.name) {
                    const migrated = migrateWorkflowParams(comfyParamsRef.current, previous.config?.fields || [], detail.config?.fields || []);
                    if (migrated && migrated !== comfyParamsRef.current) {
                        comfyParamsRef.current = migrated;
                        onComfyParamsChangeRef.current?.(migrated);
                    }
                }
                workflowDetailRef.current = detail;
                setWorkflowDetail(detail);
            })
            .catch(() => {
                if (cancelled) return;
                workflowDetailRef.current = null;
                setWorkflowDetail(null);
            });
        return () => {
            cancelled = true;
        };
    }, [open, workflowName]);

    useEffect(() => {
        onPromptRequiredChange?.(workflowDetail?.name === workflowName && workflowRequiresPrompt(workflowDetail));
    }, [onPromptRequiredChange, workflowDetail, workflowName]);

    const activeWorkflowDetail = workflowDetail?.name === workflowName ? workflowDetail : null;
    const openaiChannel = (() => {
        const channel = resolveModelChannel(config, config.model);
        if (!channel?.baseUrl) return null;
        if (channel.kind === "comfyui" || channel.kind === "codex-cli" || channel.kind === "hermes") return null;
        return (channel.apiFormat ?? "openai") === "openai" ? channel : null;
    })();

    useEffect(() => {
        if (!open || !openaiChannel) {
            setChannelFields([]);
            return;
        }
        let cancelled = false;
        fetchChannelModelDetail(config.model)
            .then((detail) => {
                if (cancelled) return;
                // 提示词与素材槽由常用参数/参考图负责，这里只留可调数值与枚举
                const fields = (detail.fields || []).filter(
                    (field) => !field.isPrompt && !["image", "audio", "video"].includes(field.type),
                );
                setChannelFields(fields);
                if (!fields.length || !onComfyParamsChange) return;
                // 首次打开这个模型时用字段默认值铺一遍，否则输入框全是空的（默认值只存在于服务端）。
                if (seededChannelRef.current === config.model) return;
                seededChannelRef.current = config.model;
                const defaults: Record<string, unknown> = {};
                for (const field of fields) {
                    if (field.default === undefined || field.default === "") continue;
                    defaults[field.id] = field.default;
                }
                // 换过模型后残留的旧字段（属于别的渠道/工作流）要丢掉，否则会显示成这个模型的参数。
                const known = new Set(fields.map((field) => field.id));
                const carried = Object.fromEntries(Object.entries(comfyParamsRef.current || {}).filter(([key]) => known.has(key)));
                const next = { ...defaults, ...carried };
                if (Object.keys(next).length || Object.keys(comfyParamsRef.current || {}).length) {
                    comfyParamsRef.current = next;
                    onComfyParamsChange(next);
                }
            })
            .catch(() => {
                if (!cancelled) setChannelFields([]);
            });
        return () => {
            cancelled = true;
        };
    }, [open, openaiChannel, config.model]);

    const workflowFields = (activeWorkflowDetail?.config?.fields || []).filter((field) => !isWorkflowImageField(field, activeWorkflowDetail?.workflow) && !field.isPrompt);
    const customFields = workflowFields.length ? workflowFields : channelFields;
    // 引擎渠道模型（OpenAI 兼容 /v1/models 上报字段）的字段是「自定义参数」，不替代通用参数：
    // 质量/生成张数/宽高比/尺寸照常显示；只有本地 ComfyUI 工作流模型（字段即工作流输入）才隐藏标准项。
    const engineChannelModel = workflowFields.length === 0 && channelFields.length > 0;
    const hasRunningHubBinding = Boolean(activeWorkflowDetail?.config?.runningHubProfileId);
    const runTarget = runTargetOverride || activeWorkflowDetail?.config?.runTarget || "local";
    const aspectField = customFields.find((field) => field.input === "aspect_ratio" && field.type === "dropdown");
    const routedParams = aspectField ? resolveModelWorkflowParams(config, config.model, referenceCount) : {};
    const selectedAspect = aspectField ? workflowAspectOption(aspectField, comfyParams?.[aspectField.id], routedParams[aspectField.id], activeSize) : undefined;
    // 工作流暴露真实 width / height 时，它们才是最终像素尺寸（面板也隐藏了标准尺寸项）；
    // 按钮和提交请求都跟随这两个字段，而不是节点上可能残留的旧尺寸。
    const workflowSize = workflowDimensionSize(customFields, comfyParams);
    const displayedSize = workflowSize
        ? imageSizeLabel(engineChannelModel && activeSize !== "auto" ? activeSize : workflowSize)
        : selectedAspect?.match(/^\s*(\d+\s*:\s*\d+)/)?.[1].replace(/\s/g, "") || imageSizeLabel(activeSize);
    // 隐藏标准项的唯一依据是「本地 ComfyUI 工作流参数」，引擎渠道字段不隐藏通用参数。
    const showsWorkflowParams = customFields.length > 0;
    const hideStandardImageOptions = showsWorkflowParams && !engineChannelModel;
    // ComfyUI 模型但没解析出参数：明确说明原因，不再给一个看不出所以然的空面板。
    const workflowParamsMissing = isLocalCustomWorkflow && !showsWorkflowParams;
    // 缺参数有两种完全不同的原因：带参考图时该场景被配成「不支持」，以及真的读不到字段配置。
    // 之前一律说「读取不到」，会把「模型不支持这种输入」误导成配置故障。
    const workflowParamsBlockedByScenario = modelScenarioUnsupported(config, config.model, referenceCount);
    // 把「本次参考图数量 → 命中的场景」直接显示出来：此前这个数字只存在于代码里，
    // 参数不显示时无法判断到底是没配字段还是场景不支持，只能靠猜。
    const scenario = referenceCount <= 0 ? "文生" : referenceCount === 1 ? "单图" : "多图";

    useEffect(() => {
        if (!workflowDetail || workflowDetail.name !== workflowName || !onComfyParamsChange) return;
        // 换了模型或换了当前场景的工作流 → 本次以渠道配置（+字段默认值）重新铺一遍，
        // 同名但属于上一个工作流/场景的参数不再沿用。
        const signature = `${config.model}::${workflowName}`;
        const workflowChanged = Boolean(appliedWorkflowRef.current && appliedWorkflowRef.current !== signature);
        appliedWorkflowRef.current = signature;
        // 模型设置里为当前输入场景配的参数优先于内部实现字段默认值。
        const routedParams = resolveModelWorkflowParams(config, config.model, referenceCount);
        const currentParams = comfyParamsRef.current;
        const next = reconcileWorkflowParams(currentParams, customFields, routedParams, workflowChanged, activeSize);
        if (!next) return;
        // 节点上残留的尺寸（如创建时的 9:16）与工作流 width/height 不一致时，
        // 提交会按 metadata.size 生成目标尺寸并被后端判为冲突；这里按字段值自愈。
        const nextSize = workflowDimensionSize(customFields, next);
        const sizeChanged = Boolean(nextSize && activeSize !== "auto" && nextSize !== activeSize);
        if (next !== currentParams || sizeChanged) {
            comfyParamsRef.current = next;
            onComfyParamsChange(next, sizeChanged ? nextSize : undefined);
        }
    }, [comfyParams, customFields, onComfyParamsChange, workflowDetail, workflowName, config, referenceCount]);

    // 引擎渠道模型显示通用参数后：标准尺寸/宽高比变化要同步写进它上报的 width/height 字段，
    // 否则字段里残留的旧像素会让后端判「字段与目标尺寸冲突」或按旧尺寸出图。
    useEffect(() => {
        if (!engineChannelModel || !onComfyParamsChange) return;
        // 只认明确的像素或比例尺寸；auto 或其它写法保持引擎字段原值（resolveComfyImageSize 对未知值会兜底成 1024x1024，这里先挡掉）。
        const explicitSize = /^\d+\s*x\s*\d+$/i.test(activeSize) || /^\d+(?:\.\d+)?\s*:\s*\d+(?:\.\d+)?$/.test(activeSize);
        const dimensions = explicitSize ? resolveComfyImageSize(activeSize) : null;
        const next = syncEngineDimensionValues(customFields, comfyParamsRef.current, dimensions);
        if (!next || next === comfyParamsRef.current) return;
        comfyParamsRef.current = next;
        onComfyParamsChange(next);
    }, [activeSize, customFields, engineChannelModel, onComfyParamsChange]);

    const panel =
        open && buttonRect ? (
            <ImageSettingsPortal
                buttonRect={buttonRect}
                panelRef={panelRef}
                placement={placement}
                theme={theme}
                config={config}
                onConfigChange={(key, value) => {
                    onConfigChange(key, value);
                    updateConfig(key, value);
                }}
                customFields={customFields}
                customFieldsTitle={workflowFields.length ? undefined : "自定义参数"}
                customFieldValues={comfyParams}
                onCustomFieldChange={onComfyParamsChange ? (id, value) => {
                    const next = { ...(comfyParamsRef.current || {}), [id]: value };
                    comfyParamsRef.current = next;
                    // width / height 是真实像素输入，改完立即同步画布尺寸；
                    // 有这两项时 aspect_ratio 不再代表输出尺寸，不能再拿它覆盖。
                    const dimensionSize = workflowDimensionSize(customFields, next);
                    const ratio = dimensionSize ? undefined : id === aspectField?.id ? String(value).match(/^\s*(\d+\s*:\s*\d+)/)?.[1].replace(/\s/g, "") : undefined;
                    onComfyParamsChange(next, dimensionSize || ratio);
                    if (ratio) updateConfig("size", ratio);
                } : undefined}
                hideStandardImageOptions={hideStandardImageOptions}
                collapseCustomFields={engineChannelModel}
                workflowParamsMissing={workflowParamsMissing}
                workflowParamsBlockedByScenario={workflowParamsBlockedByScenario}
                debugScenario={`${scenario} · ${referenceCount} 张参考图`}
                showRunTarget={hasRunningHubBinding}
                runTarget={runTarget}
                onRunTargetChange={onRunTargetChange}
            />
        ) : null;

    return (
        <>
            <span ref={buttonRef} className="inline-flex min-w-0">
                <Button
                    size="small"
                    type="text"
                    className={buttonClassName || "!h-8 !max-w-[180px] !justify-start !rounded-full !px-2.5"}
                    style={{ background: theme.node.fill, color: theme.node.text }}
                    icon={<Settings2 className="size-3.5" />}
                    aria-expanded={open}
                    aria-label={targetLabel ? t("canvas.nodeActions.parameters") : undefined}
                    onClick={() => updateOpen(!open)}
                >
                    <span className="truncate">
                        {imageQualityLabel(quality)} · {displayedSize} · {t("canvas.controls.images", { count })}
                    </span>
                </Button>
            </span>
            {panel}
        </>
    );
}

function ImageSettingsPortal({
    buttonRect,
    panelRef,
    placement,
    theme,
    config,
    onConfigChange,
    customFields,
    customFieldsTitle,
    customFieldValues,
    onCustomFieldChange,
    hideStandardImageOptions,
    collapseCustomFields,
    workflowParamsMissing,
    workflowParamsBlockedByScenario,
    debugScenario,
    showRunTarget,
    runTarget,
    onRunTargetChange,
}: {
    buttonRect: DOMRect;
    panelRef: RefObject<HTMLDivElement | null>;
    placement: CanvasImageSettingsPopoverProps["placement"];
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    config: AiConfig;
    onConfigChange: CanvasImageSettingsPopoverProps["onConfigChange"];
    customFields?: Parameters<typeof ImageSettingsPanel>[0]["customFields"];
    customFieldsTitle?: Parameters<typeof ImageSettingsPanel>[0]["customFieldsTitle"];
    customFieldValues?: Parameters<typeof ImageSettingsPanel>[0]["customFieldValues"];
    onCustomFieldChange?: Parameters<typeof ImageSettingsPanel>[0]["onCustomFieldChange"];
    hideStandardImageOptions: boolean;
    collapseCustomFields: boolean;
    workflowParamsMissing: boolean;
    workflowParamsBlockedByScenario: boolean;
    debugScenario: string;
    showRunTarget: boolean;
    runTarget: "local" | "cloud" | "hybrid";
    onRunTargetChange?: (value: "local" | "cloud" | "hybrid") => void;
}) {
    const style = {
        position: "fixed",
        zIndex: 1200,
        ...canvasSettingsPosition(buttonRect, { width: window.innerWidth, height: window.innerHeight }, placement),
        boxSizing: "border-box",
        background: theme.toolbar.panel,
        borderRadius: 14,
        boxShadow: "0 12px 36px rgba(28, 25, 23, 0.16)",
        padding: 8,
        overflowY: "auto",
        color: theme.node.text,
    } as const;

    return <CanvasPortal>
        <div ref={panelRef} data-canvas-shortcuts-ignore data-canvas-no-zoom className="canvas-image-settings-popover [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" style={style} onPointerDown={(event) => event.stopPropagation()} onMouseDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
            <ImageSettingsPanel
                config={config}
                onConfigChange={(key, value) => onConfigChange(key, value)}
                theme={theme}
                className="space-y-2"
                compact
                customFields={customFields}
                customFieldsTitle={customFieldsTitle}
                customFieldValues={customFieldValues}
                onCustomFieldChange={onCustomFieldChange}
                hideStandardImageOptions={hideStandardImageOptions}
                collapseCustomFields={collapseCustomFields}
                workflowParamsMissing={workflowParamsMissing}
                workflowParamsBlockedByScenario={workflowParamsBlockedByScenario}
                debugScenario={debugScenario}
                showRunTarget={showRunTarget}
                runTarget={runTarget}
                onRunTargetChange={onRunTargetChange}
            />
        </div></CanvasPortal>;
}
