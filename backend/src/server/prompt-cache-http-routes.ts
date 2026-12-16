import type { Express } from "express";
import type { BackendDatabase } from "../db.js";

export function registerPromptCacheHttpRoutes(app: Express, { db }: {
  db: BackendDatabase;
}) {
  /**
   * 批量只返回提示词缓存的元字段（不含 items）。调度器只需这些字段判断哪些源到期，
   * 避免为每个源各发一次 GET /prompts/cache 把整份提示词正文拉回来（实测一次 9 条 ~1.2MB，全部超过 1s）。
   */
  app.get("/prompts/cache/summary", (req, res) => {
    const ids = String(req.query.sourceIds || "").split(",").map((id) => id.trim()).filter(Boolean).slice(0, 100);
    const entries: Record<string, Record<string, unknown>> = {};
    for (const id of ids) {
      const cache = db.getSetting(`prompt.cache.${id}`);
      if (!cache || typeof cache !== "object" || Array.isArray(cache)) continue;
      const { items, ...meta } = cache as Record<string, unknown>;
      void items;
      entries[id] = meta;
    }
    res.json({ ok: true, entries });
  });

  app.get("/prompts/cache", (req, res) => {
    const sourceId = String(req.query.sourceId || "").trim();
    if (!sourceId)
      return void res.status(400).json({ ok: false, error: "sourceId 必填" });
    res.json({
      ok: true,
      cache: db.getSetting(`prompt.cache.${sourceId}`) ?? null,
    });
  });
  app.put("/prompts/cache", (req, res) => {
    const sourceId = String(req.body?.sourceId || "").trim();
    const cache = req.body?.cache;
    if (
      !sourceId ||
      !cache ||
      typeof cache !== "object" ||
      Array.isArray(cache)
    )
      return void res
        .status(400)
        .json({ ok: false, error: "sourceId 和有效 cache 必填" });
    db.setSetting(`prompt.cache.${sourceId}`, cache);
    res.json({ ok: true });
  });
}
