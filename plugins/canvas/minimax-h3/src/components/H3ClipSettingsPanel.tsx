import { h3ClipNumber } from "../services/h3-data";
import { useRef, useState } from "@infinite-canvas/plugin-sdk";
import type { CanvasNodeContext } from "@infinite-canvas/plugin-sdk";
import { Button, Input, message, Modal, Radio, Select } from "antd";
import type { H3Segment } from "../types";
import { createH3Id } from "../services/h3-id";
import { exportH3Settings, importH3Settings } from "../services/h3-segment-utils";
import { useDefaultParams, writeDefaultParams } from "../services/h3-defaults";
import { h3MotionGroup, resolveH3Runtime } from "@basketikun/canvas-agent/plugins/minimax-h3/runtime-params";
import { clipRuntimeState } from "../services/h3-clip-runtime";
import { cancelActiveH3Task } from "../services/h3-run-control";
import type { H3DefaultLayout } from "../services/h3-defaults";
import { ClipSettings } from "./ClipSettings";
import { useH3DropdownOpen } from "../hooks/useH3DropdownOpen";
import { H3Icon } from "./H3Icon";
import { requestH3Run, resolveH3PaneSizes } from "./H3WorkbenchPrimitives";
import { h3Label, useH3Locale } from "../h3-locale";
import { formalContinuationBoundaryUpdates } from "../services/h3-global-settings";
import { H3_STYLE_TEMPLATES, type H3StyleTemplate } from "@basketikun/canvas-agent/plugins/minimax-h3/style-templates";
import { resolveAvailableH3StyleTemplates } from "../services/h3-style-templates";

type Props = { ctx: CanvasNodeContext; metadata: Record<string, unknown>; selected?: H3Segment; submitting?: boolean; patchSelected: (patch: Partial<H3Segment>) => void; patchAllSettings: (patch: Partial<H3Segment>, formalBoundaryValues?: Array<{ segmentId: string; tailFrameContinuation: boolean; motionContextEnabled: boolean; videoContinuation?: boolean }>, mergeSizeFields?: boolean) => void };

function H3RunActionButtons({ ctx, selected, runtimeTaskId, busy, stuck, canCancel, canResetAndRun, locale }: { ctx: CanvasNodeContext; selected?: H3Segment; runtimeTaskId: string; busy: boolean; stuck: boolean; canCancel: boolean; canResetAndRun: boolean; locale: ReturnType<typeof useH3Locale> }) {
    const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
    const cancelInFlight = useRef(new Set<string>());
    const cancelBusy = pending.has(runtimeTaskId);
    const cancelRun = async () => {
        if (cancelInFlight.current.has(runtimeTaskId) || !runtimeTaskId || !selected?.id) return;
        cancelInFlight.current.add(runtimeTaskId);
        setPending(new Set(cancelInFlight.current));
        const messageKey = `h3-cancel:${runtimeTaskId}`;
        message.loading({ key: messageKey, content: h3Label(locale, "cancellingGeneration"), duration: 0 });
        try {
            const cancelled = await cancelActiveH3Task(runtimeTaskId,
                (id) => ctx.ai.getCanvasH3TaskStatus(id), (id) => ctx.ai.cancelCanvasH3Task(id, { nodeId: ctx.node.id, segmentId: selected.id, childTaskId: String(selected.runtimeTaskId || "") }));
            if (cancelled === "binding_released") message.info({ key: messageKey, content: h3Label(locale, "generationBindingReleased") });
            else if (cancelled) message.success({ key: messageKey, content: h3Label(locale, "generationCancelled") });
            else message.info({ key: messageKey, content: h3Label(locale, "generationAlreadyFinished") });
        } catch (error) {
            message.error({ key: messageKey, content: error instanceof Error ? error.message : String(error) });
        } finally {
            cancelInFlight.current.delete(runtimeTaskId);
            setPending(new Set(cancelInFlight.current));
        }
    };
    return <>
        {busy ? <button type="button" className="minimax-reset" style={{ gridColumn: "1 / -1" }} disabled={cancelBusy || !canCancel} title={canCancel ? h3Label(locale, "cancelScopeHint") : "正在创建后台任务，任务创建后即可取消"} onClick={() => void cancelRun()}><H3Icon name="close" /> {h3Label(locale, cancelBusy ? "cancellingGeneration" : "cancelGeneration")}</button> : null}
        <button type="button" disabled={cancelBusy || !canResetAndRun} className={busy || stuck ? "minimax-reset" : "minimax-run"} onClick={() => { ctx.openPanel(); if (busy) { ctx.emit("minimax-h3:reset-and-run", { nodeId: ctx.node.id, all: false, segmentId: selected?.id || "" }); return; } requestH3Run(ctx, false, Boolean(selected?.result)); }}><H3Icon name={busy || stuck ? "restore" : "sparkles"} /> {busy || stuck ? "重置并重新生成" : selected?.result ? "重新生成当前 Clip" : "生成当前 Clip"}</button>
        <button type="button" disabled={cancelBusy || !canResetAndRun} className={busy ? "minimax-reset" : "minimax-run-all"} onClick={() => { ctx.openPanel(); if (busy) { ctx.emit("minimax-h3:reset-and-run", { nodeId: ctx.node.id, all: true, segmentId: selected?.id || "" }); return; } requestH3Run(ctx, true, Boolean(selected?.result), selected?.id); }}><H3Icon name={busy ? "restore" : "forward"} /> {busy ? "重置并重新运行" : "运行当前及后续"}</button>
    </>;
}

