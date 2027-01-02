import path from "node:path";
import { DATA_DIR, loadRootConfig, saveRootConfig, loadFrontendSettings, type FrontendSettings } from "../config.js";
import { wouldWipeAiChannels } from "../ai-config-guard.js";
import type { Stores } from "../stores/types.js";
import type { BackendEventBus } from "../events.js";
import { CANVAS_TRANSLATION_TARGETS, translateCanvasText, translateH3PromptBatch, type CanvasTranslationTarget } from "../canvas/translation.js";
import type { Express } from "express";
import type { ServerDeps } from "../server.js";

export function registerSettingsHttpRoutes(app: Express, { stores, events, prepareAiConfig }: {
  stores: Pick<Stores, "settings">;
  events: BackendEventBus;
  prepareAiConfig: ServerDeps["prepareAiConfig"];
}) {
  const FRONTEND_SETTINGS_KEY = "frontend.settings";
  const STRUCTURED_SETTING_KEYS = new Map([
    ["webdav", "webdav.config"],
    ["prompt-sources", "prompt.sources"],
    ["custom-prompts", "prompts.custom"],
    ["image-workbench-references", "image-workbench.references"],
  ]);
  if (stores.settings.get(FRONTEND_SETTINGS_KEY) === undefined) {
    const legacy = loadFrontendSettings();
    if (Object.keys(legacy).length)
      stores.settings.set(FRONTEND_SETTINGS_KEY, legacy);
  }
  app.get("/data-dir", (_req, res) => {
    const root = loadRootConfig();
    res.json({
      ok: true,
      dataDir: DATA_DIR,
      configuredDataDir: root.dataDir || null,
    });
  });
  app.post("/data-dir", (req, res) => {
    const { dataDir } = req.body as { dataDir?: string };
    if (dataDir !== undefined) {
      if (!path.isAbsolute(dataDir))
        return void res
          .status(400)
          .json({ ok: false, error: "dataDir 必须是绝对路径" });
      const root = loadRootConfig();
      root.dataDir = dataDir.trim() || undefined;
      saveRootConfig(root);
      // 重新解析 DATA_DIR（动态更新运行时的路径常量）。
      // 注意：已有数据文件仍在旧目录，新路径在 backend 重启后生效。
      // 如需迁移数据，需手动移动文件并更新路径。
    }
    const root = loadRootConfig();
    res.json({
      ok: true,
      dataDir: DATA_DIR,
      configuredDataDir: root.dataDir || null,
    });
  });
  // ── Frontend settings ───────────────────────────────────────────────
  app.get("/settings", (_req, res) => {
    res.json({
      ok: true,
      settings: stores.settings.get(FRONTEND_SETTINGS_KEY) || {},
    });
  });
  app.patch("/settings", (req, res) => {
    const patch = req.body as Partial<FrontendSettings>;
    if (!patch || typeof patch !== "object") {
      return void res
        .status(400)
        .json({ ok: false, error: "请求体必须是对象" });
    }
    const current = stores.settings.get(FRONTEND_SETTINGS_KEY);
    const settings = {
      ...(current && typeof current === "object" && !Array.isArray(current)
        ? current
        : {}),
      ...patch,
    };
    stores.settings.set(FRONTEND_SETTINGS_KEY, settings);
    events.publish({
      type: "settings.updated",
      entityId: FRONTEND_SETTINGS_KEY,
      payload: { synced: true },
    });
    res.json({ ok: true, settings });
  });
  app.get("/settings/data/:scope", (req, res) => {
    const key = STRUCTURED_SETTING_KEYS.get(String(req.params.scope || ""));
    if (!key)
      return void res.status(404).json({ ok: false, error: "未知设置域" });
    res.json({ ok: true, value: stores.settings.get(key) ?? null });
  });
  app.put("/settings/data/:scope", (req, res) => {
    const key = STRUCTURED_SETTING_KEYS.get(String(req.params.scope || ""));
    if (!key)
      return void res.status(404).json({ ok: false, error: "未知设置域" });
    if (!Object.prototype.hasOwnProperty.call(req.body || {}, "value"))
      return void res.status(400).json({ ok: false, error: "value 必填" });
    stores.settings.set(key, req.body.value);
    events.publish({
      type: "settings.updated",
      entityId: key,
      payload: { synced: true },
    });
    res.json({ ok: true, value: req.body.value });
  });
  const AI_CONFIG_KEY = "ai.config";
  app.get("/settings/ai-config", (_req, res) => {
    res.json({ ok: true, config: stores.settings.get(AI_CONFIG_KEY) || null });
  });
  app.put("/settings/ai-config", async (req, res) => {
    let config = req.body?.config;
    if (!config || typeof config !== "object" || Array.isArray(config))
      return void res
        .status(400)
        .json({ ok: false, error: "AI 配置必须是对象" });
    // 常驻 bug 闸门：一次带空 channels 的保存会把用户全部渠道抹掉，且下次加载空配置会自我维持。
    // 归一前用原始 incoming 判定，避免 normalizeConfig 把「缺 channels」也变成 [] 后无法区分。
    if (req.body?.allowEmptyChannels !== true && wouldWipeAiChannels(stores.settings.get(AI_CONFIG_KEY), config)) {
      const currentChannels = Array.isArray((stores.settings.get(AI_CONFIG_KEY) as Record<string, unknown> | undefined)?.channels)
        ? ((stores.settings.get(AI_CONFIG_KEY) as Record<string, unknown>).channels as unknown[]).length
        : 0;
      return void res.status(409).json({
        ok: false,
        code: "AI_CONFIG_CHANNEL_WIPE_BLOCKED",
        error: `拒绝保存：新配置没有任何渠道，将清空当前 ${currentChannels} 个渠道。若确实要清空，请显式传 allowEmptyChannels:true。`,
      });
    }
    if (prepareAiConfig) config = await prepareAiConfig(config);
    stores.settings.set(AI_CONFIG_KEY, config);
    events.publish({
      type: "settings.updated",
      entityId: AI_CONFIG_KEY,
      payload: { synced: true },
    });
    res.json({ ok: true });
  });

  /** 登记/更新单个引擎模型条目（合并到指定渠道，不删除其他渠道或模型）。 */
  app.post("/settings/engine-models", (req, res) => {
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
    const channelId = typeof body.channelId === "string" && body.channelId.trim() ? body.channelId.trim() : "engine-local";
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const bad = (error: string, code = "INVALID_ENGINE_MODEL") => void res.status(400).json({ ok: false, code, error });
    if (!name) return bad("name 必填");
    let engineModel: string | undefined;
    if (body.engineModel !== undefined) {
      engineModel = typeof body.engineModel === "string" ? body.engineModel.trim() : "";
      if (!engineModel) return bad("engineModel 必须为非空字符串");
    }
    const capability = body.capability === undefined ? undefined : String(body.capability);
    if (capability !== undefined && !["video", "image", "text", "audio"].includes(capability)) return bad("capability 仅支持 video/image/text/audio");
    const stringList = (value: unknown, label: string): string[] | null => {
      if (!Array.isArray(value) || value.some(item => typeof item !== "string" || !item.trim())) return null;
      return [...new Set(value.map(item => (item as string).trim()))];
    };
    const videoResolutions = body.videoResolutions === undefined ? undefined : stringList(body.videoResolutions, "videoResolutions");
    if (videoResolutions === null) return bad("videoResolutions 必须为非空字符串数组");
    const videoRatios = body.videoRatios === undefined ? undefined : stringList(body.videoRatios, "videoRatios");
    if (videoRatios === null) return bad("videoRatios 必须为非空字符串数组");
    const maxAudios = body.maxAudios === undefined ? undefined : body.maxAudios;
    if (maxAudios !== undefined && (!Number.isInteger(maxAudios) || (maxAudios as number) < 0)) return bad("maxAudios 必须为非负整数");
    const generateAudio = body.generateAudio === undefined ? undefined : body.generateAudio;
    if (generateAudio !== undefined && typeof generateAudio !== "boolean") return bad("generateAudio 必须为布尔值");

    const current = stores.settings.get(AI_CONFIG_KEY);
    if (!current || typeof current !== "object" || Array.isArray(current)) return void res.status(409).json({ ok: false, code: "AI_CONFIG_MISSING", error: "ai.config 尚未初始化，无法登记模型" });
    const config = structuredClone(current) as Record<string, unknown>;
    const channels = Array.isArray(config.channels) ? config.channels as Array<Record<string, unknown>> : [];
    const channel = channels.find(item => item && typeof item === "object" && String(item.id ?? "") === channelId);
    if (!channel) return void res.status(404).json({ ok: false, code: "CHANNEL_NOT_FOUND", error: `ai.config 中没有渠道 ${channelId}` });
    const models = Array.isArray(channel.models) ? channel.models as Array<Record<string, unknown>> : [];
    const index = models.findIndex(item => item && typeof item === "object" && String(item.name ?? "").trim() === name);
    const created = index < 0;
    const entry: Record<string, unknown> = created ? { name, capability: capability ?? "video" } : { ...models[index] };
    if (capability !== undefined) entry.capability = capability;
    if (engineModel !== undefined) entry.engineModel = engineModel;
    if (videoResolutions !== undefined) entry.videoResolutions = videoResolutions;
    if (videoRatios !== undefined) entry.videoRatios = videoRatios;
    if (maxAudios !== undefined) entry.maxAudios = maxAudios;
    if (generateAudio !== undefined) entry.generateAudio = generateAudio;
    if (created) models.push(entry); else models[index] = entry;
    channel.models = models;
    stores.settings.set(AI_CONFIG_KEY, config);
    events.publish({ type: "settings.updated", entityId: AI_CONFIG_KEY, payload: { synced: true } });
    res.json({ ok: true, channelId, modelId: `${channelId}::${name}`, created, model: entry });
  });

  // 画布右键翻译：走设置里选定的文本模型（ai.config.translationModel），不再依赖第三方翻译 API。
  app.post("/translation/text", async (req, res) => {
    const controller = new AbortController();
    res.on("close", () => { if (!res.writableEnded) controller.abort(); });
    const text = typeof req.body?.text === "string" ? req.body.text : "";
    const target = typeof req.body?.target === "string" ? req.body.target.trim() : "";
    if (!CANVAS_TRANSLATION_TARGETS.includes(target as CanvasTranslationTarget)) return void res.status(400).json({ ok: false, error: "target 仅支持 zh-CN 或 en" });
    try {
      const mode = typeof req.body?.mode === "string" ? req.body.mode.trim() : "default";
      if (Array.isArray(req.body?.items)) {
        if (mode !== "h3-prompt" || target !== "en") return void res.status(400).json({ ok: false, error: "批量翻译只支持 H3 英文提示词" });
        const items = req.body.items.map((item: any) => ({ id: String(item?.id || ""), text: String(item?.text || "") }));
        const translations = await translateH3PromptBatch(stores, items, controller.signal);
        return void res.json({ ok: true, translations });
      }
      if (!text.trim()) return void res.status(400).json({ ok: false, error: "text 必填" });
      const translatedText = await translateCanvasText(stores, { text, target: target as CanvasTranslationTarget, mode: mode as "default" | "h3-prompt", signal: controller.signal });
      res.json({ ok: true, translatedText });
    } catch (error) {
      if (controller.signal.aborted) return;
      res.status(502).json({ ok: false, error: error instanceof Error ? error.message : "翻译失败" });
    }
  });

  // H3 默认参数是 Backend 权威设置；浏览器 localStorage 只用于一次性迁移。
  const H3_DEFAULTS_KEY = "plugin:minimax-h3:defaults:v1";
  app.get("/plugins/minimax-h3/defaults", (_req, res) => {
    res.json({
      ok: true,
      defaults: stores.settings.get(H3_DEFAULTS_KEY) || null,
    });
  });
  app.put("/plugins/minimax-h3/defaults", (req, res) => {
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body))
      return void res
        .status(400)
        .json({ ok: false, error: "defaults 必须是对象" });
    const settings = { ...(req.body as Record<string, unknown>) };
    if (settings.videoSteps === undefined && settings.steps !== undefined)
      settings.videoSteps = settings.steps;
    delete settings.steps;
    // layout 是「设为默认参数」随参数保存的布局快照（节点宽高 + 各模块宽高）。
    // 调用方不发 layout（例如 MCP 保存生成参数）时保留上一次的快照，避免顺手把布局清掉。
    if (settings.layout === undefined) {
      const previous = stores.settings.get(H3_DEFAULTS_KEY) as { layout?: unknown } | null;
      if (previous && typeof previous === "object" && previous.layout !== undefined)
        settings.layout = previous.layout;
    }
    // 生成参数保存是局部更新；保留由模板管理器维护、但普通参数表单不会提交的字段。
    // 显式传入 [] 仍可清空，避免保存默认参数或 MCP 更新时静默丢失自定义模板。
    const previous = stores.settings.get(H3_DEFAULTS_KEY) as Record<string, unknown> | null;
    if (previous && typeof previous === "object") {
      for (const key of ["styleTemplates", "deletedStyleTemplateIds"] as const) {
        if (settings[key] === undefined && previous[key] !== undefined)
          settings[key] = previous[key];
      }
    }
    stores.settings.set(H3_DEFAULTS_KEY, settings);
    events.publish({
      type: "settings.updated",
      entityId: H3_DEFAULTS_KEY,
      payload: settings,
    });
    res.json({ ok: true, defaults: settings });
  });
  app.delete("/plugins/minimax-h3/defaults", (_req, res) => {
    stores.settings.delete(H3_DEFAULTS_KEY);
    events.publish({
      type: "settings.updated",
      entityId: H3_DEFAULTS_KEY,
      payload: null,
    });
    res.json({ ok: true, defaults: null });
  });
}
