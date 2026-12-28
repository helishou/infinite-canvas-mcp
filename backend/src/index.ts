#!/usr/bin/env node
import { startSharedProjectionWorker } from "./canvas/shared-projection-outbox.js";
import { canvasGenerationCommandSchema } from "@basketikun/canvas-agent/generation-contract";
import { DirectorSubagents, registerDirectorSubagentRoutes } from "./drama/director-subagents.js";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";

import { DATA_DIR, loadConfig, saveConfig, ensureDataDirs } from "./config.js";
import { BackendDatabase } from "./db.js";
import { registerBackendErrorHandler, setSelectionRealtime, startServer } from "./server.js";
import { createLogger } from "./logger.js";
import { createStores } from "./stores/index.js";
import { registerComfyRoutes } from "./server/comfy-routes.js";
import { BackendEventBus } from "./events.js";
import { nonvideoStartupBacklog } from "./runtime/nonvideo-startup-backlog.js";
import { createBackendRuntimeContext } from "./runtime/context.js";
import { archiveRetiredWithoutReceipt, retiredWorkflowKind } from "./runtime/retired-workflow-recovery.js";
import { VideoConcatBackend } from "./engine-contract/video-concat.js";
import { SubtitleTranscribeBackend } from "./runtime/subtitle-transcribe.js";
import { registerSubtitleTranscribeRoutes } from "./server/subtitle-transcribe-routes.js";
import { registerAudioTranscribeRoutes } from "./server/audio-transcribe-routes.js";
import { registerAgentRuntimeRoutes } from "./server/agent-runtime-routes.js";
import { H3RunPlanner } from "./canvas/h3-run-planner.js";
import { FinalComposer } from "./drama/final-composer.js";
import { startFinalComposition } from "./drama/final-compose-trigger.js";
import { createAgentRuntime } from "@basketikun/canvas-agent/runtime/agent-runtime";
import { HermesAgent, isHermesThread } from "@basketikun/canvas-agent/agent/hermes-agent";
import { ProductionAgentPool } from "@basketikun/canvas-agent/agent/production";
import { engineTargets, probeEngineTarget, WorkflowCatalog } from "./engine-contract/workflow-catalog.js";
import { WorkflowModelCatalog } from "./workflows/model-catalog.js";
import { registerWorkflowRoutes } from "./workflows/routes.js";
import { registerBackendMcpHttpRoutes, startBackendMcpServer } from "./mcp.js";
import { DirectImageBackend } from "./engine-contract/chatgpt-image.js";
import { CanvasImageDispatcher } from "./canvas/image-dispatcher.js";
import { registerCanvasGenerationRoutes } from "./server/canvas-generation-routes.js";
import { registerDramaRestyleRoutes } from "./server/drama-restyle-routes.js";
import { registerDramaAssetRegenerateRoutes } from "./server/drama-asset-regenerate-routes.js";
import { writeBackH3Task } from "./canvas/h3-task-writeback.js";
import { CanvasGenerationService } from "./canvas/generation-service.js";
import { CanvasTextDispatcher, setHermesTextRunner } from "./canvas/text-dispatcher.js";
import { CanvasVideoDispatcher } from "./canvas/video-dispatcher.js";
import { DirectVideoBackend } from "./engine-contract/direct-video.js";
import { DirectAudioBackend } from "./engine-contract/direct-audio.js";
import { CanvasAudioDispatcher } from "./canvas/audio-dispatcher.js";
import { CanvasH3Runner, boundH3ParentTaskIds } from "./canvas/h3-runner.js";
import { TailFrameWorker } from "./drama/tail-frame-worker.js";
import { CANVAS_BROWSER_TASK_KIND, CanvasBrowserScriptDispatcher } from "./canvas/browser-script-dispatcher.js";
import { registerCanvasBrowserScriptRoutes } from "./server/browser-script-routes.js";
import { acquireBackendInstanceLock } from "./instance-lock.js";
import { CanvasReferenceService } from "./canvas/reference-service.js";
import { createDevReloadGate, prepareReloadJobCheck } from "./runtime/dev-reload.js";
import { startRuntimeMonitor } from "./engine-contract/slow-operation.js";
import { withSlowDiagnostics } from "./engine-contract/slow-operation-diagnostics.js";
import { registerCanvasCollaborationRoutes } from "./server/canvas-collaboration-routes.js";
import { registerCanvasReferenceRoutes } from "./server/canvas-reference-routes.js";
import { EpisodeProductionService } from "./drama/production.js";
import { SharedAssetCoordinator } from "./drama/shared-assets.js";
import { NativeProductionGeneration } from "./drama/native-generation.js";
import { EpisodeProductionRunner } from "./drama/production-runner.js";
import { PipelineStore } from "./drama/pipeline-store.js";
import { DramaPipeline } from "./drama/pipeline.js";
import { renderCommit } from "./drama/pipeline/render-commit.js";
import { readCheckpoint } from "./drama/media-recovery.js";
import { resolveDramaTextModel } from "./drama/outline-proposal.js";
import { H3_SIX_SECTION_SYSTEM } from "@basketikun/canvas-agent/drama/segment-writer";
import { resolveConfiguredVideoModel, videoCapabilitiesOf } from "./canvas/model-video-capability.js";
import { registerDramaPipelineRoutes } from "./server/drama-pipeline-routes.js";
import { HermesAuthoring, registerHermesAuthoringRoutes } from "./drama/hermes-authoring.js";
import { registerDramaProductionRoutes, studioSegmentQueueReader } from "./server/drama-production-routes.js";
import { assertScheduledVideoPrerun, registerDramaPrerunRoutes } from "./server/drama-prerun-routes.js";
import { registerClipDialogueAuditRoutes } from "./server/clip-dialogue-audit-routes.js";
import { registerDramaVideoReprocessRoutes } from "./server/drama-video-reprocess-routes.js";
import { registerDramaPlanningRoutes, registerDramaPlanningStateRoutes, registerDramaScriptRoutes, registerDramaStageRoutes, registerDramaTopicProposalRoute, registerDramaEpisodeGroupingRoutes } from "./server/drama-planning-routes.js";
import { registerDramaSourceChapterRoutes } from "./server/drama-source-chapter-routes.js";
import { registerAssetSpecRoutes } from "./server/asset-spec-routes.js";
import { CanvasRealtimeHub } from "./canvas/realtime-hub.js";
import {
  applyNetworkSettings,
  NETWORK_SETTINGS_KEY,
} from "./server/connection-routes.js";

const logger = createLogger("main");

/**
 * 进程级兜底必须早于任何 await。
 *
 * 之前这两个 handler 注册在 startBackendHttpServer() 的末尾（约 489 行），启动过程中
 * 任何一次 await 失败都会直接以 triggerUncaughtException 结束进程 —— 日志里只剩
 * 一句 `fetch failed / ECONNREFUSED`，连调用栈都留不下（例如指向已停掉的 3900 渠道）。
 *
 * 放到模块最顶部：既留住带 stack/cause 的证据，也不让单点异常顺手带走整个后端。
 */
function describeError(error: unknown): Record<string, unknown> {
    const cause = (error as { cause?: unknown } | null)?.cause;
    const code = (cause as { code?: string } | undefined)?.code;
    return {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
        ...(cause ? { cause: `${cause instanceof Error ? cause.message : String(cause)}${code ? ` (${code})` : ""}` } : {}),
    };
}

process.on("uncaughtException", (error) => logger.error("uncaughtException", describeError(error)));
process.on("unhandledRejection", (reason) => logger.error("unhandledRejection", describeError(reason)));

try {
  if (process.argv[2] === "mcp") {
    await startBackendMcpServer();
  } else {
    await startBackendHttpServer();
  }
} catch (error) {
  // 启动阶段失败：把完整栈写进日志再退出，别只留一句 fetch failed 让人猜
  logger.error("boot-failed", describeError(error));
  process.exit(1);
}