export function H3ClipSettingsPanel({ ctx, metadata, selected, submitting = false, patchSelected, patchAllSettings }: Props) {
    const globalScope = metadata.h3SettingsScope === "global";
    const patchSettings = globalScope ? patchAllSettings : patchSelected;
    const continuationSaveInFlight = useRef(false);
    const patchClipSettings = (patch: Partial<H3Segment>, mergeSizeFields = false) => {
        if (globalScope && mergeSizeFields) { patchAllSettings(patch, undefined, true); return; }
        const editsContinuation = Object.hasOwn(patch, "tailFrameContinuation") || Object.hasOwn(patch, "motionContextEnabled") || Object.hasOwn(patch, "videoContinuation");
        if (globalScope && editsContinuation) {
            if (continuationSaveInFlight.current) return;
            const clips = Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : [];
            const { boundaries, projectedValues } = formalContinuationBoundaryUpdates(clips, patch);
            if (boundaries.length && !ctx.production?.setContinuationBoundaries) {
                message.error("正式制作 Clip 的全局续段衔接需要制作台连接，未修改参数。");
                return;
            }
            continuationSaveInFlight.current = true;
            void (async () => {
                try {
                    if (boundaries.length) {
                        const result = await ctx.production!.setContinuationBoundaries({ nodeId: ctx.node.id, boundaries });
                        if (!result.sourceSaved) throw new Error("制作台未保存全局续段衔接设置。");
                    }
                    patchAllSettings(patch, projectedValues);
                    await ctx.flush();
                } catch (error) { message.error(error instanceof Error ? error.message : String(error)); }
                finally { continuationSaveInFlight.current = false; }
            })();
            return;
        }
        const targetId = String((selected as any)?.productionClipProjection?.targetId || "");
        if (!globalScope && editsContinuation && targetId) {
            const setBoundary = ctx.production?.setContinuationBoundary;
            if (!setBoundary) { message.error("正式制作 Clip 的续段衔接需要制作台连接，未修改参数。"); return; }
            const tailFrameContinuation = Object.hasOwn(patch, "tailFrameContinuation") ? patch.tailFrameContinuation === true : selected?.tailFrameContinuation === true;
            const motionContextEnabled = Object.hasOwn(patch, "motionContextEnabled") ? patch.motionContextEnabled === true : selected?.motionContextEnabled === true;
            // videoContinuation 必须显式传给制作台：漏传会被后端按缺省写成 false，
            // 表现为开关点击后永远弹回关闭（2026-11-08 修复）。
            const videoContinuation = Object.hasOwn(patch, "videoContinuation") ? patch.videoContinuation === true : selected?.videoContinuation === true;
            // 画布侧先落（放开后正式 Clip 也接受续接编辑），再写回制作稿边界：
            // 两侧保存同一组三选一开关，任一侧修改后另一侧刷新即读到同值。
            patchSettings(patch);
            void setBoundary({ nodeId: ctx.node.id, segmentId: String(selected?.id || ""), tailFrameContinuation, motionContextEnabled, videoContinuation })
                .then(result => { if (!result.sourceSaved) message.error("制作台未保存续段衔接设置。"); })
                .catch(error => message.error(error instanceof Error ? error.message : String(error)));
            return;
        }
        patchSettings(patch);
    };
    const locale = useH3Locale();
    const videoModels = ctx.ai.listModels("video");
    const defaults = useDefaultParams();
    const savedSelected = (Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : []).find(segment => segment.id === selected?.id) || selected;
    const resolved = savedSelected ? resolveH3Runtime(savedSelected as unknown as Record<string, unknown>, {}, metadata, defaults) : null;
    const effectiveVideoModel = resolved?.params || {};
    const effectiveSegment = selected ? { ...selected, ...effectiveVideoModel, videoSteps: effectiveVideoModel.steps } as H3Segment : undefined;
    const clips = Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : [];
    const selectedIndex = clips.findIndex(clip => clip.id === selected?.id);
    const motionGroup = h3MotionGroup(clips.length, selectedIndex, (index) => resolveH3Runtime(clips[index] as unknown as Record<string, unknown>, {}, metadata, defaults).params.motionContextEnabled === true);
    const selectedVideoModelEnabled = effectiveVideoModel.selectedVideoModelEnabled === true;
    const selectedVideoModel = String(effectiveVideoModel.selectedVideoModel || "");
    const executionMode = ["auto", "local", "runninghub"].includes(String(effectiveVideoModel.minimaxEngine)) ? String(effectiveVideoModel.minimaxEngine) : "local";
    const modelDropdown = useH3DropdownOpen();
    // 按钮 busy 只反映 H3 生成（ComfyUI 任务）状态：必须同时满足
    // 「runtimeTaskId 存在」且「status 处于运行态(queued/loading)」。
    // 仅看 runtimeTaskId 不够：任务成功后 runtimeTaskId 若未及时清空（历史节点、
    // 刷新恢复等路径），残留的 taskId 会让按钮卡在"取消生成"，用户点一下反而去
    // cancel 一个已终态(success)的任务而报错。加 status 守卫后，只要任务已结束
    // （success/error/cancelled/idle），按钮一律回归初始态"生成当前 Clip"。
    const state = clipRuntimeState(selected);
    const status = state.status;
    const runtimeTaskId = state.taskId;
    // busy 只认生成状态位：status 处于 queued/loading 即视为忙碌。
    // 绝不能把 runtimeTaskId 作为 busy 的先决条件——否则「status 卡在 loading 但
    // runtimeTaskId 为空」(父任务创建前请求中断或历史状态残留) 时 busy 反为假，
    // 按钮显示“生成当前 Clip”，但 requestH3Run 的 status
    // 守卫会静默吞掉点击，表现成“点不了生成按钮”。原注释担心的“任务成功后残留 taskId
    // 让按钮卡在取消”不会发生：成功时 status 已是 success，busy 本就为假。
    const taskBusy = ["queued", "loading"].includes(status);
    const busy = taskBusy || submitting;
    const confirmationEnabled = selected?.latentUpscaleEnabled === true ? selected.latentUpscaleConfirmationMode === true : selected?.faceRefineEnabled === true && selected.confirmationMode === true;
    const awaitingConfirmation = status === "awaiting_confirmation" && selected?.firstPassReady === true && String(selected.status || "") === "awaiting_confirmation";
    // stuck = 处于运行态却拿不到真实后端任务 id（任务失联 / 日志丢失 / 刷新后轮询无法恢复）。
    // 此时 cancel 后端无意义，应直接清状态回 idle 让用户重新点生成（见下方 onClick 的 stuck 分支）。
    const stuck = taskBusy && !runtimeTaskId;
    const canCancel = taskBusy && Boolean(runtimeTaskId);
    const canResetAndRun = !submitting || taskBusy && Boolean(runtimeTaskId);
    const fileRef = useRef<HTMLInputElement | null>(null);
    const [transferMessage, setTransferMessage] = useState("");
    const [decisionBusy, setDecisionBusy] = useState(false);
    const [stylesOpen, setStylesOpen] = useState(false);
    const [styleDraft, setStyleDraft] = useState<H3StyleTemplate | null>(null);
    const styleTemplates = resolveAvailableH3StyleTemplates(defaults);
    const saveStyleTemplates = async (next: H3StyleTemplate[]) => {
        const current = await ctx.h3Defaults.get();
        const committed = await ctx.h3Defaults.set({ ...current, styleTemplates: next });
        writeDefaultParams(committed);
    };
    const editStyle = (template: H3StyleTemplate) => setStyleDraft({ ...template });
    const removeStyle = async (id: string) => {
        try {
            const current = await ctx.h3Defaults.get();
            const stored = Array.isArray(current.styleTemplates) ? current.styleTemplates as H3StyleTemplate[] : [];
            const deleted = new Set(Array.isArray(current.deletedStyleTemplateIds) ? current.deletedStyleTemplateIds.filter((item): item is string => typeof item === "string") : []);
            if (H3_STYLE_TEMPLATES.some(item => item.id === id)) deleted.add(id);
            const committed = await ctx.h3Defaults.set({
                ...current,
                styleTemplates: stored.filter(item => item.id !== id),
                deletedStyleTemplateIds: [...deleted],
                ...(current.styleTemplateId === id ? { styleTemplateId: null } : {}),
            });
            writeDefaultParams(committed);
            setStyleDraft(null);
        } catch (error) { message.error(error instanceof Error ? error.message : "删除风格模板失败"); }
    };
    const commitStyle = async () => {
        if (!styleDraft?.label.trim() || !styleDraft.text.trim()) { message.warning("请填写模板名称和风格提示词"); return; }
        const stored = Array.isArray(defaults.styleTemplates) ? defaults.styleTemplates as H3StyleTemplate[] : [];
        const next = [...stored.filter(item => item.id !== styleDraft.id), { ...styleDraft, label: styleDraft.label.trim(), text: styleDraft.text.trim() }];
        try { await saveStyleTemplates(next); setStyleDraft(null); message.success("视觉风格模板已保存"); }
        catch (error) { message.error(error instanceof Error ? error.message : "保存风格模板失败"); }
    };
    const resolveConfirmation = async (action: "confirm" | "keep_first_pass" | "discard") => {
        if (decisionBusy) return;
        if (!runtimeTaskId || !selected?.id || !selected.firstPassFingerprint) { setTransferMessage("缺少待确认任务或一采快照，请刷新后重试"); return; }
        setDecisionBusy(true);
        try {
            const task = await ctx.ai.getCanvasH3Task(runtimeTaskId);
            const confirmation = task.result?.confirmation;
            if (task.status !== "awaiting_confirmation" || confirmation?.pending[0]?.segmentId !== selected.id || confirmation.pending[0].firstPassFingerprint !== selected.firstPassFingerprint) throw new Error("待确认的一采已变化，请刷新后重试");
            await ctx.ai.resolveH3Confirmation({
                taskId: runtimeTaskId, action, segmentId: selected.id, expectedRevision: confirmation.revision,
                ...(action === "confirm" ? { postpassParams: exportH3Settings(selected).settings as Record<string, unknown> } : {}),
            });
            setTransferMessage(action === "confirm" ? "已恢复二采" : action === "keep_first_pass" ? "已保留一采" : "已放弃本次任务");
        } catch (error) { setTransferMessage(error instanceof Error ? error.message : String(error)); }
        finally { setDecisionBusy(false); }
    };
    const downloadSettings = () => {
        const blob = new Blob([JSON.stringify(exportH3Settings(effectiveSegment), null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = "minimax-h3-settings.json";
        anchor.click();
        URL.revokeObjectURL(url);
        setTransferMessage("已导出");
    };
    const readSettings = async (file: File) => {
        try {
            const patch = importH3Settings(JSON.parse(await file.text()));
            if (!patch || !Object.keys(patch).length) throw new Error("参数文件格式不正确");
            setTransferMessage("正在保存导入参数");
            patchSettings(patch);
            await ctx.flush();
            setTransferMessage(globalScope ? "已导入到所有 Clip" : "已导入当前 Clip");
        } catch (error) {
            setTransferMessage(error instanceof Error ? error.message : "导入失败");
        }
    };
    const saveAsDefault = async () => {
        try {
            setTransferMessage("正在保存默认参数");
            await ctx.flush();
            const node = ctx.getNode(ctx.node.id) || ctx.node;
            const currentMetadata = node.metadata || {};
            const saved = (Array.isArray(currentMetadata.segments) ? currentMetadata.segments as H3Segment[] : []).find(segment => segment.id === selected?.id);
            if (selected && !saved) throw new Error("目标 Clip 已不存在，未保存默认参数");
            const runtime = saved ? resolveH3Runtime(saved as unknown as Record<string, unknown>, {}, currentMetadata, await ctx.h3Defaults.get()) : null;
            if (runtime?.parameterIssues.length) throw new Error(runtime.parameterIssues.join("；"));
            const settings = exportH3Settings(runtime ? { ...saved, ...runtime.params, videoSteps: runtime.params.steps } as H3Segment : undefined).settings;
            const layout: H3DefaultLayout = { width: node.width, height: node.height, panes: resolveH3PaneSizes(node.metadata) };
            const committed = await ctx.h3Defaults.set({ ...(settings || {}), layout });
            writeDefaultParams(committed);
            setTransferMessage(settings && Object.keys(settings).length ? "已设为默认参数" : "已设为默认布局");
        } catch (error) {
            setTransferMessage(error instanceof Error ? error.message : "保存默认参数失败");
        }
    };
    return <div className="minimax-clip-parameters">
        <header className="minimax-section-label nfh3-settings-header">
            <span className="nfh3-settings-title"><H3Icon name="sliders" /> {h3Label(locale, "settings")}</span>
            <small className="nfh3-panel-status">{status === "awaiting_confirmation" ? "待确认" : busy ? "运行中" : "就绪"}</small>
            <div className="nfh3-settings-transfer">
                <button type="button" title="导入参数设置" onClick={() => fileRef.current?.click()}><H3Icon name="restore" /></button>
                <button type="button" title="导出参数设置" onClick={downloadSettings}><H3Icon name="download" /></button>
                <button type="button" title="设为默认参数（新建 H3 节点将自动携带当前参数）" onClick={saveAsDefault}><H3Icon name="database" /></button>
                <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={(event) => { const file = event.target.files?.[0]; if (file) void readSettings(file); event.currentTarget.value = ""; }} />
            </div>
            {transferMessage ? <small className="nfh3-transfer-message" role="status">{transferMessage}</small> : null}
        </header>
        <div className="nfh3-settings-scroll">
            <div className={`nfh3-settings-scope${globalScope ? " is-global" : ""}`}>
                <div className="nfh3-settings-scope-control"><strong>{h3Label(locale, "settingsScope")}</strong><button type="button" className={!globalScope ? "active" : ""} aria-pressed={!globalScope} onClick={() => ctx.updateMetadata({ h3SettingsScope: "clip" })}>{h3Label(locale, "currentClip")}</button><button type="button" className={globalScope ? "active" : ""} aria-pressed={globalScope} onClick={() => ctx.updateMetadata({ h3SettingsScope: "global" })}>{h3Label(locale, "globalSettings")}</button></div>
                <p role="status">{h3Label(locale, globalScope ? "globalScopeNotice" : "clipScopeNotice")}</p>
            </div>
            <div className="nfh3-settings-model">
                <span className="nfh3-settings-model-label" title={h3Label(locale, "selectedVideoModelHint")}>{h3Label(locale, "selectedVideoModel")}</span>
                <span ref={modelDropdown.rootRef} style={{ minWidth: 0 }}>
                    <Select
                        aria-label={h3Label(locale, "selectedVideoModel")} size="middle" allowClear
                        value={selectedVideoModel || undefined} options={videoModels}
                        placeholder={h3Label(locale, videoModels.length ? "chooseVideoModel" : "noVideoModels")}
                        notFoundContent={h3Label(locale, "noVideoModels")}
                        popupMatchSelectWidth={false}
                        styles={{ popup: { root: { maxWidth: "calc(100vw - 16px)" } } }}
                        open={modelDropdown.open} onOpenChange={modelDropdown.onOpenChange}
                        onChange={(value) => patchSettings(value
                            ? { selectedVideoModel: value, selectedVideoModelEnabled: true }
                            : { selectedVideoModel: "" })}
                    />
                </span>
            </div>
            <div className="nfh3-execution-mode" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
                <strong>{h3Label(locale, "executionMode")}</strong>
                {selectedVideoModelEnabled ? <Radio.Group size="small" optionType="button" value={executionMode}
                    onChange={(event) => patchClipSettings({ minimaxEngine: event.target.value as "auto" | "local" | "runninghub" })}
                    options={[
                        { label: h3Label(locale, "executionLocal"), value: "local" },
                        { label: h3Label(locale, "executionRunningHub"), value: "runninghub" },
                        { label: h3Label(locale, "executionHybrid"), value: "auto" },
                    ]}
                /> : <span>{h3Label(locale, "executionLocal")}</span>}
                <small style={{ flexBasis: "100%", opacity: 0.7 }}>{h3Label(locale, executionMode === "local" ? "executionLocalHint" : executionMode === "runninghub" ? "executionRunningHubHint" : "executionHybridHint")}</small>
            </div>
            <p className="nfh3-hint">{h3Label(locale, "parameterPolicy")}：{h3Label(locale, resolved?.policy === "defaults" ? "inheritDefaults" : "explicitOverrides")} · {h3Label(locale, "effectiveParameters")}</p>
            {motionGroup ? <p className="nfh3-hint" role="status">{locale === "en-US" ? `Motion group: Clip ${h3ClipNumber(ctx, clips[motionGroup.head], motionGroup.head)}–${h3ClipNumber(ctx, clips[motionGroup.tail], motionGroup.tail)}. Generate current Clip from the group head to run the entire group in order.` : `接续组：Clip ${h3ClipNumber(ctx, clips[motionGroup.head], motionGroup.head)}–${h3ClipNumber(ctx, clips[motionGroup.tail], motionGroup.tail)}。从组首点击「生成当前 Clip」会依次运行全组。`}</p> : null}
            <ClipSettings key="clip-settings" ctx={ctx} metadata={metadata} segment={selected} patch={patchClipSettings} onManageStyleTemplates={() => setStylesOpen(true)} />
        </div>
        <Modal title="管理视觉风格模板" open={stylesOpen} onCancel={() => { setStylesOpen(false); setStyleDraft(null); }} footer={null} width={720}>
            <div style={{ display: "grid", gap: 10, maxHeight: "55vh", overflow: "auto", marginBottom: 16 }}>
                {styleTemplates.map(template => <div key={template.id} style={{ display: "flex", alignItems: "center", gap: 10 }}><strong style={{ flex: 1 }}>{template.label}</strong><Button size="small" onClick={() => editStyle(template)}>编辑</Button><Button size="small" danger onClick={() => void removeStyle(template.id)}>删除</Button></div>)}
            </div>
            <Button type="dashed" block onClick={() => setStyleDraft({ id: `custom-${createH3Id()}`, label: "", text: "" })}>添加模板</Button>
            {styleDraft ? <div style={{ display: "grid", gap: 10, marginTop: 16 }}><Input value={styleDraft.label} placeholder="模板名称" onChange={event => setStyleDraft({ ...styleDraft, label: event.target.value })} /><Input.TextArea value={styleDraft.text} placeholder="风格提示词（运行时加入视频描述段开头）" autoSize={{ minRows: 5, maxRows: 12 }} onChange={event => setStyleDraft({ ...styleDraft, text: event.target.value })} /><div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}><Button onClick={() => setStyleDraft(null)}>取消</Button><Button type="primary" onClick={() => void commitStyle()}>保存模板</Button></div></div> : null}
        </Modal>
        <div key="panel-actions" className="nfh3-panel-actions">{awaitingConfirmation ? <><button type="button" className="minimax-run" disabled={decisionBusy || !confirmationEnabled} onClick={() => void resolveConfirmation("confirm")}><H3Icon name="sparkles" /> {selected?.latentUpscaleEnabled ? "确认一采并继续二采" : "确认并精修"}</button><button type="button" disabled={decisionBusy} onClick={() => void resolveConfirmation("keep_first_pass")}>保留一采</button><button type="button" disabled={decisionBusy} onClick={() => void resolveConfirmation("discard")}>放弃任务</button></> : status === "awaiting_confirmation" ? <span>请选中待确认的 Clip</span> : <H3RunActionButtons ctx={ctx} selected={selected} runtimeTaskId={runtimeTaskId} busy={busy} stuck={stuck} canCancel={canCancel} canResetAndRun={canResetAndRun} locale={locale} />}</div>
    </div>;
}
