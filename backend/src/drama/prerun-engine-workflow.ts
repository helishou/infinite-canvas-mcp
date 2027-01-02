import { CanvasEngineClient, EngineRequestError, type EngineModelInfo } from "../canvas/engine-client.js";
import { resolveVideoEngineTarget } from "../canvas/workflow-revision-pin.js";
import { builtinWorkflowName, decodeChannelModel, resolveConfiguredModelIdentity, modelIdentityError, findChannelModel, resolveWorkflowBindingForModel, usesWorkflowExecutor, workflowResolutionMessage } from "../canvas/model-workflow.js";
import { projectTelaPictures, telaRequestSettings } from "../canvas/tela-video-input.js";
import { mapH3PromptOutsideDialogue } from "@basketikun/canvas-agent/reference-contract";
import { applySourceSeconds, engineVideoOutput, workflowValues, type CanvasVideoGenerationInput } from "../canvas/video-dispatcher.js";
import type { PrerunSegment, PrerunEngineCheck } from "./video-prerun.js";
import { nativeH3RequestTier, resolveEngineTierSize } from "../canvas/engine-video-resolution.js";
import { videoCapabilitiesOf } from "../canvas/model-video-capability.js";

/** Inspect the same configured engine/model as video dispatch. No prompt, credentials, reference media,
 * or graph is returned in diagnostics. Never use a generation POST (including dry_run) for discovery. */
export async function checkPrerunEngineWorkflows(segments: PrerunSegment[], aiConfig: unknown, executionOnly = false) {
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
            if (executionOnly) { probe.status = "incompatible"; probe.blockerCode = "EXECUTION_ONLY_ROUTE_UNVERIFIED"; fail("执行模式需要已核验的固定工作流"); return; }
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
        // A configured but explicitly unsupported reference route cannot be saved by an engine transport.
        const binding = resolveWorkflowBindingForModel(aiConfig, model, referenceCount);
        if (!binding.ok && binding.reason === "unsupported") {
            probe.status = "incompatible"; fail(workflowResolutionMessage(binding)); return;
        }
        const key = JSON.stringify([target.channelId, target.baseUrl, target.model, referenceCount]);
        let lookup = lookups.get(key);
        if (!lookup) {
            const client = new CanvasEngineClient(target.baseUrl, target.token, 5_000);
            lookup = client.modelInfo(target.model, { referenceCount, ...(executionOnly ? {executionOnly:true} : {}) }).catch(async error => {
                if (!executionOnly && error instanceof EngineRequestError && error.code === "workflow_revision_unavailable") {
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
            if (executionOnly && error instanceof EngineRequestError && error.code?.toLowerCase().startsWith("execution_only")) { probe.status = "incompatible"; probe.blockerCode = error.code.toUpperCase(); fail("执行模式无法证明此工作流不调用文字模型，请选择固定且可直接执行的工作流"); }
            else if (status === 404) { probe.status = "missing"; fail("目标执行引擎找不到所选模型或其工作流（HTTP 404）"); }
            else if (status === 401 || status === 403) fail(`目标执行引擎拒绝读取模型工作流（HTTP ${status}），请检查渠道权限`);
            else if (!status || status === 408 || status === 429 || status >= 500) {
                // 引擎暂不可达／过载／休眠：提交队列本来就会重试等待，体检只留可重试提示，
                // 不把整集拦在"请检查引擎连接"上；其余状态码是引擎的明确答复，仍算失败。
                probe.retryable = true;
                warn(`未能核验目标执行引擎的模型工作流${status ? `（HTTP ${status}）` : ""}；引擎暂不可达，提交排队时会重试`);
            } else {
                fail(`未能核验目标执行引擎的模型工作流${status ? `（HTTP ${status}）` : ""}，请检查引擎连接`);
            }
            return;
        }
        if (info.dynamicRouting) {
            if (executionOnly) { probe.status = "incompatible"; probe.blockerCode = "EXECUTION_ONLY_LLM_ROUTE_REQUIRED"; fail("请明确选择固定工作流，执行模式禁止文字模型选流"); return; }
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
        const rawDuration = segment.videoGeometry?.requested.seconds ?? segment.duration;
        const duration = Number.isFinite(rawDuration) && Number(rawDuration) > 0 ? String(rawDuration) : undefined;
        const params = segment.submissionParams ?? {};
        const input: CanvasVideoGenerationInput = { model, prompt: segment.prompt, seconds: duration, params,
            ...(typeof params.size === "string" ? { size: params.size } : {}),
            sourceClipTiming: segment.sourceClipTiming,
        };
        // Exactly the same flattened model-owned fields, duration mapping and geometry logic
        // as dispatch. No raw prompt or parameter values enter the returned engine receipt.
        const values = workflowValues(input, target.model);
        try {
            if (segment.sourceClipTiming) applySourceSeconds(info, values, Number(duration));
            const output = segment.submissionParams
                    ? engineVideoOutput(input, info, values, true, videoCapabilitiesOf(aiConfig, model).videoResolutions)
                    : { size: segment.videoGeometry?.requested.width && segment.videoGeometry.requested.height
                        ? `${segment.videoGeometry.requested.width}x${segment.videoGeometry.requested.height}` : undefined };
            if (info.driver === "tela") {
                const images = segment.references.filter(ref => ref.enabled !== false && (ref.mediaType || "image").toLowerCase() === "image");
                // Runtime tail adds exactly one ordinary motion reference, not a pinned first/last frame.
                for (let i = 0; i < (segment.runtimeImageCount || 0); i++) images.push({ label: "尾帧", storageKey: "" });
                const telaFamily = info.family === "magi2" ? "magi2" : "h3";
                projectTelaPictures(images, segment.prompt, String(values.taskMode ?? values.mode ?? segment.taskMode ?? ""), mapH3PromptOutsideDialogue);
                telaRequestSettings(values, output.size, segment.sourceClipTiming ? duration : undefined, telaFamily);
                // ComfyUI 专属的 latent / 上一段视频字段在 Tela 路线上不存在（dispatcher 对 tela 一律
                // save_latent=false），仍判不通过。segment.videoContinuation 走的是另一条路：
                // H3 用 /v1/videos/continuation 做 Tela 原生视频续写（39 帧/24fps AV 前缀，H3 专用）；
                // MAGI-2 没有这套续写，提交时按普通参考图独立生成，这里如实提示而不是假装会续接。
                if (values.latent_save === true || values.latent_prev_task || values.prev_video) {
                    throw new Error("Tela H3 不支持 ComfyUI latent 续接，请改用尾帧参考或 ComfyUI 路线");
                }
                if (segment.videoContinuation === true) {
                    if (telaFamily === "magi2") warn("本段开启了「视频续写到下一段」，但 MAGI-2 不支持 Tela H3 原生续写；将按普通参考图独立生成，不续接上一段成片");
                    else warn("本段用上一段选中成片做 Tela 原生视频续写；缺上一段成片时提交阶段会报错");
                }
                return;
            }
        } catch (error) {
            probe.status = "incompatible";
            fail((error as Error).message);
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