async function startBackendHttpServer() {
  const startupTimingsMs: Record<string, number> = { imports: Math.round(performance.now()) };
  let startupStageStarted = performance.now();
  const markStartupStage = (stage: string) => {
    const now = performance.now();
    startupTimingsMs[stage] = Math.round(now - startupStageStarted);
    startupStageStarted = now;
  };
  const config = loadConfig(true);
  saveConfig(config);
  ensureDataDirs();
  const releaseInstanceLock = await acquireBackendInstanceLock(DATA_DIR);
  markStartupStage("configAndLock");

  const db = new BackendDatabase();
  const stores = createStores(db);
  applyNetworkSettings(config, stores.settings.get(NETWORK_SETTINGS_KEY));
  markStartupStage("databaseAndStores");
  const events = new BackendEventBus();
  const writeBackStandaloneH3Task = async (
    task: import("./db.js").RuntimeTask,
  ) => {
    if (task.params?.parentTaskId) return;
    await writeBackH3Task(stores, events, task);
  };
  const runtime = createBackendRuntimeContext({ db, stores, events });

  const videoConcat = new VideoConcatBackend(
    runtime.tasks,
    undefined,
    runtime.events,
    runtime.media,
  );
  const subtitleTranscriber = new SubtitleTranscribeBackend(runtime.tasks, runtime.media, runtime.events);

  // Workflow import routes
  const workflowStore = new WorkflowCatalog(() => engineTargets(runtime.stores.settings.get("ai.config")));
  void workflowStore.refresh().catch(() => {});
  const workflowModels = new WorkflowModelCatalog(
    workflowStore,
    stores.settings,
  );
  await workflowModels.syncStoredConfig().catch((error) => {
    logger.warn("工作流模型目录启动同步失败，稍后自动重试", {
      error: error instanceof Error ? error.message : String(error),
    });
  });
  markStartupStage("executorsAndWorkflowCatalog");
  const directImage = new DirectImageBackend(
    runtime.stores.tasks,
    runtime.stores.media,
  );
  // 执行引擎不再是一个全局开关：引擎作为 kind="engine" 的渠道配置，按模型走 /v1/*。
  const canvasImageDispatcher = new CanvasImageDispatcher(
    config,
    runtime.stores,
    directImage,
    workflowStore,
    runtime.events,
  );
  const canvasTextDispatcher = new CanvasTextDispatcher(config, runtime.stores);
  const directVideo = new DirectVideoBackend(config, runtime.stores.settings, runtime.stores.tasks, runtime.stores.media);
  const canvasVideoDispatcher = new CanvasVideoDispatcher(runtime.stores, workflowStore, videoConcat, directVideo);
  const directAudio = new DirectAudioBackend(runtime.stores.settings, runtime.stores.tasks, runtime.stores.media);
  const canvasAudioDispatcher = new CanvasAudioDispatcher(runtime.stores, directAudio);
  const canvasBrowserScriptDispatcher = new CanvasBrowserScriptDispatcher(runtime.stores, runtime.events, canvasTextDispatcher);
  // H3 节点只剩「自选视频模型」链路；具体跑本地还是 RunningHub 由引擎侧工作流参数决定。
  const canvasH3Runner = new CanvasH3Runner(runtime.stores, runtime.events, canvasVideoDispatcher);
  const canvasGeneration = new CanvasGenerationService(
    canvasImageDispatcher,
    runtime.stores,
    runtime.events,
    canvasTextDispatcher,
    canvasVideoDispatcher,
    canvasH3Runner,
    canvasAudioDispatcher,
    canvasBrowserScriptDispatcher,
  );
  const canvasReferences = new CanvasReferenceService(runtime.stores, (alert) => logger.warn("疑似参考资产循环写入", alert));
  let episodeProduction: EpisodeProductionService;
  const devReload = process.env.INFINITE_CANVAS_DEV_WATCH === "1" && process.send ? createDevReloadGate() : null;
  // 开发热重载的「有任务在跑」判据必须带新鲜度：进程重启遗留的 running 行（无执行循环、无子任务）
  // 会让重载永远 pending，改后端代码后旧进程一直不退出，前端拿到的是旧 schema（实测报
  // invalid_union_discriminator）。30 分钟内无更新才可能阻塞重载；真在跑的任务每步都会刷新 updated_at。
  const devActiveTaskTtlMs = 30 * 60 * 1000;
  const devActiveTask = devReload ? db.db.prepare("SELECT 1 FROM tasks WHERE status IN ('queued','running','awaiting_confirmation') AND updated_at >= ? LIMIT 1") : null;
  const devActiveTaskRunning = () => Boolean(devActiveTask?.get(new Date(Date.now() - devActiveTaskTtlMs).toISOString()));
  // 流水线作业同样要新鲜度：库里存在 11-29 起就 queued 的 render/segment_video 行，
  // 只看 activeJobs>0 会让热重载永久 pending，改完后端也永远不生效。
  const devActiveJob = devReload ? prepareReloadJobCheck(db.db) : null;
  const devActiveJobRunning = () => Boolean(devActiveJob?.get(new Date(Date.now() - devActiveTaskTtlMs).toISOString()));
  const { app, drainHttpConnections } = startServer(runtime.db, config, {
    devReloadMiddleware: devReload?.middleware,
    events: runtime.events,
    stores: runtime.stores,
    renameEpisodeTitle: (episodeId, oldTitle, newTitle) => episodeProduction.renameEpisodeSceneTitle(episodeId, oldTitle, newTitle),
    resolveH3Confirmation: () => {
      throw new Error("H3 生成已迁移到执行引擎");
    },
    cancelTask: (task) => {
      if (task.kind === "canvas-image")
        return canvasImageDispatcher.cancel(task.id);
      if (task.kind === "canvas-text")
        return canvasTextDispatcher.cancel(task.id);
      if (task.kind === "canvas-video")
        return canvasVideoDispatcher.cancel(task.id);
      if (task.kind === "canvas-audio")
        return canvasAudioDispatcher.cancel(task.id);
      if (task.kind === CANVAS_BROWSER_TASK_KIND)
        return canvasBrowserScriptDispatcher.cancel(task.id);
      if (task.kind === "canvas-h3-run") return canvasH3Runner.cancel(task.id);
      if (task.kind.startsWith("runninghub:"))
        throw new Error("RunningHub 任务已迁移到执行引擎，请在引擎里取消");
      if (task.kind === "video-concat" || task.kind === "video-trim" || task.kind === "video-audio-extract") return videoConcat.cancel(task.id);
      if (task.kind === "direct-video") return directVideo.cancel(task.id);
      if (task.kind === "direct-audio") return directAudio.cancel(task.id);
      if (task.kind.startsWith("image:")) return directImage.cancel(task.id);
      throw new Error(`任务类型 ${task.kind} 没有注册取消执行器`);
    },
    reclaimTask: async (task) => {
      if (task.kind === "canvas-h3-run") return await canvasH3Runner.reclaim(task.id);
      if (task.kind !== "canvas-video") throw new Error(`任务类型 ${task.kind} 不支持引擎回捞`);
      const parentId = task.params.parentTaskId;
      const parent = typeof parentId === "string" ? runtime.stores.tasks.get(parentId) : null;
      if (parent?.kind === "canvas-h3-run" && ["failed", "cancelled"].includes(parent.status)
        && (parent.result?.submissionReviewChildTaskId || parent.result?.currentChildTaskId) === task.id) {
        // The H3 parent owns exact Clip writeback; recovering its child alone
        // would archive the file but leave the parent's projection stopped.
        await canvasH3Runner.reclaim(parent.id);
        return runtime.stores.tasks.get(task.id) ?? task;
      }
      return await canvasVideoDispatcher.reclaim(task.id);
    },
    retryTask: async (task) => {
      // 影策媒体恢复：有 checkpoint 的失败 task 走「只重放回写」——同一 task、不新建、不调模型、不扣费。
      if (readCheckpoint(task.params)) {
        const recovered = await canvasH3Runner.recoverTaskMedia(task.id);
        if (recovered) {
          const done = runtime.stores.tasks.get(task.id);
          if (done) return done;
        }
        throw new Error("该任务的结果保存失败且已超出恢复次数/窗口，请重新生成");
      }
      if (task.kind === "canvas-image")
        return canvasImageDispatcher.retry(task);
      if (task.kind === "canvas-text") return canvasTextDispatcher.retry(task);
      if (task.kind === "canvas-video") return canvasVideoDispatcher.retry(task);
      if (task.kind === "canvas-audio") return canvasAudioDispatcher.retry(task);
      if (task.kind === CANVAS_BROWSER_TASK_KIND) return canvasBrowserScriptDispatcher.retry(task);
      const clientTaskId = `retry-${crypto.randomUUID()}`;
      const params = { ...task.params, parentTaskId: task.id };
      if (task.kind.startsWith("comfyui:"))
        throw new Error("本地 ComfyUI 预设执行已下线：请改用执行引擎的模型");
      if (task.kind === "runninghub:workflow") throw new Error("RunningHub 执行已迁移到执行引擎（comfyui2api）");
      throw new Error(`任务类型 ${task.kind} 没有注册重试执行器`);
    },
    prepareAiConfig: async (value) =>
      (await workflowModels.syncConfig(value)).config,
  });
  registerComfyRoutes(
    { app, stores: runtime.stores, config, events: runtime.events },
  );
  // 画布工作流页已下线：前端只跳转到引擎控制台，地址由这里给，避免写死。
  app.get("/api/engine/console", async (_req, res) => {
    const target = await probeEngineTarget(
      engineTargets(runtime.stores.settings.get("ai.config")),
    );
    const url = target ? `${target.baseUrl.replace(/\/v1$/i, "")}/` : "";
    res.json({ ok: Boolean(url), url });
  });
  registerWorkflowRoutes(
    app,
    workflowStore,
    async (name) => {
      const result = await workflowModels.exposeImportedWorkflow(name);
      if (result.changed)
        runtime.events.publish({
          type: "settings.updated",
          entityId: "ai.config",
          payload: { synced: true },
        });
    },
    (name) => {
      if (workflowModels.detachDeletedWorkflow(name))
        runtime.events.publish({
          type: "settings.updated",
          entityId: "ai.config",
          payload: { synced: true },
        });
    },
  );
  registerCanvasGenerationRoutes(app, canvasGeneration);
  registerDramaRestyleRoutes(app, runtime.db, runtime.stores, canvasGeneration);
  // 影策审计缺口#6：按当前方案一键重做参考图（资产卡反查 → 真出图 → 写回 → 可选标脏）。
  // 路由在编排器创建之后注册；局部操作唤醒状态对账，保留全剧暂停。
  episodeProduction = new EpisodeProductionService(runtime.db, runtime.events);

  // 首次合成及重新合成共同消费已选段视频，并在任务和制作绑定收口后检查。
  const pipelineStore = new PipelineStore();
  const finalComposer = new FinalComposer({
    db: runtime.db,
    production: episodeProduction,
    planner: new H3RunPlanner(runtime.stores),
    videoConcat,
    tasks: runtime.tasks,
    events: runtime.events,
  });
  const automaticFinal = startFinalComposition({
    db: runtime.db, pipeline: pipelineStore, composer: finalComposer, events: runtime.events,
    onError: (episodeId, error) => logger.warn("成片自动合成失败（不阻断生成）", {
      episodeId, error: error instanceof Error ? error.message : String(error),
    }),
  });
  // 手动兜底入口：前端「合成成品」或诊断可显式触发（默认只在确实过期时动手，force=true 强制）。
  app.post("/drama/episodes/:episodeId/final/recompose", async (req, res) => {
    try {
      if (pipelineStore.episodeRenderPending(req.params.episodeId)) return void res.status(409).json({ ok: false, error: "本集已在流水线排队合成" });
      const result = await finalComposer.recomposeIfStale(req.params.episodeId, { force: (req.body as Record<string, unknown> | undefined)?.force === true });
      res.json({ ok: result.status !== "failed", ...result });
    } catch (error) {
      res.status(500).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });
  markStartupStage("beforeHermes");
  const productionHermes = new HermesAgent(runtime.stores.settings, config.url, config.token);
  // 无状态文本调用（script/outline/topic/grouping/translation/prompts 的 structured，onThread 不落盘）
  // 走 HermesAgent 实例池：每个实例独占一个 Hermes ACP 子进程，真正并行。
  // 之前的全局串行队列虽能避免 ACP 并发 "Internal error"，但多集拆镜只能一个接一个，
  // 一个长调用挂住就把整条队列（及所有集）拖成「运行中」。池化后各集独立，互不影响。
  // 有状态的多轮会话（productionAgents / hermesAuthoring）仍用 productionHermes / authoringHermes 单例，不走池。
  // 池实例全部独立创建，不复用 productionHermes：后者还被 productionAgents 用于有状态多轮会话，
  // 共用会让无状态文本调用与代理回合抢同一个 ACP 客户端的 this.active / prompt。
  const HERMES_POOL_SIZE = Math.max(1, Math.min(8, Number(process.env.HERMES_TEXT_POOL_SIZE) || 4));
  const hermesPool: HermesAgent[] = [];
  for (let i = 0; i < HERMES_POOL_SIZE; i++) hermesPool.push(new HermesAgent(runtime.stores.settings, config.url, config.token));
  const hermesIdle: HermesAgent[] = [...hermesPool];
  // 池满时必须有等待上限：某个回合挂起未归还实例时，旧实现让后续拆镜/改编永久停在「运行中」。
  // 超时抛可归类错误，交给 pipeline 退避/attempt 上限处理，不把内部等待变成用户可见的假死。
  // 但 60 秒太短：写回类会话含强制质量校验要 3-5 分钟，并发段排队 60 秒就熔断，
  // 把正常排队误判为资源占用。放宽到 8 分钟（可配），真正的挂起由 runHermesPooled 的
  // HERMES_TURN_STALL_MS 无进展看门狗兜底，不会永久等待。
  const HERMES_POOL_ACQUIRE_TIMEOUT_MS = Math.max(60_000, Number(process.env.HERMES_TEXT_POOL_ACQUIRE_TIMEOUT_MS) || 8 * 60_000);
  // 无进展判定窗口（照影策 cloud_agent_stuck.go 的「既没有新事件、也没有在跑的任务」口径）：
  // 期间只要 ACP 还在推事件就不算卡死，避免误杀正常但很慢的长回合。
  const HERMES_TURN_STALL_MS = Math.max(60_000, Number(process.env.HERMES_TEXT_TURN_STALL_MS) || 5 * 60_000);
  const hermesWaiters: Array<{ resolve: (agent: HermesAgent) => void; reject: (error: Error) => void }> = [];
  const acquireHermes = (): Promise<HermesAgent> => {
    const agent = hermesIdle.pop();
    if (agent) return Promise.resolve(agent);
    return new Promise((resolve, reject) => {
      let timer!: ReturnType<typeof setTimeout>;
      const waiter = {
        resolve: (next: HermesAgent) => { clearTimeout(timer); resolve(next); },
        reject: (error: Error) => { clearTimeout(timer); reject(error); },
      };
      timer = setTimeout(() => {
        const index = hermesWaiters.indexOf(waiter);
        if (index >= 0) hermesWaiters.splice(index, 1);
        waiter.reject(new Error(`HERMES_POOL_BUSY: 等待 Hermes 文本池槽位超过 ${HERMES_POOL_ACQUIRE_TIMEOUT_MS / 1000} 秒，可能有回合挂起未归还`));
      }, HERMES_POOL_ACQUIRE_TIMEOUT_MS);
      timer.unref?.();
      hermesWaiters.push(waiter);
    });
  };
  const releaseHermes = (agent: HermesAgent): void => {
    const waiter = hermesWaiters.shift();
    if (waiter) waiter.resolve(agent); else hermesIdle.push(agent);
  };
  const runHermesPooled = <T>(work: (agent: HermesAgent) => Promise<T>): Promise<T> => {
    let agent!: HermesAgent;
    let acquired = false;
    let poisoned = false;
    return acquireHermes().then(async (a) => {
      agent = a; acquired = true;
      let timer: ReturnType<typeof setInterval> | undefined;
      try {
        return await Promise.race([
          work(agent),
          // 卡死判定按「无进展」而不是总时长：只要 ACP 还在推事件就续命。
          // 实测正常改编回合会跑 9 分钟以上，按墙钟一刀切会误杀好回合（曾出现 480 秒误杀后作业整段重跑）。
          new Promise<never>((_, reject) => {
            timer = setInterval(() => {
              const idleMs = Date.now() - (agent.lastActivityAt || Date.now());
              if (idleMs < HERMES_TURN_STALL_MS) return;
              poisoned = true;
              reject(new Error(`HERMES_TURN_STALLED: Hermes 回合已有 ${Math.round(idleMs / 1000)} 秒没有任何进展（无事件、无输出），已丢弃该实例`));
            }, 15_000);
            timer.unref?.();
          }),
        ]);
      } catch (error) {
        // 会话级错误说明这个 ACP 客户端已不可用：原样放回池里会立刻毒化下一次调用。
        const message = error instanceof Error ? error.message : String(error);
        if (/会话|断连|timeout|超时|Internal error|ACP|closed|ECONN/i.test(message)) poisoned = true;
        throw error;
      } finally { if (timer) clearTimeout(timer); }
    }).finally(() => {
      if (!acquired) return;
      if (!poisoned) { releaseHermes(agent); return; }
      // 丢弃坏实例并按原位置补一个新实例：挂起的子进程不再占槽位，后续拆镜/改编能继续排队。
      const index = hermesPool.indexOf(agent);
      const replacement = new HermesAgent(runtime.stores.settings, config.url, config.token);
      if (index >= 0) hermesPool[index] = replacement;
      releaseHermes(index >= 0 ? replacement : agent);
    });
  };
  // Hermes 文本回包的宽松契约：技能常把答案放在 demand/content/answer/type 等字段，
  // 旧的死板 {text, additionalProperties:false} 会让 Ajv 拒绝并报 missingProperty text。
  // 放宽为「任何对象都合法」+ 代码按优先级提取文本，避免把格式差异误判成模型/会话故障。
  const HERMES_TEXT_SCHEMA = { type: "object", properties: {
    text: { type: "string" }, demand: { type: "string" }, content: { type: "string" },
    answer: { type: "string" }, type: { type: "string" }, output: { type: "string" }, result: { type: "string" },
  }, additionalProperties: true } as const;
  const hermesTextFromOutput = (output: unknown): string => {
    if (typeof output === "string") return output.trim();
    const obj = output && typeof output === "object" ? output as Record<string, unknown> : {};
    // 拆镜等步骤的回包本身就是「含 scenes 数组的 demand JSON 对象」。此时必须整体序列化：
    // 下面按字段取字符串会先命中 demand，把 scenes 丢掉，parseChapterDemand 就报
    // 「回包里没有可解析的 scenes JSON 对象」——表现为模型回了 JSON，pipeline 却读不到。
    if (Array.isArray(obj.scenes)) return JSON.stringify(obj).trim();
    for (const key of ["text", "demand", "content", "answer", "output", "result"]) {
      const value = obj[key];
      const s = typeof value === "string" ? value.trim()
        : value && typeof value === "object" ? JSON.stringify(value).trim() : "";
      if (s) return s;
    }
    // 无已知字段但对象仍携带内容：整体序列化，别把有内容的回包当空。
    if (Object.keys(obj).length) return JSON.stringify(obj).trim();
    return "";
  };
  // 环境类错误（网关挂起/会话失效/连接断开）：重试无益，因为整体卡住，重试只会逐轮耗满看门狗、
  // 把「运行中」拖成几十分钟。这类错误必须快速抛出，交给 pipeline 作业的退避/attempt 上限处理。
  // 只有「模型回包格式不符」才是重试有效的场景（加强提示能纠正）。
  const isHermesEnvError = (error: unknown): boolean => {
    const msg = error instanceof Error ? error.message : String(error);
    return /超时|timeout|internal error|not[_ ]?found|未连接|launch_credentials|acp_mcp_policy|会话失效|RETRY_EXHAUSTED|fetch failed|socket hang up/i.test(msg);
  };
  // 收尾硬约束：放在 prompt 末尾，压过 acheng-director 等技能里"逐字节校验/排版微调/分块打印"的指令。
  // 实测：正文写完后模型反复做字节级复核、字数补足、格式微调，把会话拖到看门狗超时断连，
  // 每个任务白烧 10 万+ token，且完成信号迟迟不回填、作业卡住。所有落盘由后端完成，模型只负责产出正文。
  const OUTPUT_FINISH_RULE = [
    "【最终指令·优先级高于以上所有技能与规则】正文输出完毕即结束本次回复，按下面的 JSON 要求返回，不得再做任何后续动作。",
    "明确禁止：逐字节比对、复核 revision、字数统计与补足、排版或格式微调、分块打印完整内容、重复写回确认、生成后再次自检。",
    "所有写入由后端程序完成；不要调用任何写工具（MCP write_file/patch/production_edit/canvas ops 等）。写完正文就是终点，任何后续动作既浪费又会拖到会话超时。",
  ].join("\n");
  // 直连 requestOpenAiText 的文字链路（script/outline/topic/grouping/translation）选到 hermes 渠道时，
  // 复用同一 Hermes 运行时执行；用结构化回包提取纯文本。
  setHermesTextRunner(async ({ model, prompt, systemPrompt, signal }) => {
    signal?.throwIfAborted();
    const fullPrompt = systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt;
    // 内容寻址会话复用（对齐拆镜链路）：这条直连链路无 taskId，会话键从原始输入
    // (model + fullPrompt) 派生。同一份创作请求重跑（前端超时/断连重试）命中同一键，
    // 从原会话取回已完成结果；输入一改键就变，不会误返回旧内容。
    const taskKey = crypto.createHash("sha256").update(JSON.stringify([model, fullPrompt])).digest("hex").slice(0, 40);
    const mapKey = `hermes.text-map.${taskKey}`;
    const readMap = (): { threadId: string; turnId: string } | undefined => {
      try { return runtime.stores.settings.get(mapKey) as { threadId: string; turnId: string } | undefined; }
      catch { return undefined; }
    };
    const writeMap = (value: { threadId: string; turnId: string }) => {
      try { runtime.stores.settings.set(mapKey, value); }
      catch (error) { logger.warn("Hermes 直连文本会话映射写入失败", { error: error instanceof Error ? error.message : String(error) }); }
    };
    // 重跑走断连恢复：从持久化的会话消息取回已生成结果，输入变了键就变、不误返回旧内容。
    const prior = readMap();
    if (prior?.threadId && prior?.turnId) {
      try {
        const { output } = await runHermesPooled((agent) => agent.structured({
          cwd: process.cwd(),
          prompt: "[recover] 取回原回合已完成的产出",
          schema: HERMES_TEXT_SCHEMA,
          model,
          threadId: prior.threadId,
          turnId: prior.turnId,
          recoverOutput: true,
          signal,
          permissionMode: "full",
          onThread: () => undefined,
        }));
        const recovered = hermesTextFromOutput(output);
        if (recovered) return recovered;
      } catch {
        signal?.throwIfAborted();
        // 原回合无完整结果（仍在跑/被取消/session 失效）——落到下方重新生成。
      }
    }
    // Hermes(Acheng) 文本任务常按技能格式回 {"demand"/"type"/"content"...} 而非死板的 {text}；
    // 旧 schema 用 required:["text"] + additionalProperties:false 让 Ajv 直接拒绝这些回包，
    // 报 missingProperty text，看似模型坏了其实是输出契约太窄。放宽 schema + 多字段提取，
    // 让一次调用就能拿到文本，不靠纠正重试狂轰（反而拖慢并累加流水线 attempt）。
    const runOnce = async (extra?: string, allowRawText = false) => {
      signal?.throwIfAborted();
      let turnId = "";
      // 感知到会话已存在但无完整结果：复用原 sessionId 重试，让 Hermes 按自身
      // 状态机 redirect/queue；只有首次新建会话才写映射，避免链式覆盖。
      let threadId = prior?.threadId || "";
      const isFresh = !prior?.threadId;
      const { output } = await runHermesPooled((agent) => agent.structured({
        cwd: process.cwd(),
        prompt: `${extra ? `${extra}\n\n` : ""}${fullPrompt}\n\n${OUTPUT_FINISH_RULE}`,
        schema: HERMES_TEXT_SCHEMA,
        model,
        effort: "auto",
        // 最后一轮仍不合 JSON 时按散文原样接受：剧情梗概/分场正文本来就是散文，
        // 再抛错只会让作业层整段重跑，把「改编慢」放大成「改编卡死」。
        allowRawText,
        // 后端无头任务无人值守点审批卡：不传则 structured() 默认 request，
        // 每个写工具都要等网页端批准，拖到 approvals.timeout 才被拒。
        permissionMode: "full",
        signal,
        ...(threadId ? { threadId } : {}),
        onThread: (id) => { threadId = id; },
        onTurn: (id) => { turnId = id; if (isFresh && threadId && turnId) writeMap({ threadId, turnId }); },
      }));
      const text = hermesTextFromOutput(output);
      if (!text) throw new Error("Hermes 直连文本任务返回了空内容");
      return text;
    };
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        return await runOnce(attempt === 1 ? undefined : "你上一次的回复不是合法 JSON，这是不合格的回答。重新回答：严格只输出一个 JSON 对象 {\"text\":\"你的回答\"}，不要代码块、不要解释、不要开场白，JSON 之外一个字都不要有。", attempt === 3);
      } catch (error) {
        signal?.throwIfAborted();
        lastError = error;
        // 环境类错误（挂起/超时/会话失效）重试无益且会把「运行中」拖成几十分钟，立即抛出。
        if (isHermesEnvError(error)) throw error;
        if (attempt < 3) logger.warn(`[hermes-text-runner] 第 ${attempt} 轮未按 JSON 回复，重试`, { error: error instanceof Error ? error.message : String(error), model });
      }
    }
    // 取证：Hermes ACP 的 Internal error 不带原因，把会话 stderr 尾部打进后端日志，
    // 才能区分会话失效 / 模型不可用 / 网关重启，避免反复盲改。
    const diag = (() => { try { return fs.readFileSync(path.join(process.env.TEMP || process.env.TMPDIR || "/tmp", "hermes-acp-stderr.log"), "utf8").slice(-1500); } catch { return ""; } })();
    console.error(`[hermes-text-runner] 失败 model=${model} error=${lastError instanceof Error ? lastError.message : String(lastError)} diag=${diag}`);
    throw lastError;
  });
  // 画布文本任务打通导演 agent：模型选到 hermes 渠道时由它执行（structured 单轮，
  // 输出若是对象取 text/demand 字段，否则原样返回字符串）。
  canvasTextDispatcher.setHermesRunner(async ({ model, prompt, signal, taskId, recoverOnly }) => {
    // 会话复用（对齐影策 applyJob）：把 taskId → {threadId, turnId} 持久化到 runtime_settings。
    // 重启/重载/recovery 触发同 taskId 重跑时，直接从原 Hermes 会话取回已完成回合的结果，
    // 不再重新提交 LLM。映射存库不存内存，避免进程重启丢失。
    const mapKey = taskId ? `hermes.thread-map.${taskId}` : "";
    const readMap = (): { threadId: string; turnId: string } | undefined => {
      if (!mapKey) return undefined;
      try { return runtime.stores.settings.get(mapKey) as { threadId: string; turnId: string } | undefined; }
      catch { return undefined; }
    };
    const writeMap = (value: { threadId: string; turnId: string }) => {
      if (!mapKey) return;
      try { runtime.stores.settings.set(mapKey, value); }
      catch (error) { logger.warn("Hermes 会话映射写入失败", { error: error instanceof Error ? error.message : String(error) }); }
    };
    // 重跑走断连恢复：canvas-agent 持久化的会话消息（thread.turns.display）里
    // 若已有该回合的完整结果，直接取回，不再重新提交 LLM（对齐影策 applyJob）。
    const prior = readMap();
    if (prior?.threadId && prior?.turnId && !signal?.aborted) {
      try {
        const { output } = await runHermesPooled((agent) => agent.structured({
          cwd: process.cwd(),
          // recoverOutput 只读原回合结果，不消费 prompt；仍按契约给占位值。
          prompt: "[recover] 取回原回合已完成的产出",
          schema: HERMES_TEXT_SCHEMA,
          model,
          threadId: prior.threadId,
          turnId: prior.turnId,
          recoverOutput: true,
          permissionMode: "full",
          onThread: () => undefined,
        }));
        const recovered = hermesTextFromOutput(output);
        if (recovered) return recovered;
      } catch {
        // 原回合没有完整结果（被取消/仍在进行/session 失效）——落到下方重新生成。
      }
    }
    if (recoverOnly) throw new Error("原 Hermes 回合没有可取回的文本；旧任务已结束，未自动重跑");
    // 导演 agent（Hermes structured）强制 JSON 输出；把回答包进 {text} 字段，
    // 既给模型一个明确的落点，也避免它回显 schema。
    // 模型偶发用散文回话（不按 JSON）：带逐次加强的纠正前缀重试（最多 3 次），
    // 比把失败直接抛给前端更有用。
    // 写回统一由后端执行：Hermes 只产出正文，不再通过 MCP 自行写 draft.director.source。
    // 原委托写回会触发模型逐字节自检、字数补足、格式微调，把会话拖到看门狗超时，每段白烧 10 万+ token。
    // 画布文本节点由 text-dispatcher.writeBackCanvasText 落盘；剧目段 prompt 由 pipeline 清洗精简对齐后 ops 写回。
    const runStructured = async (extra?: string, allowRawText = false) => {
      let turnId = "";
      // 感知到会话已存在但无完整结果（仍在运行/被中断）：复用原 sessionId 重试，
      // 让 Hermes 按自身状态机 redirect/queue，而不是另起一个烧 token 的新会话。
      let threadId = prior?.threadId || "";
      // 只有首次新建会话时才写映射；复用会话重试时保留原 turnId，避免链式覆盖
      // 导致下次恢复指向一个半途的新回合。
      const isFresh = !prior?.threadId;
      const { output } = await runHermesPooled((agent) => agent.structured({
        cwd: process.cwd(),
        prompt: `${extra ? `${extra}\n\n` : ""}${prompt}\n\n${OUTPUT_FINISH_RULE}`,
        // 调度器已给出镜头、对白、图序和写作方法，逐段撰写无需加载整套画布工具。
        textOnly: prompt.startsWith(H3_SIX_SECTION_SYSTEM),
        schema: HERMES_TEXT_SCHEMA,
        model,
        effort: "auto",
        // 最后一轮不强制 JSON：文本任务正文是散文，硬重试只会把慢放大成卡死。
        allowRawText,
        // 这条就是画布文本节点写回分镜/大纲的链路：无人值守，必须自动批准写工具。
        permissionMode: "full",
        signal,
        ...(threadId ? { threadId } : {}),
        // thread/turn id 一产生就落库（不等结果返回）：断连若发生在生成中途，
        // 重跑仍能查到映射、走 recoverOutput 取回原会话结果，避免新建空会话反复烧 token。
        onThread: (id) => { threadId = id; },
        onTurn: (id) => { turnId = id; if (isFresh && threadId && turnId) writeMap({ threadId, turnId }); },
      }));
      return output;
    };
    const toText = (output: unknown) => {
      const text = hermesTextFromOutput(output);
      if (!text) throw new Error("Hermes 文本任务返回了空内容");
      return text;
    };
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      // 任务已取消：不再发起后续轮次，直接抛出让池槽归还、后台会话停在当前回合。
      if (signal?.aborted) throw new Error("TASK_CANCELLED");
      try {
        return toText(await runStructured(attempt === 1 ? undefined : "你上一次的回复不是合法 JSON，这是不合格的回答。重新回答：严格只输出一个 JSON 对象 {\"text\":\"你的回答\"}，不要代码块、不要解释、不要开场白，JSON 之外一个字都不要有。", attempt === 3));
      } catch (error) {
        lastError = error;
        // 取消优先：即便错误是环境类，也不再重试。
        if (signal?.aborted || isHermesEnvError(error)) throw error;
        if (attempt < 3) logger.warn(`Hermes 文本任务第 ${attempt} 轮未按 JSON 回复，重试`, { error: error instanceof Error ? error.message : String(error), model });
      }
    }
    throw lastError;
  });
  const productionAgents = new ProductionAgentPool(undefined, {
    canRun: request => request.threadId ? isHermesThread(request.threadId) : productionHermes.provider(request.model)?.kind === "hermes",
    run: request => productionHermes.structured(request),
    retainHistory: (threadId, title) => productionHermes.retainHistory(threadId, title),
  }, (model, threadId) => productionHermes.nativeWorkerModel(model, threadId));
  process.once("exit", () => productionAgents.stop());
  app.get("/production/worker-status", (_req, res) => res.json({
    ok: true,
    busy: productionAgents.busy,
    ...(devReload ? { reload: { activeTask: devActiveTaskRunning(), mutationsInFlight: devReload.mutationsInFlight } } : {}),
  }));
  markStartupStage("hermesSetup");
  const episodeProductionRunner = new EpisodeProductionRunner(episodeProduction, runtime.stores, canvasGeneration);
  registerDramaProductionRoutes(app, episodeProduction, episodeProductionRunner, undefined, runtime.events, productionAgents,
    (episodeId) => { const did = runtime.db.getDramaEpisode(episodeId)?.dramaId; if (did) dramaPipeline.reopenDramaWork(did); });
  // 视频生成前只读体检：GET/POST /drama/episodes/:episodeId/prerun（不创建任务、不写库）。
  registerDramaPrerunRoutes(app, episodeProduction);
  registerClipDialogueAuditRoutes(app, episodeProduction, subtitleTranscriber);
  // 视频已生成但结果回写失败：只重跑本地后处理，不重新提交模型、不扣费。
  registerDramaVideoReprocessRoutes(app, runtime.db, runtime.stores, runtime.events);
  registerDramaTopicProposalRoute(app, runtime.stores);
  registerDramaPlanningRoutes(app, runtime.db, runtime.stores);
  registerDramaEpisodeGroupingRoutes(app, runtime.db, runtime.stores, runtime.events);
  registerDramaScriptRoutes(app, runtime.db, runtime.stores, undefined, runtime.events);
  registerDramaPlanningStateRoutes(app, runtime.db);
  registerDramaSourceChapterRoutes(app, runtime.db);
  registerDramaStageRoutes(app, runtime.db, runtime.stores);
  registerAssetSpecRoutes(app, runtime.db);
  // 全自动流水线：独立 store + 编排器，HTTP 自调用复用现成生成/编译/op 能力。
  markStartupStage("productionRoutes");
  const dramaPipeline = new DramaPipeline({
    store: pipelineStore, token: config.token, baseUrl: config.url,
    segmentQueueReader: studioSegmentQueueReader(episodeProduction),
    startReviewedSegmentVideo: async (command, expectedWorkflowRevisions, workflowProductionTargets, verify) => {
      const parsed = canvasGenerationCommandSchema.parse(command);
      const verifyPreflight = await assertScheduledVideoPrerun(episodeProduction, parsed, { verify,
        hasReceipt: id => Boolean(runtime.stores.tasks.get(id) || runtime.stores.tasks.getTombstone(id)) });
      return canvasGeneration.start(parsed,
        { expectedWorkflowRevisions, workflowProductionTargets, verifyReview: verifyPreflight || verify });
    },
    startPinnedSegmentVideo: (command, expectedWorkflowRevisions, workflowProductionTargets) => canvasGeneration.start(
      canvasGenerationCommandSchema.parse(command), { expectedWorkflowRevisions, workflowProductionTargets }),
    commitRender: renderCommit(runtime.db, episodeProduction, pipelineStore),
    concat: videoConcat,
    events: runtime.events,
    // 剧目运行期设置持久化：重载后仍能从 runtime_settings 恢复 hermes 模型等选项。
    settings: runtime.stores.settings,
    // 剧目文字步骤默认走导演引擎当前模型（改编/拆镜本就是导演任务），
    // 没配导演引擎再退回全局 textModel；显式 storyboardModel/planModel 优先。
    resolveTextModel: (override?: string) => resolveDramaTextModel(
        runtime.stores.settings.get("ai.config"),
        runtime.stores.settings.get("frontend.settings"),
        override,
    ),
    // 资产参考图默认模型：设置页 ai.config.imageModel（制作设置 imageModelsByKind 可逐类型覆盖）。
    resolveImageModel: () => String((runtime.stores.settings.get("ai.config") as Record<string, unknown> | undefined)?.imageModel || "").trim(),
    // C5：段提示词字数上限真值取已登记视频模型的 promptMaxChars；无登记返回 undefined=不限制。
    resolveVideoPromptMaxChars: (modelValue: string) => {
      const aiConfig = runtime.stores.settings.get("ai.config");
      // 剧目设置留空（跟随默认）时按全局默认视频模型查，空值不再让上限形同虚设。
      return videoCapabilitiesOf(aiConfig, resolveConfiguredVideoModel(aiConfig, modelValue)).promptMaxChars;
    },
    // 账号级在途任务数：真实读取任务中心 running/queued，让「等待账号空位」闸门与文案同源
    // （此前 globalLimit 只数流水线自己的作业，画布等其他任务没算进去）。
    countActiveTasks: () => pipelineStore.activeAccountCount(),
    enforceDatabaseAccountLimit: true,
    // Recovery needs the local durable task receipt, not the HTTP preview
    // route that can wait on a remote execution engine for every task.
    readRecoveryTask: async id => {
      const task = runtime.stores.tasks.get(id);
      if (!task) return null;
      return { ...task, ...(task.kind === "canvas-h3-run"
        && ["succeeded", "failed", "cancelled", "interrupted"].includes(task.status)
        ? { clipEvents: runtime.stores.tasks.events(id) } : {}) };
    },
    // 手动归档集：重试与待办统计一律跳过（归档 = 用户认定这集做完，不再被自动/手动拉起）。
    resolveArchivedEpisodes: (dramaId: string) => {
      const archived = new Set<string>();
      try {
        for (const [episodeId, summary] of Object.entries(runtime.db.listEpisodeProductionSummaries(dramaId))) {
          if (summary.archived) archived.add(episodeId);
        }
      } catch { /* 摘要不可读时按无归档处理，不阻塞流水线 */ }
      return archived;
    },
  });
  registerDramaAssetRegenerateRoutes(app, runtime.db, runtime.stores, canvasGeneration, undefined,
    (dramaId: string) => dramaPipeline.requestDramaWork(dramaId),
    async (episodeId: string, assetId: string) => {
      // 只为缺失实体节点的 episode 资产补正式节点：用 asset: 目标走 prepareTargets 的 entityNodeOperations，
      // 幂等 operationId，revision 乐观锁；不伪造节点身份，也不碰共享源节点。
      const record = episodeProduction.get(episodeId);
      await episodeProductionRunner.prepareTargets(episodeId, record.revision,
        [`asset:${assetId}`], `regen-prepare-${episodeId}-${assetId}`);
    });
  // Hermes 创作驱动层：独立 ACP 实例 + 全局串行，分镜/拆集走多轮会话 + 真数据校验。
  markStartupStage("pipelineSetup");
  const authoringHermes = new HermesAgent(runtime.stores.settings, config.url, config.token);
  const hermesAuthoring = new HermesAuthoring(runtime.stores, runtime.events, authoringHermes, config.url, config.token);
  registerHermesAuthoringRoutes(app, hermesAuthoring);
  hermesAuthoring.reconcileStartup();
  registerDramaPipelineRoutes(app, dramaPipeline, runtime.db);
  // 启动自愈：上一个进程里「同一 Clip 被占用」的熔断终态，以及引擎离线/网络类失败，都会把段级链卡死。
  // 段级视频链是「上一段成功才跑下一段」，不解除就会让整集后面所有段一直显示「排队中，等待调度」。
  try {
    const recoveredBlockers = dramaPipeline.recoverStaleBlockers();
    if (recoveredBlockers) console.info(`[pipeline] 解除 ${recoveredBlockers} 个阻塞作业并重新排队`);
  } catch (error) { console.warn("[pipeline] 阻塞自愈失败", error); }
  dramaPipeline.startLoop();
  // 影策 wakeDramaAfterTask：任务一落终态就唤醒对应剧目的调度循环，不等 3s tick。
  // 用 Backend 事件总线而非 HTTP 回环，且只认本流水线 job.task_id 反查到的剧目。
  runtime.events.subscribe((event) => {
    if (!["task.completed", "task.failed", "task.cancelled"].includes(event.type)) return;
    dramaPipeline.wakeForTask(String(event.entityId || ""));
  });
  const canvasProduction = new EpisodeProductionService(runtime.db, runtime.events, undefined, true);
  const directorSubagents = new DirectorSubagents(runtime.stores, productionAgents, runtime.events, process.cwd(), (threadId, model) => productionHermes.delegationModel(threadId, model), kind => kind === "episode" ? episodeProduction : canvasProduction);
  directorSubagents.reconcileStartup();
  registerDirectorSubagentRoutes(app, directorSubagents);
  const canvasProductionRunner = new EpisodeProductionRunner(canvasProduction, runtime.stores, canvasGeneration);
  registerDramaProductionRoutes(app, canvasProduction, canvasProductionRunner, "/canvas/projects/:episodeId/production", runtime.events, productionAgents,
    (episodeId) => { const did = runtime.db.getDramaEpisode(episodeId)?.dramaId; if (did) dramaPipeline.reopenDramaWork(did); });
  const nativeProductionGeneration = new NativeProductionGeneration(runtime.db, runtime.stores, episodeProduction, canvasProduction, runtime.events);
  nativeProductionGeneration.start();
  canvasGeneration.observeProduction(nativeProductionGeneration);
  new SharedAssetCoordinator(runtime.db).start();
  registerCanvasBrowserScriptRoutes(app, canvasBrowserScriptDispatcher);
  registerCanvasReferenceRoutes(app, canvasReferences);
  registerAgentRuntimeRoutes(
    app,
    runtime.stores,
    videoConcat,
    runtime.events,
  );
  registerSubtitleTranscribeRoutes(app, subtitleTranscriber, runtime.events);
  registerAudioTranscribeRoutes(app);
  registerComfyRoutes(
    {
      app,
      stores: runtime.stores,
      config,
      events: runtime.events,
      basePath: "/agent",
    },
  );
  markStartupStage("agentPrep");
  const agent = createAgentRuntime({
    backendUrl: config.url,
    backendToken: config.token,
    settings: runtime.stores.settings,
  });
  runtime.agent = agent;
  app.use("/agent", agent.app);
  const canvasRealtime = new CanvasRealtimeHub(config, db, events);
  setSelectionRealtime(canvasRealtime);
  markStartupStage("agentRuntime");
  const mcpHttp = registerBackendMcpHttpRoutes(
    app,
    config,
    stores.mcpObservability,
    () => canvasRealtime.focusedProjectId(),
    undefined,
    () => db.listPluginDeclarations(),
  );
  markStartupStage("routesAndAgent");
  // 启动时读取需要恢复的生成任务：除 running/queued/终态未收口日志外，还要纳入
  // 画布上仍绑定的终态 H3 父任务（写回 CAS 被拒或进程在写回窗口被杀，段会卡 loading）。
  // 传空数组会让这些父任务被 SQL 排除；limit 太小会让僵尸任务永久漏检。
  const boundParents = [...boundH3ParentTaskIds(stores.projects.list())];
  const recoveryTasks = db.listStartupRecoveryTasks(boundParents, 100);
  const nonvideoBacklog = nonvideoStartupBacklog(db, new Set(recoveryTasks.map(t => t.id)));
  const resumeNonvideo = (task: (typeof recoveryTasks)[number]) => {
    if (task.status !== "queued" && task.status !== "running") return;
    if (retiredWorkflowKind(task.kind)) { archiveRetiredWithoutReceipt(db,task.id); return; }
    switch (task.kind) {
      case "canvas-image": return canvasImageDispatcher.resume(task);
      case "canvas-text": return canvasTextDispatcher.resume(task);
      case "canvas-audio": return canvasAudioDispatcher.resume(task);
      case "direct-audio": return directAudio.resume(task.id);
    }
  };
  // 影策媒体恢复自动 requeue：进程重启后内存定时器丢失，扫描仍 failed 且有检查点的 task 重新挂调度。
  // 只重放回写，不新建任务、不重新生成、不扣费（checkpoint 内 attempts 防无限循环）。
  const recoveryScheduled = canvasH3Runner.reconcileRecovery();
  if (recoveryScheduled) logger.info("媒体恢复自动重试已重新调度", { count: recoveryScheduled });
  markStartupStage("recoverySelection");
  for (const task of recoveryTasks) {
    const binding = task.params?.canvasBinding as { generationLogId?: string } | undefined;
    const pendingLog = binding?.generationLogId ? stores.logs.get(binding.generationLogId) : null;
    if (task.kind === "comfyui:minimax-h3"
      && ["succeeded", "failed", "cancelled"].includes(task.status)
      && pendingLog && ["queued", "running"].includes(pendingLog.status)) {
      void writeBackH3Task(stores, runtime.events, task).catch((error) =>
        logger.warn("H3 子任务终态日志修复失败", {
          taskId: task.id,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      continue;
    }
    if (task.kind === "canvas-h3-run") {
      // 后端重启杀掉父任务执行循环后，子任务可能已完成或失败，而父任务仍 running，
      // 画布段永远 loading、界面永远「生成中」。收敛这类僵尸父任务，不重新提交生成任务。
      if (await canvasH3Runner.reconcileOrphanedRunning(task)) continue;
      // 没有当前子任务的 running 父任务同样不可能跨进程存活：启动阶段一并收敛，
      // 否则它会让画布段永远 loading，并让开发热重载永远判定「有任务在跑」。
      if (canvasH3Runner.reconcileOrphanedOnStartup(task)) continue;
      // 终态父任务但节点投影没收口（写回 CAS 被拒/进程在写回窗口被杀）：
      // 重放缺失的 Clip 回写并按父任务终态收敛节点，避免段永久 loading。
      if (["succeeded", "failed", "cancelled"].includes(task.status)) {
        void canvasH3Runner.reconcileTerminal(task).catch((error) =>
          logger.warn("H3 父任务终态投影修复失败", {
            taskId: task.id,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        continue;
      }
    }
    void resumeNonvideo(task);
    if (
      ["queued", "running"].includes(task.status) &&
      task.kind === "canvas-video"
    )
      canvasVideoDispatcher.resume(stores.tasks.get(task.id) ?? task);
    if (task.kind === "canvas-video" && task.status === "failed" && task.result?.engineSubmissionPending === true)
      void canvasVideoDispatcher.restoreParked(task).catch((error) =>
        logger.warn("原视频请求启动核对失败", { taskId: task.id, error: error instanceof Error ? error.message : String(error) }),
      );
    if (task.kind === CANVAS_BROWSER_TASK_KIND && task.status === "running")
      canvasBrowserScriptDispatcher.resume(task);
    if (
      ["queued", "running"].includes(task.status) &&
      task.kind === "direct-video"
    )
      directVideo.resume(task.id);
  }
  // ── 孤儿任务回收（防僵尸堆积）───────────────────────────────────
  // backend 重启（tsx --watch 源码热更、崩溃等）会杀掉内存中的执行循环，遗留
  // status=running/queued 的任务永远无人跟踪。上面的 resume 循环只恢复了
  // 特定类型、且确实提交到 ComfyUI（有 promptId）的任务；其余（如 workflow 类型、
  // 有处理器但从未提交的 comfyui 任务、无恢复处理器的画布任务）是僵尸任务，
  // 会在列表里无限堆积。此处仅检查本次入选任务（尚未监听端口、不会有新任务），
  // 确认无法恢复时置为 failed；未入选的旧任务保持原状。
  // Capture only checkpointed concat IDs before accepting new requests. Avoid
  // hashing potentially large archived finals on the startup critical path.
  const concatRecoveryIds = new Set(db.db.prepare(`SELECT id FROM tasks WHERE kind='video-concat'
    AND status IN ('queued','running') AND json_type(stored_json_text(params_json),'$.verifiedArchive')='object'
    AND COALESCE(json_extract(stored_json_text(params_json),'$.output'),'')=''
    ORDER BY created_at,id`).all().map(row => String(row.id)));
  for (const selected of recoveryTasks) {
    const task = stores.tasks.get(selected.id);
    if (!task) continue;
    if (concatRecoveryIds.has(task.id)) continue;
    if (task.status !== "queued" && task.status !== "running") continue;
    const hasHandler =
      task.kind === "canvas-image" ||
      task.kind === "canvas-text" ||
      task.kind === "canvas-video" ||
      task.kind === "canvas-audio" ||
      task.kind === CANVAS_BROWSER_TASK_KIND ||
      task.kind === "direct-video" ||
      task.kind === "direct-audio" ||
      task.kind === "canvas-h3-run" ||
      task.kind.startsWith("comfyui:") ||
      task.kind.startsWith("runninghub:");
    if (!hasHandler) {
      // 无恢复处理器（例如 workflow 类型，启动循环未为其调用 resume）→ 必然僵尸
      stores.tasks.update(task.id, {
        status: "failed",
        error:
          "backend 重启后该任务无活跃执行且无对应恢复处理器，已自动置为失败（孤儿任务回收）",
      });
      stores.tasks.addEvent(task.id, "status", { status: "failed" });
      continue;
    }
    // canvas-*/direct-* 类型：上面的 resume 循环已尝试恢复，此处不再处理
  }
  // 这两个恢复循环会重放排队/中断的任务，可能连到已经停掉的渠道（例如 3900 的
  // voiceStudio）。之前是裸 void，一旦 reject 就是未处理的 Promise 拒绝。
  void episodeProductionRunner.resumePending().catch((error) =>
    logger.warn("resume-pending-failed", { runner: "episode", ...describeError(error) }),
  );
  void canvasProductionRunner.resumePending().catch((error) =>
    logger.warn("resume-pending-failed", { runner: "canvas", ...describeError(error) }),
  );
  // 孤儿生成日志核对：任务恢复循环只救任务，日志侧的孤儿（建了日志没建成任务/任务已终态）
  // 会把队列统计永久顶成「运行中 1」。启动清一次，之后每 10 分钟再核对一次。
  // 启动清理放到事件循环空闲后：真实运行库里这张表有上万行，同步 UPDATE 会直接
  // 推迟 Backend ready；孤儿日志只影响队列计数，晚几百毫秒清理不影响正确性。
  setTimeout(() => {
    try {
      const closed = db.reconcileStaleGenerationLogs();
      if (closed) logger.info("reconcile-orphan-logs", { closed });
    } catch (error) {
      logger.warn("reconcile-orphan-logs failed", { error: error instanceof Error ? error.message : String(error) });
    }
  }, 0).unref();
  setInterval(() => {
    const closed = db.reconcileStaleGenerationLogs();
    if (closed) logger.info("reconcile-orphan-logs", { closed });
  }, 10 * 60 * 1000).unref();
  markStartupStage("recoveryDispatch");
  registerCanvasCollaborationRoutes(app, db, canvasRealtime);
  registerBackendErrorHandler(app);
  // The dev watcher keeps the public MCP port bound while each child serves on its loopback target port.
  const internalListenPort = Number(process.env.INFINITE_CANVAS_BACKEND_LISTEN_PORT);
  const listenHost = internalListenPort ? "127.0.0.1" : config.listenHost || "127.0.0.1";
  const server = app.listen(
    internalListenPort || config.port,
    listenHost,
    () => {
      markStartupStage("listen");
      logger.info(`总后台已启动 ${config.url}`, {
        listenHost,
        pid: process.pid,
        version: readVersion(),
        startupTimingsMs,
        startupTotalMs: Math.round(performance.now()),
      });
      process.send?.({ type: "dev:ready", pid: process.pid, listenHost: config.listenHost, listenPort: (server.address() as AddressInfo | null)?.port ?? null });
    },
  );
  canvasRealtime.attach(server);
  // A restart may have lost the last completion notification. Pick up only
  // unarchived episodes with actual successful video work and no final.
  const firstFinalBacklog = db.db.prepare(`
    SELECT e.id FROM drama_episodes e JOIN episode_productions p ON p.episode_id=e.id
    LEFT JOIN drama_pipelines d ON d.drama_id=e.drama_id
    WHERE e.final_resource='' AND p.archived_at IS NULL AND COALESCE(d.status,'running')<>'paused'
      AND EXISTS (SELECT 1 FROM tasks t WHERE t.project_id=e.canvas_id
        AND t.kind IN ('canvas-h3-run','canvas-video') AND t.status='succeeded')
  `).all();
  // Checkpoint recovery precedes the first-final wake; otherwise a lost terminal
  // receipt could trigger an unnecessary second encode before verification.
  let stopConcatRecovery = false;
  const concatRecoveryDrain = (async () => {
    for (const taskId of concatRecoveryIds) {
      if (stopConcatRecovery) return;
      if (await videoConcat.recoverArchived(taskId)) continue;
      const task = stores.tasks.get(taskId);
      if (task?.kind === "video-concat" && ["queued", "running"].includes(task.status)) {
        stores.tasks.update(taskId, {status:"failed",error:"原合成归档未完成，保留原任务回执"});
      }
    }
  })().catch(error => logger.warn("concat-startup-recovery-failed", describeError(error))).finally(() => {
    if (!stopConcatRecovery) for (const row of firstFinalBacklog) automaticFinal.request(String(row.id));
  });

  const stopSharedProjections = startSharedProjectionWorker(db, update =>
    events.publish({ type: "drama-production.updated", entityId: update.entityId, payload: { revision: update.revision, reason: update.reason } }));
  void nonvideoBacklog.run(resumeNonvideo, (taskId,error) =>
    logger.warn("nonvideo-startup-recovery-failed", {taskId, ...describeError(error)}));
  const stopRuntimeMonitor = startRuntimeMonitor(withSlowDiagnostics(logger));
  // 运行期僵尸 H3 父任务巡检：子任务在启动收敛之后才超时失败时，父任务/画布段会
  // 永久停在 running/loading。定时收敛这类父任务，避免段卡「生成中」再也点不动。
  const stopH3OrphanSweep = canvasH3Runner.startOrphanSweep();
  // 尾帧抽取后台 worker（影策 drama_tail_worker.go）：段视频成片后异步抽尾帧并写锚点，
  // 不阻塞生成热路径；现场抽取保留作兜底。启动时 reconcile 过期租约。
  const tailFrameWorker = new TailFrameWorker(db, runtime.stores.media);
  tailFrameWorker.start();
  // ── 连接泄漏/僵尸连接防护 ────────────────────────────────────────────
  // 浏览器（Edge 等）频繁开关连接时，若 server 不主动释放半关闭 socket，
  // 会堆积 CLOSE_WAIT 直至 fd 耗尽拖垮进程（“老是挂掉”的根因之一）。
  // 收紧超时，让僵尸/慢连接尽快被回收。
  server.keepAliveTimeout = 30_000;
  server.headersTimeout = 35_000;
  server.requestTimeout = 120_000;
  // 不设 server.timeout（socket 空闲超时）：LLM/Hermes 的同步自调用可能 2 分钟没有响应体，
  // 设 120s 会把改编分场的在途请求当成僵尸掐断（HTTP 503 socket hang up）。
  // 僵尸/慢连接防护由上面的 keepAliveTimeout + headersTimeout 负责。

  // ── 进程级异常兜底 ───────────────────────────────────────────────────
  // 已移到模块顶部（import 之后、首个 await 之前）：注册在这里太晚，
  // 启动阶段的失败会直接打穿进程且不留栈。见文件开头 describeError/process.on。

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const shutdownStartedAt = performance.now();
    logger.info(`${signal} received, shutting down…`);
    automaticFinal.stop();
    stopConcatRecovery = true;
    stopRuntimeMonitor();
    stopSharedProjections();
    nonvideoBacklog.stop();
    stopH3OrphanSweep();
    tailFrameWorker.stop();
    releaseInstanceLock();
    canvasRealtime.close();
    const pipelineDrain = dramaPipeline.stop();
    // Keep the stores and loopback HTTP available until the scheduler and
    // receipt observers have released their leases. The existing 10s process
    // deadline still bounds shutdown if an external request cannot return.
    void Promise.all([mcpHttp.closeAll(), pipelineDrain, concatRecoveryDrain]).then(() => {
      logger.info("backend-shutdown-stage", { stage: "mcp", elapsedMs: Math.round(performance.now() - shutdownStartedAt) });
      drainHttpConnections();
      server.close(() => {
        pipelineStore.close();
        db.close();
        logger.info("backend-shutdown-stage", { stage: "closed", elapsedMs: Math.round(performance.now() - shutdownStartedAt) });
        process.exit(0);
      });
    }).catch((error) => {
      logger.error("backend-shutdown-stage", { stage: "cleanup-failed", error: describeError(error) });
      process.exit(1);
    });
    setTimeout(() => {
      logger.warn("backend-shutdown-stage", { stage: "forced-exit", elapsedMs: Math.round(performance.now() - shutdownStartedAt) });
      process.exit(1);
    }, 10_000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  if (devReload && process.send) {
    process.on("message", (message: unknown) => {
      if (!message || typeof message !== "object" || (message as { type?: string }).type !== "dev:reload") return;
      const accepted = devReload.tryReload(() => agent.session.codexBusy || agent.session.runtimeStateSnapshot.conversation.status === "running" || productionAgents.busy
        || devActiveTaskRunning() || devActiveJobRunning());
      process.send?.({ type: "dev:reload-status", accepted }, undefined, undefined, () => { if (accepted) shutdown("DEV_RELOAD"); });
    });
  }
  // tsx --watch 默认用 SIGINT 重启：Express 5 异步关闭、可能不触发 SIGINT 监听器，
  // 补一个 beforeExit 走同样收尾，避免每次热重载都卡到 10s 兜底才退。
  process.on("beforeExit", () => {
    if (!shuttingDown) db.close();
  });

  function readVersion() {
    try {
      const pkgPath = path.join(
        import.meta.dirname || ".",
        "..",
        "package.json",
      );
      return String(
        JSON.parse(fs.readFileSync(pkgPath, "utf8")).version || "0.0.0",
      );
    } catch {
      return "0.0.0";
    }
  }
}

