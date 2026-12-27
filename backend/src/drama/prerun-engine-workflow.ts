import { CanvasEngineClient, EngineRequestError, type EngineModelInfo } from "../canvas/engine-client.js";
import { resolveVideoEngineTarget } from "../canvas/workflow-revision-pin.js";
import { builtinWorkflowName, decodeChannelModel, resolveConfiguredModelIdentity, modelIdentityError, findChannelModel, resolveWorkflowBindingForModel, usesWorkflowExecutor, workflowResolutionMessage } from "../canvas/model-workflow.js";
import { telaRequestSettings } from "../canvas/tela-video-input.js";
import type { PrerunSegment, PrerunEngineCheck } from "./video-prerun.js";
import { nativeH3RequestTier, resolveEngineTierSize } from "../canvas/engine-video-resolution.js";
import { videoCapabilitiesOf } from "../canvas/model-video-capability.js";

/** Inspect the same configured engine/model as video dispatch. No prompt, credentials, reference media,
 * or graph is returned in diagnostics. Never use a generation POST (including dry_run) for discovery. */
export async function checkPrerunEngineWorkflows(segments: PrerunSegment[], aiConfig: unknown) {
    const lookups = new Map<string, Promise<EngineModelInfo>>();
    await Promise.all(segments.map(async segment => {
        const model = (segment.model || "").trim();
        const probe: PrerunEngineCheck = { model, status: "unverified", runner: "not_verified" };
        segment.engineCheck = probe;
        const fail = (message: string) => { (segment.compilationIssues ??= []).push(message); };
        const warn = (message: string) => { (segment.inputWarnings ??= []).push(message); };
        const counts = { images: segment.runtimeImageCount || 0, videos: 0, audios: 0 };
        for (const ref of segment.references) if (ref.enabled !== false) {
            const type = String(ref.mediaType || "image").toLowerCase();
            if (type === "image") counts.images++;
            if (type === "video") counts.videos++;
            if (type === "audio") counts.audios++;
        }
        const identity = resolveConfiguredModelIdentity(aiConfig, model);
        if (identity.status === "ambiguous" || (identity.status === "missing" && decodeChannelModel(model))) {
            probe.status = identity.status === "ambiguous" ? "incompatible" : "missing";
            fail(modelIdentityError(model, identity.status).message);
            return;
        }
        const target = resolveVideoEngineTarget(aiConfig, model);
        if (!target) {
            if (segment.resolutionIntent) {
                probe.status = "incompatible";
                fail(`当前模型没有可核对的 ${segment.resolutionIntent.tier} 分辨率能力，请选择支持的模型或跟随默认`);
                return;
            }
            const direct = findChannelModel(aiConfig, model);
            if (usesWorkflowExecutor(aiConfig, model)) {
                const resolved = resolveWorkflowBindingForModel(aiConfig, model, counts.images + counts.videos + counts.audios);
                if (!resolved.ok) { probe.status = "incompatible"; fail(workflowResolutionMessage(resolved)); }
                else if (resolved.binding.provider === "runninghub") { probe.status = "incompatible"; fail("RunningHub 工作流须迁移到执行引擎渠道"); }
                else warn("已配置工作流绑定，但未核验执行实例及节点");
            } else if (builtinWorkflowName(model)) warn("已找到内置工作流映射，但未核验执行实例及节点");
            else if (direct?.model.capability === "video") {
                if (counts.videos || counts.audios) { probe.status = "incompatible"; fail("所选直连视频模型只接受图片参考"); }
                else warn("当前视频模型未提供可核验的执行引擎工作流；未测试远端实例和节点");
            }
            else { probe.status = "missing"; fail("所选视频模型未找到可用的执行渠道，请检查渠道及模型设置"); }
            return;
        }
        const referenceCount = counts.images + counts.videos + counts.audios;
        const key = JSON.stringify([target.channelId, target.baseUrl, target.model, referenceCount]);
        let lookup = lookups.get(key);
        if (!lookup) {
            const client = new CanvasEngineClient(target.baseUrl, target.token, 5_000);
            lookup = client.modelInfo(target.model, { referenceCount }).catch(async error => {
                if (error instanceof EngineRequestError && error.code === "workflow_revision_unavailable") {
                    const catalog = await client.modelInfo(target.model);
                    if (catalog.dynamicRouting) return catalog;
                }
                throw error;
            });
            lookups.set(key, lookup);
        }
        let info: EngineModelInfo;
        try { info = await lookup; }
        catch (error) {
            const status = error instanceof EngineRequestError ? error.status : 0;
            if (status === 404) { probe.status = "missing"; fail("目标执行引擎找不到所选模型或其工作流（HTTP 404）"); }
            else if (status === 401 || status === 403) fail(`目标执行引擎拒绝读取模型工作流（HTTP ${status}），请检查渠道权限`);
            else fail(`未能核验目标执行引擎的模型工作流${status ? `（HTTP ${status}）` : ""}，请检查引擎连接`);
            return;
        }
        if (info.dynamicRouting) {
            probe.status = "unverified";
            probe.resolvedModel = info.id;
            warn("动态模型将在提交时根据实际素材及提示词选择工作流，当前未核验具体槽位、分辨率和执行引擎");
            return;
        }
        probe.status = "verified_model";
        probe.resolvedModel = info.id;
        if (info.workflowRevision) probe.workflowRevision = info.workflowRevision;
        if (info.capability && ["image", "text", "audio", "embedding"].includes(info.capability.toLowerCase())) {
            probe.status = "incompatible";
            fail("所选模型在目标执行引擎中不是视频模型");
            return;
        }
        if (!info.capability && !Object.values(info.reportedMediaSlots ?? {}).some(Boolean) && !info.workflowRevision) {
            probe.status = "unverified";
            warn("引擎只返回模型标识，未提供可核验的视频工作流描述");
        }
        const intent = segment.resolutionIntent ?? nativeH3RequestTier(info, segment.resolutionRequest ?? null);
        if (intent) {
            const { tier, aspectRatio } = intent;
            const size = resolveEngineTierSize(info, tier, aspectRatio, videoCapabilitiesOf(aiConfig, model).videoResolutions);
            if (!size) {
                probe.status = "incompatible";
                if (segment.videoGeometry) segment.videoGeometry.requested = {
                    ...segment.videoGeometry.requested, width: null, height: null, tier,
                };
                fail(`当前工作流不支持已选分辨率 ${tier}，请选择支持的档位或更换模型`);
                return;
            }
            const previous = segment.videoGeometry?.previous ?? null;
            segment.videoGeometry = {
                requested: { width: size.width, height: size.height, tier,
                    mode: segment.videoGeometry?.requested.mode ?? segment.taskMode ?? "ref2va",
                    seconds: segment.videoGeometry?.requested.seconds ?? Number(segment.duration),
                    ...(size.nativeH3 ? { firstPassEstimate: size.nativeH3.firstPassEstimate } : {}) },
                previous,
            };
        }
        if (info.driver === "tela") {
            // Native inputs are ordered media, not ComfyUI field IDs. This read does
            // not verify the upstream Tela worker or its loaded checkpoint.
            const requested = segment.videoGeometry?.requested;
            if (requested?.width && requested.height) {
                try { telaRequestSettings({ seconds: requested.seconds }, `${requested.width}x${requested.height}`); }
                catch (error) { probe.status = "incompatible"; fail((error as Error).message); }
            }
            return;
        }
        const used = new Set<string>();
        for (const [kind, label] of [["images", "图片"], ["videos", "视频"], ["audios", "音频"]] as const) {
            const slots = info.mediaInputs[kind];
            if (!info.reportedMediaSlots?.[kind] && counts[kind]) {
                probe.status = "unverified";
                fail(`本段需要 ${counts[kind]} 个${label}槽，但目标引擎未声明对应槽位，无法核验映射`);
            } else if (!Array.isArray(slots) || !slots.every(slot => typeof slot === "string" && slot.trim())) {
                probe.status = "unverified";
                fail(`目标工作流的${label}槽位描述无效，请检查模型登记`);
            } else if (counts[kind] > slots.length) {
                probe.status = "incompatible";
                fail(`目标工作流只有 ${slots.length} 个可映射的${label}槽，本段需要 ${counts[kind]} 个`);
            } else for (const id of slots.slice(0, counts[kind])) {
                if (used.has(id)) { probe.status = "incompatible"; fail(`目标工作流将多项参考重复映射到同一字段，请检查${label}槽`); break; }
                used.add(id);
            }
        }
    }));
}
