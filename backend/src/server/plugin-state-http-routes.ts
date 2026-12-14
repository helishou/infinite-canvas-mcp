import type { BackendEventBus } from "../events.js";
import type { Express } from "express";
import type { BackendDatabase } from "../db.js";

export function registerPluginStateHttpRoutes(app: Express, { db, events }: {
  db: BackendDatabase;
  events: BackendEventBus;
}) {
  app.get("/plugins/mcp", (_req, res) => {
    res.json({ ok: true, declarations: db.listPluginDeclarations() });
  });
  app.put("/plugins/mcp", (req, res) => {
    const declarations = Array.isArray(req.body?.declarations)
      ? req.body.declarations
      : [];
    const result = db.replacePluginDeclarations(declarations);
    // 声明是完整快照：卸载/移除的插件必须从权威清单删除；清理放在成功 upsert 后。
    if (result.length)
      db.db
        .prepare(
          `DELETE FROM plugin_declarations WHERE id NOT IN (${result.map(() => "?").join(",")})`,
        )
        .run(...result.map((item) => item.id));
    else db.db.prepare("DELETE FROM plugin_declarations").run();
    events.publish({
      type: "plugin.updated",
      payload: { declarations: result },
    });
    res.json({ ok: true, declarations: result });
  });

  app.get("/plugins/installed", (_req, res) => {
    const plugins = db.getSetting("plugins.installed");
    res.json({ ok: true, plugins: Array.isArray(plugins) ? plugins : [] });
  });
  app.put("/plugins/installed", (req, res) => {
    const plugins = Array.isArray(req.body?.plugins)
      ? req.body.plugins.filter(
          (item: unknown) =>
            item && typeof item === "object" && !Array.isArray(item),
        )
      : [];
    db.setSetting("plugins.installed", plugins);
    res.json({ ok: true, plugins });
  });
  app.get("/plugins/storage", (req, res) => {
    const pluginId = String(req.query.pluginId || "").trim();
    const key = String(req.query.key || "").trim();
    if (!pluginId || !key)
      return void res
        .status(400)
        .json({ ok: false, error: "pluginId 和 key 必填" });
    res.json({
      ok: true,
      value: db.getSetting(`plugin.storage.${pluginId}.${key}`) ?? null,
    });
  });
  app.put("/plugins/storage", (req, res) => {
    const pluginId = String(req.body?.pluginId || "").trim();
    const key = String(req.body?.key || "").trim();
    if (!pluginId || !key)
      return void res
        .status(400)
        .json({ ok: false, error: "pluginId 和 key 必填" });
    db.setSetting(`plugin.storage.${pluginId}.${key}`, req.body?.value);
    res.json({ ok: true });
  });
  app.delete("/plugins/storage", (req, res) => {
    const pluginId = String(req.query.pluginId || "").trim();
    const key = String(req.query.key || "").trim();
    if (!pluginId || !key)
      return void res
        .status(400)
        .json({ ok: false, error: "pluginId 和 key 必填" });
    db.db
      .prepare("DELETE FROM runtime_settings WHERE key = ?")
      .run(`plugin.storage.${pluginId}.${key}`);
    res.json({ ok: true });
  });
}
