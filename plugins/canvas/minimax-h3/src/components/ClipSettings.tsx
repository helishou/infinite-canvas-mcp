import { H3_EXPLICIT_WORKFLOW_SIZE, H3_WORKFLOW_RESOLUTION_TIER, savedH3ResolutionTier, h3TierGridSize, isH3AlternateOutputSizeField } from "@basketikun/canvas-agent/drama/video-resolution";
import { estimateH3Dimensions, resolveH3Runtime } from "@basketikun/canvas-agent/plugins/minimax-h3/runtime-params";
import { H3_VIDEO_RATIOS, h3AspectRatioOption } from "@basketikun/canvas-agent/plugins/minimax-h3/node-factory";
import { useDefaultParams } from "../services/h3-defaults";
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import type { CanvasNodeContext, CanvasVideoModelField, CanvasVideoModelSchema } from "@infinite-canvas/plugin-sdk";
import { Input, InputNumber, Select, Switch, Tooltip } from "antd";
import { useH3DropdownOpen } from "../hooks/useH3DropdownOpen";
import { H3_STYLE_TEMPLATES, styleTemplateFromPrompt } from "@basketikun/canvas-agent/plugins/minimax-h3/style-templates";
import { resolveAvailableH3StyleTemplates } from "../services/h3-style-templates";
import type { H3Segment } from "../types";
import { H3VideoOutputParams } from "./H3VideoOutputParams";
import { effectiveH3VideoModel } from "../services/h3-global-settings";
import { H3_DEFAULT_SELECTED_VIDEO_MODEL, segmentsFor } from "../hooks/useH3Segments";
import { h3ModelDimensionFields, h3ModelMayUseOutputSizeFallback, resolveH3FallbackSize, resolveH3WorkflowSizes, scaleH3ShortEdge, type H3OutputSize } from "../services/h3-output-size";
import { h3Label, useH3Locale } from "../h3-locale";

// 画布 H3 只保留「自选视频模型」一条链路：参数全部来自所选模型的工作流字段，
// 原生参数墙（模型/编码器/采样/SLA/二采/修脸/RTX/LoRA/显存/音频驱动）已随链路一起下线。
type Props = { ctx: CanvasNodeContext; metadata: Record<string, unknown>; segment?: H3Segment; patch: (value: Partial<H3Segment>, mergeSizeFields?: boolean) => void; onManageStyleTemplates?: () => void };
type SectionKey = "continuation";
const modeLabels = { t2v: "文生视频", i2v: "图生视频", fl2v: "首尾帧", ref2va: "多参考" } as const;
const NO_STYLE_TEMPLATE_OPTION = "__h3_no_style_template__";
const h3SelectValueStyle: CSSProperties = { display: "block", minWidth: 0, overflow: "hidden", color: "var(--h3-control-text, var(--h3-text))", fontSize: 14, fontWeight: 400, lineHeight: "30px", textOverflow: "ellipsis", whiteSpace: "nowrap" };
const h3SelectStyles = {
    item: h3SelectValueStyle,
    itemContent: h3SelectValueStyle,
    input: { fontSize: 14, lineHeight: "30px" },
    placeholder: { color: "var(--h3-muted)", fontSize: 14, lineHeight: "30px" },
};
const renderH3SelectLabel = ({ label, value }: { label?: ReactNode; value?: string | number }) => <span style={h3SelectValueStyle} title={typeof label === "string" ? label : String(value ?? "")}>{label ?? value}</span>;

function H3Dropdown({ values, value, onChange, placeholder, allowClear = false, format, searchable = false, disabled = false }: { values: Array<string | number>; value?: string | number; onChange: (value: string | number) => void; placeholder?: string; allowClear?: boolean; format?: (value: string | number) => string; searchable?: boolean; disabled?: boolean }) {
    const selected = value === undefined || value === null ? undefined : String(value);
    const options = values.map((item) => ({ value: String(item), label: format ? format(item) : String(item) }));
    const dropdown = useH3DropdownOpen();
    return <span ref={dropdown.rootRef} style={{ display: "block", minWidth: 0 }}><Select className="nfh3-select" size="middle" showSearch={searchable} allowClear={allowClear} disabled={disabled} value={selected} placeholder={placeholder} optionFilterProp="label" options={options} labelRender={renderH3SelectLabel} styles={h3SelectStyles} open={dropdown.open} onOpenChange={dropdown.onOpenChange} onChange={(v) => { onChange(v as string); }} onMouseDown={(event) => event.stopPropagation()} style={{ width: "100%" }} popupMatchSelectWidth={false} /></span>;
}

export function ClipSettings({ ctx, metadata, segment: inputSegment, patch: savePatch, onManageStyleTemplates }: Props) {
    const raw = (Array.isArray(metadata.segments) ? metadata.segments as Array<Record<string, unknown>> : []).find(item => item.id === inputSegment?.id) || inputSegment || {};
    const defaults = useDefaultParams();
    const styleTemplates = resolveAvailableH3StyleTemplates(defaults);
    const resolved = resolveH3Runtime(raw as Record<string, unknown>, {}, metadata, defaults);
    const model = inputSegment ? effectiveH3VideoModel(raw as H3Segment, metadata, defaults) : "";
    const segment = inputSegment ? { ...inputSegment, ...resolved.params, videoSteps: resolved.params.steps, selectedVideoModel: model, selectedVideoModelEnabled: true } as H3Segment : undefined;
    // 制作台绑定的正式 Clip：时长由制作稿 Shot 时长求和派生，不是可编辑配置（canvas-contracts.md:96）。
    // 画布侧禁止手改 duration，避免与源稿分叉；普通手工 Clip 不受限制。
    const projection = (segment?.productionClipProjection || raw.productionClipProjection) as Record<string, unknown> | undefined;
    const durationLocked = typeof projection?.targetId === "string" && Boolean(projection.targetId);
    const patch = savePatch;
    const preferredCount = selectedVideoWorkflowReferenceCount(segment);
    const savedClips = new Map((Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : []).map(clip => [clip.id, clip]));
    const targets = metadata.h3SettingsScope === "global" ? segmentsFor(metadata).map(clip => {
        const saved = savedClips.get(clip.id) || clip;
        return { model: effectiveH3VideoModel(saved, metadata, defaults), references: selectedVideoWorkflowReferenceCount(clip) };
    }) : [];
    const queries = [[model, preferredCount], ...targets.map(target => [target.model, target.references])];
    const modelQuery = segment?.selectedVideoModelEnabled !== true || !model ? "" : JSON.stringify(
        [...new Map(queries.map(entry => [JSON.stringify(entry), entry])).values()]);

    const [modelDetails, setModelDetails] = useState<{ query: string; schemas: Array<CanvasVideoModelSchema | undefined>; error?: string }>();
    const locale = useH3Locale();
    useEffect(() => {
        if (!modelQuery) return;
        let active = true;
        const queries = JSON.parse(modelQuery) as Array<[string, number]>;
        void Promise.allSettled(queries.map(([name, count]) => ctx.ai.describeVideoModel(name, count))).then(results => {
            if (!active) return;
            setModelDetails({ query: modelQuery, schemas: results.map(result => result.status === "fulfilled" ? result.value : undefined),
                ...(results[0]?.status === "rejected" ? { error: String(results[0].reason) } : {}) });
        });
        return () => { active = false; };
    }, [ctx.ai, modelQuery]);
    const modelDetailsCurrent = modelDetails?.query === modelQuery ? modelDetails : undefined;
    const selectedVideoModelSchema = modelDetailsCurrent?.schemas[0];
    const selectedVideoModelLoading = Boolean(modelQuery && !modelDetailsCurrent);
    const selectedVideoModelError = modelDetailsCurrent?.error;
    if (!segment) return null;
    const mode = (segment.taskMode || segment.mode || "ref2va") as keyof typeof modeLabels;
    const styleTemplateId = segment.styleTemplateId === undefined
        ? styleTemplateFromPrompt(String(segment.prompt || ""), mode, defaults.styleTemplates)
        : segment.styleTemplateId;
    const styleTemplateOptions = [
        NO_STYLE_TEMPLATE_OPTION,
        ...styleTemplates.map((template) => template.id),
        ...(styleTemplateId && !styleTemplates.some((template) => template.id === styleTemplateId) ? [String(styleTemplateId)] : []),
    ];
    const styleTemplateValue = styleTemplateId == null ? NO_STYLE_TEMPLATE_OPTION : String(styleTemplateId);
    const styleTemplateLabel = (value: string | number) => value === NO_STYLE_TEMPLATE_OPTION
        ? "不加模板"
        : styleTemplates.find((template) => template.id === value)?.label || H3_STYLE_TEMPLATES.find((template) => template.id === value)?.label || String(value);
    const selectStyleTemplate = (value: string | number) => patch({ styleTemplateId: value === NO_STYLE_TEMPLATE_OPTION ? null : String(value) });
    const expanded = (metadata.nanFengExpandedSections as Record<string, boolean> | undefined) || {};
    const setOpen = (key: SectionKey) => ctx.updateMetadata({ nanFengExpandedSections: { ...expanded, [key]: expanded[key] !== true } });
    const field = { width: "100%" } as const;
    const hintMark = (hint: string) => <Tooltip title={hint}><span className="nfh3-hint-mark" aria-label={hint} role="img">?</span></Tooltip>;
    const control = (label: string, value: ReactNode, wide = false, hint?: string) => <label key={`nfh3-ctl-${label}`} className={`nfh3-control${wide ? " wide" : ""}`} data-control={label}><span>{label}{hint ? hintMark(hint) : null}</span>{value}</label>;
    const selectedModelSchemaKey = selectedVideoModelSchema?.kind === "direct"
        ? `direct:${String(segment.selectedVideoModel || "")}`
        : selectedVideoModelSchema?.workflow ? `${String(segment.selectedVideoModel || "")}::${selectedVideoModelSchema.workflow}` : "";
    const allSelectedModelValues = segment.selectedVideoModelFieldValues || {};
    const savedTier = savedH3ResolutionTier(allSelectedModelValues, model);
    // Size edits in Canvas replace the same saved Studio tier; unrelated parameters do not.
    const withoutTier = () => {
        const result = { ...allSelectedModelValues };
        if (result[model] && Object.hasOwn(result[model], H3_WORKFLOW_RESOLUTION_TIER)) {
            const fields = { ...result[model] };
            delete fields[H3_WORKFLOW_RESOLUTION_TIER];
            result[model] = fields;
        }
        return result;
    };
    const selectedModelValues = selectedModelSchemaKey
        ? allSelectedModelValues[selectedModelSchemaKey] ?? allSelectedModelValues[String(selectedVideoModelSchema?.workflow || "")] ?? allSelectedModelValues[model] ?? {}
        : {};
    const selectedModelFields = (selectedVideoModelSchema?.fields || []).filter((item) =>
        !item.isPrompt && item.id.toLowerCase() !== "prompt" && !["image", "video", "audio"].includes(item.type));
    const defaultSelectedModelFieldValue = (item: CanvasVideoModelField) => {
        if (durationLocked && ["duration", "seconds"].includes(item.id)) return segment.duration;
        if (savedTier === null && (item.id === dimensionFields?.width.id || item.id === dimensionFields?.height.id))
            return selectedVideoModelSchema?.defaultValues?.[item.id] ?? item.default;
        if (Object.prototype.hasOwnProperty.call(selectedModelValues, item.id)) return selectedModelValues[item.id];
        if (["duration", "seconds"].includes(item.id)) return segment.duration ?? selectedVideoModelSchema?.defaultValues?.[item.id] ?? item.default;
        if (["mode", "taskMode"].includes(item.id)) return segment.taskMode || segment.mode || item.default;
        return selectedVideoModelSchema?.defaultValues?.[item.id] ?? item.default;
    };
    const patchSelectedModelField = (item: CanvasVideoModelField, value: unknown) => {
        const next = { ...selectedModelValues, [item.id]: value };
        const sizeEdit = isH3AlternateOutputSizeField(item) || [dimensionFields?.width.id, dimensionFields?.height.id].includes(item.id);
        if (sizeEdit) { delete next[H3_EXPLICIT_WORKFLOW_SIZE]; delete next[H3_WORKFLOW_RESOLUTION_TIER]; }
        patch({
            selectedVideoModelFieldValues: { ...(sizeEdit ? withoutTier() : allSelectedModelValues), [selectedModelSchemaKey]: next },
            ...(!durationLocked && ["duration", "seconds"].includes(item.id) && Number.isFinite(Number(value)) ? { duration: Number(value) } : {}),
        });
    };
    const renderSelectedModelField = (item: CanvasVideoModelField) => {
        const value = defaultSelectedModelFieldValue(item);
        const label = `${item.name || item.id}${item.required ? " *" : ""}`;
        const durationFieldLocked = durationLocked && ["duration", "seconds"].includes(item.id);
        if (item.type === "boolean") return control(label, <Switch disabled={durationFieldLocked} checked={value === true || String(value).toLowerCase() === "true"} onChange={(next) => patchSelectedModelField(item, next)} />);
        if (item.type === "number" || item.type === "slider") return control(label, <InputNumber disabled={durationFieldLocked} style={field} min={item.min} max={item.max} step={item.step || (item.type === "slider" ? 0.01 : 1)} value={value !== undefined && value !== null && value !== "" && Number.isFinite(Number(value)) ? Number(value) : undefined} onChange={(next) => patchSelectedModelField(item, next ?? "")} />);
        if (item.type === "dropdown" && item.options?.length) return control(label, <H3Dropdown values={item.options} value={value === undefined || value === null ? undefined : String(value)} onChange={(next) => patchSelectedModelField(item, String(next))} allowClear placeholder={label} searchable disabled={durationFieldLocked} />);
        return control(label, <Input disabled={durationFieldLocked} value={value === undefined || value === null ? "" : String(value)} placeholder={item.default === undefined ? label : String(item.default)} onChange={(event) => patchSelectedModelField(item, event.target.value)} />);
    };
    // Prefer the selected workflow's real fields. A provider-owned enum stays in its own field;
    // pretending it accepts arbitrary dimensions can submit a size it cannot generate.
    const dimensionFields = h3ModelDimensionFields(selectedVideoModelSchema);
    const secondsField = selectedModelFields.find(item => item.id === selectedVideoModelSchema?.presetFieldIds?.seconds);
    const advancedModelFields = selectedModelFields.filter(item => item.id !== dimensionFields?.width.id && item.id !== dimensionFields?.height.id && item.id !== secondsField?.id);
    const numFieldValue = (item?: CanvasVideoModelField) => {
        if (!item) return undefined;
        const value = defaultSelectedModelFieldValue(item);
        return value !== undefined && value !== null && value !== "" && Number.isFinite(Number(value)) ? Number(value) : undefined;
    };
    const nodeAspect = h3AspectRatioOption(segment.aspectRatio);
    const nodeSize = estimateH3Dimensions({ aspectRatio: nodeAspect, megapixels: segment.megapixels });
    const mayFallback = h3ModelMayUseOutputSizeFallback(selectedVideoModelSchema, H3_DEFAULT_SELECTED_VIDEO_MODEL);
    const sizeEditable = Boolean(dimensionFields || (mayFallback && nodeSize));
    const sameFallbackModel = (schema?: CanvasVideoModelSchema) => h3ModelMayUseOutputSizeFallback(schema, H3_DEFAULT_SELECTED_VIDEO_MODEL);
    const schemas = modelDetailsCurrent?.schemas || [];
    const compatibleBatch = schemas.length > 0 && (dimensionFields
        ? schemas.every(schema => h3ModelDimensionFields(schema) && schema?.workflow)
        : schemas.every(sameFallbackModel));
    const tierGrid = savedTier ? h3TierGridSize(savedTier, nodeAspect) : null;
    const verifiedTierSize = tierGrid && dimensionFields
        ? resolveH3WorkflowSizes(schemas, tierGrid, undefined, nodeAspect, "quality")?.actual : undefined;
    const presetWidth = savedTier ? verifiedTierSize?.width : numFieldValue(dimensionFields?.width) ?? nodeSize?.width;
    const presetHeight = savedTier ? verifiedTierSize?.height : numFieldValue(dimensionFields?.height) ?? nodeSize?.height;

    const planSize = (size: H3OutputSize, kind: "quality" | "ratio" | "exact") => {
        if (!compatibleBatch || !sizeEditable) return null;
        if (dimensionFields) {
            const current = presetWidth && presetHeight ? { width: presetWidth, height: presetHeight } : undefined;
            return resolveH3WorkflowSizes(schemas, size, current, nodeAspect, kind);
        }
        if (!Number.isSafeInteger(size.width) || !Number.isSafeInteger(size.height) || size.width < 1 || size.height < 1) return null;
        const requestedRatio = size.width / size.height;
        const aspect = kind === "quality" && nodeAspect ? nodeAspect : Object.keys(H3_VIDEO_RATIOS).reduce((best, name) => {
            const error = (key: string) => Math.abs(Math.log(requestedRatio / (H3_VIDEO_RATIOS[key][0] / H3_VIDEO_RATIOS[key][1])));
            return error(name) < error(best) ? name : best;
        });
        const [rw, rh] = H3_VIDEO_RATIOS[aspect];
        // Scale by the saved aspect, not an already grid-rounded example of that aspect.
        const desired = kind === "exact" ? size : scaleH3ShortEdge({ width: rw, height: rh }, Math.min(size.width, size.height));
        const actual = resolveH3FallbackSize(desired, aspect);
        return actual ? { actual, fallback: { aspectRatio: actual.aspectRatio, megapixels: actual.megapixels } } : null;
    };
    const writePresetSize = async (size: H3OutputSize, kind: "quality" | "ratio" | "exact") => {
        const plan = planSize(size, kind);
        if (!plan) throw new Error("当前工作流不支持该尺寸");
        if ("fallback" in plan) patch({ ...plan.fallback, selectedVideoModelFieldValues: withoutTier() });
        else {
            if (metadata.h3SettingsScope === "global") patch({ selectedVideoModelFieldValues: plan.modelFields }, true);
            else patch({
                ...(!resolved.params.selectedVideoModel || !resolved.params.selectedVideoModelEnabled ? { selectedVideoModel: model, selectedVideoModelEnabled: true } : {}),
                selectedVideoModelFieldValues: { ...withoutTier(), [selectedModelSchemaKey]: { ...selectedModelValues, ...plan.modelFields[selectedModelSchemaKey] } },
            });
        }
        await ctx.flush?.();
    };
    // 秒数：标准 seconds 经引擎 durationTarget 注入帧；H3 段的权威时长是 segment.duration。
    // 帧数字段是派生落点（引擎会从 seconds 重算并摘掉它），不写入，避免把秒数误当帧数存进去。
    const presetSeconds = segment.duration != null && Number(segment.duration) > 0 ? Number(segment.duration) : (numFieldValue(secondsField) ?? 6);
    const writePresetSeconds = (seconds: number) => { if (!durationLocked) patch({ duration: seconds }); };
    // 秒数独立渲染；清晰度只显示真实模型路径。
    // 制作台绑定的正式 Clip 时长由源稿派生，隐藏秒数入口，避免与源稿分叉。
    const standardPresetsPanel = <H3VideoOutputParams
        key={`${segment.id}:${model}`}
        width={presetWidth}
        height={presetHeight}
        seconds={presetSeconds}
        secondsMax={15}
        showSize={sizeEditable && compatibleBatch && (!savedTier || Boolean(verifiedTierSize))}
        applyCurrentToAll={metadata.h3SettingsScope === "global"}
        resolveSize={(size, kind) => planSize(size, kind)?.actual ?? null}
        showSeconds={!durationLocked}
        onSize={writePresetSize}
        onSeconds={(seconds) => writePresetSeconds(seconds)}
    />;
    const selectedVideoModelPanel = <section className="nfh3-section nfh3-selected-model-parameters" data-section="selected-model-parameters">
        <div className="nfh3-section-head"><b>{h3Label(locale, "selectedVideoModelParameters")}</b><small>{String(segment.selectedVideoModel || "")}</small></div>
        <div className="nfh3-section-body">
            {savedTier ? <div className="nfh3-hint">{savedTier} · {verifiedTierSize ? `${verifiedTierSize.width}×${verifiedTierSize.height}` : "已保存档位，实际尺寸待生成前核对"}</div> : null}
            {selectedVideoModelLoading ? <div className="nfh3-hint">{h3Label(locale, "selectedVideoModelLoading")}</div> : null}
            {selectedVideoModelError ? <div className="nfh3-hint" role="alert">{selectedVideoModelError}</div> : null}
            {selectedVideoModelSchema?.error ? <div className="nfh3-hint" role="alert">{h3Label(locale, "selectedVideoModelModeWarning")} {selectedVideoModelSchema.error}</div> : null}
            <div className="nfh3-control-grid">
                {control("视觉风格模板", <H3Dropdown values={styleTemplateOptions} value={styleTemplateValue} onChange={selectStyleTemplate} format={styleTemplateLabel} placeholder="选择模板" searchable />, true)}
            </div>
            {!selectedVideoModelLoading && !selectedVideoModelError && selectedVideoModelSchema && !selectedModelFields.length ? <div className="nfh3-hint">{h3Label(locale, "selectedVideoModelNoFields")}</div> : null}
            {sizeEditable && !compatibleBatch && !selectedVideoModelLoading ? <div className="nfh3-hint" role="status">{locale === "en-US" ? "Some Clips use a different size control. Set their output sizes in Current Clip mode." : "部分 Clip 使用不同的尺寸参数，请切换到当前 Clip 分别设置。"}</div> : null}
            {mayFallback && sizeEditable && compatibleBatch ? <div className="nfh3-hint">{locale === "en-US" ? "H3 aligns these presets to its output grid. Exact size shows the aligned output request." : "回退模式按 H3 网格对齐，精确尺寸显示对齐后的请求宽高。"}</div> : null}
            {standardPresetsPanel}
            {advancedModelFields.length ? <div className="nfh3-control-grid">{advancedModelFields.map((item) => <div key={item.id} className="nfh3-dynamic-model-field">{renderSelectedModelField(item)}</div>)}</div> : null}
        </div>
    </section>;
    const section = (key: SectionKey, title: string, summary: ReactNode, content: ReactNode) => <section key={`nfh3-sec-${key}`} className="nfh3-section" data-section={key}><button type="button" className="nfh3-section-head" onClick={() => setOpen(key)}><span className={`nfh3-chevron${expanded[key] === true ? " is-open" : ""}`} aria-hidden="true" /><b>{title}</b><small>{summary}</small></button>{expanded[key] === true ? <div className="nfh3-section-body">{content}</div> : null}</section>;
    const enabledSummary = (text: string) => <span className="nfh3-enabled-summary">{text}</span>;
    // 续段衔接与视频参数分开：衔接开关不是画幅参数，混排会让人误以为它们是画质选项。
    const continuationSection = section("continuation", "续段衔接", segment.tailFrameContinuation ? enabledSummary("尾帧参考") : segment.videoContinuation ? enabledSummary("视频续写") : "均关闭", <div className="nfh3-control-grid">
        {control("尾帧参考（传给下一段）", <Switch checked={segment.tailFrameContinuation === true} onChange={(checked) => patch({ tailFrameContinuation: checked, ...(checked ? { motionContextEnabled: false, videoContinuation: false } : {}) })} />, false, "新建边界默认开启。目标 Clip 有明确首帧分镜图时关闭；否则下一段运行时截取本段尾帧并追加到图片参考末尾，作为下一段状态基准。")}
        {control("视频续写到下一段（像素/音频引导）", <Switch checked={segment.videoContinuation === true} onChange={(checked) => patch({ videoContinuation: checked, ...(checked ? { tailFrameContinuation: false, motionContextEnabled: false } : {}) })} />, false, "使用上一段成片的像素帧与音频做引导（原无限流原生续段分支），与原流程完全一致的接缝。与尾帧参考、Motion Context 互斥；下一段运行时必须有上一段成片。")}
    </div>);
    return <div className="nfh3-settings">
        {resolved.parameterIssues.length ? <div className="nfh3-hint" role="alert">{resolved.parameterIssues.join("；")}</div> : null}
        <div className="nfh3-mode-grid">{(Object.keys(modeLabels) as Array<keyof typeof modeLabels>).map((key) => <button key={key} type="button" data-mode={key} className={mode === key ? "active" : ""} onClick={() => patch({ mode: key, taskMode: key })}><b>{modeLabels[key]}</b></button>)}</div>
        <div style={{ display: "flex", justifyContent: "flex-end", marginTop: -6 }}><button type="button" className="nfh3-inline-button" onClick={onManageStyleTemplates}>管理视觉风格模板</button></div>
        {selectedVideoModelPanel}
        {continuationSection}
    </div>;
}

function selectedVideoWorkflowReferenceCount(segment?: H3Segment) {
    const mode = String(segment?.taskMode || segment?.mode || "ref2va").toLowerCase();
    if (mode === "t2v" || mode === "t2va") return 0;
    if (mode === "i2v" || mode === "i2va") return 1;
    if (mode === "fl2v" || mode === "fl2va") return 2;
    const bindings = Array.isArray(segment?.referenceBindings) ? segment.referenceBindings.filter((item) => item.enabled !== false).length : 0;
    const items = Array.isArray(segment?.refItems) ? segment.refItems.filter((item) => item.enabled !== false).length : 0;
    return Math.max(1, bindings, items);
}
